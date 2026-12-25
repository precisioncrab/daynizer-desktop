// Fable review 2026-12-16, smaller items: Undo in the Contacts tab's clean-up
// tools, for a contact it deleted, made a new contact from the old card. The
// deleted one stayed behind as a pending server delete, so the next sync
// deleted the server's card and sent the new one under another name (or the
// server refused it while the old one was still there): the contact went away
// and came back on every other device, with a new id here. Now making a card
// whose UID is that of a contact deleted here and not yet deleted on the
// server brings that contact back instead, with its id and its server copy.
// One throwaway Radicale server over https per run. Never touches a real server.
// Run from the repo root: node scripts/test-undo-contact-delete.mjs
import { build } from "rolldown";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startRadicale } from "./radicale-test-server.mjs";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
process.removeAllListeners("warning");

const here = import.meta.dirname;
const out = mkdtempSync(join(tmpdir(), "daynizer-undo-contact-test-"));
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
const vcard = (uid, name) => ["BEGIN:VCARD", "VERSION:3.0", `UID:${uid}`, `FN:${name}`, `N:${name};;;;`, "END:VCARD", ""].join(CRLF);

async function req(srv, user, method, path, body, headers = {}) {
  const r = await fetch(new URL(path, srv.url), {
    method, body,
    headers: { Authorization: "Basic " + Buffer.from(`${user}:pw`).toString("base64"), ...(body != null ? { "Content-Length": String(Buffer.byteLength(body)) } : {}), ...headers }
  });
  return { status: r.status, text: await r.text() };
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
  const { carddav, db, rawDb } = api;
  const srv = await startRadicale({ users: { u: "pw" }, tls: true });
  try {
    await seedBook(srv, "u", "book", { "a.vcf": vcard("a@test", "Alice"), "b.vcf": vcard("b@test", "Bob") });
    const acc = await db.accountCreate({ label: "Radicale (test)", server_url: srv.url, carddav_url: srv.url, username: "u", password_enc: Buffer.from("pw").toString("base64"), principal_url: null });
    const book = await db.addressBookCreate("Book");
    await carddav.linkAddressBook(book.id, acc.id, `${srv.url}u/book/`);
    await carddav.syncAccountContacts(acc);
    const alice = rawDb.prepare(`SELECT id FROM contacts WHERE carddav_uid = 'a@test'`).get();
    check(!!alice, "Alice came in from the server");
    const [before] = await carddav.contactsVCards([alice.id]);

    // The clean-up tools delete her (history.js deleteCard), then Undo makes her
    // again from the card it kept (createWithFallback: api.create(book, before)).
    await db.contactDelete(alice.id);
    const back = await carddav.contactCreateFromVCard(book.id, before.vcf);
    check(back.id === alice.id, `Undo brings the deleted contact back, same id (${back.id === alice.id ? "same" : "a new contact"})`);
    const live = () => rawDb.prepare(`SELECT id FROM contacts WHERE address_book_id = ? AND deleted = 0 AND (carddav_uid = 'a@test' OR raw_vcard LIKE '%UID:a@test%')`).all(book.id);
    check(live().length === 1, `one Alice here (${live().length})`);

    const res = await carddav.syncAccountContacts(acc);
    const errors = res.flatMap((r) => r.errors);
    check(errors.length === 0, `the next sync has no errors (${errors.join("; ") || "none"})`);
    check(await onServer(srv, "u/book/a.vcf"), "her card is still on the server, where it was");
    const list = await req(srv, "u", "PROPFIND", "u/book/", null, { Depth: "1" });
    const cards = (list.text.match(/\.vcf</g) || []).length;
    check(cards === 2, `the server holds two cards, no second Alice (${cards})`);
    check(live().length === 1, `still one Alice here after the sync (${live().length})`);
    await carddav.syncAccountContacts(acc);
    check(live().length === 1 && (await onServer(srv, "u/book/a.vcf")), "and after one more sync");

    // A card whose delete already reached the server is made new, as before.
    const bob = rawDb.prepare(`SELECT id FROM contacts WHERE carddav_uid = 'b@test'`).get();
    const [bobCard] = await carddav.contactsVCards([bob.id]);
    await db.contactDelete(bob.id);
    await carddav.syncAccountContacts(acc);
    check(!(await onServer(srv, "u/book/b.vcf")), "Bob's delete reached the server");
    const bobBack = await carddav.contactCreateFromVCard(book.id, bobCard.vcf);
    await carddav.syncAccountContacts(acc);
    const bobs = rawDb.prepare(`SELECT id FROM contacts WHERE address_book_id = ? AND deleted = 0 AND fn = 'Bob'`).all(book.id);
    check(!!bobBack.id && bobs.length === 1, `Undo after the server delete makes him again (${bobs.length})`);

    // The card Undo makes again can match the delete a move left (re-review of
    // round 3): Carol moved to a second book whose copy is not stored yet, then
    // a card with her UID is made in the first book. The row brought back is a
    // live contact, no longer a move: deleted later, its delete goes out at
    // once instead of waiting for the moved copy (independent review
    // 2026-12-24, round 4 item 2).
    await req(srv, "u", "PUT", "u/book/c.vcf", vcard("c@test", "Carol"), { "Content-Type": "text/vcard" });
    await seedBook(srv, "u", "book2", {});
    const book2 = await db.addressBookCreate("Book 2");
    await carddav.linkAddressBook(book2.id, acc.id, `${srv.url}u/book2/`);
    await carddav.syncAccountContacts(acc, book.id);
    const carol = rawDb.prepare(`SELECT id FROM contacts WHERE carddav_uid = 'c@test'`).get();
    const [carolCard] = await carddav.contactsVCards([carol.id]);
    await db.contactUpdate(carol.id, { address_book_id: book2.id });
    const revived = await carddav.contactCreateFromVCard(book.id, carolCard.vcf);
    const row = rawDb.prepare(`SELECT moved_to, deleted FROM contacts WHERE id = ?`).get(revived.id);
    check(revived.id !== carol.id && row.deleted === 0 && row.moved_to == null, `Undo over a move's waiting delete: a live contact, no longer a move (moved_to ${row.moved_to ?? "cleared"})`);
    await db.contactDelete(revived.id);
    await carddav.syncAccountContacts(acc, book.id);
    check(!(await onServer(srv, "u/book/c.vcf")), "deleted again: its delete goes out without waiting for the moved copy");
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
