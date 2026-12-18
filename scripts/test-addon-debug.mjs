// Checks the add-on's testing aid: daynizerDebug exists in the Daynizer tab's
// console (the console's default context) and in the background page, and
// pretendFree() makes a licensed copy act as the free tier until
// pretendFree(false), without touching the stored license. Loads the real
// tab/api-shim.ts and background/index.ts with a stand-in for Thunderbird.
// Run from the repo root: node scripts/test-addon-debug.mjs
import { build } from "rolldown";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

process.removeAllListeners("warning");
const here = import.meta.dirname;
const out = mkdtempSync(join(tmpdir(), "daynizer-debug-test-"));
let failures = 0;
const check = (cond, label) => { console.log(`${cond ? "ok:  " : "FAIL:"} ${label}`); if (!cond) failures++; };

// ---- Thunderbird stand-in ----
const WASM_URL = "moz-extension://test/sql-wasm.wasm";
const wasm = readFileSync(resolve(here, "../node_modules/sql.js/dist/sql-wasm.wasm"));
const realFetch = globalThis.fetch;
globalThis.fetch = (url, init) =>
  String(url) === WASM_URL ? Promise.resolve(new Response(wasm, { status: 200, headers: { "Content-Type": "application/wasm" } })) : realFetch(url, init);
const idbData = new Map();
function idbRequest(fn) {
  const req = {};
  queueMicrotask(() => { try { req.result = fn(); req.onsuccess?.(); } catch (e) { req.error = e; req.onerror?.(); } });
  return req;
}
globalThis.indexedDB = {
  open() {
    const db = {
      objectStoreNames: { contains: () => true },
      createObjectStore() {},
      transaction() {
        const tx = { objectStore: () => ({ get: (k) => idbRequest(() => idbData.get(k)), put: (v, k) => { idbData.set(k, v); queueMicrotask(() => tx.oncomplete?.()); return {}; } }) };
        return tx;
      }
    };
    return idbRequest(() => db);
  }
};
// Any browser.* API the background touches at start: a callable that resolves
// to undefined, with listeners collected. runtime.onMessage is real enough to
// carry the tab's messages to the background.
const messageListeners = [];
function stub(path) {
  const fn = (...a) => Promise.resolve(undefined);
  return new Proxy(fn, {
    get(_t, prop) {
      if (prop === "then") return undefined;
      if (prop === "addListener") return (cb) => { if (path === "runtime.onMessage") messageListeners.push(cb); };
      if (prop === "hasListener") return () => false;
      return stub(`${path}.${String(prop)}`);
    }
  });
}
const runtime = new Proxy({
  getURL: (p) => `moz-extension://test/${p}`,
  id: "daynizer@precisioncrab.com",
  getManifest: () => ({ version: "0.9.5" }),
  sendMessage: async (msg) => {
    for (const l of messageListeners) {
      const r = l(msg, {});
      if (r !== undefined) return await r;
    }
    throw new Error("Could not establish connection. Receiving end does not exist.");
  }
}, { get: (t, p) => (p in t ? t[p] : stub(`runtime.${String(p)}`)) });
globalThis.browser = new Proxy({ runtime }, { get: (t, p) => (p in t ? t[p] : stub(String(p))) });
globalThis.messenger = globalThis.browser;
globalThis.window = globalThis;
let reloads = 0;
globalThis.location = { reload: () => { reloads++; } };

try {
  const bg = resolve(here, "../thunderbird-addon").replace(/\\/g, "/");
  const entry = join(out, "entry.ts");
  writeFileSync(entry, `import "${bg}/background/index.ts";\nimport "${bg}/tab/api-shim.ts";\nexport * as db from "${bg}/background/db.ts";\n`);
  const file = join(out, "bundle.mjs");
  await build({
    input: entry,
    platform: "node",
    transform: { define: { __ADDON_EXPERIMENT__: "false", __ADDON__: "true" } },
    external: ["sql.js"],
    output: { file, format: "esm", paths: { "sql.js": pathToFileURL(resolve(here, "../node_modules/sql.js/dist/sql-wasm.js")).href } },
    logLevel: "silent"
  });
  const A = await import(pathToFileURL(file).href);
  check(typeof globalThis.daynizerDebug?.pretendFree === "function", "daynizerDebug.pretendFree is defined in the tab's context");

  // A licensed copy, as Arlis's is (written straight to the settings table: the channel refuses entitlement.*).
  await A.db.settingSet("entitlement.license", JSON.stringify({ key: "TEST-KEY", activatedAt: new Date().toISOString() }));
  const api = globalThis.api;
  check((await api.entitlement.get()).tier === "pro", "licensed: Pro");

  const e1 = await globalThis.daynizerDebug.pretendFree();
  await new Promise((r) => setTimeout(r, 400));
  check(e1.tier === "free" && (await api.entitlement.get()).tier === "free", `pretendFree(): the free tier (${e1.tier})`);
  check(reloads === 1, "the tab reloads to show it");
  check(JSON.parse((await A.db.settingsAll())["entitlement.license"]).key === "TEST-KEY", "the stored license is untouched");

  const e2 = await globalThis.daynizerDebug.pretendFree(false);
  check(e2.tier === "pro" && (await api.entitlement.get()).tier === "pro", `pretendFree(false): Pro again (${e2.tier})`);
} catch (e) {
  failures++;
  console.log("FAIL: crashed:", e?.stack || e);
} finally {
  try { rmSync(out, { recursive: true, force: true }); } catch { /* temp */ }
}
console.log(failures ? `\n${failures} check(s) FAILED` : "\nall checks passed");
process.exit(failures ? 1 : 0);
