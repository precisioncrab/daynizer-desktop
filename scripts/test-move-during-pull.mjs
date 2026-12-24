// Independent review 2026-12-24 of round 2, M2: the pull reads each row again
// before it compares or overwrites it (finding 6). A row moved since the loop's
// list was read (Merge into, a move to another list or address book) then had
// no UID or etag, so the pull took it for a changed row: an unsent edit went
// into a "(conflicted copy)" left in the old list and the moved row got the
// server's older text; a row with the same text got the old calendar's address,
// so a merge into a local list dropped its server deletes and the next pull
// brought every item back. Now the pull skips a row that moved or lost its
// server identity. The loop's stale list is made by handing the pull the rows
// as they were before the move (the move itself is the real code). Desktop app
// and add-on, tasks, events and contacts.
// One throwaway Radicale server over https per run. Never touches a real server.
// Run from the repo root: node scripts/test-move-during-pull.mjs
import { build } from "rolldown";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startRadicale } from "./radicale-test-server.mjs";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
process.removeAllListeners("warning");

const here = import.meta.dirname;
const out = mkdtempSync(join(tmpdir(), "daynizer-move-pull-test-"));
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



const vcardOf = (uid, name) => ["BEGIN:VCARD", "VERSION:3.0", `UID:${uid}`, `FN:${name}`, `N:${name};;;;`, "END:VCARD", ""].join(CRLF);

/** The next time the pull reads its list of rows for `parentId` with this
 *  query, it gets `rows` (read before the move) instead: the move happened
 *  while the pull was under way. */
function staleOnce(rawDb, sql, parentId, rows) {
  const prepare = rawDb.prepare.bind(rawDb);
  rawDb.prepare = (q) => {
    const st = prepare(q);
    if (q !== sql) return st;
    return new Proxy(st, {
      get(t, p) {
        if (p === "all") return (...args) => {
          if (args[0] === parentId) { rawDb.prepare = prepare; return rows; }
          return t.all(...args);
        };
        const v = t[p];
        return typeof v === "function" ? v.bind(t) : v;
      }
    });
  };
}

async function run(label, api) {
  console.log(`\n--- ${label} ---`);
  const { caldav, carddav, db, rawDb, persist } = api;
  const srv = await startRadicale({ users: { u: "pw" }, tls: true });
  try {
    const items = {};
    for (let i = 0; i < 5; i++) items[`t${i}.ics`] = todo(`t${i}@test`, `Task ${i}`);
    for (let i = 0; i < 2; i++) items[`e${i}.ics`] = event(`e${i}@test`, `Event ${i}`);
    await seedCalendar(srv, "u", "aa", "A", items);
    await seedCalendar(srv, "u", "bb", "B", {});
    const clean = {};
    for (let i = 0; i < 3; i++) clean[`c${i}.ics`] = todo(`c${i}@test`, `Clean ${i}`);
    await seedCalendar(srv, "u", "cc", "C", clean);
    await seedBook(srv, "u", "ka", { "k.vcf": vcardOf("k@test", "Kim") });
    await seedBook(srv, "u", "kb", {});
    const acc = await db.accountCreate({ label: "Radicale (test)", server_url: srv.url, carddav_url: srv.url, username: "u", password_enc: Buffer.from("pw").toString("base64"), principal_url: null });
    const A = await db.listCreate("A");
    await caldav.linkListToCalendar(A.id, acc.id, `${srv.url}u/aa/`);
    const B = await db.listCreate("B");
    await caldav.linkListToCalendar(B.id, acc.id, `${srv.url}u/bb/`);
    const C = await db.listCreate("C");
    await caldav.linkListToCalendar(C.id, acc.id, `${srv.url}u/cc/`);
    const KA = await db.addressBookCreate("KA");
    await carddav.linkAddressBook(KA.id, acc.id, `${srv.url}u/ka/`);
    const KB = await db.addressBookCreate("KB");
    await carddav.linkAddressBook(KB.id, acc.id, `${srv.url}u/kb/`);
    await caldav.syncAccount(acc);
    await carddav.syncAccountContacts(acc);
    const files = async (coll, ext) => ((await req(srv, "u", "PROPFIND", `u/${coll}/`, null, { Depth: "1" })).text.match(new RegExp(`\\.${ext}<`, "g")) || []).length;
    const conflicted = () => rawDb.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE deleted = 0 AND title LIKE '%(conflicted copy)%'`).get().n +
      rawDb.prepare(`SELECT COUNT(*) AS n FROM events WHERE deleted = 0 AND title LIKE '%(conflicted copy)%'`).get().n +
      rawDb.prepare(`SELECT COUNT(*) AS n FROM contacts WHERE deleted = 0 AND fn LIKE '%(conflicted copy)%'`).get().n;

    // 1. Tasks and events in A, each with an edit not yet sent, merged into B
    //    while A's pull is under way.
    for (const t of await db.tasksByList(A.id)) await db.taskUpdate(t.id, { notes: "edited here" });
    for (const e of (await db.eventsAll()).filter((x) => x.list_id === A.id)) await db.eventUpdate(e.id, { title: e.title + " edited here" });
    const staleTasks = rawDb.prepare(`SELECT * FROM tasks WHERE list_id = ?`).all(A.id);
    const staleEvents = rawDb.prepare(`SELECT * FROM events WHERE list_id = ?`).all(A.id);
    await db.listMergeInto(A.id, B.id);
    if (persist) await persist();
    staleOnce(rawDb, "SELECT * FROM tasks WHERE list_id = ?", A.id, staleTasks);
    await caldav.syncAccount(acc, { onlyListId: A.id });
    staleOnce(rawDb, "SELECT * FROM events WHERE list_id = ?", A.id, staleEvents);
    await caldav.syncAccount(acc, { onlyListId: A.id });
    check(conflicted() === 0, `merged during the pull: no "(conflicted copy)" (${conflicted()})`);
    const inB = await db.tasksByList(B.id);
    check(inB.length === 5 && inB.every((t) => t.notes === "edited here"), `every merged task keeps its edit (${inB.filter((t) => t.notes === "edited here").length} of ${inB.length})`);
    const evB = (await db.eventsAll()).filter((x) => x.list_id === B.id);
    check(evB.length === 2 && evB.every((e) => e.title.endsWith("edited here")), `every merged event keeps its edit (${evB.filter((e) => e.title.endsWith("edited here")).length} of ${evB.length})`);
    for (let i = 0; i < 2; i++) await caldav.syncAccount(acc);
    check((await db.tasksByList(A.id)).length === 0 && (await files("aa", "ics")) === 0 && (await files("bb", "ics")) === 7, "then: A is empty here and on the server, B holds all seven");

    // 2. Clean tasks merged into a local list during C's pull: their server
    //    deletes must still go out, or the next pull brings them back to C.
    const L = await db.listCreate("Local");
    const staleC = rawDb.prepare(`SELECT * FROM tasks WHERE list_id = ?`).all(C.id);
    await db.listMergeInto(C.id, L.id);
    if (persist) await persist();
    staleOnce(rawDb, "SELECT * FROM tasks WHERE list_id = ?", C.id, staleC);
    await caldav.syncAccount(acc, { onlyListId: C.id });
    await caldav.syncAccount(acc, { onlyListId: C.id });
    const backInC = (await db.tasksByList(C.id)).length;
    check(backInC === 0 && (await files("cc", "ics")) === 0 && (await db.tasksByList(L.id)).length === 3, `merged into a local list during the pull: the server copies are deleted, nothing comes back (${backInC} back in C)`);

    // 3. A contact with an unsent edit moved to another book during KA's pull.
    const kim = rawDb.prepare(`SELECT id FROM contacts WHERE carddav_uid = 'k@test'`).get();
    await db.contactUpdate(kim.id, { org: "Edited here" });
    const staleK = rawDb.prepare(`SELECT * FROM contacts WHERE address_book_id = ?`).all(KA.id);
    await db.contactUpdate(kim.id, { address_book_id: KB.id });
    if (persist) await persist();
    staleOnce(rawDb, "SELECT * FROM contacts WHERE address_book_id = ?", KA.id, staleK);
    await carddav.syncAccountContacts(acc, KA.id);
    const kimNow = await db.contactGet(kim.id);
    check(conflicted() === 0 && kimNow.address_book_id === KB.id && kimNow.org === "Edited here", `contact moved during the pull: its edit kept, no conflicted copy (${kimNow.org})`);
    for (let i = 0; i < 2; i++) await carddav.syncAccountContacts(acc);
    check((await files("ka", "vcf")) === 0 && (await files("kb", "vcf")) === 1, "then: the card is in the new book only");
  } finally {
    await srv.stop();
  }
}

try {
  // One bundle, so the test's database handle is the one the sync uses.
  const el = resolve(here, "../electron").replace(/\\/g, "/");
  const deskEntry = join(out, "desk-entry.ts");
  writeFileSync(deskEntry, `export * as caldav from "${el}/caldav.ts";\nexport * as carddav from "${el}/carddav.ts";\nexport * as db from "${el}/db.ts";\n`);
  const deskFile = join(out, "desk.mjs");
  await build({ input: deskEntry, platform: "node", plugins: [electronStub], external: [/^node:/], output: { file: deskFile, format: "esm", exports: "named" }, logLevel: "silent" });
  const D = await import(pathToFileURL(deskFile).href);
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
