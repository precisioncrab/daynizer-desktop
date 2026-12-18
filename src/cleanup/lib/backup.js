/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Backups of address books: one .vcf per address book, each card exactly as
 * the book holds it, so any address book, phone or server can import them.
 */

import { makeZip } from "./zip.js";

/** A name that's safe as a file name on Windows, macOS and Linux. */
export function safeFileName(name, fallback = "Address book") {
  const clean = String(name ?? "").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().replace(/[. ]+$/, "");
  return clean || fallback;
}

/** "2026-12-16", this computer's date. */
export function todayStamp(d = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Gives each name in `names` once: a repeat becomes "Name (2)". */
function uniqueNames(names) {
  const seen = new Map();
  return names.map((n) => {
    const key = n.toLowerCase();
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    return count === 1 ? n : `${n} (${count})`;
  });
}

/**
 * One .vcf file per address book that has contacts.
 * @param {{ name: string, contacts: { vCard: string }[] }[]} books
 * @param {string} [folder] - put them in this folder inside the zip ("Contacts/")
 * @returns {{ files: { name: string, text: string }[], books: number, contacts: number }}
 */
export function booksBackupFiles(books, folder = "") {
  const withCards = books.filter((b) => b.contacts?.length);
  const names = uniqueNames(withCards.map((b) => safeFileName(b.name)));
  let contacts = 0;
  const files = withCards.map((book, i) => {
    contacts += book.contacts.length;
    const text = book.contacts
      .map((c) => String(c.vCard ?? "").replace(/\r?\n/g, "\r\n").replace(/(\r\n)*$/, "\r\n"))
      .join("");
    return { name: `${folder}${names[i]}.vcf`, text };
  });
  return { files, books: withCards.length, contacts };
}

/** The zip of these files, saved as a download (the browser or Thunderbird asks where). */
export function downloadZip(files, fileName) {
  const url = URL.createObjectURL(new Blob([makeZip(files)], { type: "application/zip" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
