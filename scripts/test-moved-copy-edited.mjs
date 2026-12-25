// Independent review 2026-12-24, re-review of round 3 ("The waiting delete and
// phone edits", round 4 item 1): a delete left by a move waits until the moved
// copy is stored, which can take days when the new list's server refuses it.
// Meanwhile other devices still see the old copy and can edit it. The delete
// then went out with the etag recorded at the move, got HTTP 412 and was sent
// again without it ("the delete wins", written for real deletes), so every
// edit made elsewhere was gone. Now, when the server's copy changed since the
// move and holds something the moved copy doesn't, both copies are kept: the
// old one is a live item again in its old list, and the sync says so. A copy
// whose etag changed with no change in content is still deleted, and a real
// delete still wins over an edit on another device. Tasks, events and
// contacts, desktop app and add-on.
// Review of round 4, R4-2: a copy only written again there while the moved copy
// was edited here is deleted too (compared with the content recorded at the
// move); a delete left before that was recorded is compared as before.
// Review of round 4, R4-1 (step 4): a task or contact moved back next to the
// copy kept in its old list or book is stored there under a UID of its own
// (before, the server refused it on every sync and the delete it left in the
// other list waited for good).
// One throwaway Radicale server over https per run. Never touches a real server.
// Run from the repo root: node scripts/test-moved-copy-edited.mjs
import { build } from "rolldown";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startRadicale } from "./radicale-test-server.mjs";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
process.removeAllListeners("warning");

const here = import.meta.dirname;
const out = mkdtempSync(join(tmpdir(), "daynizer-moved-copy-edited-test-"));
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

// What another device does to the old copy: a real edit (one line replaced),
// or the same content written again in another form (a new etag, nothing new).
async function phoneEdit(srv, href, type, from, to) {
  const path = new URL(href).pathname;
  const text = (await req(srv, "u", "GET", path)).text;
  const edited = text.replace(from, to);
  if (edited === text) throw new Error(`phone edit: "${from}" not found in ${path}`);
  const r = await req(srv, "u", "PUT", path, edited, { "Content-Type": type });
  if (r.status !== 201 && r.status !== 204) throw new Error(`phone edit ${path}: ${r.status} ${r.text}`);
}
const sameAgain = (srv, href, type, end) => phoneEdit(srv, href, type, end, `X-TEST:written again${CRLF}${end}`);
const onServer = async (srv, href) => (await req(srv, "u", "GET", new URL(href).pathname)).status === 200;
const serverText = async (srv, href) => (await req(srv, "u", "GET", new URL(href).pathname)).text;

const BIG = "x".repeat(30000);
// The app's own test for a "both copies are kept" notice (src/syncNotices.ts),
// which Merge into and Copy to... use to tell it from a failure.
let isKeptBoth = () => false;

async function run(label, api) {
  console.log(`\n--- ${label} ---`);
  const { caldav, carddav, db, rawDb, persist } = api;
  const srv = await startRadicale({ users: { u: "pw" }, tls: true, maxContentLength: 20000 });
  try {
    await seedCalendar(srv, "u", "aa", "A", { "p.ics": event("p@test", "Meeting"), "s.ics": event("s@test", "Same event"), "h.ics": event("h@test", "Event edited here") });
    await seedCalendar(srv, "u", "bb", "B", {});
    await seedBook(srv, "u", "ka", { "kim.vcf": vcard("kim@test", "Kim"), "sam.vcf": vcard("sam@test", "Sam"), "lee.vcf": vcard("lee@test", "Lee") });
    await seedBook(srv, "u", "kb", {});
    const acc = await db.accountCreate({ label: "Radicale (test)", server_url: srv.url, carddav_url: srv.url, username: "u", password_enc: Buffer.from("pw").toString("base64"), principal_url: null });
    const A = await db.listCreate("A");
    await caldav.linkListToCalendar(A.id, acc.id, `${srv.url}u/aa/`);
    const B = await db.listCreate("B");
    await caldav.linkListToCalendar(B.id, acc.id, `${srv.url}u/bb/`);
    const KA = await db.addressBookCreate("KA");
    await carddav.linkAddressBook(KA.id, acc.id, `${srv.url}u/ka/`);
    const KB = await db.addressBookCreate("KB");
    await carddav.linkAddressBook(KB.id, acc.id, `${srv.url}u/kb/`);
    const syncAll = async () => [
      ...(await caldav.syncAccount(acc)).flatMap((x) => x.errors),
      ...(await carddav.syncAccountContacts(acc)).flatMap((x) => x.errors)
    ];
    const waiting = () => ["tasks", "events"].reduce((n, t) => n + rawDb.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE deleted = 1 AND caldav_uid IS NOT NULL`).get().n, 0)
      + rawDb.prepare(`SELECT COUNT(*) AS n FROM contacts WHERE deleted = 1 AND carddav_uid IS NOT NULL`).get().n;
    const liveIn = (table, col, parent, field, value) => rawDb.prepare(`SELECT * FROM ${table} WHERE ${col} = ? AND deleted = 0 AND ${field} = ?`).all(parent, value);

    const plan = await db.taskCreate({ list_id: A.id, title: "Plan" });
    const same = await db.taskCreate({ list_id: A.id, title: "Same task" });
    const gone = await db.taskCreate({ list_id: A.id, title: "Deleted here" });
    const here2 = await db.taskCreate({ list_id: A.id, title: "Edited here" });
    const oldMark = await db.taskCreate({ list_id: A.id, title: "Older delete" });
    await syncAll();
    const meet = rawDb.prepare(`SELECT * FROM events WHERE caldav_uid = 'p@test'`).get();
    const sameEv = rawDb.prepare(`SELECT * FROM events WHERE caldav_uid = 's@test'`).get();
    const kim = rawDb.prepare(`SELECT * FROM contacts WHERE carddav_uid = 'kim@test'`).get();
    const sam = rawDb.prepare(`SELECT * FROM contacts WHERE carddav_uid = 'sam@test'`).get();
    const hereEv = rawDb.prepare(`SELECT * FROM events WHERE caldav_uid = 'h@test'`).get();
    const lee = rawDb.prepare(`SELECT * FROM contacts WHERE carddav_uid = 'lee@test'`).get();
    const old = {
      plan: (await db.taskGet(plan.id)).caldav_href,
      same: (await db.taskGet(same.id)).caldav_href,
      gone: (await db.taskGet(gone.id)).caldav_href,
      here2: (await db.taskGet(here2.id)).caldav_href,
      oldMark: (await db.taskGet(oldMark.id)).caldav_href,
      meet: meet.caldav_href, sameEv: sameEv.caldav_href, kim: kim.carddav_href, sam: sam.carddav_href,
      hereEv: hereEv.caldav_href, lee: lee.carddav_href
    };

    // 1. Each moves to the other list or book with a note too large for the
    //    server: the new copy is refused, so the old one stays, and its delete
    //    waits.
    await db.taskUpdate(plan.id, { notes: BIG, list_id: B.id });
    await db.taskUpdate(same.id, { notes: BIG, list_id: B.id });
    await db.eventUpdate(meet.id, { notes: BIG, list_id: B.id });
    await db.eventUpdate(sameEv.id, { notes: BIG, list_id: B.id });
    await db.contactUpdate(kim.id, { notes: BIG, address_book_id: KB.id });
    await db.contactUpdate(sam.id, { notes: BIG, address_book_id: KB.id });
    await db.taskUpdate(here2.id, { notes: BIG, list_id: B.id });
    await db.eventUpdate(hereEv.id, { notes: BIG, list_id: B.id });
    await db.contactUpdate(lee.id, { notes: BIG, address_book_id: KB.id });
    await db.taskUpdate(oldMark.id, { notes: BIG, list_id: B.id });
    // A delete left by a build that didn't record the content at the move.
    try { rawDb.prepare(`UPDATE tasks SET moved_content = NULL WHERE moved_to = ?`).run(oldMark.id); } catch { /* a build without the column */ }
    if (persist) await persist();
    const refused = [];
    for (let i = 0; i < 2; i++) refused.push(...(await syncAll()));
    check(waiting() === 10, `refused: ten old copies wait (${waiting()})`);
    // Said in plain words, with where the old copy still is (review of round
    // 4, minor), not as the raw HTTP error.
    const plain = (name, where, from) => refused.some((e) => e.startsWith(`"${name}" couldn't be stored in "${where}": it is too large for that server. Its old copy stays in "${from}"`));
    check(plain("Plan", "B", "A") && plain("Meeting", "B", "A") && plain("Kim", "KB", "KA") && !refused.some((e) => /^Create failed/.test(e)), `refused: the sync says so in plain words (${refused.slice(0, 3).join(" | ")})`);

    // 2. Meanwhile, on a phone: three old copies are edited, three are written
    //    again with the same content. And a task deleted here is edited there.
    await phoneEdit(srv, old.plan, "text/calendar", /^SUMMARY:Plan\r?$/m, "SUMMARY:Plan edited on the phone");
    await phoneEdit(srv, old.meet, "text/calendar", /^SUMMARY:Meeting\r?$/m, "SUMMARY:Meeting moved to 4 pm");
    await phoneEdit(srv, old.kim, "text/vcard", /^FN:Kim\r?$/m, "FN:Kim Park");
    await sameAgain(srv, old.same, "text/calendar", "END:VTODO");
    await sameAgain(srv, old.sameEv, "text/calendar", "END:VEVENT");
    await sameAgain(srv, old.sam, "text/vcard", "END:VCARD");
    await sameAgain(srv, old.here2, "text/calendar", "END:VTODO");
    await sameAgain(srv, old.hereEv, "text/calendar", "END:VEVENT");
    await sameAgain(srv, old.lee, "text/vcard", "END:VCARD");
    await sameAgain(srv, old.oldMark, "text/calendar", "END:VTODO");
    await db.taskDelete(gone.id);
    await phoneEdit(srv, old.gone, "text/calendar", /^SUMMARY:Deleted here\r?$/m, "SUMMARY:Deleted here edited there");

    // 3. The note is made small again here (for the three written again, back
    //    to what it was), so the new copies are stored.
    await db.taskUpdate(plan.id, { notes: "short" });
    await db.taskUpdate(same.id, { notes: "" });
    await db.eventUpdate(meet.id, { notes: "short" });
    await db.eventUpdate(sameEv.id, { notes: "" });
    await db.contactUpdate(kim.id, { notes: "short" });
    await db.contactUpdate(sam.id, { notes: "" });
    // These four were edited here after the move (R4-2).
    await db.taskUpdate(here2.id, { notes: "edited here after the move" });
    await db.eventUpdate(hereEv.id, { notes: "edited here after the move" });
    await db.contactUpdate(lee.id, { notes: "edited here after the move" });
    await db.taskUpdate(oldMark.id, { notes: "edited here after the move" });
    if (persist) await persist();
    const errors = [];
    for (let i = 0; i < 3; i++) errors.push(...(await syncAll()));

    // Edited on the phone: both copies kept, the old one live in its old place.
    const keptPlan = liveIn("tasks", "list_id", A.id, "title", "Plan edited on the phone");
    const keptMeet = liveIn("events", "list_id", A.id, "title", "Meeting moved to 4 pm");
    const keptKim = liveIn("contacts", "address_book_id", KA.id, "fn", "Kim Park");
    check(keptPlan.length === 1 && keptPlan[0].dirty === 0 && keptPlan[0].moved_to == null && (await serverText(srv, old.plan)).includes("edited on the phone"), "task edited on the phone: its old copy is kept, here and on the server");
    check(keptMeet.length === 1 && keptMeet[0].dirty === 0 && keptMeet[0].moved_to == null && (await serverText(srv, old.meet)).includes("moved to 4 pm"), "event edited on the phone: its old copy is kept, here and on the server");
    check(keptKim.length === 1 && keptKim[0].dirty === 0 && keptKim[0].moved_to == null && (await serverText(srv, old.kim)).includes("Kim Park"), "contact edited on the phone: its old card is kept, here and on the server");
    const p2 = await db.taskGet(plan.id);
    const m2 = await db.eventGet(meet.id);
    const k2 = await db.contactGet(kim.id);
    check(p2.list_id === B.id && !!p2.caldav_uid && p2.dirty === 0 && m2.list_id === B.id && !!m2.caldav_uid && m2.dirty === 0 && k2.address_book_id === KB.id && !!k2.carddav_uid && k2.dirty === 0, "and the moved copies are stored in their new place");
    const said = errors.filter((e) => /changed on another device/.test(e));
    check(said.every((e) => isKeptBoth(e)) && !refused.some((e) => isKeptBoth(e)), "the app tells these messages from errors (Merge into, Copy to...)");
    check(said.length === 4 && said.some((e) => e.includes("Plan edited on the phone")) && said.some((e) => e.includes("Meeting moved to 4 pm")) && said.some((e) => e.includes("Kim Park")) && said.some((e) => e.includes("Older delete")), `the sync says so, once for each (${said.join(" | ") || "nothing said"})`);

    // Only written again there, and the moved copy edited here since: deleted,
    // no spare copy and nothing said (review of round 4, R4-2).
    check(!(await onServer(srv, old.here2)) && liveIn("tasks", "list_id", A.id, "title", "Edited here").length === 0, `R4-2: task only written again there, edited here: the old copy is deleted, no spare copy (${liveIn("tasks", "list_id", A.id, "title", "Edited here").length} kept)`);
    check(!(await onServer(srv, old.hereEv)) && liveIn("events", "list_id", A.id, "title", "Event edited here").length === 0, `R4-2: event only written again there, edited here: the old copy is deleted, no spare copy (${liveIn("events", "list_id", A.id, "title", "Event edited here").length} kept)`);
    check(!(await onServer(srv, old.lee)) && liveIn("contacts", "address_book_id", KA.id, "fn", "Lee").length === 0, `R4-2: contact only written again there, edited here: the old card is deleted, no spare copy (${liveIn("contacts", "address_book_id", KA.id, "fn", "Lee").length} kept)`);
    check(!said.some((e) => e.includes("Edited here") || e.includes("Event edited here") || e.includes("Lee")), "R4-2: and nothing is said about them");
    const h2 = await db.taskGet(here2.id);
    check(h2.list_id === B.id && !!h2.caldav_uid && h2.notes === "edited here after the move", "R4-2: the moved copy, with the edit made here, is stored in B");
    // A delete left before the content was recorded: compared as before, so
    // both copies are kept (a spare copy, nothing lost).
    check(liveIn("tasks", "list_id", A.id, "title", "Older delete").length === 1 && (await onServer(srv, old.oldMark)), "R4-2: a delete with no recorded content is compared as before: both copies kept");

    // Written again with the same content: deleted as planned, no spare copy.
    check(!(await onServer(srv, old.same)) && liveIn("tasks", "list_id", A.id, "title", "Same task").length === 0, "task written again unchanged: the old copy is deleted, no spare copy");
    check(!(await onServer(srv, old.sameEv)) && liveIn("events", "list_id", A.id, "title", "Same event").length === 0, "event written again unchanged: the old copy is deleted, no spare copy");
    check(!(await onServer(srv, old.sam)) && liveIn("contacts", "address_book_id", KA.id, "fn", "Sam").length === 0, "contact written again unchanged: the old card is deleted, no spare copy");

    // A delete made here still wins over an edit made there.
    check(!(await onServer(srv, old.gone)) && !(await db.taskGet(gone.id)), "a task deleted here and edited on the phone: the delete wins, as before");
    check(waiting() === 0, `nothing waits any more (${waiting()})`);

    // And it stays that way.
    const again = await syncAll();
    check(again.length === 0 && liveIn("tasks", "list_id", A.id, "title", "Plan edited on the phone").length === 1 && liveIn("contacts", "address_book_id", KA.id, "fn", "Kim Park").length === 1 && waiting() === 0, `one more sync: no errors, the same copies (${again.join("; ") || "no errors"})`);

    // 4. The moved copies go back to their old list and address book, next to
    //    the copies kept there (review of round 4, R4-1). The task and the
    //    contact still carry the UID of the kept copy, so the server refused
    //    them under it on every sync, and the deletes in B and KB waited for
    //    good. Now they get a UID of their own; a subtask made in B goes along
    //    and names its parent by that UID.
    const pack = await db.taskCreate({ list_id: B.id, title: "Pack", parent_id: plan.id });
    if (persist) await persist();
    await syncAll();
    const inB = { plan: (await db.taskGet(plan.id)).caldav_href, pack: (await db.taskGet(pack.id)).caldav_href, meet: (await db.eventGet(meet.id)).caldav_href, kim: (await db.contactGet(kim.id)).carddav_href };
    check(!!inB.plan && !!inB.pack && !!inB.meet && !!inB.kim, "R4-1: the moved copies and a new subtask are stored in B and KB");
    const keptUid = keptPlan[0].caldav_uid;
    await db.taskUpdate(plan.id, { list_id: A.id });
    await db.eventUpdate(meet.id, { list_id: A.id });
    await db.contactUpdate(kim.id, { address_book_id: KA.id });
    if (persist) await persist();
    const back = [];
    for (let i = 0; i < 3; i++) back.push(...(await syncAll()));
    const p3 = await db.taskGet(plan.id);
    const s3 = await db.taskGet(pack.id);
    const m3 = await db.eventGet(meet.id);
    const k3 = await db.contactGet(kim.id);
    check(back.length === 0, `R4-1: moving them back gives no errors (${back.join("; ") || "no errors"})`);
    check(p3.list_id === A.id && !!p3.caldav_uid && p3.caldav_uid !== keptUid && p3.dirty === 0 && (await onServer(srv, p3.caldav_href)), `R4-1: the task moved back is stored in A under a UID of its own (${p3.caldav_uid})`);
    check(s3.list_id === A.id && s3.parent_id === plan.id && !!s3.caldav_uid && s3.dirty === 0 && (await serverText(srv, s3.caldav_href)).replace(/\r?\n[ \t]/g, "").match(/^RELATED-TO[^:\r\n]*:(.*?)\r?$/m)?.[1] === p3.caldav_uid,"R4-1: its subtask went along and names it as its parent, not the kept copy");
    check(m3.list_id === A.id && !!m3.caldav_uid && m3.dirty === 0, "R4-1: the event moved back is stored in A");
    check(k3.address_book_id === KA.id && !!k3.carddav_uid && k3.carddav_uid !== keptKim[0].carddav_uid && k3.dirty === 0 && (await serverText(srv, k3.carddav_href)).includes(`UID:${k3.carddav_uid}`), `R4-1: the contact moved back is stored in KA under a UID of its own (${k3.carddav_uid})`);
    check(!(await onServer(srv, inB.plan)) && !(await onServer(srv, inB.pack)) && !(await onServer(srv, inB.meet)) && !(await onServer(srv, inB.kim)) && waiting() === 0, `R4-1: the deletes waiting in B and KB went out (${waiting()} waiting)`);
    check(liveIn("tasks", "list_id", A.id, "title", "Plan edited on the phone").length === 1 && (await serverText(srv, old.plan)).includes("edited on the phone") && liveIn("contacts", "address_book_id", KA.id, "fn", "Kim Park").length === 1 && (await serverText(srv, old.kim)).includes("Kim Park"), "R4-1: the kept copies are untouched");
    const quiet = await syncAll();
    check(quiet.length === 0 && waiting() === 0 && (await db.taskGet(plan.id)).dirty === 0 && (await db.contactGet(kim.id)).dirty === 0, `R4-1: one more sync is quiet (${quiet.join("; ") || "no errors"})`);

    // 5. A move's delete refused with HTTP 412 for an old copy this sync didn't
    //    list (review of round 4, minor): another device wrote an event into
    //    the old task's file and a task into the old event's file, so neither
    //    is listed as what it was. Nothing can be compared, so the task's
    //    delete waits, as before, but every sync now says so instead of
    //    nothing. The event's waits too: the prune no longer drops a delete
    //    the server doesn't list (review of round 5, R5-2).
    const oddT = await db.taskCreate({ list_id: A.id, title: "Odd task" });
    const oddE = await db.eventCreate({ list_id: A.id, title: "Odd event", start_date: "2026-12-21T15:00:00.000Z", end_date: "2026-12-21T16:00:00.000Z", all_day: 0 });
    if (persist) await persist();
    await syncAll();
    const oT = await db.taskGet(oddT.id);
    const oE = await db.eventGet(oddE.id);
    await db.taskUpdate(oddT.id, { list_id: B.id });
    await db.eventUpdate(oddE.id, { list_id: B.id });
    if (persist) await persist();
    await syncAll();
    const swap = async (href, text) => {
      const r = await req(srv, "u", "PUT", new URL(href).pathname, text, { "Content-Type": "text/calendar" });
      if (r.status !== 201 && r.status !== 204) throw new Error(`swap ${href}: ${r.status} ${r.text}`);
    };
    await swap(oT.caldav_href, event(oT.caldav_uid, "Odd task as an event"));
    await swap(oE.caldav_href, ics("BEGIN:VTODO", `UID:${oE.caldav_uid}`, "DTSTAMP:20261201T120000Z", "SUMMARY:Odd event as a task", "END:VTODO"));
    const odd = [];
    for (let i = 0; i < 2; i++) odd.push(...(await syncAll()));
    const told = (name, kind) => odd.filter((e) => e.startsWith(`"${name}" was moved to another ${kind}, but its old copy in "A" can't be deleted`)).length;
    check(told("Odd task", "list") === 2 && told("Odd event", "calendar") === 2, `a move's delete refused for an old copy not listed: said at every sync (task ${told("Odd task", "list")}, event ${told("Odd event", "calendar")}; ${odd.join(" | ") || "nothing said"})`);
    check((await onServer(srv, oT.caldav_href)) && (await onServer(srv, oE.caldav_href)) && waiting() === 2, `and nothing is deleted: both old files stay, both deletes wait (${waiting()} waiting)`);

    // 6. The user now deletes the moved copies here (review of round 5, R5-3).
    //    The message no longer says to delete "the copy you don't want", and
    //    deleting the moved copy leaves the old one alone: the old copies stay
    //    on the server, their deletes are cleared, and that is said once.
    check(odd.length > 0 && !odd.some((e) => e.includes("delete the copy you don't want")) && odd.some((e) => e.includes("deleting the moved copy here leaves the old one alone")), "R5-3: the message names only steps that keep a copy");
    const inBT = (await db.taskGet(oddT.id)).caldav_href;
    const inBE = (await db.eventGet(oddE.id)).caldav_href;
    await db.taskDelete(oddT.id);
    await db.eventDelete(oddE.id);
    if (persist) await persist();
    const after = [];
    for (let i = 0; i < 2; i++) after.push(...(await syncAll()));
    check(!!inBT && !!inBE && !(await onServer(srv, inBT)) && !(await onServer(srv, inBE)), "R5-3: the moved copies are deleted, here and on the server");
    check((await onServer(srv, oT.caldav_href)) && (await onServer(srv, oE.caldav_href)), "R5-3: the old copies, changed on another device, stay on the server");
    check(waiting() === 0, `R5-3: and their deletes are cleared (${waiting()} waiting)`);
    const leftSaid = (name) => after.filter((e) => e.startsWith(`The moved copy of "${name}" was deleted, but its old copy in "A" was changed on another device`)).length;
    check(leftSaid("Odd task") === 1 && leftSaid("Odd event") === 1, `R5-3: said once each (${after.join(" | ") || "nothing said"})`);
  } finally {
    await srv.stop();
  }
}

try {
  // One bundle, so the test's database handle is the one the sync uses.
  const el = resolve(here, "../electron").replace(/\\/g, "/");
  const deskEntry = join(out, "desk-entry.ts");
  writeFileSync(deskEntry, `export * as caldav from "${el}/caldav.ts";\nexport * as carddav from "${el}/carddav.ts";\nexport * as db from "${el}/db.ts";\nexport * as notices from "${el}/../src/syncNotices.ts";\n`);
  const deskFile = join(out, "desk.mjs");
  await build({ input: deskEntry, platform: "node", plugins: [electronStub], external: [/^node:/], output: { file: deskFile, format: "esm", exports: "named" }, logLevel: "silent" });
  const D = await import(pathToFileURL(deskFile).href);
  isKeptBoth = D.notices.isKeptBoth;
  await run("desktop", { caldav: D.caldav, carddav: D.carddav, db: D.db, rawDb: D.db.getDb() });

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
