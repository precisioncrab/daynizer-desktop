// Review of round 5, R5-1: moving an event to another calendar (the event
// panel, or Merge into) deletes its old copy once the new one is stored. For a
// meeting (an event with an ORGANIZER or ATTENDEE) a server that schedules
// (Nextcloud, iCloud, Google, Fastmail, SOGo; RFC 6638) then sends the
// attendees a cancellation, or the organizer a decline, and the moved copy
// has neither, since Daynizer doesn't model them. Now the sync, which holds
// the server's copy when the delete is about to go, keeps a meeting's old copy
// as a live event in its old calendar and says so; a plain event moves as
// before. Radicale doesn't schedule, so the test checks what is sent and kept.
// Desktop app and add-on. One throwaway Radicale server over https per run.
// Never touches a real server. Run from the repo root:
//   node scripts/test-move-meeting.mjs
import { build } from "rolldown";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startRadicale } from "./radicale-test-server.mjs";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
process.removeAllListeners("warning");

const here = import.meta.dirname;
const out = mkdtempSync(join(tmpdir(), "daynizer-move-meeting-test-"));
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

// A meeting as a phone or a web calendar stores it: organizer and attendees.
const meetingEv = (uid, title) => ics("BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20261201T120000Z", "DTSTART:20261221T150000Z", "DTEND:20261221T160000Z", `SUMMARY:${title}`,
  "ORGANIZER;CN=Robin:mailto:robin@example.org", "ATTENDEE;CN=Robin;PARTSTAT=ACCEPTED:mailto:robin@example.org", "ATTENDEE;CN=Me;PARTSTAT=NEEDS-ACTION:mailto:me@example.org", "END:VEVENT");

function parserChecks(label, ical) {
  const plain = ical.parseVEvent(event("p@test", "Plain"));
  const org = ical.parseVEvent(ics("BEGIN:VEVENT", "UID:o@test", "DTSTAMP:20261201T120000Z", "DTSTART:20261221T150000Z", "SUMMARY:Org", "ORGANIZER:mailto:robin@example.org", "END:VEVENT"));
  const att = ical.parseVEvent(ics("BEGIN:VEVENT", "UID:a@test", "DTSTAMP:20261201T120000Z", "DTSTART:20261221T150000Z", "SUMMARY:Att", "ATTENDEE:mailto:me@example.org", "END:VEVENT"));
  // Only a changed occurrence carries the attendees.
  const ovr = ical.parseVEvent(ics(
    "BEGIN:VEVENT", "UID:r@test", "DTSTAMP:20261201T120000Z", "DTSTART:20261221T150000Z", "RRULE:FREQ=WEEKLY;COUNT=3", "SUMMARY:Weekly", "END:VEVENT",
    "BEGIN:VEVENT", "UID:r@test", "DTSTAMP:20261201T120000Z", "RECURRENCE-ID:20261228T150000Z", "DTSTART:20261228T170000Z", "SUMMARY:Weekly", "ATTENDEE:mailto:me@example.org", "END:VEVENT"));
  check(plain?.meeting === false && org?.meeting === true && att?.meeting === true && ovr?.meeting === true, `${label} parser: a meeting is an event with an ORGANIZER or ATTENDEE, in the series or a changed occurrence (${[plain?.meeting, org?.meeting, att?.meeting, ovr?.meeting].join(", ")})`);
}

async function run(label, api) {
  console.log(`\n--- ${label} ---`);
  const { caldav, db, rawDb, persist, isKeptBoth } = api;
  const srv = await startRadicale({ users: { u: "pw" }, tls: true });
  try {
    await seedCalendar(srv, "u", "aa", "A", { "call.ics": meetingEv("call@test", "Team call"), "dent.ics": event("dent@test", "Dentist") });
    await seedCalendar(srv, "u", "bb", "B", {});
    await seedCalendar(srv, "u", "cc", "C", { "rev.ics": meetingEv("rev@test", "Review"), "walk.ics": event("walk@test", "Walk") });
    const acc = await db.accountCreate({ label: "Radicale (test)", server_url: srv.url, carddav_url: srv.url, username: "u", password_enc: Buffer.from("pw").toString("base64"), principal_url: null });
    const link = async (name, coll) => {
      const l = await db.listCreate(name);
      await caldav.linkListToCalendar(l.id, acc.id, `${srv.url}u/${coll}/`);
      return l;
    };
    const A = await link("A", "aa");
    const B = await link("B", "bb");
    const C = await link("C", "cc");
    const sync = async () => (await caldav.syncAccount(acc)).flatMap((x) => x.errors);
    await sync();
    const row = (uid) => rawDb.prepare(`SELECT * FROM events WHERE caldav_uid = ?`).get(uid);
    const call = row("call@test");
    const dent = row("dent@test");
    check(!!call && !!dent && !!row("rev@test") && !!row("walk@test"), "the four events are pulled");

    // The event panel: another calendar for the meeting and for a plain event.
    await db.eventUpdate(call.id, { list_id: B.id });
    await db.eventUpdate(dent.id, { list_id: B.id });
    // Merge into: C into B (a meeting and a plain event).
    await db.listMergeInto(C.id, B.id);
    if (persist) await persist();
    const said = [];
    for (let i = 0; i < 2; i++) said.push(...(await sync()));

    const get = (path) => req(srv, "u", "GET", path);
    const live = (list, uid) => rawDb.prepare(`SELECT * FROM events WHERE list_id = ? AND caldav_uid = ? AND deleted = 0`).all(list, uid);
    // The meeting moved in the panel: its old copy stays, here and on the server.
    const keptCall = live(A.id, "call@test");
    check((await get("u/aa/call.ics")).status === 200 && keptCall.length === 1 && keptCall[0].dirty === 0 && keptCall[0].moved_to == null, "panel: the meeting's old copy is kept in A, here and on the server, not deleted");
    const movedCall = await db.eventGet(call.id);
    check(movedCall.list_id === B.id && !!movedCall.caldav_uid && movedCall.dirty === 0, "panel: its moved copy is stored in B");
    // A plain event moves as before.
    check((await get("u/aa/dent.ics")).status === 404 && live(A.id, "dent@test").length === 0 && !!(await db.eventGet(dent.id)).caldav_uid, "panel: a plain event moves as before (its old copy is deleted)");
    // Merge into: the meeting stays in C, so C is not deleted; the plain event moves.
    check((await get("u/cc/rev.ics")).status === 200 && live(C.id, "rev@test").length === 1 && (await db.listRowCount(C.id)) > 0, "Merge into: the meeting's old copy is kept in C, so C is kept too");
    check((await get("u/cc/walk.ics")).status === 404 && live(C.id, "walk@test").length === 0, "Merge into: a plain event moves as before");
    // Said in plain words, as a notice.
    const msg = (title, from) => said.filter((e) => e.startsWith(`"${title}" has other people on it (an organizer or attendees), so both copies are kept: this one in "${from}"`));
    check(msg("Team call", "A").length === 1 && msg("Review", "C").length === 1 && !said.some((e) => e.includes("Dentist") || e.includes("Walk")), `the sync says so, once each, and nothing about the plain events (${said.join(" | ") || "nothing said"})`);
    check(said.length > 0 && said.every((e) => isKeptBoth(e)), "Merge into and Copy to... read it as a notice, not a failure");
    const waiting = rawDb.prepare(`SELECT COUNT(*) AS n FROM events WHERE deleted = 1 AND caldav_uid IS NOT NULL`).get().n;
    check(waiting === 0, `nothing waits (${waiting})`);
    const quiet = await sync();
    check(quiet.length === 0 && live(A.id, "call@test").length === 1 && rawDb.prepare(`SELECT COUNT(*) AS n FROM events WHERE deleted = 0`).get().n === 6, `one more sync is quiet, with the same events (${quiet.join("; ") || "no errors"})`);
  } finally {
    await srv.stop();
  }
}

try {
  // One bundle, so the test's database handle is the one the sync uses.
  const el = resolve(here, "../electron").replace(/\\/g, "/");
  const srcDir = resolve(here, "../src").replace(/\\/g, "/");
  const deskEntry = join(out, "desk-entry.ts");
  writeFileSync(deskEntry, `export * as caldav from "${el}/caldav.ts";\nexport * as db from "${el}/db.ts";\nexport * as ical from "${el}/ical.ts";\nexport * as notices from "${srcDir}/syncNotices.ts";\n`);
  const deskFile = join(out, "desk.mjs");
  await build({ input: deskEntry, platform: "node", plugins: [electronStub], external: [/^node:/], output: { file: deskFile, format: "esm", exports: "named" }, logLevel: "silent" });
  const D = await import(pathToFileURL(deskFile).href);
  parserChecks("desktop", D.ical);
  await run("desktop", { caldav: D.caldav, db: D.db, rawDb: D.db.getDb(), isKeptBoth: D.notices.isKeptBoth });

  const entry = join(out, "entry.ts");
  const bg = resolve(here, "../thunderbird-addon/background").replace(/\\/g, "/");
  writeFileSync(entry, `export * as caldav from "${bg}/caldav.ts";\nexport * as db from "${bg}/db.ts";\nexport * as ical from "${bg}/ical.ts";\nexport * as storage from "${bg}/storage.ts";\nexport * as notices from "${srcDir}/syncNotices.ts";\n`);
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
  parserChecks("add-on", A.ical);
  await run("add-on", { caldav: A.caldav, db: A.db, rawDb: await A.storage.getDb(), persist: A.storage.persist, isKeptBoth: A.notices.isKeptBoth });
} catch (e) {
  failures++;
  console.log("FAIL: test crashed:", e);
} finally {
  try { rmSync(out, { recursive: true, force: true }); } catch { /* temp */ }
}
console.log(failures ? `\n${failures} check(s) FAILED` : "\nall checks passed");
process.exit(failures ? 1 : 0);
