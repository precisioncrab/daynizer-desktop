// Fable review 2026-12-16, finding 3: Merge into deleted the source's server
// copies before the target had them, so an item the target's server refused
// (here: too large) was gone from the server. Now a delete left by a move (Merge
// into, or a task moved to another list) waits until the moved copy is stored:
// on the server when its list is linked, here when it is a local list. Desktop
// app and add-on, tasks and events.
// One throwaway Radicale server over https per run. Never touches a real server.
// Run from the repo root: node scripts/test-merge-into.mjs
import { build } from "rolldown";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startRadicale } from "./radicale-test-server.mjs";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
process.removeAllListeners("warning");

const here = import.meta.dirname;
const out = mkdtempSync(join(tmpdir(), "daynizer-merge-into-test-"));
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
const vcard = (uid, name) => ["BEGIN:VCARD", "VERSION:3.0", `UID:${uid}`, `FN:${name}`, `N:${name};;;;`, "END:VCARD", ""].join(CRLF);
const event = (uid, title) => ics("BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20261201T120000Z", "DTSTART:20261220T150000Z", "DTEND:20261220T160000Z", `SUMMARY:${title}`, "END:VEVENT");
async function seedCalendar(srv, user, coll, name, items) {
  const body = `<?xml version="1.0"?><c:mkcalendar xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:set><d:prop><d:displayname>${name}</d:displayname><c:supported-calendar-component-set><c:comp name="VEVENT"/><c:comp name="VTODO"/></c:supported-calendar-component-set></d:prop></d:set></c:mkcalendar>`;
  const m = await req(srv, user, "MKCALENDAR", `${user}/${coll}/`, body, { "Content-Type": "application/xml" });
  if (m.status !== 201) throw new Error(`seed ${coll}: ${m.status}`);
  for (const [file, text] of Object.entries(items)) {
    const r = await req(srv, user, "PUT", `${user}/${coll}/${file}`, text, { "Content-Type": "text/calendar" });
    if (r.status !== 201) throw new Error(`seed ${coll}/${file}: ${r.status} ${r.text}`);
  }
}

async function seedBook(srv, user, coll, items) {
  const body = `<?xml version="1.0"?><d:mkcol xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:set><d:prop><d:resourcetype><d:collection/><card:addressbook/></d:resourcetype><d:displayname>Book</d:displayname></d:prop></d:set></d:mkcol>`;
  const m = await req(srv, user, "MKCOL", `${user}/${coll}/`, body, { "Content-Type": "application/xml" });
  if (m.status !== 201) throw new Error(`seed ${coll}: ${m.status}`);
  for (const [file, text] of Object.entries(items)) {
    const r = await req(srv, user, "PUT", `${user}/${coll}/${file}`, text, { "Content-Type": "text/vcard" });
    if (r.status !== 201) throw new Error(`seed ${coll}/${file}: ${r.status} ${r.text}`);
  }
}
const onServer = async (srv, path) => (await req(srv, "u", "GET", path)).status === 200;



async function run(label, api) {
  console.log(`\n--- ${label} ---`);
  const { caldav, db, rawDb, persist } = api;
  const srv = await startRadicale({ users: { u: "pw" }, tls: true, maxContentLength: 20000 });
  try {
    await seedCalendar(srv, "u", "src", "Source", { "a.ics": todo("a@test", "Small"), "b.ics": todo("b@test", "Grows"), "e.ics": event("e@test", "An event") });
    await seedCalendar(srv, "u", "dst", "Target", {});
    const acc = await db.accountCreate({ label: "Radicale (test)", server_url: srv.url, carddav_url: srv.url, username: "u", password_enc: Buffer.from("pw").toString("base64"), principal_url: null });
    const src = await db.listCreate("Source");
    await caldav.linkListToCalendar(src.id, acc.id, `${srv.url}u/src/`);
    const dst = await db.listCreate("Target");
    await caldav.linkListToCalendar(dst.id, acc.id, `${srv.url}u/dst/`);
    await caldav.syncAccount(acc);
    check((await db.tasksByList(src.id)).length === 2, "two tasks in the source after the first sync");

    // A note too large for the server, then Merge into before any sync.
    const grows = (await db.tasksByList(src.id)).find((t) => t.title === "Grows");
    await db.taskUpdate(grows.id, { notes: "x".repeat(30000) });
    await db.listMergeInto(src.id, dst.id);
    if (persist) await persist();
    // Both orders a sync can take: source first, then target, then source again.
    await caldav.syncAccount(acc, { onlyListId: src.id });
    await caldav.syncAccount(acc, { onlyListId: dst.id });
    await caldav.syncAccount(acc, { onlyListId: src.id });
    check(await onServer(srv, "u/src/b.ics"), "the item the target refused is still on the server in the source");
    check(!(await onServer(srv, "u/src/a.ics")), "the item the target stored is gone from the source");
    check(!(await onServer(srv, "u/src/e.ics")), "the event the target stored is gone from the source");
    check((await db.listRowCount(src.id)) > 0, "the source list is kept while a delete waits (Merge into does not delete it)");
    // What Delete list warns about (independent review 2026-12-24, S4).
    check((await db.listWaitingMoves(src.id)) === 1, "one moved item still waits for this list (Delete list says so)");

    // Once the target has it, the waiting delete goes out.
    const moved = (await db.tasksByList(dst.id)).find((t) => t.title === "Grows");
    await db.taskUpdate(moved.id, { notes: "short now" });
    await caldav.syncAccount(acc, { onlyListId: dst.id });
    await caldav.syncAccount(acc, { onlyListId: src.id });
    check(!(await onServer(srv, "u/src/b.ics")), "after the target stored it, the source copy is deleted");
    check((await db.listRowCount(src.id)) === 0, "and the source list is empty, ready to be removed");
    check((await db.listWaitingMoves(src.id)) === 0, "and nothing waits for it any more");
    const dstTitles = (await db.tasksByList(dst.id)).map((t) => t.title).sort().join();
    check(dstTitles === "Grows,Small", `the target has both tasks (${dstTitles})`);

    // A single task moved to a local list: the delete is not held.
    await seedCalendar(srv, "u", "one", "One", { "m.ics": todo("m@test", "Move me") });
    const one = await db.listCreate("One");
    await caldav.linkListToCalendar(one.id, acc.id, `${srv.url}u/one/`);
    await caldav.syncAccount(acc, { onlyListId: one.id });
    const local = await db.listCreate("Local only");
    await db.taskUpdate((await db.tasksByList(one.id))[0].id, { list_id: local.id });
    await caldav.syncAccount(acc, { onlyListId: one.id });
    check(!(await onServer(srv, "u/one/m.ics")), "a task moved to a local list is removed from its old calendar");
  } finally {
    await srv.stop();
  }
}

try {
  const deskCaldav = join(out, "caldav.mjs");
  const deskCarddav = join(out, "carddav.mjs");
  const deskDb = join(out, "db.mjs");
  for (const [inp, file] of [["caldav", deskCaldav], ["carddav", deskCarddav], ["db", deskDb]]) {
    await build({ input: resolve(here, `../electron/${inp}.ts`), platform: "node", plugins: [electronStub], external: [/^node:/], output: { file, format: "esm", exports: "named" }, logLevel: "silent" });
  }
  const D = await import(pathToFileURL(deskDb).href);
  await run("desktop", { caldav: await import(pathToFileURL(deskCaldav).href), carddav: await import(pathToFileURL(deskCarddav).href), db: D, rawDb: D.getDb() });

  const entry = join(out, "entry.ts");
  const bg = resolve(here, "../thunderbird-addon/background").replace(/\\/g, "/");
  writeFileSync(entry, `export * as caldav from "${bg}/caldav.ts";\nexport * as carddav from "${bg}/carddav.ts";\nexport * as db from "${bg}/db.ts";\nexport * as storage from "${bg}/storage.ts";\n`);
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
  await run("add-on", { caldav: A.caldav, carddav: A.carddav, db: A.db, rawDb: await A.storage.getDb(), persist: A.storage.persist });
} catch (e) {
  failures++;
  console.log("FAIL: test crashed:", e);
} finally {
  try { rmSync(out, { recursive: true, force: true }); } catch { /* temp */ }
}
console.log(failures ? `\n${failures} check(s) FAILED` : "\nall checks passed");
process.exit(failures ? 1 : 0);
