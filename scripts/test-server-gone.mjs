// Tests for a list whose calendar was deleted on the server (from another
// device), in the desktop app (electron/caldav.ts) and the Thunderbird add-on
// (thunderbird-addon/background/caldav.ts): the next sync makes it a local list
// marked server_gone_at, keeps every task (unsynced ones too), reports it in
// wentLocal instead of an error, leaves other lists alone, stops syncing it;
// deleting a calendar that's already gone succeeds; Sync to server again
// clears the mark and uploads the tasks. One throwaway Radicale server over
// https per run. Never touches a real server.
// Run from the repo root: node scripts/test-server-gone.mjs
import { build } from "rolldown";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startRadicale } from "./radicale-test-server.mjs";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
process.removeAllListeners("warning");

const here = import.meta.dirname;
const out = mkdtempSync(join(tmpdir(), "daynizer-server-gone-test-"));
process.env.DAYNIZER_TEST_USERDATA = join(out, "userData");

let failures = 0;
function check(cond, label) {
  console.log(`${cond ? "ok:  " : "FAIL:"} ${label}`);
  if (!cond) failures++;
}

// ---- the add-on background page's world: browser.*, IndexedDB, sql.js wasm ----
const WASM_URL = "moz-extension://test/sql-wasm.wasm";
const wasm = readFileSync(resolve(here, "../node_modules/sql.js/dist/sql-wasm.wasm"));
const realFetch = globalThis.fetch;
globalThis.fetch = (url, init) =>
  String(url) === WASM_URL
    ? Promise.resolve(new Response(wasm, { status: 200, headers: { "Content-Type": "application/wasm" } }))
    : realFetch(url, init);
globalThis.browser = {
  runtime: { getURL: (p) => `moz-extension://test/${p}` },
  permissions: { contains: async () => true, request: async () => true }
};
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
        const tx = {
          objectStore: () => ({
            get: (k) => idbRequest(() => idbData.get(k)),
            put: (v, k) => { idbData.set(k, v); queueMicrotask(() => tx.oncomplete?.()); return {}; }
          })
        };
        return tx;
      }
    };
    return idbRequest(() => db);
  }
};

const electronStub = {
  name: "electron-stub",
  resolveId(id) { return id === "electron" ? "\0electron-stub" : null; },
  load(id) {
    if (id !== "\0electron-stub") return null;
    return `export const app = { getPath: () => process.env.DAYNIZER_TEST_USERDATA, isPackaged: false };
export const safeStorage = { isEncryptionAvailable: () => false };`;
  }
};

const CRLF = "\r\n";
const ics = (...l) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", ...l, "END:VCALENDAR", ""].join(CRLF);
const todo = (uid, title) => ics("BEGIN:VTODO", `UID:${uid}`, "DTSTAMP:20261201T120000Z", `SUMMARY:${title}`, "END:VTODO");

async function req(srv, user, method, path, body, headers = {}) {
  const r = await fetch(new URL(path, srv.url), {
    method, body,
    headers: { Authorization: "Basic " + Buffer.from(`${user}:pw`).toString("base64"), ...(body != null ? { "Content-Length": String(Buffer.byteLength(body)) } : {}), ...headers }
  });
  return { status: r.status, text: await r.text() };
}
async function seedCalendar(srv, user, coll, name, items) {
  const body = `<?xml version="1.0"?><c:mkcalendar xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:set><d:prop><d:displayname>${name}</d:displayname><c:supported-calendar-component-set><c:comp name="VEVENT"/><c:comp name="VTODO"/></c:supported-calendar-component-set></d:prop></d:set></c:mkcalendar>`;
  const m = await req(srv, user, "MKCALENDAR", `${user}/${coll}/`, body, { "Content-Type": "application/xml" });
  if (m.status !== 201) throw new Error(`seed ${coll}: ${m.status}`);
  for (const [file, text] of Object.entries(items)) {
    const r = await req(srv, user, "PUT", `${user}/${coll}/${file}`, text, { "Content-Type": "text/calendar" });
    if (r.status !== 201) throw new Error(`seed ${coll}/${file}: ${r.status} ${r.text}`);
  }
}

/** The same story for one copy of the code. `api` is { caldav, db }; db calls
 *  may be sync (desktop) or async (add-on), so every call is awaited. */
async function run(label, api) {
  console.log(`\n--- ${label} ---`);
  const { caldav, db } = api;
  const srv = await startRadicale({ users: { u: "pw" }, tls: true });
  try {
    await seedCalendar(srv, "u", "keep", "Keep", { "k.ics": todo("k@test", "Kept task") });
    await seedCalendar(srv, "u", "gone", "Gone", { "g.ics": todo("g@test", "Synced task") });

    const acc = await db.accountCreate({ label: "Radicale (test)", server_url: srv.url, username: "u", password_enc: Buffer.from("pw").toString("base64"), principal_url: null });
    const keep = await db.listCreate("Keep");
    const gone = await db.listCreate("Gone");
    await caldav.linkListToCalendar(keep.id, acc.id, `${srv.url}u/keep/`);
    await caldav.linkListToCalendar(gone.id, acc.id, `${srv.url}u/gone/`);

    const r1 = await caldav.syncAccount(acc);
    check(r1.every((r) => r.errors.length === 0) && r1.reduce((n, r) => n + r.pulled, 0) === 2, `first sync pulls both tasks, no errors (${JSON.stringify(r1)})`);

    // Local work on the soon-deleted list that never reaches the server.
    const synced = (await db.tasksByList(gone.id))[0];
    await db.taskUpdate(synced.id, { title: "Synced task, edited here" });
    await db.taskCreate({ list_id: gone.id, title: "New here, never synced" });

    // Another device deletes the calendar.
    const del = await req(srv, "u", "DELETE", "u/gone/");
    check(del.status === 200 || del.status === 204, `calendar deleted on the server (${del.status})`);

    const r2 = await caldav.syncAccount(acc);
    const g2 = r2.find((r) => r.listId === gone.id);
    const k2 = r2.find((r) => r.listId === keep.id);
    check(g2 && g2.wentLocal === "Gone" && g2.errors.length === 0, `sync reports the list went local, not an error (${JSON.stringify(g2)})`);
    check(k2 && k2.errors.length === 0, "the other list syncs normally");
    const lists = await db.listsAll();
    const goneNow = lists.find((l) => l.id === gone.id);
    const keepNow = lists.find((l) => l.id === keep.id);
    check(goneNow.caldav_account_id === null && goneNow.caldav_calendar_url === null && !!goneNow.server_gone_at, "the list is local now and marked server_gone_at");
    check(keepNow.caldav_calendar_url === `${srv.url}u/keep/` && !keepNow.server_gone_at, "the other list is still linked and not marked");
    const kept = (await db.tasksByList(gone.id)).map((t) => t.title).sort();
    check(JSON.stringify(kept) === JSON.stringify(["New here, never synced", "Synced task, edited here"]), `every task kept, unsynced ones too (${JSON.stringify(kept)})`);

    const r3 = await caldav.syncAccount(acc);
    check(r3.length === 1 && r3[0].listId === keep.id, "the next sync leaves the local list alone");

    // Delete on a calendar that's already gone: what the user wanted, no error.
    let delErr = null;
    try { await caldav.deleteServerCalendar(acc, `${srv.url}u/gone/`); } catch (e) { delErr = e.message; }
    check(delErr === null, `deleting an already-deleted calendar succeeds (${delErr})`);

    // Keep as local list: the renderer's lists.update with server_gone_at null.
    await db.listUpdate(gone.id, { server_gone_at: null });
    check(!(await db.listsAll()).find((l) => l.id === gone.id).server_gone_at, "Keep as local list clears the mark");
    await db.listUpdate(gone.id, { server_gone_at: "2026-12-14T00:00:00.000Z" });

    // Sync to server again: new calendar, mark cleared, every task uploads.
    await caldav.createServerCalendar(acc, "Gone", gone.id);
    const relinked = (await db.listsAll()).find((l) => l.id === gone.id);
    check(!!relinked.caldav_calendar_url && relinked.caldav_account_id === acc.id && !relinked.server_gone_at, "Sync to server links a new calendar and clears the mark");
    const r4 = await caldav.syncAccount(acc);
    const g4 = r4.find((r) => r.listId === gone.id);
    check(g4 && g4.errors.length === 0 && g4.pushed === 2, `both tasks upload to the new calendar (${JSON.stringify(g4)})`);
    check((await db.tasksByList(gone.id)).length === 2, "still two tasks in the list, none pruned");
  } finally {
    await srv.stop();
  }
}

try {
  // Desktop: caldav.ts bundles its own copy of db.ts; both open the same temp file.
  const deskCaldav = join(out, "caldav.mjs");
  const deskDb = join(out, "db.mjs");
  await build({ input: resolve(here, "../electron/caldav.ts"), platform: "node", plugins: [electronStub], external: [/^node:/], output: { file: deskCaldav, format: "esm", exports: "named" }, logLevel: "silent" });
  await build({ input: resolve(here, "../electron/db.ts"), platform: "node", plugins: [electronStub], external: [/^node:/], output: { file: deskDb, format: "esm" }, logLevel: "silent" });
  await run("desktop", { caldav: await import(pathToFileURL(deskCaldav).href), db: await import(pathToFileURL(deskDb).href) });

  // Add-on: caldav and db in ONE bundle, so they share the in-memory database.
  const entry = join(out, "entry.ts");
  const bg = resolve(here, "../thunderbird-addon/background").replace(/\\/g, "/");
  writeFileSync(entry, `export * as caldav from "${bg}/caldav.ts";\nexport * as db from "${bg}/db.ts";\n`);
  const addonFile = join(out, "addon.mjs");
  await build({
    input: entry,
    platform: "node",
    transform: { define: { __ADDON_EXPERIMENT__: "false", __ADDON__: "true" } },
    external: ["sql.js"],
    output: { file: addonFile, format: "esm", exports: "named", paths: { "sql.js": pathToFileURL(resolve(here, "../node_modules/sql.js/dist/sql-wasm.js")).href } },
    logLevel: "silent"
  });
  const A = await import(pathToFileURL(addonFile).href);
  await run("add-on", { caldav: A.caldav, db: A.db });
} catch (e) {
  failures++;
  console.log("FAIL: test crashed:", e);
} finally {
  try { rmSync(out, { recursive: true, force: true }); } catch { /* temp */ }
}
console.log(failures ? `\n${failures} check(s) FAILED` : "\nall checks passed");
process.exit(failures ? 1 : 0);
