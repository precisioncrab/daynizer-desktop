// Independent review 2026-12-24 of round 2, M1: a task moved to another list
// and back before the old list synced was stuck for good. The move left a
// waiting delete (a tombstone with moved_to) in the old list; the task, back
// there with no UID, was created again under the same file name, which the
// server refused (HTTP 412) while the old copy was there, and the delete waited
// for that copy forever. Now moving back cancels the waiting delete and gives
// the row its old server copy again. Desktop app and add-on, a task, a task
// moved back after the other list synced, and a parent with its subtask.
// One throwaway Radicale server over https per run. Never touches a real server.
// Run from the repo root: node scripts/test-move-back.mjs
import { build } from "rolldown";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startRadicale } from "./radicale-test-server.mjs";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
process.removeAllListeners("warning");

const here = import.meta.dirname;
const out = mkdtempSync(join(tmpdir(), "daynizer-move-back-test-"));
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
  const srv = await startRadicale({ users: { u: "pw" }, tls: true });
  try {
    await seedCalendar(srv, "u", "aa", "A", {});
    await seedCalendar(srv, "u", "bb", "B", {});
    const acc = await db.accountCreate({ label: "Radicale (test)", server_url: srv.url, carddav_url: srv.url, username: "u", password_enc: Buffer.from("pw").toString("base64"), principal_url: null });
    const A = await db.listCreate("A");
    await caldav.linkListToCalendar(A.id, acc.id, `${srv.url}u/aa/`);
    const B = await db.listCreate("B");
    await caldav.linkListToCalendar(B.id, acc.id, `${srv.url}u/bb/`);
    const syncAll = async () => (await caldav.syncAccount(acc)).flatMap((x) => x.errors);
    const tombs = () => rawDb.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE deleted = 1 AND caldav_uid IS NOT NULL`).get().n;
    const serverText = async (href) => (await req(srv, "u", "GET", new URL(href).pathname)).text;
    const files = async (coll) => ((await req(srv, "u", "PROPFIND", `u/${coll}/`, null, { Depth: "1" })).text.match(/\.ics</g) || []).length;

    // 1. A task made here, synced into A, moved to B and straight back (a
    //    slip, an undo) and edited, before any sync.
    const t = await db.taskCreate({ list_id: A.id, title: "Made here" });
    await syncAll();
    const t1 = await db.taskGet(t.id);
    await db.taskUpdate(t.id, { list_id: B.id });
    await db.taskUpdate(t.id, { list_id: A.id, notes: "edited after moving back" });
    if (persist) await persist();
    let errors = [];
    for (let i = 0; i < 2; i++) errors.push(...(await syncAll()));
    const t2 = await db.taskGet(t.id);
    check(errors.length === 0, `moved back: the syncs have no errors (${errors.join("; ") || "none"})`);
    check(t2.list_id === A.id && t2.caldav_uid === t1.caldav_uid && t2.dirty === 0, `moved back: the task is stored again under its old UID (dirty ${t2.dirty})`);
    check((await serverText(t1.caldav_href)).includes("edited after moving back"), "moved back: the edit reached the server");
    check(tombs() === 0 && (await files("aa")) === 1 && (await files("bb")) === 0, "moved back: nothing waits, one copy on the server");

    // 2. Moved to B, B synced (the copy is stored in B), then back to A before
    //    A synced: the delete waiting in A is cancelled and B's copy goes.
    await db.taskUpdate(t.id, { list_id: B.id });
    await caldav.syncAccount(acc, { onlyListId: B.id });
    const inB = await db.taskGet(t.id);
    check(!!inB.caldav_uid && (await files("bb")) === 1, "moved to B and B synced: stored in B");
    await db.taskUpdate(t.id, { list_id: A.id, title: "Back in A" });
    if (persist) await persist();
    errors = [];
    for (let i = 0; i < 2; i++) errors.push(...(await syncAll()));
    const t3 = await db.taskGet(t.id);
    check(errors.length === 0 && t3.caldav_uid === t1.caldav_uid && t3.dirty === 0, `back after B synced: stored in A under its old UID (${errors.join("; ") || "no errors"})`);
    check((await serverText(t1.caldav_href)).includes("Back in A") && (await files("aa")) === 1 && (await files("bb")) === 0 && tombs() === 0, "back after B synced: one copy, in A, with the edit");

    // 3. A parent and its subtask, moved together and back.
    const p = await db.taskCreate({ list_id: A.id, title: "Parent" });
    const c = await db.taskCreate({ list_id: A.id, title: "Child", parent_id: p.id });
    await syncAll();
    const c1 = await db.taskGet(c.id);
    await db.taskUpdate(p.id, { list_id: B.id });
    await db.taskUpdate(p.id, { list_id: A.id });
    await db.taskUpdate(c.id, { notes: "child edited" });
    if (persist) await persist();
    errors = [];
    for (let i = 0; i < 2; i++) errors.push(...(await syncAll()));
    const c2 = await db.taskGet(c.id);
    check(errors.length === 0 && c2.caldav_uid === c1.caldav_uid && c2.dirty === 0, `parent and subtask moved back: both stored again (${errors.join("; ") || "no errors"})`);
    check((await serverText(c1.caldav_href)).includes("child edited") && tombs() === 0 && (await files("aa")) === 3, "parent and subtask moved back: the edit reached the server, nothing waits");

    // 4. Merge into B and back by moving the task (Merge into's tombstones too).
    const m = await db.taskCreate({ list_id: B.id, title: "In B" });
    await syncAll();
    const m1 = await db.taskGet(m.id);
    await db.listMergeInto(B.id, A.id);
    await db.taskUpdate(m.id, { list_id: B.id, notes: "back from the merge" });
    if (persist) await persist();
    errors = [];
    for (let i = 0; i < 2; i++) errors.push(...(await syncAll()));
    const m2 = await db.taskGet(m.id);
    check(errors.length === 0 && m2.caldav_uid === m1.caldav_uid && m2.dirty === 0 && (await serverText(m1.caldav_href)).includes("back from the merge"), `merged away and moved back: stored again in B (${errors.join("; ") || "no errors"})`);

    // 5. The safety net: a path that moves a row back without taking the
    //    waiting delete (raw SQL here) still gets unstuck: the delete goes, and
    //    the row is created again after it, as before the wait existed.
    const n = await db.taskCreate({ list_id: A.id, title: "Net" });
    await syncAll();
    await db.taskUpdate(n.id, { list_id: B.id });
    rawDb.prepare(`UPDATE tasks SET list_id = ?, dirty = 1 WHERE id = ?`).run(A.id, n.id);
    if (persist) await persist();
    for (let i = 0; i < 3; i++) await syncAll();
    const n2 = await db.taskGet(n.id);
    check(!!n2.caldav_uid && n2.dirty === 0 && tombs() === 0, "moved back another way: stored again after a sync or two, nothing waits");

    // 6. Two waiting deletes for one task in one list, with different server
    //    copies (a move during an upload and a move back, in an unusual order;
    //    made here by hand from a second synced task). Moving back takes the
    //    newest one's server copy and leaves the other to delete its own, so no
    //    second copy comes back from the server (round 4 item 3).
    const o = await db.taskCreate({ list_id: A.id, title: "Other copy" });
    const x = await db.taskCreate({ list_id: A.id, title: "Two waits" });
    await syncAll();
    const o1 = await db.taskGet(o.id);
    const x1 = await db.taskGet(x.id);
    rawDb.prepare(`UPDATE tasks SET deleted = 1, moved_to = ?, created_at = ? WHERE id = ?`).run(x.id, "2000-01-01T00:00:00.000Z", o.id);
    await db.taskUpdate(x.id, { list_id: B.id });
    await db.taskUpdate(x.id, { list_id: A.id, notes: "back, two waits" });
    if (persist) await persist();
    errors = [];
    for (let i = 0; i < 2; i++) errors.push(...(await syncAll()));
    const x2 = await db.taskGet(x.id);
    const others = rawDb.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE title = 'Other copy' AND deleted = 0`).get().n;
    check(errors.length === 0 && x2.caldav_uid === x1.caldav_uid && x2.dirty === 0, `two waiting deletes: the task takes the newest one's server copy (${errors.join("; ") || "no errors"})`);
    check(!(await onServer(srv, new URL(o1.caldav_href).pathname)) && others === 0 && tombs() === 0, `two waiting deletes: the other server copy is deleted, not brought back (${others} brought back)`);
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
