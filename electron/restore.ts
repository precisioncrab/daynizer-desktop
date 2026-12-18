// File > Restore from backup... (2026-12-16): brings back the address books and
// lists of a "Back up everything" .zip. The renderer unzips it and sends the
// texts; every address book and list comes back as a NEW local one (nothing
// that exists is touched or overwritten), with new IDs, so linking it to a
// server later never collides with the originals still there.
// Keep in step with thunderbird-addon/background/restore.ts.
import {
  addressBookCreate, addressBooksAll, eventCreate, listCreate, listsAll,
  mergeRemindersFromRemote, taskCreate, taskUpdate
} from "./db.js";
import { importVCards } from "./carddav.js";
import { parseVEvent, parseVTodo, splitIcs } from "./ical.js";

export interface RestoreInput {
  books: { name: string; vcf: string }[];
  lists: { name: string; ics: string }[];
}
export interface RestoreResult {
  books: { name: string; id: string; contacts: number }[];
  lists: { name: string; id: string; tasks: number; events: number; skipped: number }[];
}

/** `name`, or "name (restored)", "name (restored 2)", ... when it is taken. */
export function freeName(name: string, taken: string[]): string {
  const used = new Set(taken.map((n) => n.toLowerCase()));
  const base = name.trim() || "Restored";
  if (!used.has(base.toLowerCase())) return base;
  for (let i = 1; ; i++) {
    const n = i === 1 ? `${base} (restored)` : `${base} (restored ${i})`;
    if (!used.has(n.toLowerCase())) return n;
  }
}

export function restoreBackup(input: RestoreInput): RestoreResult {
  const result: RestoreResult = { books: [], lists: [] };
  for (const b of input.books ?? []) {
    const book = addressBookCreate(freeName(b.name, addressBooksAll().map((x) => x.name)));
    const s = importVCards(b.vcf, { label: "", bookId: book.id, createNew: true, matchExisting: false });
    result.books.push({ name: book.name, id: book.id, contacts: s.created });
  }
  for (const l of input.lists ?? []) {
    const list = listCreate(freeName(l.name, listsAll().map((x) => x.name)));
    const r = { name: list.name, id: list.id, tasks: 0, events: 0, skipped: 0 };
    const idByUid = new Map<string, string>();
    const parentOf: [string, string][] = [];
    for (const item of splitIcs(l.ics)) {
      if (item.kind === "vtodo") {
        const p = parseVTodo(item.ics);
        if (!p) { r.skipped++; continue; }
        const t = taskCreate({
          list_id: list.id, title: p.title, notes: p.notes, due_date: p.due_date, start_date: p.start_date,
          priority: p.priority, completed: p.completed, completed_at: p.completed_at, recurrence: p.recurrence, tags: p.tags
        });
        mergeRemindersFromRemote("task", t.id, p.reminderOffsets);
        if (p.uid) idByUid.set(p.uid, t.id);
        if (p.parent_uid) parentOf.push([t.id, p.parent_uid]);
        r.tasks++;
      } else {
        const p = parseVEvent(item.ics);
        if (!p) { r.skipped++; continue; }
        const e = eventCreate({
          list_id: list.id, title: p.title, notes: p.notes, location: p.location, start_date: p.start_date,
          end_date: p.end_date, all_day: p.all_day, recurrence: p.recurrence,
          exdates: JSON.stringify(p.exdates), overrides: JSON.stringify(p.overrides), tags: p.tags
        });
        mergeRemindersFromRemote("event", e.id, p.reminderOffsets);
        r.events++;
      }
    }
    // Subtasks under their parents, once every task of the list exists.
    for (const [childId, parentUid] of parentOf) {
      const parentId = idByUid.get(parentUid);
      if (parentId && parentId !== childId) taskUpdate(childId, { parent_id: parentId });
    }
    result.lists.push(r);
  }
  return result;
}
