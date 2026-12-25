// Review of round 5, R5-2: a delete a move left for an event or a contact was
// dropped by the sync's prune when the server didn't list its old copy (one
// the parser can't read, here an event rewritten on a phone as a changed
// occurrence with no series), even before the delete was tried, so Merge into
// took the source list for empty and deleted its calendar, the phone's version
// with it. Now the prunes leave deleted rows to the delete loop (as the task
// prune did already), and Merge into lists the source calendar on the server
// before it deletes it: anything left there, of any kind (a VJOURNAL note,
// say), keeps the list and its calendar, with a plain message.
// Desktop app and add-on. One throwaway Radicale server over https per run.
// Never touches a real server. Run from the repo root:
//   node scripts/test-merge-leftovers.mjs
import { build } from "rolldown";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startRadicale } from "./radicale-test-server.mjs";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
process.removeAllListeners("warning");

const here = import.meta.dirname;
const out = mkdtempSync(join(tmpdir(), "daynizer-merge-leftovers-test-"));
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

async function seedJournalCalendar(srv, user, coll, items) {
  const body = `<?xml version="1.0"?><c:mkcalendar xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:set><d:prop><d:displayname>${coll}</d:displayname><c:supported-calendar-component-set><c:comp name="VEVENT"/><c:comp name="VTODO"/><c:comp name="VJOURNAL"/></c:supported-calendar-component-set></d:prop></d:set></c:mkcalendar>`;
  const m = await req(srv, user, "MKCALENDAR", `${user}/${coll}/`, body, { "Content-Type": "application/xml" });
  if (m.status !== 201) throw new Error(`seed ${coll}: ${m.status}`);
  for (const [file, text] of Object.entries(items)) {
    const r = await req(srv, user, "PUT", `${user}/${coll}/${file}`, text, { "Content-Type": "text/calendar" });
    if (r.status !== 201) throw new Error(`seed ${coll}/${file}: ${r.status} ${r.text}`);
  }
}

async function run(label, api) {
  console.log(`\n--- ${label} ---`);
  const { caldav, db, rawDb, persist, merge } = api;
  const srv = await startRadicale({ users: { u: "pw" }, tls: true });
  try {
    await seedCalendar(srv, "u", "aa", "A", { "e.ics": event("e@test", "Dentist") });
    await seedCalendar(srv, "u", "bb", "B", {});
    await seedJournalCalendar(srv, "u", "cc", {
      "lunch.ics": event("lunch@test", "Lunch"),
      "j.ics": ics("BEGIN:VJOURNAL", "UID:j@test", "DTSTAMP:20261201T120000Z", "SUMMARY:Notes from another app", "END:VJOURNAL")
    });
    await seedCalendar(srv, "u", "dd", "D", { "walk.ics": event("walk@test", "Walk") });
    const acc = await db.accountCreate({ label: "Radicale (test)", server_url: srv.url, carddav_url: srv.url, username: "u", password_enc: Buffer.from("pw").toString("base64"), principal_url: null });
    const link = async (name, coll) => {
      const l = await db.listCreate(name);
      await caldav.linkListToCalendar(l.id, acc.id, `${srv.url}u/${coll}/`);
      return (await db.listsAll()).find((x) => x.id === l.id);
    };
    // A first, so in each sync its delete runs before B has stored the copy.
    const A = await link("A", "aa");
    const B = await link("B", "bb");
    const C = await link("C", "cc");
    const D = await link("D", "dd");
    const sync = async () => (await caldav.syncAccount(acc)).flatMap((x) => x.errors);
    await sync();
    const count = (a, u) => caldav.serverCalendarItemCount(acc, u);

    // 1. Merge into A to B. Before A's delete goes out, a phone rewrites the old
    //    event in a form the parser can't place (a changed occurrence, no series).
    await db.listMergeInto(A.id, B.id);
    if (persist) await persist();
    const rw = await req(srv, "u", "PUT", "u/aa/e.ics", ics("BEGIN:VEVENT", "UID:e@test", "DTSTAMP:20261201T120000Z", "RECURRENCE-ID:20261220T150000Z", "DTSTART:20261220T170000Z", "DTEND:20261220T180000Z", "SUMMARY:Dentist moved by the phone", "END:VEVENT"), { "Content-Type": "text/calendar" });
    if (rw.status !== 201 && rw.status !== 204) throw new Error(`phone rewrite: ${rw.status}`);
    // Merge into's two syncs.
    const errs = [...(await sync()), ...(await sync())];
    const marker = rawDb.prepare(`SELECT * FROM events WHERE list_id = ? AND caldav_uid = 'e@test'`).get(A.id);
    check(!!marker && marker.deleted === 1, `the delete the move left in A is kept, not dropped by the prune (${marker ? "kept" : "gone"})`);
    check((await db.listRowCount(A.id)) > 0, `so A is not taken for empty: Merge into keeps it (${await db.listRowCount(A.id)} row(s))`);
    check((await req(srv, "u", "GET", "u/aa/e.ics")).status === 200, "and the phone's version stays on the server");
    check(errs.some((e) => e.startsWith(`"Dentist" was moved to another calendar, but its old copy in "A" can't be deleted`)), `and the sync says so (${errs.join(" | ") || "nothing said"})`);
    const errs2 = await sync();
    check(errs2.some((e) => e.startsWith(`"Dentist" was moved to another calendar`)) && !!rawDb.prepare(`SELECT 1 AS x FROM events WHERE list_id = ? AND caldav_uid = 'e@test'`).get(A.id), "at every sync, while it waits");
    check(rawDb.prepare(`SELECT COUNT(*) AS n FROM events WHERE list_id = ? AND deleted = 0`).get(B.id).n === 1, "the moved copy is in B");

    // 2. Merge into C to B: C also holds a VJOURNAL note, which Daynizer never
    //    lists. Here C ends up empty, but the server still holds the note.
    await db.listMergeInto(C.id, B.id);
    if (persist) await persist();
    await sync();
    await sync();
    check((await db.listRowCount(C.id)) === 0, "C is empty here once its event is moved");
    let n = -1;
    try { n = await count(acc.id, C.caldav_calendar_url); } catch (e) { console.log("count failed:", e.message); }
    check(n === 1, `but its calendar on the server still holds the note (${n} item(s) listed)`);
    const keptC = await merge(C, "B", count);
    check(!!keptC && keptC.includes(`"C" is kept, here and on the server`) && keptC.includes("1 item"), `so Merge into keeps C and its calendar, and says why (${keptC})`);
    check((await req(srv, "u", "GET", "u/cc/j.ics")).status === 200, "the note is still on the server");

    // 3. Merge into D to B: nothing is left anywhere, so D may go.
    await db.listMergeInto(D.id, B.id);
    if (persist) await persist();
    await sync();
    await sync();
    let nd = -1;
    try { nd = await count(acc.id, D.caldav_calendar_url); } catch (e) { console.log("count failed:", e.message); }
    const keptD = await merge(D, "B", count);
    check((await db.listRowCount(D.id)) === 0 && nd === 0 && keptD === null, `a calendar with nothing left may be deleted as before (${nd} item(s), ${keptD ?? "no message"})`);

    // 4. A calendar the server can't list (here: not there): kept, and said.
    const ghost = { name: "Ghost", caldav_account_id: acc.id, caldav_calendar_url: `${srv.url}u/nope/` };
    const keptG = await merge(ghost, "B", count);
    check(!!keptG && keptG.includes("couldn't check that its calendar is empty"), `a calendar the server doesn't list is kept (${keptG})`);
    // A local list has no calendar to ask about.
    check((await merge({ name: "Local", caldav_account_id: null, caldav_calendar_url: null }, "B", count)) === null, "a local list needs no listing");

    // 5. The contacts prune leaves deleted rows to the delete loop too.
    const KA = await db.addressBookCreate("KA");
    const now = new Date().toISOString();
    rawDb.prepare(`INSERT INTO contacts (id, address_book_id, fn, carddav_uid, carddav_href, carddav_etag, deleted, dirty, created_at, updated_at) VALUES ('m1', ?, 'Kim', 'kim@test', 'https://x/kim.vcf', '"1"', 1, 0, ?, ?)`).run(KA.id, now, now);
    rawDb.prepare(`INSERT INTO contacts (id, address_book_id, fn, carddav_uid, carddav_href, carddav_etag, deleted, dirty, created_at, updated_at) VALUES ('m2', ?, 'Sam', 'sam@test', 'https://x/sam.vcf', '"1"', 0, 0, ?, ?)`).run(KA.id, now, now);
    await db.contactsPruneMissing(KA.id, new Set());
    check(!!rawDb.prepare(`SELECT 1 AS x FROM contacts WHERE id = 'm1'`).get() && !rawDb.prepare(`SELECT 1 AS x FROM contacts WHERE id = 'm2'`).get(), "contacts: an unlisted delete stays for the delete loop, an unlisted live card is pruned as before");
  } finally {
    await srv.stop();
  }
}

try {
  // One bundle, so the test's database handle is the one the sync uses.
  const el = resolve(here, "../electron").replace(/\\/g, "/");
  const srcDir = resolve(here, "../src").replace(/\\/g, "/");
  const deskEntry = join(out, "desk-entry.ts");
  writeFileSync(deskEntry, `export * as caldav from "${el}/caldav.ts";\nexport * as db from "${el}/db.ts";\nexport * as ms from "${srcDir}/mergeSource.ts";\n`);
  const deskFile = join(out, "desk.mjs");
  await build({ input: deskEntry, platform: "node", plugins: [electronStub], external: [/^node:/], output: { file: deskFile, format: "esm", exports: "named" }, logLevel: "silent" });
  const D = await import(pathToFileURL(deskFile).href);
  await run("desktop", { caldav: D.caldav, db: D.db, rawDb: D.db.getDb(), merge: D.ms.mergeSourceKept });

  const entry = join(out, "entry.ts");
  const bg = resolve(here, "../thunderbird-addon/background").replace(/\\/g, "/");
  writeFileSync(entry, `export * as caldav from "${bg}/caldav.ts";\nexport * as db from "${bg}/db.ts";\nexport * as storage from "${bg}/storage.ts";\nexport * as ms from "${srcDir}/mergeSource.ts";\n`);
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
  await run("add-on", { caldav: A.caldav, db: A.db, rawDb: await A.storage.getDb(), persist: A.storage.persist, merge: A.ms.mergeSourceKept });
} catch (e) {
  failures++;
  console.log("FAIL: test crashed:", e);
} finally {
  try { rmSync(out, { recursive: true, force: true }); } catch { /* temp */ }
}
console.log(failures ? `\n${failures} check(s) FAILED` : "\nall checks passed");
process.exit(failures ? 1 : 0);
