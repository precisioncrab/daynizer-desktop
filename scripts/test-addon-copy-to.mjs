// Tests for Copy to... in the Thunderbird add-on (thunderbird-addon/background/
// copyTo.ts), the twin of scripts/test-copy-to.mjs: the add-on's real async
// db.ts on sql.js (IndexedDB faked in memory), tsdav discovery, folder names,
// linking the copy into Daynizer, Copy everything to... run twice, plus what
// only the add-on has: http accounts refused and a missing host permission
// explained. Also the add-on's Repair duplicates (db.ts dedupeDatabase): the
// dry run changes nothing, the real run does. And moving a synced task to
// another list takes its subtasks along (db.ts taskUpdate, as on the
// desktop). Two throwaway Radicale servers
// over https (the add-on is https only). Never touches a real server.
// Run from the repo root: node scripts/test-addon-copy-to.mjs
import { build } from "rolldown";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startRadicale } from "./radicale-test-server.mjs";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
process.removeAllListeners("warning");

const here = import.meta.dirname;
const out = mkdtempSync(join(tmpdir(), "daynizer-addon-copyto-test-"));

let failures = 0;
function check(cond, label) {
  console.log(`${cond ? "ok:  " : "FAIL:"} ${label}`);
  if (!cond) failures++;
}

// ---- the background page's world: browser.*, IndexedDB, the sql.js wasm ----
const WASM_URL = "moz-extension://test/sql-wasm.wasm";
const wasm = readFileSync(resolve(here, "../node_modules/sql.js/dist/sql-wasm.wasm"));
const realFetch = globalThis.fetch;
globalThis.fetch = (url, init) =>
  String(url) === WASM_URL
    ? Promise.resolve(new Response(wasm, { status: 200, headers: { "Content-Type": "application/wasm" } }))
    : realFetch(url, init);
let granted = true;
const asked = [];
globalThis.browser = {
  runtime: { getURL: (p) => `moz-extension://test/${p}` },
  permissions: {
    contains: async ({ origins }) => { asked.push(...origins); return granted; },
    request: async () => true
  }
};
// Just enough IndexedDB for storage.ts: one store, get and put.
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

const CRLF = "\r\n";
const ics = (...l) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", ...l, "END:VCALENDAR", ""].join(CRLF);
const vcf = (...l) => ["BEGIN:VCARD", "VERSION:3.0", ...l, "END:VCARD", ""].join(CRLF);

async function req(srv, user, method, path, body, headers = {}) {
  const r = await fetch(new URL(path, srv.url), {
    method, body,
    headers: { Authorization: "Basic " + Buffer.from(`${user}:pw`).toString("base64"), ...(body != null ? { "Content-Length": String(Buffer.byteLength(body)) } : {}), ...headers }
  });
  return { status: r.status, text: await r.text() };
}
async function seed(srv, user, coll, kind, items, props) {
  const body = kind === "calendar"
    ? `<?xml version="1.0"?><c:mkcalendar xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:ic="http://apple.com/ns/ical/"><d:set><d:prop>${props}</d:prop></d:set></c:mkcalendar>`
    : `<?xml version="1.0"?><d:mkcol xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:set><d:prop><d:resourcetype><d:collection/><card:addressbook/></d:resourcetype>${props}</d:prop></d:set></d:mkcol>`;
  const m = await req(srv, user, kind === "calendar" ? "MKCALENDAR" : "MKCOL", `${user}/${coll}/`, body, { "Content-Type": "application/xml" });
  if (m.status !== 201) throw new Error(`seed ${coll}: ${m.status}`);
  for (const [name, text] of Object.entries(items)) {
    const r = await req(srv, user, "PUT", `${user}/${coll}/${name}`, text, { "Content-Type": kind === "calendar" ? "text/calendar" : "text/vcard" });
    if (r.status !== 201) throw new Error(`seed ${coll}/${name}: ${r.status} ${r.text}`);
  }
}

let src, dst;
try {
  // copyTo and db in ONE bundle, so they share the one in-memory database.
  const entry = join(out, "entry.ts");
  const bg = resolve(here, "../thunderbird-addon/background").replace(/\\/g, "/");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(entry, `export * from "${bg}/copyTo.ts";\nexport * as db from "${bg}/db.ts";\n`);
  const file = join(out, "addon-copyto.mjs");
  await build({
    input: entry,
    platform: "node",
    transform: { define: { __ADDON_EXPERIMENT__: "false", __ADDON__: "true" } },
    external: ["sql.js"], // Node loads it itself (its wasm loader needs __dirname)
    output: { file, format: "esm", exports: "named", paths: { "sql.js": pathToFileURL(resolve(here, "../node_modules/sql.js/dist/sql-wasm.js")).href } },
    logLevel: "silent"
  });
  const C = await import(pathToFileURL(file).href);
  const db = C.db;

  src = await startRadicale({ users: { src: "pw" }, tls: true });
  dst = await startRadicale({ users: { dst: "pw" }, tls: true });

  await seed(src, "src", "groceries", "calendar", {
    "p.ics": ics("BEGIN:VTODO", "UID:p@test", "DTSTAMP:20261101T120000Z", "SUMMARY:Parent", "END:VTODO"),
    "c.ics": ics("BEGIN:VTODO", "UID:c@test", "DTSTAMP:20261101T120000Z", "SUMMARY:Child", "RELATED-TO;RELTYPE=PARENT:p@test", "END:VTODO")
  }, '<d:displayname>Groceries</d:displayname><ic:calendar-color>#22AA44FF</ic:calendar-color><c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set>');
  await seed(src, "src", "home", "calendar", {
    "e.ics": ics("BEGIN:VEVENT", "UID:e@test", "DTSTAMP:20261101T120000Z", "DTSTART:20261201T150000Z", "SUMMARY:Event", "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT5M", "END:VALARM", "END:VEVENT")
  }, '<d:displayname>Home</d:displayname><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>');
  await seed(src, "src", "contacts", "addressbook", {
    "a.vcf": vcf("UID:a@test", "FN:Alice", "PHOTO;ENCODING=b;TYPE=JPEG:" + Buffer.alloc(3000, 9).toString("base64")),
    "b.vcf": vcf("UID:b@test", "FN:Bob")
  }, "<d:displayname>My Contacts</d:displayname>");

  // Accounts as the add-on's Settings makes them (encodePassword: base64 of UTF-8).
  const enc = (p) => Buffer.from(p, "utf8").toString("base64");
  const sAcc = await db.accountCreate({ label: "Synology (test)", server_url: src.url, username: "src", password_enc: enc("pw"), principal_url: null });
  await db.accountUpdate(sAcc.id, { carddav_url: src.url });
  const tAcc = await db.accountCreate({ label: "Radicale (test)", server_url: dst.url, username: "dst", password_enc: enc("pw"), principal_url: null });
  await db.accountUpdate(tAcc.id, { carddav_url: dst.url });

  const groceries = await db.listCreate("Groceries", "#22aa44");
  await db.listUpdate(groceries.id, { caldav_account_id: sAcc.id, caldav_calendar_url: `${src.url}src/groceries/` });
  const book = await db.addressBookCreate("My Contacts");
  await db.addressBookUpdate(book.id, { carddav_account_id: sAcc.id, carddav_addressbook_url: `${src.url}src/contacts/` });

  // ---- one list: plan, new collection, linked into Daynizer ----
  const plan = await C.copyPlan("calendar", groceries.id, tAcc.id);
  check(plan.sourceName === "Groceries" && plan.collections.length === 0 && plan.sameFolderUrl === null, `plan on an empty target (${JSON.stringify(plan)})`);
  check(asked.includes("https://127.0.0.1/*"), `host permission checked without the port (${[...new Set(asked)].join(", ")})`);
  const progress = [];
  const o1 = await C.copyOne("calendar", groceries.id, tAcc.id, null, (p) => progress.push(p));
  check(!o1.error && o1.report.copied === 2 && o1.report.complete && o1.report.targetUrl === `${dst.url}dst/groceries/`, `list copied into a new folder with the source's name (${o1.error ?? o1.report.targetUrl})`);
  check(progress.length > 0 && progress.every((p) => p.collection === "Groceries"), "progress names the list");
  const linked = (await db.listsAll()).find((l) => l.id === o1.linkedId);
  check(linked && linked.caldav_account_id === tAcc.id && linked.caldav_calendar_url === `${dst.url}dst/groceries/` && linked.name === "Groceries" && linked.color === "#22aa44",
    "the copy is a new Daynizer list on the target account, same name and color");
  const child = await req(dst, "dst", "GET", "dst/groceries/c.ics");
  check(child.status === 200 && /RELATED-TO;RELTYPE=PARENT:p@test/.test(child.text), "the subtask keeps its RELATED-TO on the target");

  // ---- again: offers the earlier copy; copying into it adds nothing ----
  const plan2 = await C.copyPlan("calendar", groceries.id, tAcc.id);
  check(plan2.sameFolderUrl === `${dst.url}dst/groceries/`, "second plan offers the earlier copy (same folder name)");
  const o2 = await C.copyOne("calendar", groceries.id, tAcc.id, plan2.sameFolderUrl, () => {});
  check(!o2.error && o2.report.copied === 0 && o2.report.already === 2 && o2.linkedId === o1.linkedId, "copying into it again: 2 already there, same Daynizer list reused");

  // ---- address book (one card with a photo) ----
  const o3 = await C.copyOne("addressbook", book.id, tAcc.id, null, () => {});
  check(!o3.error && o3.report.copied === 2 && o3.report.complete, "address book copied");
  const tBook = (await db.addressBooksAll()).find((b) => b.id === o3.linkedId);
  check(tBook && tBook.carddav_account_id === tAcc.id && tBook.name === "My Contacts", "the copy is a new Daynizer address book on the target account");
  const alice = await req(dst, "dst", "GET", "dst/contacts/a.vcf");
  check(alice.status === 200 && /PHOTO/i.test(alice.text), "the contact photo arrived");

  // A new address book with the name typed in Copy to... (folder from that name).
  const oN = await C.copyOne("addressbook", book.id, tAcc.id, null, () => {}, "Copy test");
  const nBook = (await db.addressBooksAll()).find((b) => b.id === oN.linkedId);
  check(!oN.error && oN.report.complete && oN.report.createdTarget && nBook?.name === "Copy test" && /\/dst\/copy-test\/$/.test(nBook.carddav_addressbook_url), `a named copy gets that name and folder (${nBook?.name}, ${nBook?.carddav_addressbook_url})`);
  const prop = await req(dst, "dst", "PROPFIND", "dst/copy-test/", '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:displayname/></d:prop></d:propfind>', { Depth: "0", "Content-Type": "application/xml" });
  check(/<[^>]*displayname>Copy test</.test(prop.text), "the server shows the new name");

  // ---- Copy everything to... twice ----
  const all = await C.copyAllPlan(sAcc.id, tAcc.id);
  const byName = Object.fromEntries(all.map((i) => [i.name, i]));
  check(all.length === 3 && byName.Groceries?.existingTargetUrl === `${dst.url}dst/groceries/` && byName.Home?.existingTargetUrl === null,
    `copy-all plan lists every calendar and book, and which already exist (${JSON.stringify(all.map((i) => [i.name, !!i.existingTargetUrl]))})`);
  const items = all.map(({ kind, url, name }) => ({ kind, url, name }));
  const outs = await C.copyAll(sAcc.id, tAcc.id, items, () => {});
  const r = Object.fromEntries(outs.map((o) => [o.sourceName, o]));
  check(outs.every((o) => !o.error && o.report.complete) && r.Home.report.copied === 1 && r.Home.report.createdTarget, `copy-all: complete, Home made new (${outs.map((o) => o.error ?? "ok").join(", ")})`);
  const outs2 = await C.copyAll(sAcc.id, tAcc.id, items, () => {});
  check(outs2.every((o) => !o.error && o.report.copied === 0 && !o.report.createdTarget), "second copy-all copies nothing and makes no new folders");

  // ---- add-on only: missing host permission, http account, certificate hint ----
  granted = false;
  let threw = null;
  try { await C.copyPlan("calendar", groceries.id, tAcc.id); } catch (e) { threw = e; }
  check(threw && /Allow access/.test(threw.message) && /127\.0\.0\.1/.test(threw.message), `missing host permission explained (${threw?.message})`);
  granted = true;
  await db.accountUpdate(tAcc.id, { server_url: dst.url.replace("https:", "http:") });
  threw = null;
  try { await C.copyOne("calendar", groceries.id, tAcc.id, null, () => {}); } catch (e) { threw = e; }
  check(threw && /https:\/\//.test(threw.message), "an http:// target account is refused");
  await db.accountUpdate(tAcc.id, { server_url: dst.url });
  await db.accountUpdate(sAcc.id, { server_url: "https://127.0.0.1:1/", carddav_url: "https://127.0.0.1:1/" });
  await db.listUpdate(groceries.id, { caldav_calendar_url: "https://127.0.0.1:1/src/groceries/" });
  const down = await C.copyOne("calendar", groceries.id, tAcc.id, null, () => {});
  check(down.error && !down.report, `an unreachable source is reported, nothing made (${down.error})`);

  // ---- Repair duplicates: two Daynizer lists on one collection ----
  const dup = await db.listCreate("Groceries copy");
  await db.listUpdate(dup.id, { caldav_account_id: tAcc.id, caldav_calendar_url: `${dst.url}dst/groceries` });
  const before = (await db.listsAll()).map((l) => `${l.name}|${l.caldav_calendar_url}`).sort().join(";");
  const preview = await db.dedupeDatabase(true);
  const afterPreview = (await db.listsAll()).map((l) => `${l.name}|${l.caldav_calendar_url}`).sort().join(";");
  check(preview.listsMerged === 1 && preview.listsRenamedLocal >= 1, `repair preview finds the duplicate list (${JSON.stringify(preview.details)})`);
  check(before === afterPreview, "repair preview changes nothing");
  const done = await db.dedupeDatabase(false);
  const linkedNow = (await db.listsAll()).filter((l) => l.caldav_account_id === tAcc.id && /dst\/groceries\/?$/.test(l.caldav_calendar_url ?? ""));
  check(done.listsMerged === 1 && linkedNow.length === 1 && (await db.listsAll()).some((l) => / \(local\)$/.test(l.name)), "repair keeps one synced list and marks the other (local)");
  const again = await db.dedupeDatabase(false);
  check(again.listsMerged === 0, "repair is idempotent");

  // ---- moving a synced parent to another list takes its subtasks along ----
  const listA = await db.listCreate("A");
  const listB = await db.listCreate("B");
  const parent = await db.taskCreate({ list_id: listA.id, title: "Parent", caldav_uid: "par@test", caldav_href: "/a/par.ics", caldav_etag: "e1" });
  const kid = await db.taskCreate({ list_id: listA.id, title: "Kid", parent_id: parent.id, caldav_uid: "kid@test", caldav_href: "/a/kid.ics", caldav_etag: "e2" });
  const grandkid = await db.taskCreate({ list_id: listA.id, title: "Grandkid", parent_id: kid.id });
  await db.taskUpdate(parent.id, { list_id: listB.id });
  const moved = await Promise.all([parent.id, kid.id, grandkid.id].map((i) => db.taskGet(i)));
  check(moved.every((t) => t.list_id === listB.id && t.dirty === 1), "parent, subtask and sub-subtask all moved to the new list, marked to push");
  check(moved[0].caldav_uid === null && moved[1].caldav_uid === null, "synced ones lose their old server identity (recreated on the new list)");
  const leftOnA = (await db.tasksByListWithUid(listA.id));
  check(leftOnA.get("par@test")?.deleted === 1 && leftOnA.get("kid@test")?.deleted === 1, "tombstones on the old list remove the old server objects on the next sync");
} catch (e) {
  failures++;
  console.log("FAIL: test crashed:", e);
} finally {
  await src?.stop();
  await dst?.stop();
  try { rmSync(out, { recursive: true, force: true }); } catch { /* temp */ }
}
console.log(failures ? `\n${failures} check(s) FAILED` : "\nall checks passed");
process.exit(failures ? 1 : 0);
