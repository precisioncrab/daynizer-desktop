// Independent review 2026-12-24 of round 2, S2: a row moved to another list or
// book while its upload was on its way got the old collection's server
// identity when the upload was recorded, while it sat in the new one. The new
// list then sent it as "missing" and the old one kept its copy, which its next
// pull brought back as a second item. Now recording an upload of a row that
// moved meanwhile leaves the identity off the row and a waiting delete in the
// old list for what was just stored. Desktop app and add-on, a new task, an
// edited task, a new event and a new contact. The move runs from a hook when
// the upload's PUT starts.
// One throwaway Radicale server over https per run. Never touches a real server.
// Run from the repo root: node scripts/test-move-during-upload.mjs
import { build } from "rolldown";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import https from "node:https";
import { startRadicale } from "./radicale-test-server.mjs";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
process.removeAllListeners("warning");

const here = import.meta.dirname;
const out = mkdtempSync(join(tmpdir(), "daynizer-move-upload-test-"));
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

// ---- the hook: run once when the next PUT starts (the upload is on its way) ----
let onPut = null;
const realRequest = https.request;
https.request = function (...args) {
  const opts = args.find((a) => a && typeof a === "object" && !(a instanceof URL) && a.method);
  if (onPut && opts && String(opts.method).toUpperCase() === "PUT") { const h = onPut; onPut = null; h(); }
  return realRequest.apply(this, args);
};
const fetchBefore = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (onPut && init && String(init.method || "").toUpperCase() === "PUT") { const h = onPut; onPut = null; await h(); }
  return fetchBefore(url, init);
};

async function run(label, api) {
  console.log(`\n--- ${label} ---`);
  const { caldav, carddav, db, rawDb, persist } = api;
  const srv = await startRadicale({ users: { u: "pw" }, tls: true });
  try {
    await seedCalendar(srv, "u", "aa", "A", {});
    await seedCalendar(srv, "u", "bb", "B", {});
    await seedBook(srv, "u", "ka", {});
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
    const files = async (coll, ext) => ((await req(srv, "u", "PROPFIND", `u/${coll}/`, null, { Depth: "1" })).text.match(new RegExp(`\\.${ext}<`, "g")) || []).length;
    const count = (table, col, parent) => rawDb.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${col} = ? AND deleted = 0`).get(parent).n;
    const settle = async () => { for (let i = 0; i < 3; i++) { await caldav.syncAccount(acc); await carddav.syncAccountContacts(acc); } };

    // 1. A new task uploading to A is moved to B.
    const t = await db.taskCreate({ list_id: A.id, title: "New, moved while uploading" });
    if (persist) await persist();
    onPut = async () => { await db.taskUpdate(t.id, { list_id: B.id }); };
    await caldav.syncAccount(acc, { onlyListId: A.id });
    check(onPut === null, "new task: moved while its PUT was on its way");
    const t1 = await db.taskGet(t.id);
    check(t1.list_id === B.id && !t1.caldav_uid, `new task: no server identity from A on the row in B (${t1.caldav_uid || "none"})`);
    await settle();
    check(count("tasks", "list_id", A.id) === 0 && count("tasks", "list_id", B.id) === 1 && (await files("aa", "ics")) === 0 && (await files("bb", "ics")) === 1, `new task: then in B only, here and on the server (A ${count("tasks", "list_id", A.id)}/${await files("aa", "ics")}, B ${count("tasks", "list_id", B.id)}/${await files("bb", "ics")})`);

    // 2. An edited task uploading to B is moved back to A.
    await db.taskUpdate(t.id, { notes: "edited" });
    if (persist) await persist();
    onPut = async () => { await db.taskUpdate(t.id, { list_id: A.id }); };
    await caldav.syncAccount(acc, { onlyListId: B.id });
    await settle();
    check(count("tasks", "list_id", A.id) === 1 && count("tasks", "list_id", B.id) === 0 && (await files("aa", "ics")) === 1 && (await files("bb", "ics")) === 0, `edited task: then in A only (A ${count("tasks", "list_id", A.id)}/${await files("aa", "ics")}, B ${count("tasks", "list_id", B.id)}/${await files("bb", "ics")})`);

    // 3. A new event uploading to A is moved to B.
    const e = await db.eventCreate({ list_id: A.id, title: "Event moved while uploading", start_date: "2026-12-30T15:00:00.000Z", end_date: "2026-12-30T16:00:00.000Z" });
    if (persist) await persist();
    onPut = async () => { await db.eventUpdate(e.id, { list_id: B.id }); };
    await caldav.syncAccount(acc, { onlyListId: A.id });
    await settle();
    const evA = rawDb.prepare(`SELECT COUNT(*) AS n FROM events WHERE list_id = ? AND deleted = 0`).get(A.id).n;
    check(evA === 0 && (await files("aa", "ics")) === 1, `new event: no copy left behind in A (${evA} here, ${(await files("aa", "ics")) - 1} on the server)`);

    // 4. A new contact uploading to KA is moved to KB.
    const k = await db.contactCreate({ address_book_id: KA.id, fn: "Moved while uploading" });
    if (persist) await persist();
    onPut = async () => { await db.contactUpdate(k.id, { address_book_id: KB.id }); };
    await carddav.syncAccountContacts(acc, KA.id);
    await settle();
    check(count("contacts", "address_book_id", KA.id) === 0 && count("contacts", "address_book_id", KB.id) === 1 && (await files("ka", "vcf")) === 0 && (await files("kb", "vcf")) === 1, `new contact: then in KB only (KA ${count("contacts", "address_book_id", KA.id)}/${await files("ka", "vcf")}, KB ${count("contacts", "address_book_id", KB.id)}/${await files("kb", "vcf")})`);
  } finally {
    onPut = null;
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
