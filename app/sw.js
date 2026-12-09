// The web app's service worker: the host page's (release/web), never part of the signed bundle. It does three things,
// events only, no timer, no poll:
// 1. The files of the bundle the host page verified (spec app-bundle 0.2 §9) are answered from the host's own
//    storage, `nearbytes-bundle-<manifest hash>`: the bundle in use at the site's paths, a bundle staged for an update
//    under `@<manifest hash>/`. Nothing else ever answers for a file of the bundle.
// 2. Every other same-site GET (the host page, its script, the core, the configuration) is answered from what was kept,
//    at once, and fetched again behind it, the good answer kept for the next time: the network is never waited on when
//    something was kept, so the app opens on a phone with no signal (bugs/web-app-cannot-open-while-browser-offline),
//    whatever the site does (bugs/web-app-does-not-open-from-kept), and while the browser's requests hang with no
//    answer (bugs/web-app-never-opens-while-browser-s: the owner's iPhone, beta 57, a fetch that never returned kept the
//    page from opening). What was never kept, and a request that must not be stored (bundle/version.json, `no-store`), is
//    answered by the network, and kept when good; with the network gone or the site's error, what was kept answers.
//    Other sites (the meeting point, the tracker) are never touched.
//    A page open across a republish keeps the bundle it runs (spec app-bundle 0.2 §9 point 6,
//    bugs/page-open-across-site-republish-hangs-at): each window says which bundles it runs or staged (a message,
//    `{ nearbytes: "uses" }`, recorded under `__uses/<client id>`), its files are answered from those first, and a
//    bundle is deleted only once no open window uses it. A file at the bundle's paths that the bundle in use lacks is
//    answered by any bundle kept that has it, never by the site, which may no longer have it.
const KEPT = "nearbytes-site";
const HOST = "nearbytes-host";
const BUNDLE = "nearbytes-bundle-";
/** Under the host's storage: the bundles each open window uses, by its client id. */
const USES = "__uses/";
/** The host's own files, which the bundle never shadows. */
const OWN = /^(|index\.html|host\.js|sw\.js|config\.json|core\/.*)$/;

/** The hash of the bundle in use: what the host page kept under the pointer (host.js). */
async function current(caches, scope) {
  const pointer = await (await caches.open(HOST)).match(`${scope}__current`);
  const text = pointer ? (await pointer.text()).trim() : "";
  return /^[0-9a-f]{64}$/.test(text) ? text : null;
}

/** The bundles window `id` said it uses, its own first (`__uses/<id>`); none for an unknown id. */
async function usedBy(caches, scope, id) {
  if (!id) return [];
  const told = await (await caches.open(HOST)).match(`${scope}${USES}${encodeURIComponent(id)}`);
  return told ? (await told.text()).split(/\s+/).filter((h) => /^[0-9a-f]{64}$/.test(h)) : [];
}

/** The bundle's answer for `url` (a string) under `scope`, or undefined when no bundle kept has it. `client`: the id of
 * the window or worker asking, whose own bundles answer first. */
async function ofBundle(url, scope, caches, client) {
  if (!url.startsWith(scope)) return undefined;
  const path = decodeURIComponent(new URL(url).pathname.slice(new URL(scope).pathname.length));
  const staged = /^@([0-9a-f]{64})\/(.*)$/.exec(path);
  if (staged === null && OWN.test(path)) return undefined;
  const file = staged ? staged[2] : path;
  const key = `${scope}${file === "" ? "index.html" : file}`;
  if (staged) return (await caches.open(BUNDLE + staged[1])).match(key);
  const mine = await usedBy(caches, scope, client);
  const now = await current(caches, scope);
  const tried = new Set();
  for (const hash of [...mine, now]) {
    if (hash === null || tried.has(hash)) continue;
    tried.add(hash);
    const found = await (await caches.open(BUNDLE + hash)).match(key);
    if (found) return found;
  }
  // A page that runs an older bundle than the one in use (another tab took the newer one, or the page said nothing of
  // it): any bundle kept that has the file answers, never the site, which may no longer have it.
  if (tried.size === 0 || typeof caches.keys !== "function") return undefined;
  for (const name of await caches.keys()) {
    if (!name.startsWith(BUNDLE) || tried.has(name.slice(BUNDLE.length))) continue;
    const found = await (await caches.open(name)).match(key);
    if (found) return found;
  }
  return undefined;
}

const TYPES = { js: "text/javascript", mjs: "text/javascript", css: "text/css", json: "application/json", webmanifest: "application/manifest+json", png: "image/png", svg: "image/svg+xml", ico: "image/x-icon", woff2: "font/woff2", woff: "font/woff", wasm: "application/wasm", txt: "text/plain", html: "text/html" };

/** A file of the bundle the asking window runs that has not come yet (a first visit runs before the bundle is whole,
 * host.js): fetched by the hash its checked manifest lists, checked, kept and answered; undefined when it lists none. */
async function coming(url, scope, caches, fetcher, client) {
  if (!url.startsWith(scope)) return undefined;
  const path = decodeURIComponent(new URL(url).pathname.slice(new URL(scope).pathname.length));
  if (OWN.test(path)) return undefined;
  for (const hash of new Set([...(await usedBy(caches, scope, client)), await current(caches, scope)])) {
    if (hash === null) continue;
    const cache = await caches.open(BUNDLE + hash);
    const [manifest, site] = [await cache.match(`${scope}__manifest`), await cache.match(`${scope}__site`)];
    if (!manifest || !site) continue;
    const f = JSON.parse(await manifest.text()).files.find((x) => x.path === path);
    if (f === undefined) continue;
    const got = await fetcher(new URL(`files/${f.sha256}`, await site.text()).href);
    if (!got.ok) return got;
    const bytes = await got.arrayBuffer();
    const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
    if (bytes.byteLength !== f.size || sha !== f.sha256) return Response.error();
    const answer = new Response(bytes, { headers: { "content-type": TYPES[path.split(".").pop()] ?? "application/octet-stream" } });
    await cache.put(`${scope}${path}`, answer.clone());
    return answer;
  }
  return undefined;
}

/**
 * Window `id` uses bundle `hash` (`only`: that one alone, at its start or once it took a newer one over; else one more,
 * staged). Then every bundle kept that is neither the one in use nor used by an open window is deleted; a window of the
 * app that said nothing (a page from before this worker) keeps every bundle, since what it runs is not known.
 */
async function uses(caches, clients, scope, id, hash, only) {
  const host = await caches.open(HOST);
  const had = only ? [] : await usedBy(caches, scope, id);
  if (!had.includes(hash)) await host.put(`${scope}${USES}${encodeURIComponent(id)}`, new Response([...had, hash].join(" ")));
  const open = (await clients.matchAll({ type: "window", includeUncontrolled: true })).filter((c) => c.url.startsWith(scope));
  const live = new Set(open.map((c) => c.id));
  const keep = new Set([await current(caches, scope)]);
  const told = new Set();
  for (const record of await host.keys()) {
    const url = typeof record === "string" ? record : record.url;
    if (!url.startsWith(`${scope}${USES}`)) continue;
    const who = decodeURIComponent(url.slice(`${scope}${USES}`.length));
    if (!live.has(who)) {
      await host.delete(record);
      continue;
    }
    told.add(who);
    for (const h of await usedBy(caches, scope, who)) keep.add(h);
  }
  if (open.some((c) => !told.has(c.id))) return;
  for (const name of await caches.keys()) if (name.startsWith(BUNDLE) && !keep.has(name.slice(BUNDLE.length))) await caches.delete(name);
}

/**
 * Answers `request`: what was kept, at once, the network's answer fetched behind it and kept when good (`later` keeps the
 * worker alive for it); or, when nothing was kept or the request must not be stored, the network's good answer, kept;
 * with no network or an error from the site, the kept one.
 */
async function answer(request, caches, fetcher, scope, later = (p) => p.catch(() => {}), client) {
  const own = scope === undefined ? undefined : await ofBundle(typeof request === "string" ? request : request.url, scope, caches, client);
  if (own) return own;
  const late = scope === undefined ? undefined : await coming(typeof request === "string" ? request : request.url, scope, caches, fetcher, client);
  if (late) return late;
  const kept = await caches.open(KEPT);
  const stored = typeof request === "string" || request.cache !== "no-store";
  const had = stored ? await kept.match(request) : undefined;
  if (had) {
    // The core asked for by its hash (`?build=`) never changes: fetched again behind, it was a second download of it all.
    if (/[?&]build=/.test(typeof request === "string" ? request : request.url)) return had;
    later(
      Promise.resolve()
        .then(() => fetcher(request))
        .then((fresh) => (fresh.ok ? kept.put(request, fresh) : undefined))
        .catch(() => {}),
    );
    return had;
  }
  try {
    const fresh = await fetcher(request);
    if (fresh.ok) {
      await kept.put(request, fresh.clone());
      return fresh;
    }
    // An error from the site (not a redirect, which is no failure): what was kept, if anything.
    return (fresh.status >= 400 && (await kept.match(request))) || fresh;
  } catch (e) {
    // The core by a hash not kept, with no network: the core kept, whichever it is, so that the app opens.
    const old = (await kept.match(request)) ?? (await kept.match(request, { ignoreSearch: true }));
    if (old) return old;
    throw e;
  }
}

/** At the first visit the page and its script came before this worker: kept now, so that the app opens from what
 * the device holds at the very next visit, whatever answers (identity 0.5 §4.5); what is not answered now is left for the next answer. */
async function keepHost(caches, fetcher, scope) {
  const kept = await caches.open(KEPT);
  await Promise.all([scope, `${scope}host.js`, `${scope}config.json`, `${scope}core/check.wasm`, `${scope}core/core.json`].map(async (url) => {
    if (await kept.match(url)) return;
    const fresh = await fetcher(url).catch(() => null);
    if (fresh?.ok) await kept.put(url, fresh);
  }));
}

if (typeof self !== "undefined" && self.addEventListener) {
  self.addEventListener("install", () => self.skipWaiting());
  self.addEventListener("activate", (event) => event.waitUntil(Promise.all([
    self.clients.claim(),
    keepHost(self.caches, (r) => fetch(r, { cache: "no-cache" }), self.registration.scope).catch(() => {}),
  ])));
  self.addEventListener("fetch", (event) => {
    const request = event.request;
    if (request.method !== "GET" || new URL(request.url).origin !== self.location.origin) return;
    // no-cache: the refresh behind the kept answer is revalidated each time. A newer host is taken at the next start; a
    // newer bundle is taken by the page itself, without a reload (web/update.ts).
    event.respondWith(answer(request, self.caches, (r) => fetch(r, { cache: "no-cache" }), self.registration.scope, (p) => event.waitUntil(p), event.clientId));
  });
  // A window says which bundle it runs or staged (host.js): kept until no open window uses it.
  self.addEventListener("message", (event) => {
    const m = event.data;
    if (m?.nearbytes !== "uses" || typeof m.bundle !== "string" || !/^[0-9a-f]{64}$/.test(m.bundle) || !event.source?.id) return;
    event.waitUntil(uses(self.caches, self.clients, self.registration.scope, event.source.id, m.bundle, m.only === true).catch(() => {}));
  });
}

if (typeof module !== "undefined") module.exports = { answer, ofBundle, coming, uses, keepHost };
