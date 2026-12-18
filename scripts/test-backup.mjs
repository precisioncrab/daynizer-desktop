// Tests for the backup .zip (src/cleanup/lib/zip.js, backup.js): every file
// comes back byte for byte through Python's zipfile (CRC checked), names
// with accents survive, books with the same name get "(2)", empty books are
// left out, every card ends in CRLF. Run from the repo root: node scripts/test-backup.mjs
import { makeZip } from "../src/cleanup/lib/zip.js";
import { booksBackupFiles, safeFileName } from "../src/cleanup/lib/backup.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failures = 0;
const check = (cond, label) => { console.log(`${cond ? "ok:  " : "FAIL:"} ${label}`); if (!cond) failures++; };

const card = (n) => `BEGIN:VCARD\nVERSION:3.0\nUID:${n}\nFN:${n}\nEND:VCARD`;
const books = [
  { name: "My Contacts", contacts: [{ vCard: card("Zoë Müller") }, { vCard: card("Bob") + "\r\n" }] },
  { name: "My Contacts", contacts: [{ vCard: card("Carol") }] },
  { name: "Empty", contacts: [] },
  { name: "Work: A/B?", contacts: [{ vCard: card("Dan") }] },
];
const { files, books: nBooks, contacts } = booksBackupFiles(books, "Contacts/");
check(nBooks === 3 && contacts === 4, `3 books and 4 contacts counted (${nBooks}, ${contacts})`);
check(JSON.stringify(files.map((f) => f.name)) === JSON.stringify(["Contacts/My Contacts.vcf", "Contacts/My Contacts (2).vcf", "Contacts/Work A B.vcf"]), `file names (${files.map((f) => f.name)})`);
check(files[0].text === "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:Zoë Müller\r\nFN:Zoë Müller\r\nEND:VCARD\r\nBEGIN:VCARD\r\nVERSION:3.0\r\nUID:Bob\r\nFN:Bob\r\nEND:VCARD\r\n", "cards joined, CRLF line ends, one CRLF after each");
check(safeFileName("  ..  ") === "Address book", "a name of only dots becomes the fallback");

const all = [...files, { name: "Lists/Café list.ics", text: "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n" }];
const dir = mkdtempSync(join(tmpdir(), "daynizer-backup-test-"));
try {
  const zipPath = join(dir, "b.zip");
  writeFileSync(zipPath, makeZip(all));
  const py = `import zipfile,json,sys\nz=zipfile.ZipFile(sys.argv[1])\nprint(json.dumps({"bad":z.testzip(),"files":{i.filename:z.read(i).decode("utf-8") for i in z.infolist()}}))`;
  const res = JSON.parse(execFileSync("python", ["-I", "-c", py, zipPath], { encoding: "utf8" }));
  check(res.bad === null, "Python's zipfile finds no CRC errors");
  check(all.every((f) => res.files[f.name] === f.text), "every file comes back exactly, accented names included");
  check(Object.keys(res.files).length === all.length, "no extra files");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} check(s) FAILED` : "\nall checks passed");
process.exit(failures ? 1 : 0);
