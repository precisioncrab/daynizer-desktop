// Independent review 2026-12-24 of round 2, S1: a contact moved to another
// address book left a delete in the old book that went out at its next sync,
// even when the new book's server refused the copy (too large, read-only): the
// card was then on no server at all. Now that delete waits until the moved copy
// is stored, as for tasks and events (finding 3), and a contact moved back
// before the old book syncs takes its waiting server copy back (M1). Desktop
// app and add-on.
// One throwaway Radicale server over https per run. Never touches a real server.
// Run from the repo root: node scripts/test-contact-move.mjs
import { build } from "rolldown";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startRadicale } from "./radicale-test-server.mjs";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
process.removeAllListeners("warning");

const here = import.meta.dirname;
const out = mkdtempSync(join(tmpdir(), "daynizer-contact-move-test-"));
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


async function run(label, api) {
  console.log(`\n--- ${label} ---`);
  const { carddav, db, rawDb, persist } = api;
  const srv = await startRadicale({ users: { u: "pw" }, tls: true, maxContentLength: 20000 });
  try {
    await seedBook(srv, "u", "ka", { "kim.vcf": vcardOf("kim@test", "Kim"), "lee.vcf": vcardOf("lee@test", "Lee") });
    await seedBook(srv, "u", "kb", {});
    const acc = await db.accountCreate({ label: "Radicale (test)", server_url: srv.url, carddav_url: srv.url, username: "u", password_enc: Buffer.from("pw").toString("base64"), principal_url: null });
    const KA = await db.addressBookCreate("KA");
    await carddav.linkAddressBook(KA.id, acc.id, `${srv.url}u/ka/`);
    const KB = await db.addressBookCreate("KB");
    await carddav.linkAddressBook(KB.id, acc.id, `${srv.url}u/kb/`);
    await carddav.syncAccountContacts(acc);
    const files = async (coll) => ((await req(srv, "u", "PROPFIND", `u/${coll}/`, null, { Depth: "1" })).text.match(/\.vcf</g) || []).length;
    const waiting = () => rawDb.prepare(`SELECT COUNT(*) AS n FROM contacts WHERE deleted = 1 AND carddav_uid IS NOT NULL`).get().n;
    const kim = rawDb.prepare(`SELECT id FROM contacts WHERE carddav_uid = 'kim@test'`).get();
    const lee = rawDb.prepare(`SELECT id FROM contacts WHERE carddav_uid = 'lee@test'`).get();

    // 1. Kim gets a note too large for the server and moves to KB: KB refuses
    //    the copy, so KA's card must stay.
    await db.contactUpdate(kim.id, { notes: "x".repeat(30000), address_book_id: KB.id });
    if (persist) await persist();
    for (let i = 0; i < 2; i++) await carddav.syncAccountContacts(acc);
    check((await files("ka")) === 2, `refused in the new book: the old card stays on the server (${await files("ka")} in the old book)`);
    check(waiting() === 1, "and its delete waits");
    check((await db.bookWaitingMoves(KA.id)) === 1, "Delete address book would say one contact still waits for it (S4)");
    // Then the note is made small again: the copy is stored, the delete goes.
    await db.contactUpdate(kim.id, { notes: "short" });
    if (persist) await persist();
    for (let i = 0; i < 2; i++) await carddav.syncAccountContacts(acc);
    check((await files("ka")) === 1 && (await files("kb")) === 1 && waiting() === 0, "once stored in the new book: the old card goes");
    check((await db.bookWaitingMoves(KA.id)) === 0, "and nothing waits for the old book any more");

    // 2. Lee moves to KB and straight back, then is edited, before any sync.
    await db.contactUpdate(lee.id, { address_book_id: KB.id });
    await db.contactUpdate(lee.id, { address_book_id: KA.id, org: "Back home" });
    if (persist) await persist();
    const errs = [];
    for (let i = 0; i < 2; i++) errs.push(...(await carddav.syncAccountContacts(acc)).flatMap((r) => r.errors));
    const lee2 = await db.contactGet(lee.id);
    const text = (await req(srv, "u", "GET", "u/ka/lee.vcf")).text;
    check(errs.length === 0 && lee2.carddav_uid === "lee@test" && lee2.dirty === 0 && text.includes("Back home"), `moved away and back: its own card is updated (${errs.join("; ") || "no errors"})`);
    check(waiting() === 0 && (await files("ka")) === 1 && (await files("kb")) === 1, "and nothing waits, no second card");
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
