// Fable review 2026-12-16, smaller items: File > Repair duplicates
// (dedupeDatabase) keeps one row per contact UID in an address book and drops
// the rest. It kept the row with the highest edit count (sequence), which can
// be a clean copy while another copy holds an edit not yet sent: the repair
// threw that edit away. Now a row with an unsent edit is kept first. Desktop
// app and add-on; no server needed.
// Run from the repo root: node scripts/test-dedupe-keeps-dirty.mjs
import { build } from "rolldown";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

process.removeAllListeners("warning");
const here = import.meta.dirname;
const out = mkdtempSync(join(tmpdir(), "daynizer-dedupe-test-"));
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

async function run(label, db, rawDb) {
  console.log(`\n--- ${label} ---`);
  const acc = await db.accountCreate({ label: "Test", server_url: "https://dav.example.test/", carddav_url: "https://dav.example.test/", username: "u", password_enc: "x", principal_url: null });
  const book = await db.addressBookCreate("Book");
  rawDb.prepare(`UPDATE address_books SET carddav_account_id = ?, carddav_addressbook_url = ? WHERE id = ?`).run(acc.id, "https://dav.example.test/u/book/", book.id);
  // The same card twice in one book (the old triplicate bug): an older copy
  // edited often and synced, and a copy with an edit not yet sent.
  const clean = await db.contactCreate({ address_book_id: book.id, fn: "Alice", carddav_uid: "a@test", carddav_href: "https://dav.example.test/u/book/a.vcf", carddav_etag: "\"1\"", dirty: 0 });
  const edited = await db.contactCreate({ address_book_id: book.id, fn: "Alice Smith (new phone)", carddav_uid: "a@test", carddav_href: "https://dav.example.test/u/book/a.vcf", carddav_etag: "\"1\"", dirty: 0 });
  rawDb.prepare(`UPDATE contacts SET sequence = 7, dirty = 0, updated_at = '2026-12-20T10:00:00.000Z' WHERE id = ?`).run(clean.id);
  rawDb.prepare(`UPDATE contacts SET sequence = 2, dirty = 1, updated_at = '2026-12-19T10:00:00.000Z' WHERE id = ?`).run(edited.id);
  const summary = await db.dedupeDatabase(false);
  const left = rawDb.prepare(`SELECT id, fn, dirty FROM contacts WHERE address_book_id = ? AND carddav_uid = 'a@test' AND deleted = 0`).all(book.id);
  check(summary.contactsRemoved === 1 && left.length === 1, `one copy left (${left.length})`);
  check(left[0]?.id === edited.id, `the copy with the unsent edit is kept (${left[0]?.fn})`);

  // Two clean copies: the most edited is kept, as before.
  const c1 = await db.contactCreate({ address_book_id: book.id, fn: "Bob", carddav_uid: "b@test", dirty: 0 });
  const c2 = await db.contactCreate({ address_book_id: book.id, fn: "Bob B", carddav_uid: "b@test", dirty: 0 });
  rawDb.prepare(`UPDATE contacts SET sequence = 1 WHERE id = ?`).run(c1.id);
  rawDb.prepare(`UPDATE contacts SET sequence = 4 WHERE id = ?`).run(c2.id);
  await db.dedupeDatabase(false);
  const bobs = rawDb.prepare(`SELECT id FROM contacts WHERE carddav_uid = 'b@test' AND deleted = 0`).all();
  check(bobs.length === 1 && bobs[0].id === c2.id, "two clean copies: the most edited one is kept");

  // Two copies, both with changes not yet sent: one is kept, and the repair
  // says the other change was dropped (independent review 2026-12-24, minor).
  const d1 = await db.contactCreate({ address_book_id: book.id, fn: "Cat", carddav_uid: "c@test", dirty: 0 });
  const d2 = await db.contactCreate({ address_book_id: book.id, fn: "Cat", carddav_uid: "c@test", dirty: 0 });
  rawDb.prepare(`UPDATE contacts SET dirty = 1, sequence = 3 WHERE id = ?`).run(d1.id);
  rawDb.prepare(`UPDATE contacts SET dirty = 1, sequence = 2 WHERE id = ?`).run(d2.id);
  const s2 = await db.dedupeDatabase(false);
  check(s2.details.some((l) => /Cat.*changes not yet sent/.test(l)), `two copies with unsent changes: the repair says one was dropped (${s2.details.join(" | ")})`);
}

try {
  const deskDb = join(out, "db.mjs");
  await build({ input: resolve(here, "../electron/db.ts"), platform: "node", plugins: [electronStub], external: [/^node:/], output: { file: deskDb, format: "esm", exports: "named" }, logLevel: "silent" });
  const D = await import(pathToFileURL(deskDb).href);
  await run("desktop", D, D.getDb());

  const entry = join(out, "entry.ts");
  const bg = resolve(here, "../thunderbird-addon/background").replace(/\\/g, "/");
  writeFileSync(entry, `export * as db from "${bg}/db.ts";\nexport * as storage from "${bg}/storage.ts";\n`);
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
  await run("add-on", A.db, await A.storage.getDb());
} catch (e) {
  failures++;
  console.log("FAIL: test crashed:", e);
} finally {
  try { rmSync(out, { recursive: true, force: true }); } catch { /* temp */ }
}
console.log(failures ? `\n${failures} check(s) FAILED` : "\nall checks passed");
process.exit(failures ? 1 : 0);
