// Review of round 5, m6: when a move's old copy has a new etag by the time
// its delete goes out, the sync keeps both copies only when the old copy
// holds a change made elsewhere; reminders were not compared, so a reminder
// added or changed on a phone (common in Tasks.org) was deleted with the old
// copy. Now reminder offsets count too: a reminder the server's copy has that
// the moved copy (and the item at the move) doesn't is a change made there.
// A copy only written again, reminders and all, is still deleted.
// Desktop app and add-on. One throwaway Radicale server over https per run.
// Never touches a real server. Run from the repo root:
//   node scripts/test-moved-reminder.mjs
import { build } from "rolldown";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startRadicale } from "./radicale-test-server.mjs";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
process.removeAllListeners("warning");

const here = import.meta.dirname;
const out = mkdtempSync(join(tmpdir(), "daynizer-moved-reminder-test-"));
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
const event = (uid, title) => ics("BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20261201T120000Z", "DTSTART:20261220T150000Z", "DTEND:20261220T160000Z", `SUMMARY:${title}`, "END:VEVENT");
const vcard = (uid, name) => ["BEGIN:VCARD", "VERSION:3.0", `UID:${uid}`, `FN:${name}`, `N:${name};;;;`, "END:VCARD", ""].join(CRLF);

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
async function seedBook(srv, user, coll, items) {
  const body = `<?xml version="1.0"?><d:mkcol xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:set><d:prop><d:resourcetype><d:collection/><card:addressbook/></d:resourcetype><d:displayname>Book</d:displayname></d:prop></d:set></d:mkcol>`;
  const m = await req(srv, user, "MKCOL", `${user}/${coll}/`, body, { "Content-Type": "application/xml" });
  if (m.status !== 201) throw new Error(`seed ${coll}: ${m.status}`);
  for (const [file, text] of Object.entries(items)) {
    const r = await req(srv, user, "PUT", `${user}/${coll}/${file}`, text, { "Content-Type": "text/vcard" });
    if (r.status !== 201) throw new Error(`seed ${coll}/${file}: ${r.status} ${r.text}`);
  }
}

// What a phone does to the old copy: one line replaced.
async function phoneEdit(srv, href, from, to) {
  const path = new URL(href).pathname;
  const text = (await req(srv, "u", "GET", path)).text;
  const edited = text.replace(from, to);
  if (edited === text) throw new Error(`phone edit: "${from}" not found in ${path}`);
  const r = await req(srv, "u", "PUT", path, edited, { "Content-Type": "text/calendar" });
  if (r.status !== 201 && r.status !== 204) throw new Error(`phone edit ${path}: ${r.status} ${r.text}`);
}
const alarm = (min) => ["BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:Reminder", `TRIGGER:-PT${min}M`, "END:VALARM"].join(CRLF);
const onServer = async (srv, href) => (await req(srv, "u", "GET", new URL(href).pathname)).status === 200;
const BIG = "x".repeat(30000);

async function run(label, api) {
  console.log(`\n--- ${label} ---`);
  const { caldav, db, rawDb, persist } = api;
  const srv = await startRadicale({ users: { u: "pw" }, tls: true, maxContentLength: 20000 });
  try {
    await seedCalendar(srv, "u", "aa", "A", { "chk.ics": event("chk@test", "Checkup"), "same.ics": event("same@test", "Same event") });
    await seedCalendar(srv, "u", "bb", "B", {});
    const acc = await db.accountCreate({ label: "Radicale (test)", server_url: srv.url, carddav_url: srv.url, username: "u", password_enc: Buffer.from("pw").toString("base64"), principal_url: null });
    const A = await db.listCreate("A");
    await caldav.linkListToCalendar(A.id, acc.id, `${srv.url}u/aa/`);
    const B = await db.listCreate("B");
    await caldav.linkListToCalendar(B.id, acc.id, `${srv.url}u/bb/`);
    const sync = async () => (await caldav.syncAccount(acc)).flatMap((x) => x.errors);
    const call = await db.taskCreate({ list_id: A.id, title: "Call the bank" });
    const keep = await db.taskCreate({ list_id: A.id, title: "Water plants" });
    // A reminder set here, sent with the task.
    await db.reminderCreateForOwner("task", keep.id, 30);
    if (persist) await persist();
    await sync();
    const chk = rawDb.prepare(`SELECT * FROM events WHERE caldav_uid = 'chk@test'`).get();
    const same = rawDb.prepare(`SELECT * FROM events WHERE caldav_uid = 'same@test'`).get();
    const old = { call: (await db.taskGet(call.id)).caldav_href, keep: (await db.taskGet(keep.id)).caldav_href, chk: chk.caldav_href, same: same.caldav_href };
    check(Object.values(old).every(Boolean), "the items are on the server");

    // Each moves to B with a note too large for the server: refused, the old
    // copies wait.
    await db.taskUpdate(call.id, { notes: BIG, list_id: B.id });
    await db.taskUpdate(keep.id, { notes: BIG, list_id: B.id });
    await db.eventUpdate(chk.id, { notes: BIG, list_id: B.id });
    await db.eventUpdate(same.id, { notes: BIG, list_id: B.id });
    if (persist) await persist();
    await sync();

    // On the phone: a reminder added to the old task and the old event (and
    // nothing else changed); the other two written again, their reminders as
    // they were.
    await phoneEdit(srv, old.call, "END:VTODO", `${alarm(60)}${CRLF}END:VTODO`);
    await phoneEdit(srv, old.chk, "END:VEVENT", `${alarm(60)}${CRLF}END:VEVENT`);
    await phoneEdit(srv, old.keep, "END:VTODO", `X-TEST:written again${CRLF}END:VTODO`);
    await phoneEdit(srv, old.same, "END:VEVENT", `X-TEST:written again${CRLF}END:VEVENT`);

    // The notes go back to what they were, so the moved copies are stored and
    // match the old copies in every other field.
    for (const t of [call, keep]) await db.taskUpdate(t.id, { notes: "" });
    for (const e of [chk, same]) await db.eventUpdate(e.id, { notes: "" });
    if (persist) await persist();
    const said = [];
    for (let i = 0; i < 3; i++) said.push(...(await sync()));

    const live = (table, title) => rawDb.prepare(`SELECT * FROM ${table} WHERE list_id = ? AND deleted = 0 AND title = ?`).all(A.id, title);
    const offsets = (type, id) => rawDb.prepare(`SELECT offset_minutes AS m FROM reminders WHERE owner_type = ? AND owner_id = ? ORDER BY m`).all(type, id).map((r) => Number(r.m));
    const keptCall = live("tasks", "Call the bank");
    const keptChk = live("events", "Checkup");
    check(keptCall.length === 1 && (await onServer(srv, old.call)) && offsets("task", keptCall[0].id).includes(60), `a task whose reminder was added on the phone: its old copy is kept, with that reminder (${keptCall.length} kept)`);
    check(keptChk.length === 1 && (await onServer(srv, old.chk)) && offsets("event", keptChk[0].id).includes(60), `an event whose reminder was added on the phone: its old copy is kept, with that reminder (${keptChk.length} kept)`);
    check(said.some((e) => e.startsWith(`"Call the bank" was changed on another device`)) && said.some((e) => e.startsWith(`"Checkup" was changed on another device`)), `and the sync says so (${said.join(" | ") || "nothing said"})`);
    check(live("tasks", "Water plants").length === 0 && !(await onServer(srv, old.keep)), "a task written again with its reminder as it was: its old copy is deleted, no spare copy");
    check(live("events", "Same event").length === 0 && !(await onServer(srv, old.same)), "an event written again: its old copy is deleted, no spare copy");
    check(!said.some((e) => e.includes("Water plants") || e.includes("Same event")), "and nothing is said about them");
    const moved = [await db.taskGet(call.id), await db.taskGet(keep.id), await db.eventGet(chk.id), await db.eventGet(same.id)];
    check(moved.every((r) => r.list_id === B.id && !!r.caldav_uid && r.dirty === 0), "the moved copies are stored in B");
    const waiting = ["tasks", "events"].reduce((n, t) => n + rawDb.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE deleted = 1 AND caldav_uid IS NOT NULL`).get().n, 0);
    check(waiting === 0, `nothing waits (${waiting})`);
  } finally {
    await srv.stop();
  }
}

try {
  // One bundle, so the test's database handle is the one the sync uses.
  const el = resolve(here, "../electron").replace(/\\/g, "/");
  const deskEntry = join(out, "desk-entry.ts");
  writeFileSync(deskEntry, `export * as caldav from "${el}/caldav.ts";\nexport * as db from "${el}/db.ts";\n`);
  const deskFile = join(out, "desk.mjs");
  await build({ input: deskEntry, platform: "node", plugins: [electronStub], external: [/^node:/], output: { file: deskFile, format: "esm", exports: "named" }, logLevel: "silent" });
  const D = await import(pathToFileURL(deskFile).href);
  await run("desktop", { caldav: D.caldav, db: D.db, rawDb: D.db.getDb() });

  const entry = join(out, "entry.ts");
  const bg = resolve(here, "../thunderbird-addon/background").replace(/\\/g, "/");
  writeFileSync(entry, `export * as caldav from "${bg}/caldav.ts";\nexport * as db from "${bg}/db.ts";\nexport * as storage from "${bg}/storage.ts";\n`);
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
  await run("add-on", { caldav: A.caldav, db: A.db, rawDb: await A.storage.getDb(), persist: A.storage.persist });
} catch (e) {
  failures++;
  console.log("FAIL: test crashed:", e);
} finally {
  try { rmSync(out, { recursive: true, force: true }); } catch { /* temp */ }
}
console.log(failures ? `\n${failures} check(s) FAILED` : "\nall checks passed");
process.exit(failures ? 1 : 0);
