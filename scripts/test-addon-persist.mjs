// Code review 2026-12-24, finding 2: during a sync the add-on saves its
// database to disk at most every 10 seconds (storage.ts batchWrites), and that
// throttle used to hold back every save, also the user's own edits made in the
// tab meanwhile. Closing Thunderbird a few seconds after such an edit lost it.
// Now a message from the tab that changes something is saved before its answer
// goes back, sync or not; a message that only reads does not save. Loads the
// real background/index.ts and storage.ts with a stand-in for Thunderbird.
// Run from the repo root: node scripts/test-addon-persist.mjs
import { build } from "rolldown";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

process.removeAllListeners("warning");
const here = import.meta.dirname;
const out = mkdtempSync(join(tmpdir(), "daynizer-persist-test-"));
let failures = 0;
const check = (cond, label) => { console.log(`${cond ? "ok:  " : "FAIL:"} ${label}`); if (!cond) failures++; };

// ---- Thunderbird stand-in ----
const WASM_URL = "moz-extension://test/sql-wasm.wasm";
const wasm = readFileSync(resolve(here, "../node_modules/sql.js/dist/sql-wasm.wasm"));
const realFetch = globalThis.fetch;
globalThis.fetch = (url, init) =>
  String(url) === WASM_URL ? Promise.resolve(new Response(wasm, { status: 200, headers: { "Content-Type": "application/wasm" } })) : realFetch(url, init);
const idbData = new Map();
let saves = 0;
let failPuts = false;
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
        const tx = { objectStore: () => ({ get: (k) => idbRequest(() => idbData.get(k)), put: (v, k) => {
          if (failPuts) { tx.error = new Error("QuotaExceededError (test: disk full)"); queueMicrotask(() => tx.onerror?.()); return {}; }
          idbData.set(k, v); saves++; queueMicrotask(() => tx.oncomplete?.()); return {};
        } }) };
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
  writeFileSync(entry, `import "${bg}/background/index.ts";\nexport * as db from "${bg}/background/db.ts";\nexport * as storage from "${bg}/background/storage.ts";\n`);
  const file = join(out, "bundle.mjs");
  const sqlJsUrl = pathToFileURL(resolve(here, "../node_modules/sql.js/dist/sql-wasm.js")).href;
  await build({
    input: entry,
    platform: "node",
    transform: { define: { __ADDON_EXPERIMENT__: "false", __ADDON__: "true" } },
    external: ["sql.js"],
    output: { file, format: "esm", paths: { "sql.js": sqlJsUrl } },
    logLevel: "silent"
  });
  const A = await import(pathToFileURL(file).href);
  const initSqlJs = (await import(sqlJsUrl)).default;
  const SQL = await initSqlJs({ wasmBinary: wasm });
  /** Task titles in the copy saved to disk (IndexedDB), not the one in memory. */
  const savedTitles = () => {
    const blob = idbData.get("db-blob");
    if (!blob) return [];
    const d = new SQL.Database(blob);
    try {
      const r = d.exec("SELECT title FROM tasks WHERE deleted = 0 ORDER BY title");
      return r.length ? r[0].values.map((v) => v[0]) : [];
    } finally { d.close(); }
  };
  const send = (channel, ...args) => runtime.sendMessage({ channel, args });

  const list = await send("lists:create", "Inbox");
  await send("tasks:create", { list_id: list.id, title: "Before the sync" });
  check(savedTitles().includes("Before the sync"), "outside a sync a new task is saved at once");

  // A sync is running (runExclusive wraps every sync in batchWrites) and is
  // waiting on the server; the sync itself has just saved.
  let endSync;
  const sync = A.storage.batchWrites(async () => {
    await A.storage.persist(undefined, { now: true });
    await A.db.listUpdate(list.id, { name: "Inbox" });
    await new Promise((r) => { endSync = r; });
  });
  await new Promise((r) => setTimeout(r, 50));

  const savesBeforeRead = saves;
  await send("tasks:all");
  await send("lists:all");
  check(saves === savesBeforeRead, "reading during a sync does not save the database");

  await send("tasks:create", { list_id: list.id, title: "Added during the sync" });
  check(savedTitles().includes("Added during the sync"), "a task added during a sync is on disk when the tab gets its answer");
  const t = (await send("tasks:all")).find((x) => x.title === "Before the sync");
  await send("tasks:update", t.id, { title: "Edited during the sync" });
  check(savedTitles().includes("Edited during the sync"), "an edit made during a sync is on disk when the tab gets its answer");

  // Thunderbird closes now: only what is on disk comes back on the next start.
  check(JSON.stringify(savedTitles()) === JSON.stringify(["Added during the sync", "Edited during the sync"]), `closing Thunderbird before the sync ends loses nothing (${JSON.stringify(savedTitles())})`);
  // Fix review B: a save that fails after a change during a sync is reported
  // to the tab, as it is outside a sync, and the change is saved at the next try.
  failPuts = true;
  let failed = "";
  try {
    await send("tasks:create", { list_id: list.id, title: "Disk was full" });
  } catch (e) {
    failed = String(e?.message || e);
  }
  failPuts = false;
  check(/QuotaExceeded/.test(failed), `a failed save during a sync is reported to the tab (${failed || "it said saved"})`);
  await send("tasks:create", { list_id: list.id, title: "After the disk had room" });
  check(savedTitles().includes("Disk was full") && savedTitles().includes("After the disk had room"), `the next change saves both (${JSON.stringify(savedTitles())})`);
  endSync();
  await sync;
} catch (e) {
  failures++;
  console.log("FAIL: crashed:", e?.stack || e);
} finally {
  try { rmSync(out, { recursive: true, force: true }); } catch { /* temp */ }
}
console.log(failures ? `\n${failures} check(s) FAILED` : "\nall checks passed");
process.exit(failures ? 1 : 0);
