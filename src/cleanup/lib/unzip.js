/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Read a .zip in the browser: the files our backup writes (stored) and zips
// Windows, macOS or 7-Zip remade (deflated, through DecompressionStream). Only
// what a backup needs: no encryption, no Zip64, no multi-part archives.
// Daynizer and Contacts Cleanup share this file unchanged.

const u16 = (b, i) => b[i] | (b[i + 1] << 8);
const u32 = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;

async function inflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Every file in the zip as { name, bytes }, folders left out. Throws on a file
 *  that isn't a zip, or a zip it can't read (it says which). */
export async function readZip(input) {
  const b = input instanceof Uint8Array ? input : new Uint8Array(input);
  // The end-of-central-directory record: within the last 64 KB + 22 bytes.
  let end = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--) {
    if (u32(b, i) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) throw new Error("This isn't a .zip file.");
  const count = u16(b, end + 10);
  let p = u32(b, end + 16);
  const utf8 = new TextDecoder("utf-8");
  const out = [];
  for (let n = 0; n < count; n++) {
    if (u32(b, p) !== 0x02014b50) throw new Error("The .zip is damaged (its file list can't be read).");
    const flags = u16(b, p + 8);
    const method = u16(b, p + 10);
    const csize = u32(b, p + 20);
    const nameLen = u16(b, p + 28);
    const extraLen = u16(b, p + 30);
    const commentLen = u16(b, p + 32);
    const local = u32(b, p + 42);
    const name = utf8.decode(b.subarray(p + 46, p + 46 + nameLen)).replace(/\\/g, "/");
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/")) continue;
    if (flags & 1) throw new Error(`"${name}" in the .zip is password protected.`);
    if (u32(b, local) !== 0x04034b50) throw new Error("The .zip is damaged.");
    const start = local + 30 + u16(b, local + 26) + u16(b, local + 28);
    const data = b.subarray(start, start + csize);
    if (method === 0) out.push({ name, bytes: data.slice() });
    else if (method === 8) out.push({ name, bytes: await inflate(data) });
    else throw new Error(`"${name}" in the .zip uses a compression this can't read.`);
  }
  return out;
}

/** What a backup .zip holds: every .vcf (an address book) and .ics (a list or
 *  calendar), named after its file. Other files are left out. */
export async function readBackupZip(input) {
  const utf8 = new TextDecoder("utf-8");
  const books = [];
  const lists = [];
  for (const f of await readZip(input)) {
    const base = f.name.slice(f.name.lastIndexOf("/") + 1);
    if (base.startsWith(".") || f.name.startsWith("__MACOSX/")) continue;
    const m = /^(.*)\.(vcf|vcard|ics)$/i.exec(base);
    if (!m) continue;
    const text = utf8.decode(f.bytes).replace(/^\uFEFF/, "");
    const name = m[1].trim() || "Restored";
    if (/^ics$/i.test(m[2])) {
      lists.push({ name, ics: text, count: (text.match(/^BEGIN:(VTODO|VEVENT)\r?$/gim) || []).length });
    } else {
      books.push({ name, vcf: text, count: (text.match(/^BEGIN:VCARD\r?$/gim) || []).length });
    }
  }
  return { books, lists };
}
