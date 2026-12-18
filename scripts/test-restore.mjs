// Tests for File > Restore from backup (2026-12-16): src/cleanup/lib/unzip.js
// reads our own stored .zip and a deflated one Python makes (as Windows'
// "Compress to ZIP" would), and restoreBackup (electron/restore.ts and the
// add-on's copy) brings every address book and list back as a NEW local one:
// all contacts even when the same UIDs are in another book, names that are
// taken get "(restored)", subtasks nest under their parents, a recurring
// event keeps its changed occurrence, reminders come back, nothing that
// existed changes. Run from the repo root: node scripts/test-restore.mjs
import { build } from "rolldown";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { makeZip } from "../src/cleanup/lib/zip.js";
import { readBackupZip, readZip } from "../src/cleanup/lib/unzip.js";

process.removeAllListeners("warning");
const here = import.meta.dirname;
const out = mkdtempSync(join(tmpdir(), "daynizer-restore-test-"));
process.env.DAYNIZER_TEST_USERDATA = join(out, "userData");

let failures = 0;
const check = (cond, label) => { console.log(`${cond ? "ok:  " : "FAIL:"} ${label}`); if (!cond) failures++; };

const CRLF = "\r\n";
const card = (uid, name, email) => ["BEGIN:VCARD", "VERSION:3.0", `UID:${uid}`, `FN:${name}`, `N:${name};;;;`, `EMAIL:${email}`, "END:VCARD"].join(CRLF);
const vcf = [card("a@x", "Alice", "a@x.com"), card("b@x", "Bob", "b@x.com"), card("c@x", "Zoë Müller", "z@x.com")].join(CRLF) + CRLF;
const ics = [
  "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
  "BEGIN:VTIMEZONE", "TZID:America/New_York",
  "BEGIN:STANDARD", "DTSTART:19701101T020000", "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU", "TZOFFSETFROM:-0400", "TZOFFSETTO:-0500", "END:STANDARD",
  "BEGIN:DAYLIGHT", "DTSTART:19700308T020000", "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU", "TZOFFSETFROM:-0500", "TZOFFSETTO:-0400", "END:DAYLIGHT",
  "END:VTIMEZONE",
  "BEGIN:VTODO", "UID:child@x", "DTSTAMP:20261201T120000Z", "SUMMARY:Child task", "RELATED-TO;RELTYPE=PARENT:parent@x", "END:VTODO",
  "BEGIN:VTODO", "UID:parent@x", "DTSTAMP:20261201T120000Z", "SUMMARY:Parent task", "DUE;VALUE=DATE:20261220",
  "BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:x", "TRIGGER;RELATED=END:-PT60M", "END:VALARM", "END:VTODO",
  "BEGIN:VTODO", "UID:done@x", "DTSTAMP:20261201T120000Z", "SUMMARY:Done task", "STATUS:COMPLETED", "COMPLETED:20261201T130000Z", "END:VTODO",
  "BEGIN:VEVENT", "UID:weekly@x", "DTSTAMP:20261201T120000Z", "DTSTART;TZID=America/New_York:20261207T090000", "DTEND;TZID=America/New_York:20261207T100000", "RRULE:FREQ=WEEKLY", "SUMMARY:Weekly", "END:VEVENT",
  "BEGIN:VEVENT", "UID:weekly@x", "DTSTAMP:20261201T120000Z", "RECURRENCE-ID;TZID=America/New_York:20261214T090000", "DTSTART;TZID=America/New_York:20261214T110000", "DTEND;TZID=America/New_York:20261214T120000", "SUMMARY:Weekly (moved)", "END:VEVENT",
  "END:VCALENDAR", ""
].join(CRLF);

// ---- the zip reader ----
const stored = makeZip([{ name: "Contacts/Café book.vcf", text: vcf }, { name: "Lists/Groceries.ics", text: ics }, { name: "notes.txt", text: "x" }]);
const back = await readBackupZip(stored);
check(back.books.length === 1 && back.books[0].name === "Café book" && back.books[0].vcf === vcf && back.books[0].count === 3, "our stored .zip: the address book comes back exactly, accented name kept, 3 cards counted");
check(back.lists.length === 1 && back.lists[0].name === "Groceries" && back.lists[0].ics === ics && back.lists[0].count === 5, `our stored .zip: the list comes back exactly, 5 items counted (${back.lists[0]?.count})`);
const pyZip = join(out, "deflated.zip");
writeFileSync(join(out, "a.vcf"), vcf);
writeFileSync(join(out, "b.ics"), ics);
execFileSync("python", ["-I", "-c", "import zipfile,sys\nz=zipfile.ZipFile(sys.argv[1],'w',zipfile.ZIP_DEFLATED)\nz.write(sys.argv[2],'Backup/Contacts/Book.vcf')\nz.write(sys.argv[3],'Backup/Lists/Groceries.ics')\nz.close()", pyZip, join(out, "a.vcf"), join(out, "b.ics")]);
const deflated = await readBackupZip(readFileSync(pyZip));
check(deflated.books[0]?.vcf === vcf && deflated.lists[0]?.ics === ics, "a deflated .zip (as Windows or Python make) reads the same");
let threw = null;
try { await readZip(new TextEncoder().encode("not a zip at all")); } catch (e) { threw = e.message; }
check(threw === "This isn't a .zip file.", "a file that isn't a zip says so");

// ---- restore, both apps ----
async function run(label, api) {
  console.log(`\n--- ${label} ---`);
  const { db, restore, rawDb } = api;
  // Already here: a book with Alice's UID (a restore must still bring her back) and a list named Groceries.
  const existingBook = await db.addressBookCreate("Café book");
  await db.contactCreate({ address_book_id: existingBook.id, fn: "Alice", carddav_uid: "a@x", emails: JSON.stringify([{ value: "a@x.com" }]) });
  const existingList = await db.listCreate("Groceries");
  await db.taskCreate({ list_id: existingList.id, title: "Milk" });

  const r = await restore.restoreBackup({ books: back.books.map(({ name, vcf }) => ({ name, vcf })), lists: back.lists.map(({ name, ics }) => ({ name, ics })) });
  check(r.books.length === 1 && r.books[0].name === "Café book (restored)" && r.books[0].contacts === 3, `a new address book "Café book (restored)" with all 3 contacts (${JSON.stringify(r.books)})`);
  check(r.lists.length === 1 && r.lists[0].name === "Groceries (restored)" && r.lists[0].tasks === 3 && r.lists[0].events === 1 && r.lists[0].skipped === 0, `a new list "Groceries (restored)" with 3 tasks and 1 event (${JSON.stringify(r.lists)})`);

  const contacts = rawDb.prepare("SELECT * FROM contacts WHERE address_book_id = ? ORDER BY fn").all(r.books[0].id);
  check(contacts.map((c) => c.fn).join(",") === "Alice,Bob,Zoë Müller", `the contacts are Alice, Bob, Zoë Müller (${contacts.map((c) => c.fn)})`);
  check(contacts.every((c) => !c.carddav_uid && !c.carddav_href && !/^UID[;:]/m.test(c.raw_vcard)), "restored contacts are local, without the old UIDs");
  check(rawDb.prepare("SELECT count(*) n FROM contacts WHERE address_book_id = ?").get(existingBook.id).n === 1, "the existing address book is untouched");

  const tasks = rawDb.prepare("SELECT * FROM tasks WHERE list_id = ?").all(r.lists[0].id);
  const byTitle = Object.fromEntries(tasks.map((t) => [t.title, t]));
  check(byTitle["Child task"]?.parent_id === byTitle["Parent task"]?.id, "the subtask is under its parent (it came first in the file)");
  check(byTitle["Done task"]?.completed === 1, "a completed task stays completed");
  check(tasks.every((t) => !t.caldav_uid && !t.caldav_href), "restored tasks are local, without the old UIDs");
  const rem = rawDb.prepare("SELECT offset_minutes FROM reminders WHERE owner_type = 'task' AND owner_id = ?").all(byTitle["Parent task"].id).map((x) => x.offset_minutes);
  check(rem.includes(60), `the parent's 1-hour reminder came back (${rem})`);
  const ev = rawDb.prepare("SELECT * FROM events WHERE list_id = ?").all(r.lists[0].id);
  check(ev.length === 1 && ev[0].recurrence && JSON.parse(ev[0].overrides).length === 1, "the weekly event keeps its rule and its moved occurrence");
  check(rawDb.prepare("SELECT count(*) n FROM tasks WHERE list_id = ?").get(existingList.id).n === 1, "the existing list is untouched");

  const again = await restore.restoreBackup({ books: [{ name: "Café book", vcf }], lists: [] });
  check(again.books[0].name === "Café book (restored 2)", `a second restore gets "(restored 2)" (${again.books[0].name})`);
}

const electronStub = {
  name: "electron-stub",
  resolveId(id) { return id === "electron" ? "\0electron-stub" : null; },
  load(id) {
    if (id !== "\0electron-stub") return null;
    return `export const app = { getPath: () => process.env.DAYNIZER_TEST_USERDATA, isPackaged: false };
export const safeStorage = { isEncryptionAvailable: () => false };`;
  }
};

// The add-on background page's world: browser.*, IndexedDB, sql.js wasm.
const WASM_URL = "moz-extension://test/sql-wasm.wasm";
const wasm = readFileSync(resolve(here, "../node_modules/sql.js/dist/sql-wasm.wasm"));
const realFetch = globalThis.fetch;
globalThis.fetch = (url, init) =>
  String(url) === WASM_URL ? Promise.resolve(new Response(wasm, { status: 200, headers: { "Content-Type": "application/wasm" } })) : realFetch(url, init);
globalThis.browser = { runtime: { getURL: (p) => `moz-extension://test/${p}` }, permissions: { contains: async () => true, request: async () => true } };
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
        const tx = { objectStore: () => ({ get: (k) => idbRequest(() => idbData.get(k)), put: (v, k) => { idbData.set(k, v); queueMicrotask(() => tx.oncomplete?.()); return {}; } }) };
        return tx;
      }
    };
    return idbRequest(() => db);
  }
};

try {
  const el = resolve(here, "../electron").replace(/\\/g, "/");
  const deskEntry = join(out, "desk-entry.ts");
  writeFileSync(deskEntry, `export * as db from "${el}/db.ts";\nexport * as restore from "${el}/restore.ts";\n`);
  const deskFile = join(out, "desk.mjs");
  await build({ input: deskEntry, platform: "node", plugins: [electronStub], external: [/^node:/], output: { file: deskFile, format: "esm" }, logLevel: "silent" });
  const D = await import(pathToFileURL(deskFile).href);
  await run("desktop", { db: D.db, restore: D.restore, rawDb: D.db.getDb() });

  const bg = resolve(here, "../thunderbird-addon/background").replace(/\\/g, "/");
  const entry = join(out, "entry.ts");
  writeFileSync(entry, `export * as db from "${bg}/db.ts";\nexport * as restore from "${bg}/restore.ts";\nexport * as storage from "${bg}/storage.ts";\n`);
  const addonFile = join(out, "addon.mjs");
  await build({ input: entry, platform: "node", transform: { define: { __ADDON_EXPERIMENT__: "false", __ADDON__: "true" } }, external: ["sql.js"], output: { file: addonFile, format: "esm", paths: { "sql.js": pathToFileURL(resolve(here, "../node_modules/sql.js/dist/sql-wasm.js")).href } }, logLevel: "silent" });
  const A = await import(pathToFileURL(addonFile).href);
  const saves = () => idbData.size;
  await run("add-on", { db: A.db, restore: A.restore, rawDb: await A.storage.getDb() });
  // batchWrites: a restore inside it leaves the stored copy current at the end.
  await A.storage.batchWrites(() => A.restore.restoreBackup({ books: [{ name: "Batch", vcf }], lists: [] }));
  const stored = idbData.values().next().value;
  check(saves() === 1 && stored && Buffer.from(stored).includes(Buffer.from("Batch")), "the add-on's saved copy holds a restore made inside batchWrites");
} catch (e) {
  failures++;
  console.log("FAIL: crashed:", e?.stack || e);
} finally {
  try { rmSync(out, { recursive: true, force: true }); } catch { /* the desktop database is still open */ }
}
console.log(failures ? `\n${failures} check(s) FAILED` : "\nall checks passed");
process.exit(failures ? 1 : 0);
