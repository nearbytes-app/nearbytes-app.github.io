// The web app's host page script (spec app-bundle 0.2 §9). The web app is this page, the web port (the core as
// WebAssembly, core/nearbytes_web.wasm, beside it) and the ONE signed application bundle every app runs: this script
// chooses and verifies that bundle as the native core does (app-bundle 0.1 §5), then runs it. What is per platform lives
// here and in config.json, never in the bundle's files: the tracker's address, the content-security policy (index.html),
// the bundle's identity and the core's (`globalThis.nearbytesHost`, read by app/src/web/host.ts).
//
// At each start, once: the site's bundle/version.json names the bundle; its manifest and signature are fetched and
// checked by the core's own check (`nb_bundle_check`: the release key the core ships, the revocations, layer and
// platform, the core API); each file is fetched and its length and SHA-256 checked against the manifest; only then is
// it kept, in the host's storage (`nearbytes-bundle-<manifest hash>`, its marker last, once whole), and run. At a first
// visit the page runs once the files its first screen names are in, the others coming behind it; one asked for before
// it came is fetched and checked by the service worker (sw.js).
// The site not answering, or a bundle refused, runs the last bundle kept (verified again), as a native app does. Events
// only: no timer, no poll.

const BUNDLE = "nearbytes-bundle-";
const HOST = "nearbytes-host";
const CORE = "core/nearbytes_web.wasm";
const here = new URL("./", location.href);
const text = new TextDecoder();
const status = (words) => {
  const p = document.getElementById("status");
  if (p) p.textContent = words;
};

const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (bytes) => hex(await crypto.subtle.digest("SHA-256", bytes));
// newer: begin. Whether version a comes after version b in the precedence of semantic versioning (semver.org, section
// 11): numbers first; a pre-release (1.0.0-beta.2) before its release (1.0.0); pre-release identifiers one by one,
// numbers as numbers and before words, a longer list after its own prefix; build metadata (+...) ignored
// (todos/app-bundle-packages-carry-version-1-0). A text that is no version is never newer, nor older than one.
const newer = (a, b) => {
  const parse = (v) => {
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(v));
    return m && { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] === undefined ? [] : m[4].split(".") };
  };
  const x = parse(a);
  const y = parse(b);
  if (!x) return false;
  if (!y) return true;
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i] > y.core[i];
  if (x.pre.length === 0 || y.pre.length === 0) return x.pre.length === 0 && y.pre.length > 0;
  for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i++) {
    const [p, q] = [x.pre[i], y.pre[i]];
    if (p === q) continue;
    const [pn, qn] = [/^\d+$/.test(p), /^\d+$/.test(q)];
    if (pn && qn) return Number(p) > Number(q);
    if (pn !== qn) return qn;
    return p > q;
  }
  return x.pre.length > y.pre.length;
};
// newer: end.
const types = { html: "text/html", js: "text/javascript", mjs: "text/javascript", css: "text/css", json: "application/json", webmanifest: "application/manifest+json", png: "image/png", svg: "image/svg+xml", ico: "image/x-icon", woff2: "font/woff2", woff: "font/woff", wasm: "application/wasm", txt: "text/plain" };
const typeOf = (path) => types[path.split(".").pop()] ?? "application/octet-stream";

/** The core's check of a bundle's manifest (`nb_bundle_check`), built alone (crates/nearbytes-web-check): the first
 * screen waits for its 60 KB, and the whole core comes while the person types. */
async function port() {
  const response = await fetch(new URL("core/check.wasm", here), { cache: "no-cache" });
  if (!response.ok) throw new Error(`the app's check could not be loaded (${response.status})`);
  const module = await WebAssembly.compile(await response.arrayBuffer());
  // This instance only checks a signature: it asks the system for nothing.
  const imports = { wasi_snapshot_preview1: {} };
  for (const i of WebAssembly.Module.imports(module)) imports[i.module][i.name] = () => 52;
  const x = (await WebAssembly.instantiate(module, imports)).exports;
  const check = (signature, manifest) => {
    const given = new Uint8Array(64 + manifest.length);
    given.set(signature);
    given.set(manifest, 64);
    const at = x.nb_alloc(given.length);
    new Uint8Array(x.memory.buffer, at, given.length).set(given);
    const status = x.nb_bundle_check(at, given.length);
    x.nb_free(at, given.length);
    const answer = text.decode(new Uint8Array(x.memory.buffer, x.nb_answer(), x.nb_answer_len()));
    if (status !== 0) throw new Error(answer);
    return JSON.parse(answer);
  };
  return { check };
}

// meeting points: begin
// The meeting points, in order (meeting-point 0.2 §10.1): the first's store is the one used.
// None are named here: the web build writes the defaults (release/meeting-points) into config.json, and a page
// given none leaves the core its own default.
const DEFAULT_SIGNALS = [];
// config.json's "signal": a list of wss:// addresses, or one as a single string (every older site's); else the defaults.
function meetingPoints(given) {
  if (typeof given === "string" && given !== "") return [given];
  const list = Array.isArray(given) ? given.filter((s) => typeof s === "string" && s !== "") : [];
  return list.length > 0 ? list : DEFAULT_SIGNALS;
}
// meeting points: end

async function config() {
  try {
    const r = await fetch(new URL("config.json", here), { cache: "no-cache" });
    return r.ok ? await r.json() : {};
  } catch {
    return {};
  }
}

async function main() {
  // The configuration, the core's check, the service worker and the site's latest bundle are asked at once, not one
  // after the other: each is a round trip (bugs/home-opens-40-s-after-login-phone).
  const porting = port();
  porting.catch(() => undefined);
  const working = (async () => {
    if (!("serviceWorker" in navigator)) throw new Error("this browser cannot keep the app's files");
    await navigator.serviceWorker.register(new URL("sw.js", here));
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) => {
        navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true });
        if (navigator.serviceWorker.controller) resolve();
      });
    }
  })();
  working.catch(() => undefined);
  // The bundle's name is asked at the default place while the configuration comes; asked again only if it says another.
  const ask = async (site) => {
    const r = await fetch(new URL("version.json", site), { cache: "no-store" });
    if (!r.ok) throw new Error(`version.json: ${r.status}`);
    const m = (await r.json()).manifest;
    return typeof m === "string" && /^[0-9a-f]{64}$/.test(m) ? m : null;
  };
  const usual = new URL("../bundle/", here);
  const early = ask(usual);
  early.catch(() => undefined);
  const naming = fetch(new URL("core/core.json", here), { cache: "no-cache" }).then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
  const given = await config();
  // The core's hash, which the web build writes; the page asks for the core by it (app/src/web/handlers.ts).
  const named = (await naming).core;
  const core = /^[0-9a-f]{64}$/.test(named) ? named : await sha256(await (await fetch(new URL(CORE, here), { cache: "no-cache" })).arrayBuffer());
  const signals = meetingPoints(given.signal);
  const signal = signals[0];
  const site = typeof given.bundle === "string" ? new URL(given.bundle, here) : usual;
  const file = (p) => new URL(p, site);
  const latest = () => ask(site);
  const asking = site.href === usual.href ? early : latest();
  asking.catch(() => undefined);
  const host = await caches.open(HOST);
  const pointer = new URL("__current", here).href;

  const bytesOf = async (response) => new Uint8Array(await response.arrayBuffer());
  const fetchBytes = async (url) => {
    const r = await fetch(url, { cache: "no-cache" });
    if (!r.ok) throw new Error(`${url}: ${r.status}`);
    return bytesOf(r);
  };

  /** A bundle kept whole: its manifest, signature and files, verified again; null when none, or refused. */
  const kept = async (hash) => {
    const cache = await caches.open(BUNDLE + hash);
    const done = await cache.match(new URL("__done", here));
    if (!done) return null;
    const manifest = await bytesOf(await cache.match(new URL("__manifest", here)));
    const signature = await bytesOf(await cache.match(new URL("__signature", here)));
    if ((await sha256(manifest)) !== hash) return null;
    const m = (await porting).check(signature, manifest);
    const html = await cache.match(new URL(m.run, here));
    return html ? { hash, version: m.version, html: await html.text() } : null;
  };

  /** The bundle `hash`, fetched, verified and kept (§9), or the one already kept. `soon`: given back once the files the
   * first screen names are kept, the others coming behind (`rest`); else once it is whole. */
  const ensure = async (hash, soon = false) => {
    const had = await kept(hash).catch(() => null);
    if (had) return had;
    const [manifest, signature] = await Promise.all([fetchBytes(file(`${hash}/release.json`)), fetchBytes(file(`${hash}/release.sig`))]);
    if ((await sha256(manifest)) !== hash) throw new Error("the manifest is not the one named");
    // What the manifest names is asked for while the core, which checks the signature, still comes; nothing is kept or
    // run before that check.
    const listed = JSON.parse(text.decode(manifest));
    const before = await inUse();
    const asked = new Map();
    const body = (f) => {
      if (!asked.has(f.path)) {
        const got = (async () => {
          const reused = before?.files.get(f.path);
          let bytes = reused?.sha === f.sha256 ? reused.bytes : null;
          // The same file as the core the page itself asks for: one download for both.
          if (bytes === null && f.path === CORE && core === f.sha256) bytes = await fetchBytes(new URL(`${CORE}?build=${core}`, here)).catch(() => null);
          bytes ??= await fetchBytes(file(`files/${f.sha256}`));
          if (bytes.length !== f.size || (await sha256(bytes)) !== f.sha256) throw new Error(`${f.path} is not the file the signature covers`);
          return bytes;
        })();
        got.catch(() => undefined);
        asked.set(f.path, got);
      }
      return asked.get(f.path);
    };
    const first = (async () => {
      const page = listed.files.find((f) => f.path === listed.run);
      if (!soon || page === undefined) return listed.files;
      const doc = new DOMParser().parseFromString(text.decode(await body(page)), "text/html");
      const named = new Set([...doc.querySelectorAll("script[src], link[href]")].map((e) => (e.getAttribute("src") ?? e.getAttribute("href")).replace(/^\.?\//, "")));
      return listed.files.filter((f) => f === page || named.has(f.path));
    })();
    first.then((files) => files.forEach(body)).catch(() => undefined);
    const m = (await porting).check(signature, manifest);
    await caches.delete(BUNDLE + hash);
    const cache = await caches.open(BUNDLE + hash);
    const keep = async (f) => cache.put(new URL(f.path, here), new Response(await body(f), { headers: { "content-type": typeOf(f.path) } }));
    // The manifest first, checked: by it the service worker fetches and checks a file asked for before it came.
    await cache.put(new URL("__manifest", here), new Response(manifest));
    await cache.put(new URL("__signature", here), new Response(signature));
    await cache.put(new URL("__site", here), new Response(site.href));
    const now = new Set((await first).map((f) => f.path));
    await Promise.all(m.files.filter((f) => now.has(f.path)).map(keep));
    const rest = async () => {
      // The core first, alone on the line: the home opens with it; the rest (the reader of PDFs, the dictionaries) after.
      const left = m.files.filter((f) => !now.has(f.path));
      await Promise.all(left.filter((f) => f.path === CORE).map(keep));
      await Promise.all(left.filter((f) => f.path !== CORE).map(keep));
      await cache.put(new URL("__done", here), new Response(m.version));
    };
    if (!soon) await rest();
    const html = await (await cache.match(new URL(m.run, here))).text();
    return { hash, version: m.version, html, rest: soon ? rest : undefined };
  };

  /** The files of the bundle in use, by path, for the unchanged ones not to be fetched again. */
  const inUse = async () => {
    const p = await host.match(pointer);
    const hash = p ? (await p.text()).trim() : "";
    if (!/^[0-9a-f]{64}$/.test(hash)) return null;
    try {
      const cache = await caches.open(BUNDLE + hash);
      const manifest = await bytesOf(await cache.match(new URL("__manifest", here)));
      const m = JSON.parse(text.decode(manifest));
      const files = new Map();
      const read = await Promise.all(m.files.map(async (f) => bytesOf(await cache.match(new URL(f.path, here)))));
      m.files.forEach((f, i) => files.set(f.path, { sha: f.sha256, bytes: read[i] }));
      return { hash, files };
    } catch {
      return null;
    }
  };

  // The choice, once (§5): the site's bundle when it verifies and is not older than the one kept; else the one kept.
  // With a bundle kept, it runs at once and the site is not waited on: a browser whose requests hang with no answer
  // never opened the app (bugs/web-app-never-opens-while-browser-s); the page itself takes the site's newer bundle
  // when it comes, without a reload (web/update.ts, looked for at start and on the browser's events).
  const current = await inUse();
  let chosen = current ? await kept(current.hash).catch(() => null) : null;
  if (chosen === null) try {
    const hash = await asking;
    if (hash !== null && hash !== chosen?.hash) {
      const fresh = await ensure(hash, true);
      if (chosen === null || newer(fresh.version, chosen.version)) chosen = fresh;
      else console.warn(`Nearbytes: the bundle ${fresh.version} is not newer than the one kept, ${chosen.version}: refused`);
    }
  } catch (e) {
    console.warn(`Nearbytes: the site's bundle was not taken: ${e.message}`);
  }
  if (chosen === null) throw new Error("no application bundle could be verified");
  console.info(`Nearbytes: the app bundle ${chosen.version} (${chosen.hash.slice(0, 12)}), signature verified`);
  await working;
  await host.put(pointer, new Response(chosen.hash));
  // The service worker deletes a bundle only once no open window uses it: this page says which it runs, a bundle it
  // stages and the one it takes over (sw.js; bugs/page-open-across-site-republish-hangs-at: another tab's start
  // deleted the bundle an open page ran, whose next worker then had the site's not-found page).
  const uses = (hash, only) => navigator.serviceWorker.controller?.postMessage({ nearbytes: "uses", bundle: hash, only });
  uses(chosen.hash, true);

  globalThis.nearbytesHost = {
    build: chosen.hash,
    core,
    signal,
    signals,
    latest: async () => latest(),
    stage: async (hash) => {
      uses(hash, false);
      const staged = await ensure(hash);
      return { html: staged.html, base: new URL(`@${hash}/`, here).href };
    },
    adopt: async (hash) => {
      await host.put(pointer, new Response(hash));
      uses(hash, true);
    },
  };
  run(chosen.html);
  // What did not come is fetched when it is asked for (sw.js), and the whole again at the next start.
  chosen.rest?.().catch((e) => console.warn(`Nearbytes: the rest of the bundle did not come: ${e.message}`));
}

/** Puts the bundle's page in this one, its scripts made to run; this page's own head (the policy) stays. */
function run(html) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  for (const a of doc.documentElement.attributes) document.documentElement.setAttribute(a.name, a.value);
  const live = (el) => {
    if (el.tagName !== "SCRIPT") return document.importNode(el, true);
    const s = document.createElement("script");
    for (const a of el.attributes) s.setAttribute(a.name, a.value);
    s.textContent = el.textContent;
    return s;
  };
  document.title = doc.title;
  for (const el of [...doc.head.children]) if (el.tagName !== "TITLE") document.head.append(live(el));
  document.body.replaceChildren();
  for (const a of [...document.body.attributes]) document.body.removeAttribute(a.name);
  for (const a of doc.body.attributes) document.body.setAttribute(a.name, a.value);
  for (const el of [...doc.body.childNodes]) document.body.append(el.nodeType === 1 ? live(el) : document.importNode(el, true));
}

main().catch((e) => {
  console.error(`Nearbytes: ${e.message}`);
  status(`Nearbytes could not open: ${e.message}.`);
});
