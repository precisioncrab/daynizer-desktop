import { DatabaseSync } from "node:sqlite";
// Default-import + destructure: rrule's Node entry is a UMD/CJS bundle whose
// named exports aren't statically detectable by Node's ESM interop.
import rrulePkg from "rrule";
const { RRule } = rrulePkg;
import { app } from "electron";
import path from "node:path";
import fs from "node:fs";
import { nanoid } from "nanoid";

export interface TaskList {
  id: string;
  name: string;
  color: string;
  sort_order: number;
  caldav_account_id: string | null;
  caldav_calendar_url: string | null;
  caldav_ctag: string | null;
  /** When a sync found this list's calendar deleted on the server and made it
   *  a local list here (ISO time). The sidebar marks it until the user picks
   *  Keep as local list, Sync to (account) or Delete. */
  server_gone_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface Task {
  id: string;
  list_id: string;
  parent_id: string | null;
  title: string;
  notes: string;
  due_date: string | null; // ISO date or datetime
  start_date: string | null;
  priority: 0 | 1 | 5 | 9; // 0 none, 1 high, 5 medium, 9 low (iCal scale)
  completed: 0 | 1;
  completed_at: string | null;
  recurrence: string | null; // RRULE string, no "RRULE:" prefix
  tags: string; // comma-separated
  sort_order: number;
  caldav_uid: string | null;
  caldav_href: string | null;
  caldav_etag: string | null;
  deleted: 0 | 1;
  /** 1 = has local edits not yet pushed to the CalDAV server */
  dirty: 0 | 1;
  /** When a reminder notification was last fired for the current due_date. */
  notified_at: string | null;
  /** iCal SEQUENCE -- bumped on each user-facing edit so CalDAV clients can
   *  tell a real revision from a no-op re-sync. */
  sequence: number;
  created_at: string;
  updated_at: string;
  /** On a tombstone left by a move: the moved copy's row id (finding 3). */
  moved_to?: string | null;
  /** On such a tombstone: the content at the move (see movedContent). */
  moved_content?: string | null;
}

export interface CalendarEvent {
  id: string;
  list_id: string;
  title: string;
  notes: string;
  location: string;
  start_date: string; // ISO date (all-day) or datetime
  end_date: string | null; // ISO date or datetime; null = same instant as start
  all_day: 0 | 1;
  recurrence: string | null; // RRULE string, no "RRULE:" prefix
  /** JSON array of ISO occurrence-start strings removed from the series (EXDATE). */
  exdates: string;
  /** JSON array of EventOverride objects (per-occurrence edits; see ical.ts). */
  overrides: string;
  tags: string; // comma-separated
  caldav_uid: string | null;
  caldav_href: string | null;
  caldav_etag: string | null;
  deleted: 0 | 1;
  /** 1 = has local edits not yet pushed to the CalDAV server */
  dirty: 0 | 1;
  /** iCal SEQUENCE -- bumped on each user-facing edit so CalDAV clients can
   *  tell a real revision from a no-op re-sync. */
  sequence: number;
  created_at: string;
  updated_at: string;
  /** On a tombstone left by a move: the moved copy's row id (finding 3). */
  moved_to?: string | null;
  /** On such a tombstone: the content at the move (see movedContent). */
  moved_content?: string | null;
}

export interface Reminder {
  id: string;
  owner_type: "task" | "event";
  owner_id: string;
  /** 0 = at time of due/start; >0 = minutes before. */
  offset_minutes: number;
  fired_at: string | null;
  created_at: string;
}

export interface CaldavAccount {
  id: string;
  label: string;
  server_url: string;
  /** CardDAV base URL -- separate from server_url because some servers (e.g.
   *  Synology) host CardDAV at a different address than CalDAV. Null until set. */
  carddav_url: string | null;
  username: string;
  password_enc: string; // base64 of safeStorage-encrypted bytes, or plain if encryption unavailable
  principal_url: string | null;
  last_sync_at: string | null;
  last_sync_status: string | null;
  created_at: string;
}

export interface AddressBook {
  id: string;
  name: string;
  color: string;
  sort_order: number;
  carddav_account_id: string | null;
  carddav_addressbook_url: string | null;
  carddav_ctag: string | null;
  created_at: string;
  updated_at: string;
}

export interface Contact {
  id: string;
  address_book_id: string;
  fn: string; // formatted/display name (vCard FN)
  prefix: string;
  first_name: string;
  middle_name: string;
  last_name: string;
  suffix: string;
  nickname: string;
  org: string;
  title: string; // job title
  bday: string | null; // "YYYY-MM-DD", or "--MM-DD" for a year-less birthday
  anniversary: string | null;
  notes: string;
  categories: string; // comma-separated labels
  photo: string; // data URI (e.g. "data:image/jpeg;base64,...") or ""
  // JSON arrays of typed values, shapes defined in vcard.ts:
  phones: string; // [{ type, value }]
  emails: string; // [{ type, value }]
  addresses: string; // [{ type, street, city, region, postal, country }]
  urls: string; // [{ type, value }]
  impps: string; // [{ type, value }]  (instant messaging / social)
  related: string; // [{ type, value }]
  /** The untouched server vCard, so properties we don't model survive a
   *  round-trip -- on push we re-emit modeled fields over this raw card. */
  raw_vcard: string;
  carddav_uid: string | null; // the vCard UID
  carddav_href: string | null;
  carddav_etag: string | null;
  deleted: 0 | 1;
  dirty: 0 | 1;
  sequence: number;
  created_at: string;
  updated_at: string;
  /** On a tombstone left by a move to another book: the moved contact's id
   *  (review 2026-12-24, S1; see movedContactStored). */
  moved_to?: string | null;
  /** On such a tombstone: the content at the move (see movedContent). */
  moved_content?: string | null;
  /** Not a stored column -- decorated onto the row for the UI (see
   *  contactsAllForUi): comma-separated labels this contact inherits from
   *  CardDAV group cards, merged with its own CATEGORIES at display time. */
  group_labels?: string;
}

/** A CardDAV "group" card. Synology (and Apple/DAVx5) represent labels like
 *  "DP21"/"wedding" as separate cards listing their members by UID, rather
 *  than as CATEGORIES on each contact. Stored apart from contacts so the
 *  contact's own CATEGORIES round-trips untouched. */
export interface ContactGroup {
  id: string;
  address_book_id: string;
  name: string;
  carddav_uid: string | null;
  carddav_href: string | null;
  carddav_etag: string | null;
  member_uids: string; // JSON array of member contact UIDs
  raw_vcard: string;
  deleted: 0 | 1;
  created_at: string;
  updated_at: string;
}

function dbPath() {
  const dir = app.getPath("userData");
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, "tasks-desktop.sqlite3");
}

let _db: DatabaseSync | null = null;

export function getDb(): DatabaseSync {
  if (_db) return _db;
  _db = new DatabaseSync(dbPath());
  _db.exec("PRAGMA journal_mode = WAL;");
  migrate(_db);
  return _db;
}

function migrate(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS lists (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      color TEXT NOT NULL DEFAULT '#4a90d9',
      sort_order INTEGER NOT NULL DEFAULT 0,
      caldav_account_id TEXT,
      caldav_calendar_url TEXT,
      caldav_ctag TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      list_id TEXT NOT NULL,
      parent_id TEXT,
      title TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      due_date TEXT,
      start_date TEXT,
      priority INTEGER NOT NULL DEFAULT 0,
      completed INTEGER NOT NULL DEFAULT 0,
      completed_at TEXT,
      recurrence TEXT,
      tags TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      caldav_uid TEXT,
      caldav_href TEXT,
      caldav_etag TEXT,
      deleted INTEGER NOT NULL DEFAULT 0,
      dirty INTEGER NOT NULL DEFAULT 0,
      notified_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (list_id) REFERENCES lists(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY,
      list_id TEXT NOT NULL,
      title TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      location TEXT NOT NULL DEFAULT '',
      start_date TEXT NOT NULL,
      end_date TEXT,
      all_day INTEGER NOT NULL DEFAULT 0,
      recurrence TEXT,
      exdates TEXT NOT NULL DEFAULT '[]',
      overrides TEXT NOT NULL DEFAULT '[]',
      tags TEXT NOT NULL DEFAULT '',
      caldav_uid TEXT,
      caldav_href TEXT,
      caldav_etag TEXT,
      deleted INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (list_id) REFERENCES lists(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_events_list ON events(list_id);
    CREATE INDEX IF NOT EXISTS idx_events_start ON events(start_date);

    CREATE TABLE IF NOT EXISTS caldav_accounts (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      server_url TEXT NOT NULL,
      carddav_url TEXT,
      username TEXT NOT NULL,
      password_enc TEXT NOT NULL,
      principal_url TEXT,
      last_sync_at TEXT,
      last_sync_status TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS reminders (
      id TEXT PRIMARY KEY,
      owner_type TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      offset_minutes INTEGER NOT NULL DEFAULT 0,
      fired_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_reminders_owner ON reminders(owner_type, owner_id);

    CREATE INDEX IF NOT EXISTS idx_tasks_list ON tasks(list_id);
    CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id);
  `);

  // Contacts (CardDAV). New tables -- created on first launch after this build.
  db.exec(`
    CREATE TABLE IF NOT EXISTS address_books (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      color TEXT NOT NULL DEFAULT '#4a90d9',
      sort_order INTEGER NOT NULL DEFAULT 0,
      carddav_account_id TEXT,
      carddav_addressbook_url TEXT,
      carddav_ctag TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS contacts (
      id TEXT PRIMARY KEY,
      address_book_id TEXT NOT NULL,
      fn TEXT NOT NULL DEFAULT '',
      prefix TEXT NOT NULL DEFAULT '',
      first_name TEXT NOT NULL DEFAULT '',
      middle_name TEXT NOT NULL DEFAULT '',
      last_name TEXT NOT NULL DEFAULT '',
      suffix TEXT NOT NULL DEFAULT '',
      nickname TEXT NOT NULL DEFAULT '',
      org TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      bday TEXT,
      anniversary TEXT,
      notes TEXT NOT NULL DEFAULT '',
      categories TEXT NOT NULL DEFAULT '',
      photo TEXT NOT NULL DEFAULT '',
      phones TEXT NOT NULL DEFAULT '[]',
      emails TEXT NOT NULL DEFAULT '[]',
      addresses TEXT NOT NULL DEFAULT '[]',
      urls TEXT NOT NULL DEFAULT '[]',
      impps TEXT NOT NULL DEFAULT '[]',
      related TEXT NOT NULL DEFAULT '[]',
      raw_vcard TEXT NOT NULL DEFAULT '',
      carddav_uid TEXT,
      carddav_href TEXT,
      carddav_etag TEXT,
      deleted INTEGER NOT NULL DEFAULT 0,
      dirty INTEGER NOT NULL DEFAULT 0,
      sequence INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (address_book_id) REFERENCES address_books(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_contacts_book ON contacts(address_book_id);

    CREATE TABLE IF NOT EXISTS contact_groups (
      id TEXT PRIMARY KEY,
      address_book_id TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      carddav_uid TEXT,
      carddav_href TEXT,
      carddav_etag TEXT,
      member_uids TEXT NOT NULL DEFAULT '[]',
      raw_vcard TEXT NOT NULL DEFAULT '',
      deleted INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (address_book_id) REFERENCES address_books(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_contact_groups_book ON contact_groups(address_book_id);
  `);

  // Older databases predate these columns.
  try { db.exec(`ALTER TABLE tasks ADD COLUMN dirty INTEGER NOT NULL DEFAULT 0`); } catch { /* already present */ }
  try { db.exec(`ALTER TABLE tasks ADD COLUMN notified_at TEXT`); } catch { /* already present */ }
  try { db.exec(`ALTER TABLE events ADD COLUMN tags TEXT NOT NULL DEFAULT ''`); } catch { /* already present */ }
  try { db.exec(`ALTER TABLE events ADD COLUMN dirty INTEGER NOT NULL DEFAULT 0`); } catch { /* already present */ }
  try { db.exec(`ALTER TABLE tasks ADD COLUMN sequence INTEGER NOT NULL DEFAULT 0`); } catch { /* already present */ }
  try { db.exec(`ALTER TABLE caldav_accounts ADD COLUMN carddav_url TEXT`); } catch { /* already present */ }
  try { db.exec(`ALTER TABLE lists ADD COLUMN server_gone_at TEXT`); } catch { /* already present */ }
  // A delete left by a move (Merge into, a task moved to another list) waits until
  // the moved copy, this row id, is stored (Fable review 2026-12-16, finding 3).
  try { db.exec(`ALTER TABLE tasks ADD COLUMN moved_to TEXT`); } catch { /* already present */ }
  try { db.exec(`ALTER TABLE events ADD COLUMN moved_to TEXT`); } catch { /* already present */ }
  try { db.exec(`ALTER TABLE contacts ADD COLUMN moved_to TEXT`); } catch { /* already present */ }
  // And what the item held at the move, so a copy only written again since is
  // told from one changed on another device (review of round 4, R4-2). A
  // tombstone from before has none and is compared as before.
  try { db.exec(`ALTER TABLE tasks ADD COLUMN moved_content TEXT`); } catch { /* already present */ }
  try { db.exec(`ALTER TABLE events ADD COLUMN moved_content TEXT`); } catch { /* already present */ }
  try { db.exec(`ALTER TABLE contacts ADD COLUMN moved_content TEXT`); } catch { /* already present */ }
  try { db.exec(`ALTER TABLE events ADD COLUMN sequence INTEGER NOT NULL DEFAULT 0`); } catch { /* already present */ }
  try { db.exec(`ALTER TABLE events ADD COLUMN exdates TEXT NOT NULL DEFAULT '[]'`); } catch { /* already present */ }
  try { db.exec(`ALTER TABLE events ADD COLUMN overrides TEXT NOT NULL DEFAULT '[]'`); } catch { /* already present */ }

  // One-time (idempotent -- safe to run every launch) backfill: reminders used
  // to be implicit (every due task notified automatically via the old
  // tasks.notified_at column). Materialize that as an explicit "at time of"
  // reminder row per item, so it's editable through the same UI as any other
  // reminder, without changing default notification behavior.
  {
    const now = new Date().toISOString();
    const tasksNeedingDefault = db
      .prepare(
        `SELECT id, notified_at FROM tasks WHERE deleted = 0 AND due_date IS NOT NULL
         AND id NOT IN (SELECT owner_id FROM reminders WHERE owner_type = 'task')`
      )
      .all() as { id: string; notified_at: string | null }[];
    for (const t of tasksNeedingDefault) {
      // Preserves whether this task already fired its notification before
      // reminders existed as their own table.
      db.prepare(
        `INSERT INTO reminders (id, owner_type, owner_id, offset_minutes, fired_at, created_at) VALUES (?, 'task', ?, 0, ?, ?)`
      ).run(nanoid(), t.id, t.notified_at, now);
    }
    // Events never had reminders before this feature. Backfilled default
    // reminders are marked already-fired so existing (possibly long-past)
    // events don't suddenly send a burst of notifications; only reminders
    // created going forward (new events, or edits) are live.
    const eventsNeedingDefault = db
      .prepare(
        `SELECT id FROM events WHERE deleted = 0 AND start_date IS NOT NULL AND recurrence IS NULL
         AND id NOT IN (SELECT owner_id FROM reminders WHERE owner_type = 'event')`
      )
      .all() as { id: string }[];
    for (const e of eventsNeedingDefault) {
      db.prepare(
        `INSERT INTO reminders (id, owner_type, owner_id, offset_minutes, fired_at, created_at) VALUES (?, 'event', ?, 0, ?, ?)`
      ).run(nanoid(), e.id, now, now);
    }
  }

  // NOTE: we deliberately do NOT seed a local "Tasks" list or "Contacts" address
  // book here. The built-in server is on by default and provisions a server-backed
  // Calendar + Contacts, so a purely-local default just clutters a fresh profile
  // with unsynced lists. A server-less user creates their own local list on demand.
}

const nowIso = () => new Date().toISOString();

/** Normalized key for comparing CalDAV/CardDAV collection URLs. Collapses the
 *  differences that made the app treat the same remote collection as "new"
 *  after the user toggled the server between http/https or changed a trailing
 *  slash -- the root cause of duplicate local lists/address books. Two URLs
 *  that point at the same collection produce the same key here regardless of:
 *    - scheme (http vs https)
 *    - default ports (:80 / :443)
 *    - trailing slashes
 *    - host casing
 *  The raw URL is still stored on the row; this is only used for matching. */
export function davUrlKey(url: string | null | undefined): string {
  if (!url) return "";
  let s = String(url).trim();
  s = s.replace(/^https?:\/\//i, "");     // scheme-insensitive: http <-> https
  s = s.replace(/\/+$/, "");              // ignore trailing slash(es)
  s = s.replace(/:(80|443)(\/|$)/, "$2"); // drop default ports
  const slash = s.indexOf("/");
  const host = (slash === -1 ? s : s.slice(0, slash)).toLowerCase();
  const path = slash === -1 ? "" : s.slice(slash);
  return host + path;
}

// ---------- Lists ----------
export function listsAll(): TaskList[] {
  return getDb().prepare(`SELECT * FROM lists ORDER BY sort_order ASC, name ASC`).all() as unknown as TaskList[];
}

/** Find a list already linked to the given remote calendar for this account,
 *  comparing URLs by normalized key so an http<->https (or trailing-slash)
 *  change still matches the existing list instead of spawning a duplicate.
 *  Returns undefined if none. */
export function listFindByCalendar(accountId: string, calendarUrl: string): TaskList | undefined {
  const key = davUrlKey(calendarUrl);
  return listsAll().find(
    (l) => l.caldav_account_id === accountId && davUrlKey(l.caldav_calendar_url) === key
  );
}

/** Count of local edits not yet pushed to the server (dirty tasks + events +
 *  contacts). Includes soft-deleted rows, since their deletion still needs to
 *  propagate. Used by the "sync before closing?" prompt. */
export function countDirtyItems(): number {
  const db = getDb();
  // Dirty edits plus soft-deleted rows that still exist on the server (their
  // deletion is a pending push). Without the deletion clause the "sync before
  // closing?" prompt missed deletes, so a delete could be lost on quit.
  const c = (table: string, uidCol: string) =>
    (db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE dirty = 1 OR (deleted = 1 AND ${uidCol} IS NOT NULL)`).get() as any).c as number;
  return c("tasks", "caldav_uid") + c("events", "caldav_uid") + c("contacts", "carddav_uid");
}

/** SQLite (node:sqlite / sql.js) only binds primitives: string, number,
 *  bigint, Uint8Array/Buffer, or null. An object, array, boolean, or undefined
 *  fails with the opaque "Provided value cannot be bound to SQLite parameter N",
 *  which hides both the column and the offending value. This turns that into a
 *  message that actually names them -- e.g. a malformed CalDAV calendar-color
 *  arriving as an object instead of a hex string. */
function assertBindable(context: string, columns: string[], values: unknown[]): void {
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v === null) continue;
    const t = typeof v;
    if (t === "string" || t === "number" || t === "bigint" || v instanceof Uint8Array) continue;
    const col = columns[i] ?? `#${i + 1}`;
    let shown: string;
    try { shown = t === "object" ? JSON.stringify(v) : String(v); } catch { shown = String(v); }
    if (shown && shown.length > 120) shown = shown.slice(0, 117) + "\u2026";
    throw new Error(
      `${context}: the "${col}" field got an unsupported ${t} value${shown ? ` (${shown})` : ""}; expected text, a number, or empty.`
    );
  }
}

/** Default swatch palette for new lists / calendars / address books. New
 *  collections rotate through it (by position) so a fresh set isn't all blue;
 *  the caller can still pass an explicit color (from the create form or a
 *  right-click "Change colour"). */
export const COLLECTION_PALETTE = [
  "#4a90d9", "#e5484d", "#e8a23d", "#3fb950", "#a371f7", "#db61a2", "#6f7378"
];
function pickCollectionColor(index: number): string {
  return COLLECTION_PALETTE[((index % COLLECTION_PALETTE.length) + COLLECTION_PALETTE.length) % COLLECTION_PALETTE.length];
}

export function listCreate(name: string, color?: string): TaskList {
  const db = getDb();
  const id = nanoid();
  const now = nowIso();
  const maxOrder = (db.prepare(`SELECT COALESCE(MAX(sort_order), -1) AS m FROM lists`).get() as any).m as number;
  const order = maxOrder + 1;
  const finalColor = color ?? pickCollectionColor(order);
  const cols = ["id", "name", "color", "sort_order", "created_at", "updated_at"];
  const vals = [id, name, finalColor, order, now, now];
  assertBindable(`List "${name}"`, cols, vals);
  db.prepare(
    `INSERT INTO lists (id, name, color, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`
  ).run(...vals);
  return db.prepare(`SELECT * FROM lists WHERE id = ?`).get(id) as unknown as TaskList;
}

export function listUpdate(id: string, patch: Partial<TaskList>): TaskList {
  const db = getDb();
  const current = db.prepare(`SELECT * FROM lists WHERE id = ?`).get(id) as unknown as TaskList;
  if (!current) throw new Error("List not found");
  const merged = { ...current, ...patch, updated_at: nowIso() };
  const cols = ["name", "color", "sort_order", "caldav_account_id", "caldav_calendar_url", "caldav_ctag", "server_gone_at", "updated_at"];
  const vals = [
    merged.name,
    merged.color,
    merged.sort_order,
    merged.caldav_account_id,
    merged.caldav_calendar_url,
    merged.caldav_ctag,
    merged.server_gone_at ?? null,
    merged.updated_at
  ];
  assertBindable(`List "${merged.name}"`, cols, vals);
  db.prepare(
    `UPDATE lists SET name=?, color=?, sort_order=?, caldav_account_id=?, caldav_calendar_url=?, caldav_ctag=?, server_gone_at=?, updated_at=? WHERE id=?`
  ).run(...vals, id);
  return db.prepare(`SELECT * FROM lists WHERE id = ?`).get(id) as unknown as TaskList;
}

/** Delete a list with its tasks, events and their reminders. The server side
 *  (the calendar collection) is deleted by the caller first, when linked. */
export function listDelete(id: string) {
  const db = getDb();
  db.prepare(`DELETE FROM reminders WHERE owner_type = 'task' AND owner_id IN (SELECT id FROM tasks WHERE list_id = ?)`).run(id);
  db.prepare(`DELETE FROM reminders WHERE owner_type = 'event' AND owner_id IN (SELECT id FROM events WHERE list_id = ?)`).run(id);
  db.prepare(`DELETE FROM tasks WHERE list_id = ?`).run(id);
  db.prepare(`DELETE FROM events WHERE list_id = ?`).run(id);
  db.prepare(`DELETE FROM lists WHERE id = ?`).run(id);
}

/** Right-click a list, Merge into… (2026-11-14): move every task and event of
 *  `sourceId` into `targetId`, subtasks keeping their parents. A CalDAV object
 *  can't move between collections in place, so a synced item leaves a tombstone
 *  on the source (the next sync deletes the old server copy) and is recreated
 *  fresh on the target. The source list itself is removed by the caller once
 *  it holds nothing (listRowCount === 0), i.e. after the tombstones are pushed. */
export function listMergeInto(sourceId: string, targetId: string): { tasks: number; events: number } {
  if (sourceId === targetId) throw new Error("A list can't be merged into itself");
  const db = getDb();
  if (!db.prepare(`SELECT 1 FROM lists WHERE id = ?`).get(targetId)) throw new Error("Target list not found");
  const now = nowIso();
  const tasks = db
    .prepare(`SELECT * FROM tasks WHERE list_id = ? AND deleted = 0`)
    .all(sourceId) as unknown as Task[];
  for (const t of tasks) {
    if (t.caldav_uid) tombstoneMovedObject(sourceId, t.title, t.caldav_uid, t.caldav_href, t.caldav_etag, t.id, movedContent("tasks", t));
    db.prepare(
      `UPDATE tasks SET list_id = ?, caldav_uid = NULL, caldav_href = NULL, caldav_etag = NULL,
       dirty = 1, sequence = sequence + 1, updated_at = ? WHERE id = ?`
    ).run(targetId, now, t.id);
    restoreWaitingMove("tasks", t.id, targetId);
  }
  const events = db
    .prepare(`SELECT * FROM events WHERE list_id = ? AND deleted = 0`)
    .all(sourceId) as unknown as CalendarEvent[];
  for (const e of events) {
    if (e.caldav_uid) {
      db.prepare(
        `INSERT INTO events (id, list_id, title, start_date, caldav_uid, caldav_href, caldav_etag, deleted, dirty, created_at, updated_at, moved_to, moved_content)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?)`
      ).run(nanoid(), sourceId, e.title, e.start_date, e.caldav_uid, e.caldav_href, e.caldav_etag, now, now, e.id, movedContent("events", e));
    }
    db.prepare(
      `UPDATE events SET list_id = ?, caldav_uid = NULL, caldav_href = NULL, caldav_etag = NULL,
       dirty = 1, sequence = sequence + 1, updated_at = ? WHERE id = ?`
    ).run(targetId, now, e.id);
    restoreWaitingMove("events", e.id, targetId);
  }
  return { tasks: tasks.length, events: events.length };
}

/** Tasks and events a list still holds: live ones, plus tombstones whose server
 *  delete hasn't been pushed yet (0 = safe to remove the list). A deleted row
 *  that never reached the server doesn't count. */
export function listRowCount(id: string): number {
  const db = getDb();
  const t = db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE list_id = ? AND (deleted = 0 OR caldav_uid IS NOT NULL)`).get(id) as { n: number };
  const e = db.prepare(`SELECT COUNT(*) AS n FROM events WHERE list_id = ? AND (deleted = 0 OR caldav_uid IS NOT NULL)`).get(id) as { n: number };
  return Number(t.n) + Number(e.n);
}

/** Items moved out of this list whose new copy isn't stored yet: their only
 *  server copy is still in this list's calendar, so Delete list says so
 *  (independent review 2026-12-24, S4). */
export function listWaitingMoves(id: string): number {
  let n = 0;
  for (const table of ["tasks", "events"] as const) {
    const rows = getDb()
      .prepare(`SELECT moved_to FROM ${table} WHERE list_id = ? AND deleted = 1 AND caldav_uid IS NOT NULL AND moved_to IS NOT NULL`)
      .all(id) as { moved_to: string }[];
    for (const r of rows) if (!movedCopyStored(table, r.moved_to, id)) n++;
  }
  return n;
}

/** listWaitingMoves for an address book: contacts moved out of it whose new
 *  card isn't stored yet (independent review 2026-12-24, S1 and S4). */
export function bookWaitingMoves(id: string): number {
  const rows = getDb()
    .prepare(`SELECT moved_to FROM contacts WHERE address_book_id = ? AND deleted = 1 AND carddav_uid IS NOT NULL AND moved_to IS NOT NULL`)
    .all(id) as { moved_to: string }[];
  return rows.filter((r) => !movedContactStored(r.moved_to, id)).length;
}

/** True when a list holds any task or event that isn't deleted. */
export function listHasData(id: string): boolean {
  const db = getDb();
  return !!db.prepare(`SELECT 1 FROM tasks WHERE list_id = ? AND deleted = 0 LIMIT 1`).get(id) ||
    !!db.prepare(`SELECT 1 FROM events WHERE list_id = ? AND deleted = 0 LIMIT 1`).get(id);
}

/** True when an address book holds any contact that isn't deleted. */
export function addressBookHasData(id: string): boolean {
  return !!getDb().prepare(`SELECT 1 FROM contacts WHERE address_book_id = ? AND deleted = 0 LIMIT 1`).get(id);
}

/** True when a stored object href points inside the given collection URL.
 *  Compared by davUrlKey (scheme, default port, trailing slash ignored); a
 *  relative href ("/dav/cal/x.ics") is compared with the collection's path. */
export function hrefInCollection(href: string | null | undefined, collectionUrl: string | null | undefined): boolean {
  if (!href || !collectionUrl) return false;
  const coll = davUrlKey(collectionUrl);
  if (!coll) return false;
  if (href.startsWith("/")) {
    const slash = coll.indexOf("/");
    const collPath = slash === -1 ? "" : coll.slice(slash);
    return !!collPath && href.startsWith(collPath + "/");
  }
  return davUrlKey(href).startsWith(coll + "/");
}

/** Where a pending delete for a server item goes, or null when it must not be
 *  sent. `listedUrl` is the address this sync's own listing of the collection
 *  gave for the item's UID: when there is one, the item is proven to be in this
 *  collection and that address is used, so a stored href that differs only in
 *  form still deletes the item (the built-in server moved to another port, or
 *  the server encodes the path differently). Without a listing the stored href
 *  is used only when it is inside the collection (Fable review 2026-12-16,
 *  finding 2; code review 2026-12-24, finding 1). */
export function deleteTargetHref(href: string | null | undefined, collectionUrl: string | null | undefined, listedUrl: string | null | undefined): string | null {
  if (listedUrl) return listedUrl;
  return hrefInCollection(href, collectionUrl) ? (href as string) : null;
}

/** Whether another live row still uses the server item a pending delete would
 *  remove. Then the delete must NOT be sent: losing the item there too is how
 *  Merge all deleted 289 contacts on 2026-12-16 (an older sync bug had left two
 *  local rows for each card; deleting "the copy" deleted the only server card,
 *  and the next sync pruned the row that was kept). Another row uses it when it
 *  has the same UID in this book or list; or the same address, compared by
 *  davUrlKey, as the stored href or the address the delete would go to
 *  (`hrefs`); or the same UID in another book or list linked to the same server
 *  collection (one collection connected twice). Addresses can differ in form
 *  between such rows, for example after the built-in server moved port, so an
 *  exact text compare missed them (fix review 2026-12-24, A). A copy made by
 *  Copy to... (same UID, another collection) does not count. */
export function sharesServerItem(db: any, table: "contacts" | "tasks" | "events", id: string, parentId: string, uid: string | null | undefined, hrefs: (string | null | undefined)[]): boolean {
  const p = table === "contacts" ? "carddav" : "caldav";
  const parentCol = table === "contacts" ? "address_book_id" : "list_id";
  const parentTable = table === "contacts" ? "address_books" : "lists";
  const collCol = table === "contacts" ? "carddav_addressbook_url" : "caldav_calendar_url";
  const addresses = hrefs.filter((h): h is string => !!h);
  const keys = new Set(addresses.map((h) => davUrlKey(h)));
  for (const h of addresses) {
    if (db.prepare(`SELECT 1 AS x FROM ${table} WHERE deleted = 0 AND id <> ? AND ${p}_href = ? LIMIT 1`).get(id, h)) return true;
  }
  if (!uid) return false;
  const here = db.prepare(`SELECT ${collCol} AS u FROM ${parentTable} WHERE id = ?`).get(parentId) as { u: string | null } | undefined;
  const hereKey = davUrlKey(here?.u);
  const rows = db
    .prepare(`SELECT r.${parentCol} AS parent, r.${p}_href AS href, c.${collCol} AS coll FROM ${table} r LEFT JOIN ${parentTable} c ON c.id = r.${parentCol} WHERE r.deleted = 0 AND r.id <> ? AND r.${p}_uid = ?`)
    .all(id, uid) as { parent: string; href: string | null; coll: string | null }[];
  return rows.some(
    (r) => r.parent === parentId || (!!r.href && keys.has(davUrlKey(r.href))) || (!!hereKey && !!r.coll && davUrlKey(r.coll) === hereKey)
  );
}

/** The patch for a sync write that records an upload of `seen` (the row as it
 *  was read before the upload). When the row changed after that (the user
 *  edited it while it was on its way), the edit was not in what was sent: the
 *  row stays waiting (dirty), so the next sync sends it, and a stored vCard is
 *  left as the user's. Before, recording the upload marked the row clean and
 *  the edit was never sent (Fable review 2026-12-16, finding 6). */
export function uploadPatch<P extends object>(table: "tasks" | "events" | "contacts", seen: { id: string; updated_at: string }, patch: P): P {
  const parentCol = table === "contacts" ? "address_book_id" : "list_id";
  const now = getDb().prepare(`SELECT updated_at, ${parentCol} AS parent FROM ${table} WHERE id = ?`).get(seen.id) as { updated_at: string; parent: string } | undefined;
  if (!now || now.updated_at === seen.updated_at) return patch;
  const oldParent = (seen as any)[parentCol] as string | undefined;
  if (oldParent && now.parent !== oldParent) {
    // Moved to another list or book while it was on its way: what was just
    // stored belongs to the old collection. The row gets none of it and stays
    // waiting for its new one; the old copy gets a delete that waits for the
    // moved row (independent review 2026-12-24, S2).
    leaveUploadedCopy(table, seen as any, oldParent, patch as any);
    return { dirty: 1 } as P;
  }
  const { raw_vcard: _userVCard, ...rest } = patch as any;
  return { ...rest, dirty: 1 } as P;
}

/** The waiting delete uploadPatch leaves in the old collection for a copy just
 *  stored there by a row that moved meanwhile: the tombstone the move made, if
 *  it made one, gets the new address and etag; else a new one. */
function leaveUploadedCopy(table: "tasks" | "events" | "contacts", seen: any, oldParent: string, patch: any): void {
  const db = getDb();
  const card = table === "contacts";
  const uid = (card ? patch.carddav_uid ?? seen.carddav_uid : patch.caldav_uid ?? seen.caldav_uid) as string | null;
  const href = (card ? patch.carddav_href ?? seen.carddav_href : patch.caldav_href ?? seen.caldav_href) as string | null;
  const etag = (card ? patch.carddav_etag : patch.caldav_etag) ?? null;
  if (!uid || !href) return;
  const p = card ? "carddav" : "caldav";
  const parentCol = card ? "address_book_id" : "list_id";
  const waiting = db.prepare(`SELECT id FROM ${table} WHERE moved_to = ? AND ${parentCol} = ? AND deleted = 1 AND ${p}_uid = ?`).get(seen.id, oldParent, uid) as { id: string } | undefined;
  // What was just stored there is `seen`'s content, not the row's at the move
  // (R4-2): a server that sends no etag leaves the old one here, and the
  // content tells the stored copy from one changed on another device.
  const content = movedContent(table, seen);
  if (waiting) {
    db.prepare(`UPDATE ${table} SET ${p}_href = ?, ${p}_etag = ?, moved_content = ? WHERE id = ?`).run(href, etag, content, waiting.id);
    return;
  }
  const now = nowIso();
  if (table === "tasks") tombstoneMovedObject(oldParent, seen.title, uid, href, etag, seen.id, content);
  else if (table === "events") {
    db.prepare(
      `INSERT INTO events (id, list_id, title, start_date, caldav_uid, caldav_href, caldav_etag, deleted, dirty, created_at, updated_at, moved_to, moved_content)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?)`
    ).run(nanoid(), oldParent, seen.title, seen.start_date, uid, href, etag, now, now, seen.id, content);
  } else {
    db.prepare(
      `INSERT INTO contacts (id, address_book_id, fn, carddav_uid, carddav_href, carddav_etag, deleted, dirty, created_at, updated_at, moved_to, moved_content)
       VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?)`
    ).run(nanoid(), oldParent, seen.fn, uid, href, etag, now, now, seen.id, content);
  }
}

/** The fields the keep-both check compares (sameContent, sameEventContent,
 *  sameContactContent), per table. */
const MOVED_FIELDS = {
  tasks: ["title", "notes", "due_date", "start_date", "priority", "completed", "recurrence", "tags"],
  events: ["title", "notes", "location", "start_date", "end_date", "all_day", "recurrence", "tags", "exdates", "overrides"],
  contacts: ["fn", "prefix", "first_name", "middle_name", "last_name", "suffix", "nickname", "org", "title", "bday", "anniversary", "notes", "categories", "phones", "emails", "addresses", "urls", "impps", "related"]
} as const;

/** What a moved item held at the move, kept on the delete it leaves in its old
 *  list or book. When the server's old copy has a new etag by then, the sync
 *  compares it with this as well as with the moved copy as it is now: a copy
 *  only written again on another device (same content, new etag) is then
 *  deleted even when the moved copy was edited here since. Before, only the
 *  moved copy as it is now was compared, so that case kept a spare copy and
 *  said it was "changed on another device" (review of round 4, R4-2). */
export function movedContent(table: "tasks" | "events" | "contacts", row: any): string {
  const out: Record<string, unknown> = {};
  for (const f of MOVED_FIELDS[table]) out[f] = row?.[f] ?? null;
  // A task's or event's reminder offsets too (they follow the row's id), so a
  // reminder added or changed on a phone counts as a change there (review of
  // round 5, m6).
  if (table !== "contacts" && row?.id) out.reminders = reminderOffsetsOf(getDb(), table === "tasks" ? "task" : "event", row.id);
  return JSON.stringify(out);
}

/** A task's or event's reminder offsets, smallest first. */
function reminderOffsetsOf(db: DatabaseSync, ownerType: "task" | "event", ownerId: string): number[] {
  return (db.prepare(`SELECT offset_minutes FROM reminders WHERE owner_type = ? AND owner_id = ? ORDER BY offset_minutes ASC`).all(ownerType, ownerId) as { offset_minutes: number }[]).map((r) => Number(r.offset_minutes));
}

/** movedContent read back off a tombstone, shaped like a row of its table for
 *  the content compares; null when it has none (a tombstone made before this
 *  column, or unreadable): then only the moved copy as it is now is compared,
 *  as before. */
export function movedSnapshot<T>(tombstone: { moved_content?: string | null }): T | null {
  if (!tombstone.moved_content) return null;
  try {
    const v = JSON.parse(tombstone.moved_content);
    return v && typeof v === "object" ? (v as T) : null;
  } catch {
    return null;
  }
}

const IDENTITY = {
  tasks: { href: "caldav_href", etag: "caldav_etag" },
  events: { href: "caldav_href", etag: "caldav_etag" },
  contacts: { href: "carddav_href", etag: "carddav_etag" }
} as const;

/** The delete phase reads its deleted rows once, then works through them with
 *  a server request each. True while this row is still deleted here; false
 *  when Undo brought it back since (or it is gone), so its DELETE, or the
 *  hard delete, is not done (independent review 2026-12-24, M3). */
export function stillDeleted(table: "tasks" | "events" | "contacts", id: string): boolean {
  const r = getDb().prepare(`SELECT deleted FROM ${table} WHERE id = ?`).get(id) as { deleted: number } | undefined;
  return !!r && r.deleted === 1;
}

/** Two etags name the same version: equal once a weak marker (W/) and quotes
 *  are set aside, since a server may write one etag in two forms (in a PUT's
 *  answer and in its listing). An empty one is never the same as another. */
export function sameEtag(a: string | null | undefined, b: string | null | undefined): boolean {
  const norm = (e: string | null | undefined) => (e ?? "").trim().replace(/^W\//i, "").replace(/"/g, "");
  return !!norm(a) && norm(a) === norm(b);
}

/** The name of the list or address book a moved row came from, while the
 *  delete it left there waits for this row to be stored (moved_to); null when
 *  no such delete waits, so a refused upload is not a move's. */
export function waitingMoveFrom(table: "tasks" | "events" | "contacts", rowId: string): string | null {
  const parentCol = table === "contacts" ? "address_book_id" : "list_id";
  const parentTable = table === "contacts" ? "address_books" : "lists";
  const uidCol = table === "contacts" ? "carddav_uid" : "caldav_uid";
  const r = getDb()
    .prepare(`SELECT p.name AS name FROM ${table} t JOIN ${parentTable} p ON p.id = t.${parentCol} WHERE t.moved_to = ? AND t.deleted = 1 AND t.${uidCol} IS NOT NULL ORDER BY t.created_at DESC LIMIT 1`)
    .get(rowId) as { name: string } | undefined;
  return r ? r.name : null;
}

/** A delete left by a move whose old copy was changed on another device since
 *  the move: the sync made the row a live item again (its content was written
 *  first); it is no longer the leftover of that move (independent review
 *  2026-12-24, round 4). */
export function clearMovedTo(table: "tasks" | "events" | "contacts", id: string): void {
  getDb().prepare(`UPDATE ${table} SET moved_to = NULL, moved_content = NULL WHERE id = ?`).run(id);
}

/** After a DELETE went through: a row Undo brought back while it was on its
 *  way keeps its UID but loses its server address and etag and stays waiting,
 *  so the next sync sends it again ("re-created missing"). True when that
 *  happened; the caller then doesn't hard-delete it. */
export function broughtBackDuringDelete(table: "tasks" | "events" | "contacts", id: string): boolean {
  const db = getDb();
  const r = db.prepare(`SELECT deleted FROM ${table} WHERE id = ?`).get(id) as { deleted: number } | undefined;
  if (!r || r.deleted === 1) return false;
  const c = IDENTITY[table];
  db.prepare(`UPDATE ${table} SET ${c.href} = NULL, ${c.etag} = NULL, dirty = 1 WHERE id = ?`).run(id);
  return true;
}

/** For an etag-only write after an upload: the row keeps its own dirty flag,
 *  so an edit made since the upload is still sent (finding 6). */
export function keepDirty(table: "tasks" | "events" | "contacts", id: string): { dirty?: 0 | 1 } {
  const now = getDb().prepare(`SELECT dirty FROM ${table} WHERE id = ?`).get(id) as { dirty: 0 | 1 } | undefined;
  return now ? { dirty: now.dirty } : {};
}

/** Whether a delete left by a move may go to the server: the moved copy
 *  (`movedTo`, a row id) is stored, on the server when its list is linked
 *  (it has a server UID) or here when its list is local. Also when the copy is
 *  gone or deleted since: then nothing is waiting for it. Until then the old
 *  server copy is kept, so Merge into or a move can never lose an item the
 *  target refused (Fable review 2026-12-16, finding 3). */
export function movedCopyStored(table: "tasks" | "events", movedTo: string, ownListId?: string): boolean {
  const r = getDb()
    .prepare(`SELECT r.deleted AS deleted, r.caldav_uid AS uid, r.list_id AS list, l.caldav_account_id AS account, l.caldav_calendar_url AS url FROM ${table} r LEFT JOIN lists l ON l.id = r.list_id WHERE r.id = ?`)
    .get(movedTo) as { deleted: number; uid: string | null; list: string; account: string | null; url: string | null } | undefined;
  if (!r || r.deleted) return true;
  // Back in the tombstone's own list (a path that didn't take the waiting move
  // back, see takeWaitingMove): waiting would never end, so the delete goes as
  // before this wait existed and the row is created again after it.
  if (ownListId && r.list === ownListId) return true;
  if (!r.account || !r.url) return true;
  return !!r.uid;
}

/** Before a list is linked to a calendar: tasks and events whose server copy
 *  lives in a different calendar lose their sync identity (uid, href, etag) and
 *  are marked dirty, so the next sync uploads them to the new calendar. Without
 *  this the remote-delete prune reads them as "deleted on the server" and removes
 *  them (code review 2026-11-11, finding 1). Rows already in this calendar keep
 *  their identity, so re-linking the same calendar doesn't duplicate anything.
 *  Tombstones (deleted = 1) are left alone. Returns how many rows changed. */
export function listDetachForeignSyncIdentity(listId: string, calendarUrl: string): number {
  const db = getDb();
  let changed = 0;
  for (const table of ["tasks", "events"] as const) {
    const rows = db
      .prepare(`SELECT id, caldav_href FROM ${table} WHERE list_id = ? AND deleted = 0 AND caldav_uid IS NOT NULL`)
      .all(listId) as { id: string; caldav_href: string | null }[];
    const clear = db.prepare(
      `UPDATE ${table} SET caldav_uid = NULL, caldav_href = NULL, caldav_etag = NULL, dirty = 1 WHERE id = ?`
    );
    for (const r of rows) {
      if (hrefInCollection(r.caldav_href, calendarUrl)) continue;
      clear.run(r.id);
      changed++;
    }
    // A delete still waiting from the calendar this list used before: it must
    // never be sent to the old calendar later (it would delete the item there,
    // where another list may still use it). Dropped here, on this computer only
    // (Fable review 2026-12-16, finding 2).
    const tombs = db
      .prepare(`SELECT id, caldav_href FROM ${table} WHERE list_id = ? AND deleted = 1 AND caldav_uid IS NOT NULL`)
      .all(listId) as unknown as { id: string; caldav_href: string | null }[];
    for (const r of tombs) {
      if (!hrefInCollection(r.caldav_href, calendarUrl)) db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(r.id);
    }
  }
  return changed;
}

/** Append " (local)" to a name unless it's already tagged, so a disconnected /
 *  orphaned copy is visibly distinct from its synced counterpart. */
export function localSuffixName(name: string): string {
  return /\(local\)\s*$/i.test(name) ? name : `${name} (local)`;
}

export interface DedupeSummary {
  listsMerged: number;      // duplicate synced lists collapsed to one
  listsRenamedLocal: number; // orphan/local duplicates renamed "(local)"
  booksMerged: number;
  booksRenamedLocal: number;
  contactsRemoved: number;   // exact per-(book,uid) duplicate contacts removed
  details: string[];
}

/** One-shot cleanup for the duplicate-collection bug. Non-destructive to task
 *  data: it never deletes a list or its tasks. It (a) keeps a single synced
 *  list/address book per remote collection (matched by normalized URL) and
 *  renames the extra copies to "(local)" so nothing is silently lost, and
 *  (b) removes exact duplicate contacts that share the same (address book,
 *  CardDAV UID) -- the identical copies produced by the triplicate bug --
 *  keeping the freshest one. Safe to run repeatedly (idempotent). */
export function dedupeDatabase(dryRun = false): DedupeSummary {
  const db = getDb();
  const summary: DedupeSummary = {
    listsMerged: 0, listsRenamedLocal: 0, booksMerged: 0,
    booksRenamedLocal: 0, contactsRemoved: 0, details: []
  };
  // dryRun: run every change inside a transaction and roll it back at the end,
  // so the caller can preview exactly what would happen without mutating data.
  if (dryRun) db.exec("BEGIN");
  try {

  // Prefer the synced copy of a collection as the "keeper": one that still has
  // a ctag/etag from the server, else the one with the most items, else oldest.
  // --- Lists: group linked lists by (account, normalized calendar URL). ---
  const linkedLists = listsAll().filter((l) => l.caldav_account_id && l.caldav_calendar_url);
  const listGroups = new Map<string, TaskList[]>();
  for (const l of linkedLists) {
    const k = `${l.caldav_account_id}|${davUrlKey(l.caldav_calendar_url)}`;
    (listGroups.get(k) ?? listGroups.set(k, []).get(k)!).push(l);
  }
  for (const group of listGroups.values()) {
    if (group.length < 2) continue;
    const taskCount = (id: string) =>
      (db.prepare(`SELECT COUNT(*) AS c FROM tasks WHERE list_id = ? AND deleted = 0`).get(id) as any).c as number;
    group.sort((a, b) => {
      const ac = a.caldav_ctag ? 1 : 0, bc = b.caldav_ctag ? 1 : 0;
      if (ac !== bc) return bc - ac;                 // synced (has ctag) first
      if (taskCount(a.id) !== taskCount(b.id)) return taskCount(b.id) - taskCount(a.id);
      return a.created_at.localeCompare(b.created_at); // oldest first
    });
    const [keeper, ...extras] = group;
    for (const e of extras) {
      // Unlink so it never touches the server again, and mark it "(local)".
      db.prepare(
        `UPDATE lists SET caldav_account_id=NULL, caldav_calendar_url=NULL, caldav_ctag=NULL, name=?, updated_at=? WHERE id=?`
      ).run(localSuffixName(e.name), nowIso(), e.id);
      summary.listsRenamedLocal++;
    }
    summary.listsMerged++;
    summary.details.push(`List "${keeper.name}": kept 1 synced, renamed ${extras.length} duplicate(s) to "(local)".`);
  }

  // Local-only lists that duplicate the NAME of a still-synced list get the
  // "(local)" tag too, so you can tell which one syncs.
  const all = listsAll();
  const syncedNames = new Set(all.filter((l) => l.caldav_calendar_url).map((l) => l.name.toLowerCase()));
  for (const l of all) {
    if (!l.caldav_calendar_url && syncedNames.has(l.name.toLowerCase()) && !/\(local\)\s*$/i.test(l.name)) {
      db.prepare(`UPDATE lists SET name=?, updated_at=? WHERE id=?`).run(localSuffixName(l.name), nowIso(), l.id);
      summary.listsRenamedLocal++;
    }
  }

  // --- Address books: same treatment, grouped by (account, normalized URL). ---
  const linkedBooks = addressBooksAll().filter((b) => b.carddav_account_id && b.carddav_addressbook_url);
  const bookGroups = new Map<string, AddressBook[]>();
  for (const b of linkedBooks) {
    const k = `${b.carddav_account_id}|${davUrlKey(b.carddav_addressbook_url)}`;
    (bookGroups.get(k) ?? bookGroups.set(k, []).get(k)!).push(b);
  }
  for (const group of bookGroups.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => (b.carddav_ctag ? 1 : 0) - (a.carddav_ctag ? 1 : 0) || a.created_at.localeCompare(b.created_at));
    const [keeper, ...extras] = group;
    // These books point at the *same* remote collection (matched by normalized
    // URL), so they are genuinely redundant. Move their contacts and group
    // cards onto the keeper, then remove the extra book. The per-(book,uid)
    // contact dedupe below then collapses the now-colocated duplicate rows.
    for (const e of extras) {
      db.prepare(`UPDATE contacts SET address_book_id = ? WHERE address_book_id = ?`).run(keeper.id, e.id);
      db.prepare(`UPDATE contact_groups SET address_book_id = ? WHERE address_book_id = ?`).run(keeper.id, e.id);
      db.prepare(`DELETE FROM address_books WHERE id = ?`).run(e.id);
      summary.booksRenamedLocal++;
    }
    summary.booksMerged++;
    summary.details.push(`Address book "${keeper.name}": merged ${extras.length} duplicate connection(s) to the same remote and removed the redundant book(s).`);
  }

  // --- Contacts: drop exact duplicates sharing (book, CardDAV UID). These are
  //     the identical copies from the triplicate bug; keep one with an edit not
  //     yet sent, else the most edited (Fable review 2026-12-16). ---
  const dupRows = db.prepare(
    `SELECT address_book_id, carddav_uid, COUNT(*) AS c
       FROM contacts
      WHERE carddav_uid IS NOT NULL AND carddav_uid <> '' AND deleted = 0
      GROUP BY address_book_id, carddav_uid
     HAVING c > 1`
  ).all() as { address_book_id: string; carddav_uid: string; c: number }[];
  for (const d of dupRows) {
    const copies = db.prepare(
      `SELECT id, fn, dirty FROM contacts WHERE address_book_id = ? AND carddav_uid = ? AND deleted = 0
         ORDER BY dirty DESC, sequence DESC, updated_at DESC`
    ).all(d.address_book_id, d.carddav_uid) as { id: string; fn: string; dirty: number }[];
    // Two copies with edits not yet sent: only the first one's edit is kept.
    // Say so, instead of dropping the other without a word (review 2026-12-24).
    const dirtyDropped = copies.slice(1).filter((c) => c.dirty).length;
    if (dirtyDropped > 0) summary.details.push(`"${copies[0].fn}": ${dirtyDropped + 1} copies had changes not yet sent; kept the most edited one, the other change${dirtyDropped === 1 ? " was" : "s were"} dropped.`);
    for (const c of copies.slice(1)) {
      db.prepare(`DELETE FROM contacts WHERE id = ?`).run(c.id);
      summary.contactsRemoved++;
    }
  }
  if (summary.contactsRemoved > 0) {
    summary.details.push(`Removed ${summary.contactsRemoved} duplicate contact row(s) (kept one per person).`);
  }

  // NOTE: merging same-person/different-UID cards (same name + shared email,
  // etc.) is intentionally NOT done here anymore. It could soft-delete real
  // server cards on a heuristic guess, so it now lives behind the manual
  // "Merge duplicates" review (findDuplicateClusters + MergeDuplicatesView),
  // where the user approves each merge. This repair pass stays conservative and
  // never deletes server contact data.

  // Remove phantom "contacts" that are actually CardDAV group cards imported by
  // a pre-fix build (they showed up as empty labels). Group membership now
  // lives in contact_groups; the label is derived from there.
  const phantom = db.prepare(
    `DELETE FROM contacts WHERE carddav_uid IN (SELECT carddav_uid FROM contact_groups WHERE carddav_uid IS NOT NULL AND carddav_uid <> '')`
  ).run();
  const phantomCount = Number(phantom.changes || 0);
  if (phantomCount > 0) {
    summary.contactsRemoved += phantomCount;
    summary.details.push(`Removed ${phantomCount} group-card row(s) that were appearing as empty contacts.`);
  }

  if (summary.details.length === 0) summary.details.push("No duplicates found, nothing to clean up.");
    return summary;
  } finally {
    if (dryRun) db.exec("ROLLBACK");
  }
}

// ---------- Tasks ----------
export function tasksAll(): Task[] {
  return getDb().prepare(`SELECT * FROM tasks WHERE deleted = 0 ORDER BY sort_order ASC, created_at ASC`).all() as unknown as Task[];
}

export function tasksByList(listId: string): Task[] {
  return getDb()
    .prepare(`SELECT * FROM tasks WHERE list_id = ? AND deleted = 0 ORDER BY sort_order ASC, created_at ASC`)
    .all(listId) as unknown as Task[];
}

/** Every task in a list keyed by caldav_uid, INCLUDING soft-deleted rows, so a
 *  local delete not yet pushed isn't mistaken for "never seen this task" and
 *  resurrected by the sync pull loop. Mirrors eventsByListWithUid. */
export function tasksByListWithUid(listId: string): Map<string, Task> {
  const rows = getDb()
    .prepare(`SELECT * FROM tasks WHERE list_id = ?`)
    .all(listId) as unknown as Task[];
  const map = new Map<string, Task>();
  for (const t of rows) if (t.caldav_uid) map.set(t.caldav_uid, t);
  return map;
}

export function taskGet(id: string): Task | undefined {
  return getDb().prepare(`SELECT * FROM tasks WHERE id = ?`).get(id) as unknown as Task | undefined;
}

export function taskCreate(input: Partial<Task> & { list_id: string; title: string }): Task {
  const db = getDb();
  const id = nanoid();
  const now = nowIso();
  const maxOrder = (
    db.prepare(`SELECT COALESCE(MAX(sort_order), -1) AS m FROM tasks WHERE list_id = ?`).get(input.list_id) as any
  ).m as number;
  // A parent that's gone (a sync removed it while it was still on screen) would
  // leave this task invisible: it's made at the top level instead (Fable review 2026-12-16).
  let parentId = input.parent_id ?? null;
  if (parentId && !db.prepare(`SELECT 1 AS x FROM tasks WHERE id = ? AND deleted = 0`).get(parentId)) parentId = null;
  db.prepare(
    `INSERT INTO tasks (id, list_id, parent_id, title, notes, due_date, start_date, priority, completed, completed_at, recurrence, tags, sort_order, caldav_uid, caldav_href, caldav_etag, deleted, dirty, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
  ).run(
    id,
    input.list_id,
    parentId,
    input.title,
    input.notes ?? "",
    input.due_date ?? null,
    input.start_date ?? null,
    input.priority ?? 0,
    input.completed ?? 0,
    input.completed_at ?? null,
    input.recurrence ?? null,
    input.tags ?? "",
    maxOrder + 1,
    input.caldav_uid ?? null,
    input.caldav_href ?? null,
    input.caldav_etag ?? null,
    // Sync-created tasks (they arrive with a CalDAV UID) are already on the
    // server; anything else is a local creation that still needs pushing.
    input.dirty ?? (input.caldav_uid ? 0 : 1),
    now,
    now
  );
  if (input.due_date) ensureDefaultReminder("task", id);
  return taskGet(id)!;
}

export function taskUpdate(id: string, patch: Partial<Task>): Task {
  const db = getDb();
  const current = taskGet(id);
  if (!current) throw new Error("Task not found");
  // Updates that carry caldav_etag come from the sync engine (applying remote
  // state or recording a successful push) -- they leave the task clean. Any
  // other update is a user edit that must be pushed on the next sync.
  const isSyncUpdate = Object.prototype.hasOwnProperty.call(patch, "caldav_etag");
  // sort_order isn't synced to CalDAV, so reordering alone must not mark the
  // task dirty (that would re-push unchanged content and churn server etags).
  const syncIrrelevant = Object.keys(patch).every((k) => k === "sort_order");
  let dirty: 0 | 1;
  if (patch.dirty !== undefined) dirty = patch.dirty;
  else if (isSyncUpdate) dirty = 0;
  else if (syncIrrelevant) dirty = current.dirty;
  else dirty = 1;
  // Bump SEQUENCE on real content edits (not etag-only sync writes) so remote
  // CalDAV clients recognize a genuine revision.
  const sequence = dirty === 1 && !isSyncUpdate ? current.sequence + 1 : current.sequence;
  const merged: Task = { ...current, ...patch, dirty, sequence, updated_at: nowIso() };
  // A new due date (edit, snooze, recurrence advance, or a change pulled from
  // the server) gets a fresh reminder.
  if (patch.due_date !== undefined && patch.due_date !== current.due_date) merged.notified_at = null;
  // A real user list change (never a sync write, which carries caldav_etag).
  const listChanged = !isSyncUpdate && patch.list_id !== undefined && merged.list_id !== current.list_id;
  // Re-home this task when it moves to another list AND already exists on the
  // server: a CalDAV object can't move between collections in place, so leave a
  // tombstone on the OLD list (the delete-push removes the old server object) and
  // clear this row's CalDAV identity so it is recreated fresh on the new list.
  // Unsynced tasks (no caldav_uid) just move: nothing to clean up on the server.
  if (listChanged && current.caldav_uid) {
    tombstoneMovedObject(current.list_id, current.title, current.caldav_uid, current.caldav_href, current.caldav_etag, id, movedContent("tasks", current));
    merged.caldav_uid = null;
    merged.caldav_href = null;
    merged.caldav_etag = null;
  }
  // Moved back into a list whose delete for it still waits: take that server
  // copy back (independent review 2026-12-24, M1).
  const back = listChanged ? takeWaitingMove("tasks", id, merged.list_id) : null;
  if (back) {
    merged.caldav_uid = back.uid;
    merged.caldav_href = back.href;
    merged.caldav_etag = back.etag;
  }
  db.prepare(
    `UPDATE tasks SET list_id=?, parent_id=?, title=?, notes=?, due_date=?, start_date=?,
     priority=?, completed=?, completed_at=?, recurrence=?, tags=?, sort_order=?,
     caldav_uid=?, caldav_href=?, caldav_etag=?, deleted=?, dirty=?, sequence=?, notified_at=?, updated_at=?
     WHERE id=?`
  ).run(
    merged.list_id,
    merged.parent_id,
    merged.title,
    merged.notes,
    merged.due_date,
    merged.start_date,
    merged.priority,
    merged.completed,
    merged.completed_at,
    merged.recurrence,
    merged.tags,
    merged.sort_order,
    merged.caldav_uid,
    merged.caldav_href,
    merged.caldav_etag,
    merged.deleted,
    merged.dirty,
    merged.sequence,
    merged.notified_at,
    merged.updated_at,
    id
  );
  // A due date freshly set (was null before) gets a default reminder, same as
  // a brand-new task -- but only on that specific transition, not every edit,
  // so a deliberately-deleted reminder doesn't come back.
  if (patch.due_date !== undefined && !current.due_date && merged.due_date) ensureDefaultReminder("task", id);
  // Moving a task to another list must take its subtasks with it. A parent and
  // its children have to share one CalDAV collection: RELATED-TO nesting does not
  // cross collections, so a parent on list B whose subtasks stayed on list A
  // arrives FLAT in Tasks.org (and other clients).
  if (listChanged) {
    moveSubtreeToList(id, merged.list_id);
  }
  return taskGet(id)!;
}

/** Move every descendant of `parentId` onto `listId`, marking each dirty so the
 *  next sync re-homes it. Recurses so nested subtasks follow too. Kept as a
 *  focused raw-SQL walk (rather than recursive taskUpdate calls) so it only ever
 *  touches list_id/dirty and can't perturb other fields, sequence, or reminders.
 *  Skips soft-deleted rows so pending deletions on the old list are undisturbed. */
function moveSubtreeToList(parentId: string, listId: string): void {
  const db = getDb();
  const children = db
    .prepare(`SELECT * FROM tasks WHERE parent_id = ? AND deleted = 0`)
    .all(parentId) as unknown as Task[];
  for (const child of children) {
    if (child.list_id !== listId) {
      if (child.caldav_uid) {
        // Already on the server under the old list: tombstone the old object and
        // clear this row's identity so it re-creates, nested, on the new list.
        tombstoneMovedObject(child.list_id, child.title, child.caldav_uid, child.caldav_href, child.caldav_etag, child.id, movedContent("tasks", child));
        db.prepare(
          `UPDATE tasks SET list_id = ?, caldav_uid = NULL, caldav_href = NULL, caldav_etag = NULL, dirty = 1, updated_at = ? WHERE id = ?`
        ).run(listId, nowIso(), child.id);
      } else {
        db.prepare(`UPDATE tasks SET list_id = ?, dirty = 1, updated_at = ? WHERE id = ?`)
          .run(listId, nowIso(), child.id);
      }
      restoreWaitingMove("tasks", child.id, listId);
    }
    // Recurse regardless, so a grandchild that lagged behind still follows.
    moveSubtreeToList(child.id, listId);
  }
}

/** Leave a soft-deleted tombstone on `oldListId` carrying a moved task's former
 *  CalDAV identity, so the old list's delete-push (`deleted = 1 AND caldav_uid IS
 *  NOT NULL`) removes that object from the old collection and then hard-deletes
 *  the tombstone. This is how a synced task "moves" between collections: delete
 *  from the old, recreate in the new (CalDAV has no in-place move). The row is
 *  parentless and deleted, so it never shows in the UI or in a subtree walk. */
/** A row moved back into a list whose delete for it still waits (a tombstone
 *  with moved_to = this row, left by the move away): cancels that delete and
 *  hands back the server identity it carried, so the row updates its old server
 *  copy instead of being created again under the same file name, which the
 *  server refuses while the old copy is there (independent review 2026-12-24,
 *  M1). Null when there is no such tombstone. The caller writes the identity. */
function takeWaitingMove(
  table: "tasks" | "events" | "contacts", rowId: string, parentId: string
): { uid: string; href: string | null; etag: string | null } | null {
  const db = getDb();
  const c = table === "contacts" ? { parent: "address_book_id", uid: "carddav_uid", href: "carddav_href", etag: "carddav_etag" } : { parent: "list_id", uid: "caldav_uid", href: "caldav_href", etag: "caldav_etag" };
  const t = db
    .prepare(`SELECT id, ${c.uid} AS uid, ${c.href} AS href, ${c.etag} AS etag FROM ${table} WHERE moved_to = ? AND ${c.parent} = ? AND deleted = 1 AND ${c.uid} IS NOT NULL ORDER BY created_at DESC LIMIT 1`)
    .get(rowId, parentId) as { id: string; uid: string; href: string | null; etag: string | null } | undefined;
  if (!t) return null;
  // Only the newest: another waiting delete for this row here (a move during
  // an upload and a move back, in an unusual order) names another server
  // copy, which still goes, since the row is back in its list (see
  // movedCopyStored). Deleting them all left that copy on the server, and the
  // pull brought it back as a second item (re-review of round 3).
  db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(t.id);
  return { uid: t.uid, href: t.href, etag: t.etag };
}

/** takeWaitingMove for a row moved by raw SQL: writes the identity back too. */
function restoreWaitingMove(table: "tasks" | "events", rowId: string, listId: string): void {
  const back = takeWaitingMove(table, rowId, listId);
  if (back) getDb().prepare(`UPDATE ${table} SET caldav_uid = ?, caldav_href = ?, caldav_etag = ? WHERE id = ?`).run(back.uid, back.href, back.etag, rowId);
}

function tombstoneMovedObject(oldListId: string, title: string, uid: string, href: string | null, etag: string | null, movedTo: string, content: string): void {
  const db = getDb();
  const now = nowIso();
  db.prepare(
    `INSERT INTO tasks (id, list_id, parent_id, title, notes, due_date, start_date, priority, completed, completed_at, recurrence, tags, sort_order, caldav_uid, caldav_href, caldav_etag, deleted, dirty, created_at, updated_at, moved_to, moved_content)
     VALUES (?, ?, NULL, ?, '', NULL, NULL, 0, 0, NULL, NULL, '', 0, ?, ?, ?, 1, 0, ?, ?, ?, ?)`
  ).run(nanoid(), oldListId, title, uid, href, etag, now, now, movedTo, content);
}

/** Next occurrence strictly after `due` per the task's RRULE, in the same
 *  format as the input (date-only stays date-only). Null when the rule is
 *  exhausted (COUNT/UNTIL) or malformed. */
function nextOccurrence(rruleStr: string, due: string): string | null {
  try {
    if (due.length <= 10) {
      const dtstart = new Date(`${due}T00:00:00Z`);
      const rule = new RRule({ ...RRule.parseString(rruleStr), dtstart });
      const next = rule.after(dtstart, false);
      return next ? next.toISOString().slice(0, 10) : null;
    }
    // Timed: step in floating local wall-clock time so the task keeps its
    // clock time across a DST change (rrule.js alone works in fixed UTC).
    const opts = RRule.parseString(rruleStr);
    if (opts.until) opts.until = toFloating(opts.until);
    const dtstart = toFloating(new Date(due));
    const next = new RRule({ ...opts, dtstart }).after(dtstart, false);
    return next ? fromFloating(next).toISOString() : null;
  } catch {
    return null;
  }
}

/** Local wall-clock fields stored as UTC fields, rrule.js's "floating" form. */
function toFloating(d: Date): Date {
  return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()));
}
function fromFloating(d: Date): Date {
  return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds());
}

export function taskToggleComplete(id: string): Task {
  const t = taskGet(id);
  if (!t) throw new Error("Task not found");
  // Completing a recurring task reschedules it to the next occurrence instead
  // of completing it (Tasks.org behavior). Once the rule runs out, it
  // completes like a normal task. Un-completing is always a plain toggle.
  if (!t.completed && t.recurrence && t.due_date) {
    const next = nextOccurrence(t.recurrence, t.due_date);
    if (next) {
      const patch: Partial<Task> = { due_date: next };
      if (t.start_date) {
        // Keep the start date the same distance ahead of the new due date.
        const offset = new Date(t.due_date).getTime() - new Date(t.start_date).getTime();
        const newStart = new Date(new Date(next.length <= 10 ? `${next}T00:00:00Z` : next).getTime() - offset);
        patch.start_date = t.start_date.length <= 10 ? newStart.toISOString().slice(0, 10) : newStart.toISOString();
      }
      return taskUpdate(id, patch);
    }
  }
  const completed = t.completed ? 0 : 1;
  return taskUpdate(id, { completed, completed_at: completed ? nowIso() : null } as Partial<Task>);
}

/** Ids of every descendant of a task (children, grandchildren, ...), deleted or
 *  not. The visited set guards against a parent_id cycle in bad data. */
function taskDescendantIds(id: string): string[] {
  const db = getDb();
  const out: string[] = [];
  const seen = new Set<string>([id]);
  const stmt = db.prepare(`SELECT id FROM tasks WHERE parent_id = ?`);
  const queue = [id];
  while (queue.length) {
    const cur = queue.shift()!;
    for (const row of stmt.all(cur) as unknown as { id: string }[]) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      out.push(row.id);
      queue.push(row.id);
    }
  }
  return out;
}

/** Delete a task and its whole subtree (code review 2026-11-10, finding 3: this
 *  used to reach only direct children, so grandchildren stayed live, hidden and
 *  still synced).
 *  - Soft (default): marks the task and every descendant deleted. Returns the ids
 *    that were live before, so undo can bring back exactly those.
 *  - Hard: removes the task row. Descendants that were never on a server go too;
 *    ones with a caldav_uid are only soft-deleted, so the sync's delete loop still
 *    removes their server copy before their row goes. */
export function taskDelete(id: string, hard = false): string[] {
  const db = getDb();
  const ids = [id, ...taskDescendantIds(id)];
  if (hard) {
    const softDel = db.prepare(`UPDATE tasks SET deleted = 1, updated_at = ? WHERE id = ? AND caldav_uid IS NOT NULL`);
    const hardDel = db.prepare(`DELETE FROM tasks WHERE id = ? AND caldav_uid IS NULL`);
    const now = nowIso();
    db.prepare(`DELETE FROM tasks WHERE id = ?`).run(id);
    for (const d of ids.slice(1)) { softDel.run(now, d); hardDel.run(d); }
    // Reminders of rows that are now gone (code review 2026-11-11, finding 3).
    // Synced descendants kept as tombstones keep theirs until their own hard
    // delete; the soft path never touches reminders, so undo keeps them.
    const dropReminders = db.prepare(
      `DELETE FROM reminders WHERE owner_type = 'task' AND owner_id = ? AND NOT EXISTS (SELECT 1 FROM tasks WHERE id = ?)`
    );
    for (const d of ids) dropReminders.run(d, d);
    return [];
  }
  const live = db.prepare(`SELECT id FROM tasks WHERE id = ? AND deleted = 0`);
  const mark = db.prepare(`UPDATE tasks SET deleted = 1, updated_at = ? WHERE id = ?`);
  const now = nowIso();
  const changed: string[] = [];
  for (const t of ids) {
    if (live.get(t)) changed.push(t);
    mark.run(now, t);
  }
  return changed;
}

export function subtasksOf(parentId: string): Task[] {
  return getDb()
    .prepare(`SELECT * FROM tasks WHERE parent_id = ? AND deleted = 0 ORDER BY sort_order ASC`)
    .all(parentId) as unknown as Task[];
}

// ---------- Events ----------
export function eventsAll(): CalendarEvent[] {
  return getDb()
    .prepare(`SELECT * FROM events WHERE deleted = 0 ORDER BY start_date ASC`)
    .all() as unknown as CalendarEvent[];
}

export function eventsByList(listId: string): CalendarEvent[] {
  return getDb()
    .prepare(`SELECT * FROM events WHERE list_id = ? AND deleted = 0 ORDER BY start_date ASC`)
    .all(listId) as unknown as CalendarEvent[];
}

export function eventGet(id: string): CalendarEvent | undefined {
  return getDb().prepare(`SELECT * FROM events WHERE id = ?`).get(id) as unknown as CalendarEvent | undefined;
}

/** Non-recurring only -- creating a recurring event isn't supported yet
 *  (see docs/roadmap.md "Recurring event editing"). */
export function eventCreate(input: Partial<CalendarEvent> & { list_id: string; title: string; start_date: string }): CalendarEvent {
  const db = getDb();
  const id = nanoid();
  const now = nowIso();
  db.prepare(
    `INSERT INTO events (id, list_id, title, notes, location, start_date, end_date, all_day, recurrence, exdates, overrides, tags, caldav_uid, caldav_href, caldav_etag, deleted, dirty, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
  ).run(
    id,
    input.list_id,
    input.title,
    input.notes ?? "",
    input.location ?? "",
    input.start_date,
    input.end_date ?? null,
    input.all_day ?? 1,
    input.recurrence ?? null,
    input.exdates ?? "[]",
    input.overrides ?? "[]",
    input.tags ?? "",
    input.caldav_uid ?? null,
    input.caldav_href ?? null,
    input.caldav_etag ?? null,
    input.dirty ?? (input.caldav_uid ? 0 : 1),
    now,
    now
  );
  // Recurring events are excluded from reminders in v1.
  if (!input.recurrence) ensureDefaultReminder("event", id);
  return eventGet(id)!;
}

export function eventUpdate(id: string, patch: Partial<CalendarEvent>): CalendarEvent {
  const db = getDb();
  const current = eventGet(id);
  if (!current) throw new Error("Event not found");
  // Same convention as taskUpdate: an update carrying caldav_etag comes from
  // the sync engine and leaves the event clean; anything else is a user edit
  // that still needs pushing.
  const isSyncUpdate = Object.prototype.hasOwnProperty.call(patch, "caldav_etag");
  let dirty: 0 | 1;
  if (patch.dirty !== undefined) dirty = patch.dirty;
  else if (isSyncUpdate) dirty = 0;
  else dirty = 1;
  // Bump SEQUENCE on real content edits (not etag-only sync writes) so remote
  // CalDAV clients recognize a genuine revision.
  const sequence = dirty === 1 && !isSyncUpdate ? current.sequence + 1 : current.sequence;
  const merged: CalendarEvent = { ...current, ...patch, dirty, sequence, updated_at: nowIso() };
  // A calendar change (the event panel) is a move, as in taskUpdate: a server
  // copy can't move between calendars in place, so the old calendar gets a
  // delete that waits for the moved event (moved_to) and the event is sent
  // to its new calendar as new. Before, it kept its UID and address, and the
  // old calendar's pull brought the old copy back as a second event
  // (independent review 2026-12-24).
  const listChanged = !isSyncUpdate && patch.list_id !== undefined && merged.list_id !== current.list_id;
  if (listChanged && current.caldav_uid) {
    const now = nowIso();
    db.prepare(
      `INSERT INTO events (id, list_id, title, start_date, caldav_uid, caldav_href, caldav_etag, deleted, dirty, created_at, updated_at, moved_to, moved_content)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?)`
    ).run(nanoid(), current.list_id, current.title, current.start_date, current.caldav_uid, current.caldav_href, current.caldav_etag, now, now, id, movedContent("events", current));
    merged.caldav_uid = null;
    merged.caldav_href = null;
    merged.caldav_etag = null;
  }
  // Moved back into a calendar whose delete for it still waits: take that
  // server copy back (M1).
  const back = listChanged ? takeWaitingMove("events", id, merged.list_id) : null;
  if (back) {
    merged.caldav_uid = back.uid;
    merged.caldav_href = back.href;
    merged.caldav_etag = back.etag;
  }
  db.prepare(
    `UPDATE events SET list_id=?, title=?, notes=?, location=?, start_date=?, end_date=?, all_day=?,
     recurrence=?, exdates=?, overrides=?, tags=?, caldav_uid=?, caldav_href=?, caldav_etag=?, deleted=?, dirty=?, sequence=?, updated_at=?
     WHERE id=?`
  ).run(
    merged.list_id,
    merged.title,
    merged.notes,
    merged.location,
    merged.start_date,
    merged.end_date,
    merged.all_day,
    merged.recurrence,
    merged.exdates,
    merged.overrides,
    merged.tags,
    merged.caldav_uid,
    merged.caldav_href,
    merged.caldav_etag,
    merged.deleted,
    merged.dirty,
    merged.sequence,
    merged.updated_at,
    id
  );
  // Edge case reachable via CalDAV pull (not our own UI yet): a recurring
  // event's recurrence rule is removed on the server, making it eligible for
  // reminders for the first time.
  if (patch.recurrence !== undefined && current.recurrence && !merged.recurrence) ensureDefaultReminder("event", id);
  return eventGet(id)!;
}

/** Soft-deletes a local-only event outright (nothing to push); soft-deletes a
 *  synced event so the push phase can remove it from the server first. */
export function eventDelete(id: string, hard = false) {
  const db = getDb();
  if (hard) {
    db.prepare(`DELETE FROM events WHERE id = ?`).run(id);
    db.prepare(`DELETE FROM reminders WHERE owner_type = 'event' AND owner_id = ?`).run(id);
  } else {
    db.prepare(`UPDATE events SET deleted = 1, updated_at = ? WHERE id = ?`).run(nowIso(), id);
  }
}

/** All events (including soft-deleted) for a list, keyed by CalDAV uid, used by
 *  the sync engine to diff against what the server currently has. */
export function eventsByListWithUid(listId: string): Map<string, CalendarEvent> {
  const rows = getDb()
    .prepare(`SELECT * FROM events WHERE list_id = ?`)
    .all(listId) as unknown as CalendarEvent[];
  const map = new Map<string, CalendarEvent>();
  for (const e of rows) if (e.caldav_uid) map.set(e.caldav_uid, e);
  return map;
}

/** Applies remote content unconditionally -- used for recurring events (still
 *  read-only, so there's never a local edit to protect) and for brand-new
 *  events pulled for the first time. Non-recurring events with local edits go
 *  through `eventUpdate`/`eventCreate` in caldav.ts's etag/dirty-aware sync
 *  instead, so their `dirty` flag and any conflict copy are handled properly. */
export function eventUpsertFromRemote(
  listId: string,
  uid: string,
  href: string,
  etag: string,
  parsed: Omit<CalendarEvent, "id" | "list_id" | "caldav_uid" | "caldav_href" | "caldav_etag" | "deleted" | "dirty" | "sequence" | "exdates" | "overrides" | "created_at" | "updated_at">
): void {
  const db = getDb();
  const now = nowIso();
  const existing = db
    .prepare(`SELECT id FROM events WHERE list_id = ? AND caldav_uid = ?`)
    .get(listId, uid) as { id: string } | undefined;
  if (existing) {
    db.prepare(
      `UPDATE events SET title=?, notes=?, location=?, start_date=?, end_date=?, all_day=?, recurrence=?, tags=?,
       caldav_href=?, caldav_etag=?, deleted=0, dirty=0, updated_at=? WHERE id=?`
    ).run(
      parsed.title,
      parsed.notes,
      parsed.location,
      parsed.start_date,
      parsed.end_date,
      parsed.all_day,
      parsed.recurrence,
      parsed.tags,
      href,
      etag,
      now,
      existing.id
    );
  } else {
    db.prepare(
      `INSERT INTO events (id, list_id, title, notes, location, start_date, end_date, all_day, recurrence, tags, caldav_uid, caldav_href, caldav_etag, deleted, dirty, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`
    ).run(
      nanoid(),
      listId,
      parsed.title,
      parsed.notes,
      parsed.location,
      parsed.start_date,
      parsed.end_date,
      parsed.all_day,
      parsed.recurrence,
      parsed.tags,
      uid,
      href,
      etag,
      now,
      now
    );
  }
}

/** Removes local events for this list whose uid is no longer present remotely
 *  (hard delete). Skips rows with unpushed local edits (`dirty`) so a
 *  same-round-trip remote deletion can't silently destroy in-flight edits --
 *  those get left as a local-only orphan instead, which the push phase will
 *  simply recreate as a new event on the next sync. Deleted rows are left to
 *  the delete loop, as tasksPruneMissing does: a delete a move left waits
 *  there, and an old copy the parser can't read is not listed, so the prune
 *  dropped that delete before it was tried and answered, and Merge into then
 *  took the list for empty (review of round 5, R5-2). The loop ends a delete
 *  on its own when the server says the item is gone (404). */
export function eventsPruneMissing(listId: string, remoteUids: Set<string>) {
  const db = getDb();
  const local = db.prepare(`SELECT id, caldav_uid, dirty FROM events WHERE list_id = ? AND deleted = 0`).all(listId) as { id: string; caldav_uid: string | null; dirty: 0 | 1 }[];
  for (const row of local) {
    if (row.caldav_uid && !remoteUids.has(row.caldav_uid) && !row.dirty) {
      db.prepare(`DELETE FROM events WHERE id = ?`).run(row.id);
      db.prepare(`DELETE FROM reminders WHERE owner_type = 'event' AND owner_id = ?`).run(row.id);
    }
  }
}

/** Remove clean, synced tasks whose uid is no longer on the server: they were
 *  deleted on another device (code review 2026-11-10, finding 2; tasks had no
 *  prune step, so a remote delete stayed here and a later edit re-created it on
 *  the server). Dirty rows are kept so a pending local edit still pushes; already
 *  soft-deleted rows are left to the push-delete loop. Subtasks of a removed task
 *  move to the top level (written directly, so a pending edit keeps its dirty
 *  flag). Returns how many tasks were removed. */
export function tasksPruneMissing(listId: string, remoteUids: Set<string>): number {
  const db = getDb();
  const rows = db
    .prepare(`SELECT id, caldav_uid FROM tasks WHERE list_id = ? AND deleted = 0 AND dirty = 0 AND caldav_uid IS NOT NULL`)
    .all(listId) as { id: string; caldav_uid: string }[];
  let removed = 0;
  for (const row of rows) {
    if (remoteUids.has(row.caldav_uid)) continue;
    db.prepare(`DELETE FROM tasks WHERE id = ?`).run(row.id);
    db.prepare(`DELETE FROM reminders WHERE owner_type = 'task' AND owner_id = ?`).run(row.id);
    db.prepare(`UPDATE tasks SET parent_id = NULL WHERE parent_id = ?`).run(row.id);
    removed++;
  }
  return removed;
}

// ---------- CalDAV accounts ----------
export function accountsAll(): CaldavAccount[] {
  return getDb().prepare(`SELECT * FROM caldav_accounts ORDER BY created_at ASC`).all() as unknown as CaldavAccount[];
}

export function accountCreate(input: Omit<CaldavAccount, "id" | "created_at" | "last_sync_at" | "last_sync_status">): CaldavAccount {
  const db = getDb();
  const id = nanoid();
  const now = nowIso();
  db.prepare(
    `INSERT INTO caldav_accounts (id, label, server_url, username, password_enc, principal_url, last_sync_at, last_sync_status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)`
  ).run(id, input.label, input.server_url, input.username, input.password_enc, input.principal_url ?? null, now);
  return db.prepare(`SELECT * FROM caldav_accounts WHERE id = ?`).get(id) as unknown as CaldavAccount;
}

export function accountUpdate(id: string, patch: Partial<CaldavAccount>): CaldavAccount {
  const db = getDb();
  const current = db.prepare(`SELECT * FROM caldav_accounts WHERE id = ?`).get(id) as unknown as CaldavAccount;
  const merged = { ...current, ...patch };
  db.prepare(
    `UPDATE caldav_accounts SET label=?, server_url=?, carddav_url=?, username=?, password_enc=?, principal_url=?, last_sync_at=?, last_sync_status=? WHERE id=?`
  ).run(
    merged.label,
    merged.server_url,
    merged.carddav_url,
    merged.username,
    merged.password_enc,
    merged.principal_url,
    merged.last_sync_at,
    merged.last_sync_status,
    id
  );
  return db.prepare(`SELECT * FROM caldav_accounts WHERE id = ?`).get(id) as unknown as CaldavAccount;
}

export function accountDelete(id: string) {
  const db = getDb();
  db.prepare(`UPDATE lists SET caldav_account_id = NULL, caldav_calendar_url = NULL, caldav_ctag = NULL WHERE caldav_account_id = ?`).run(id);
  db.prepare(`UPDATE address_books SET carddav_account_id = NULL, carddav_addressbook_url = NULL, carddav_ctag = NULL WHERE carddav_account_id = ?`).run(id);
  db.prepare(`DELETE FROM caldav_accounts WHERE id = ?`).run(id);
}

/** True when this account id resolves to a real row. Link paths validate with
 *  this: the renderer can hold a stale accounts array (account deleted and
 *  re-added while a modal was open), and persisting its dead id silently
 *  detaches the list/book from sync with nothing logged anywhere. */
export function accountExists(id: string): boolean {
  return !!getDb().prepare(`SELECT 1 FROM caldav_accounts WHERE id = ?`).get(id);
}

/** Lists / address books whose dav account id no longer resolves. Such a row
 *  still looks linked in the UI but is skipped by every sync gate, so it fails
 *  completely silently -- this is the check that makes it visible. */
export function davOrphanedLinks(): { lists: TaskList[]; books: AddressBook[] } {
  const db = getDb();
  const lists = db
    .prepare(`SELECT * FROM lists WHERE caldav_account_id IS NOT NULL
              AND caldav_account_id NOT IN (SELECT id FROM caldav_accounts)`)
    .all() as unknown as TaskList[];
  const books = db
    .prepare(`SELECT * FROM address_books WHERE carddav_account_id IS NOT NULL
              AND carddav_account_id NOT IN (SELECT id FROM caldav_accounts)`)
    .all() as unknown as AddressBook[];
  return { lists, books };
}

/** Re-point orphaned links at the live account when there is exactly one, so a
 *  stale id heals itself instead of silently killing sync. With 0 or 2+
 *  accounts the correct target is ambiguous, so they are only reported.
 *  Returns log lines for the caller to write (db.ts must not import syncLog). */
export function davRepairOrphanedLinks(): string[] {
  const { lists, books } = davOrphanedLinks();
  if (!lists.length && !books.length) return [];

  const out: string[] = [];
  const accounts = accountsAll();
  for (const l of lists) out.push(`orphaned list "${l.name}" -> missing account ${l.caldav_account_id}`);
  for (const b of books) out.push(`orphaned address book "${b.name}" -> missing account ${b.carddav_account_id}`);

  if (accounts.length !== 1) {
    out.push(`NOT repairing automatically: ${accounts.length} accounts present, target is ambiguous`);
    return out;
  }

  const db = getDb();
  const target = accounts[0].id;
  for (const l of lists) {
    db.prepare(`UPDATE lists SET caldav_account_id = ? WHERE id = ?`).run(target, l.id);
    out.push(`repaired list "${l.name}" -> account ${target}`);
  }
  for (const b of books) {
    db.prepare(`UPDATE address_books SET carddav_account_id = ? WHERE id = ?`).run(target, b.id);
    out.push(`repaired address book "${b.name}" -> account ${target}`);
  }
  return out;
}

// ---------- Settings ----------
export function settingsAll(): Record<string, string> {
  const rows = getDb().prepare(`SELECT key, value FROM settings`).all() as { key: string; value: string }[];
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

export function settingSet(key: string, value: string) {
  getDb().prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, value);
}

// ---------- Reminders ----------
/** All configured reminders for a task or event, soonest-before-due first
 *  (offset_minutes ascending -- 0 = "at time of" sorts first). */
export function remindersForOwner(ownerType: "task" | "event", ownerId: string): Reminder[] {
  return getDb()
    .prepare(`SELECT * FROM reminders WHERE owner_type = ? AND owner_id = ? ORDER BY offset_minutes ASC`)
    .all(ownerType, ownerId) as unknown as Reminder[];
}

export function reminderCreate(ownerType: "task" | "event", ownerId: string, offsetMinutes: number): Reminder {
  const db = getDb();
  const id = nanoid();
  const now = nowIso();
  db.prepare(
    `INSERT INTO reminders (id, owner_type, owner_id, offset_minutes, fired_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)`
  ).run(id, ownerType, ownerId, offsetMinutes, now);
  return db.prepare(`SELECT * FROM reminders WHERE id = ?`).get(id) as unknown as Reminder;
}

export function reminderDelete(id: string) {
  getDb().prepare(`DELETE FROM reminders WHERE id = ?`).run(id);
}

/** Adds a default reminder the first time an item gets a due/start date. Only
 *  called on the specific null->non-null transition (see call sites below) --
 *  never unconditionally on every edit, since that would silently resurrect a
 *  reminder the user deliberately deleted. */
const DEFAULT_REMINDER_LEAD_MINUTES = 15;
function ensureDefaultReminder(ownerType: "task" | "event", ownerId: string) {
  const db = getDb();
  const count = (
    db.prepare(`SELECT COUNT(*) AS c FROM reminders WHERE owner_type = ? AND owner_id = ?`).get(ownerType, ownerId) as any
  ).c as number;
  // 15 min before (matches Thunderbird's default). A non-zero lead also keeps
  // the alarm safely in the future by the time DAVx5 pulls the event to the
  // phone -- a 0-min ("at time of") default can already be past-due on arrival,
  // and Android silently drops past-due alarms rather than firing them late.
  if (count === 0) reminderCreate(ownerType, ownerId, DEFAULT_REMINDER_LEAD_MINUTES);
}

/** User-facing reminder add/remove -- unlike the raw `reminderCreate`/
 *  `reminderDelete` (used by `ensureDefaultReminder` and the remote-merge
 *  path below, neither of which should trigger a re-push), these also mark
 *  the owning task/event dirty so a reminder-only change gets pushed to
 *  CalDAV as a VALARM on the next sync. */
export function reminderCreateForOwner(ownerType: "task" | "event", ownerId: string, offsetMinutes: number): Reminder {
  const reminder = reminderCreate(ownerType, ownerId, offsetMinutes);
  if (ownerType === "task") taskUpdate(ownerId, { dirty: 1 });
  else eventUpdate(ownerId, { dirty: 1 });
  return reminder;
}

/** Looks up the reminder's owner before deleting so the IPC surface can stay
 *  a single `id` argument (matching the existing `reminders:delete` call
 *  sites in the renderer) while still marking the owner dirty. */
export function reminderDeleteForOwner(id: string) {
  const reminder = getDb().prepare(`SELECT * FROM reminders WHERE id = ?`).get(id) as unknown as Reminder | undefined;
  reminderDelete(id);
  if (!reminder) return;
  if (reminder.owner_type === "task") taskUpdate(reminder.owner_id, { dirty: 1 });
  else eventUpdate(reminder.owner_id, { dirty: 1 });
}

/** Merges reminder offsets read from a CalDAV VALARM pull into the local
 *  `reminders` table. Additive-only: only adds offsets that aren't already
 *  present locally, never removes anything. If `offsets` is empty this is a
 *  complete no-op -- critical because some CalDAV servers (this app's own
 *  Synology target included, per prior VALARM research) strip VALARM blocks
 *  entirely, so a naive "replace local reminders with what the server
 *  returned" would silently wipe every reminder the user has set on every
 *  sync. Uses the raw `reminderCreate` (not the *ForOwner wrapper) so this
 *  never marks the item dirty -- that would cause an immediate re-push and a
 *  spurious sync loop. */
export function mergeRemindersFromRemote(ownerType: "task" | "event", ownerId: string, offsets: number[]) {
  if (offsets.length === 0) return;
  const existing = remindersForOwner(ownerType, ownerId);
  const existingOffsets = new Set(existing.map((r) => r.offset_minutes));
  for (const offset of offsets) {
    if (!existingOffsets.has(offset)) {
      reminderCreate(ownerType, ownerId, offset);
      existingOffsets.add(offset);
    }
  }
}

export interface ReminderDue {
  reminderId: string;
  ownerType: "task" | "event";
  ownerId: string;
  title: string;
  /** The task's due_date / event's start_date this reminder is anchored to. */
  due: string;
}

/** Unfired reminders whose fire time has arrived. Date-only anchors (all-day
 *  tasks/events) fire at hh:mm (the user's default reminder time) on the
 *  target day, minus the offset; timed anchors fire at their exact time minus
 *  the offset. Recurring events are excluded from reminders for v1. */
export function remindersDueForNotification(hh: number, mm: number): ReminderDue[] {
  const db = getDb();
  const reminders = db.prepare(`SELECT * FROM reminders WHERE fired_at IS NULL`).all() as unknown as Reminder[];
  const now = new Date();
  const due: ReminderDue[] = [];
  for (const r of reminders) {
    let anchor: string | null = null;
    let title = "";
    if (r.owner_type === "task") {
      const t = taskGet(r.owner_id);
      if (!t || t.deleted || t.completed || !t.due_date) continue;
      anchor = t.due_date;
      title = t.title;
    } else {
      const e = eventGet(r.owner_id);
      if (!e || e.deleted || e.recurrence) continue;
      anchor = e.start_date;
      title = e.title;
    }
    const dateOnly = anchor.length <= 10;
    const anchorDate = new Date(dateOnly ? `${anchor}T00:00:00` : anchor);
    if (dateOnly) anchorDate.setHours(hh, mm, 0, 0);
    const fireAt = new Date(anchorDate.getTime() - r.offset_minutes * 60_000);
    if (fireAt <= now) due.push({ reminderId: r.id, ownerType: r.owner_type, ownerId: r.owner_id, title, due: anchor });
  }
  return due;
}

export function reminderMarkFired(id: string) {
  getDb().prepare(`UPDATE reminders SET fired_at = ? WHERE id = ?`).run(new Date().toISOString(), id);
}

// ---------- Address Books ----------
export function addressBooksAll(): AddressBook[] {
  return getDb().prepare(`SELECT * FROM address_books ORDER BY sort_order ASC, name ASC`).all() as unknown as AddressBook[];
}

export function addressBookCreate(name: string, color?: string): AddressBook {
  const db = getDb();
  const id = nanoid();
  const now = nowIso();
  const maxOrder = (db.prepare(`SELECT COALESCE(MAX(sort_order), -1) AS m FROM address_books`).get() as any).m as number;
  const order = maxOrder + 1;
  const finalColor = color ?? pickCollectionColor(order);
  db.prepare(
    `INSERT INTO address_books (id, name, color, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`
  ).run(id, name, finalColor, order, now, now);
  return db.prepare(`SELECT * FROM address_books WHERE id = ?`).get(id) as unknown as AddressBook;
}

export function addressBookUpdate(id: string, patch: Partial<AddressBook>): AddressBook {
  const db = getDb();
  const current = db.prepare(`SELECT * FROM address_books WHERE id = ?`).get(id) as unknown as AddressBook;
  if (!current) throw new Error("Address book not found");
  const merged = { ...current, ...patch, updated_at: nowIso() };
  db.prepare(
    `UPDATE address_books SET name=?, color=?, sort_order=?, carddav_account_id=?, carddav_addressbook_url=?, carddav_ctag=?, updated_at=? WHERE id=?`
  ).run(
    merged.name,
    merged.color,
    merged.sort_order,
    merged.carddav_account_id,
    merged.carddav_addressbook_url,
    merged.carddav_ctag,
    merged.updated_at,
    id
  );
  return db.prepare(`SELECT * FROM address_books WHERE id = ?`).get(id) as unknown as AddressBook;
}

export function addressBookDelete(id: string) {
  const db = getDb();
  db.prepare(`DELETE FROM contacts WHERE address_book_id = ?`).run(id);
  db.prepare(`DELETE FROM address_books WHERE id = ?`).run(id);
}

// ---------- Contacts ----------
export function contactsAll(): Contact[] {
  return getDb().prepare(`SELECT * FROM contacts WHERE deleted = 0 ORDER BY fn ASC`).all() as unknown as Contact[];
}

export function contactsByBook(bookId: string): Contact[] {
  return getDb()
    .prepare(`SELECT * FROM contacts WHERE address_book_id = ? AND deleted = 0 ORDER BY fn ASC`)
    .all(bookId) as unknown as Contact[];
}

export function contactGet(id: string): Contact | undefined {
  return getDb().prepare(`SELECT * FROM contacts WHERE id = ?`).get(id) as unknown as Contact | undefined;
}

export function contactCreate(input: Partial<Contact> & { address_book_id: string }): Contact {
  const db = getDb();
  const id = nanoid();
  const now = nowIso();
  db.prepare(
    `INSERT INTO contacts (id, address_book_id, fn, prefix, first_name, middle_name, last_name, suffix, nickname, org, title, bday, anniversary, notes, categories, photo, phones, emails, addresses, urls, impps, related, raw_vcard, carddav_uid, carddav_href, carddav_etag, deleted, dirty, sequence, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, ?, ?)`
  ).run(
    id,
    input.address_book_id,
    input.fn ?? "",
    input.prefix ?? "",
    input.first_name ?? "",
    input.middle_name ?? "",
    input.last_name ?? "",
    input.suffix ?? "",
    input.nickname ?? "",
    input.org ?? "",
    input.title ?? "",
    input.bday ?? null,
    input.anniversary ?? null,
    input.notes ?? "",
    input.categories ?? "",
    input.photo ?? "",
    input.phones ?? "[]",
    input.emails ?? "[]",
    input.addresses ?? "[]",
    input.urls ?? "[]",
    input.impps ?? "[]",
    input.related ?? "[]",
    input.raw_vcard ?? "",
    input.carddav_uid ?? null,
    input.carddav_href ?? null,
    input.carddav_etag ?? null,
    // Sync-created contacts arrive with a CardDAV UID and are already on the
    // server; anything else is a local creation that still needs pushing.
    input.dirty ?? (input.carddav_uid ? 0 : 1),
    now,
    now
  );
  return contactGet(id)!;
}

export function contactUpdate(id: string, patch: Partial<Contact>): Contact {
  const db = getDb();
  const current = contactGet(id);
  if (!current) throw new Error("Contact not found");
  // Same convention as tasks/events: an update carrying carddav_etag comes from
  // the sync engine and leaves the contact clean; anything else is a user edit
  // that still needs pushing.
  const isSyncUpdate = Object.prototype.hasOwnProperty.call(patch, "carddav_etag");
  let dirty: 0 | 1;
  if (patch.dirty !== undefined) dirty = patch.dirty;
  else if (isSyncUpdate) dirty = 0;
  else dirty = 1;
  const sequence = dirty === 1 && !isSyncUpdate ? current.sequence + 1 : current.sequence;
  const merged: Contact = { ...current, ...patch, dirty, sequence, updated_at: nowIso() };
  // Same re-home as taskUpdate: a vCard can't move between address books in
  // place, so when a user moves a contact out of a server-linked book, leave a
  // tombstone there (the delete-push removes the old card) and clear this row's
  // CardDAV identity so it is pushed fresh into the new book. Without this the
  // old book's next pull re-imports the card and the contact is duplicated.
  const bookChanged = !isSyncUpdate && patch.address_book_id !== undefined && merged.address_book_id !== current.address_book_id;
  if (bookChanged && current.carddav_uid) {
    const oldBook = db.prepare(`SELECT carddav_addressbook_url FROM address_books WHERE id = ?`).get(current.address_book_id) as
      { carddav_addressbook_url: string | null } | undefined;
    if (oldBook?.carddav_addressbook_url) {
      tombstoneMovedContact(current);
      merged.carddav_uid = null;
      merged.carddav_href = null;
      merged.carddav_etag = null;
    }
  }
  // Moved back into a book whose delete for it still waits: take that server
  // card back (independent review 2026-12-24, M1 and S1).
  const back = bookChanged ? takeWaitingMove("contacts", id, merged.address_book_id) : null;
  if (back) {
    merged.carddav_uid = back.uid;
    merged.carddav_href = back.href;
    merged.carddav_etag = back.etag;
  }
  db.prepare(
    `UPDATE contacts SET address_book_id=?, fn=?, prefix=?, first_name=?, middle_name=?, last_name=?, suffix=?, nickname=?, org=?, title=?, bday=?, anniversary=?, notes=?, categories=?, photo=?, phones=?, emails=?, addresses=?, urls=?, impps=?, related=?, raw_vcard=?, carddav_uid=?, carddav_href=?, carddav_etag=?, deleted=?, dirty=?, sequence=?, updated_at=? WHERE id=?`
  ).run(
    merged.address_book_id,
    merged.fn,
    merged.prefix,
    merged.first_name,
    merged.middle_name,
    merged.last_name,
    merged.suffix,
    merged.nickname,
    merged.org,
    merged.title,
    merged.bday,
    merged.anniversary,
    merged.notes,
    merged.categories,
    merged.photo,
    merged.phones,
    merged.emails,
    merged.addresses,
    merged.urls,
    merged.impps,
    merged.related,
    merged.raw_vcard,
    merged.carddav_uid,
    merged.carddav_href,
    merged.carddav_etag,
    merged.deleted,
    merged.dirty,
    merged.sequence,
    merged.updated_at,
    id
  );
  return contactGet(id)!;
}

/** Soft-deleted tombstone on the moved contact's OLD book carrying its former
 *  CardDAV identity. That book's sync deletes the card from the server (`deleted
 *  = 1 AND carddav_uid IS NOT NULL`) and then hard-deletes the tombstone; its
 *  pull loop also skips the uid meanwhile, so the card can't be re-imported. */
function tombstoneMovedContact(c: Contact): void {
  const now = nowIso();
  getDb().prepare(
    `INSERT INTO contacts (id, address_book_id, fn, carddav_uid, carddav_href, carddav_etag, deleted, dirty, created_at, updated_at, moved_to, moved_content)
     VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?)`
  ).run(nanoid(), c.address_book_id, c.fn, c.carddav_uid, c.carddav_href, c.carddav_etag, now, now, c.id, movedContent("contacts", c));
}

/** movedCopyStored for contacts: the delete a move to another book left waits
 *  until the moved card is stored (it has a server UID when its book is
 *  linked), so a card the new book's server refused is never on no server at
 *  all (independent review 2026-12-24, S1). */
export function movedContactStored(movedTo: string, ownBookId: string): boolean {
  const r = getDb()
    .prepare(`SELECT c.deleted AS deleted, c.carddav_uid AS uid, c.address_book_id AS book, b.carddav_account_id AS account, b.carddav_addressbook_url AS url FROM contacts c LEFT JOIN address_books b ON b.id = c.address_book_id WHERE c.id = ?`)
    .get(movedTo) as { deleted: number; uid: string | null; book: string; account: string | null; url: string | null } | undefined;
  if (!r || r.deleted) return true;
  if (r.book === ownBookId) return true;
  if (!r.account || !r.url) return true;
  return !!r.uid;
}

export function contactDelete(id: string, hard = false) {
  const db = getDb();
  if (hard) {
    db.prepare(`DELETE FROM contacts WHERE id = ?`).run(id);
  } else {
    db.prepare(`UPDATE contacts SET deleted = 1, updated_at = ? WHERE id = ?`).run(nowIso(), id);
  }
}

/** Manual merge: write the user's chosen combined fields onto the keeper (as a
 *  normal edit, so it's marked dirty and pushes on the next sync), then
 *  soft-delete the other contacts so their removal also propagates to the
 *  server. Returns the updated keeper. */
export function contactsMerge(keeperId: string, loserIds: string[], patch: Partial<Contact>): Contact {
  const keeper = contactGet(keeperId);
  if (!keeper) throw new Error("Keeper contact not found");
  const updated = contactUpdate(keeperId, patch);
  for (const id of loserIds) {
    if (id === keeperId) continue;
    contactDelete(id, false);
  }
  return updated;
}

/** All contacts (including soft-deleted) for a book, keyed by CardDAV uid --
 *  used by the sync engine to diff against what the server currently has. */
export function contactsByBookWithUid(bookId: string): Map<string, Contact> {
  const rows = getDb()
    .prepare(`SELECT * FROM contacts WHERE address_book_id = ?`)
    .all(bookId) as unknown as Contact[];
  const map = new Map<string, Contact>();
  for (const c of rows) if (c.carddav_uid) map.set(c.carddav_uid, c);
  return map;
}

/** Removes local contacts for this book whose uid is no longer present remotely
 *  (hard delete). Skips rows with unpushed local edits (`dirty`), and deleted
 *  rows, which the delete loop ends itself (as eventsPruneMissing, R5-2). */
export function contactsPruneMissing(bookId: string, remoteUids: Set<string>) {
  const db = getDb();
  const local = db
    .prepare(`SELECT id, carddav_uid, dirty FROM contacts WHERE address_book_id = ? AND deleted = 0`)
    .all(bookId) as { id: string; carddav_uid: string | null; dirty: 0 | 1 }[];
  for (const row of local) {
    if (row.carddav_uid && !remoteUids.has(row.carddav_uid) && !row.dirty) {
      db.prepare(`DELETE FROM contacts WHERE id = ?`).run(row.id);
    }
  }
}

// ---------- Contact groups (CardDAV group cards -> labels) ----------
export function contactGroupsByBook(bookId: string): ContactGroup[] {
  return getDb()
    .prepare(`SELECT * FROM contact_groups WHERE address_book_id = ? AND deleted = 0`)
    .all(bookId) as unknown as ContactGroup[];
}

/** Insert or update a group card by (book, uid). Match on carddav_uid so a
 *  re-pull of the same group card updates its membership in place. */
export function contactGroupUpsert(input: {
  address_book_id: string;
  name: string;
  carddav_uid: string | null;
  carddav_href: string | null;
  carddav_etag: string | null;
  member_uids: string[];
  raw_vcard: string;
}): void {
  const db = getDb();
  const now = nowIso();
  const members = JSON.stringify(input.member_uids);
  const existing = input.carddav_uid
    ? (db
        .prepare(`SELECT id FROM contact_groups WHERE address_book_id = ? AND carddav_uid = ?`)
        .get(input.address_book_id, input.carddav_uid) as { id: string } | undefined)
    : undefined;
  if (existing) {
    db.prepare(
      `UPDATE contact_groups SET name=?, carddav_href=?, carddav_etag=?, member_uids=?, raw_vcard=?, deleted=0, updated_at=? WHERE id=?`
    ).run(input.name, input.carddav_href, input.carddav_etag, members, input.raw_vcard, now, existing.id);
  } else {
    db.prepare(
      `INSERT INTO contact_groups (id, address_book_id, name, carddav_uid, carddav_href, carddav_etag, member_uids, raw_vcard, deleted, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
    ).run(nanoid(), input.address_book_id, input.name, input.carddav_uid, input.carddav_href, input.carddav_etag, members, input.raw_vcard, now, now);
  }
}

/** Remove local group cards for this book whose uid is no longer on the server. */
export function contactGroupsPruneMissing(bookId: string, remoteUids: Set<string>) {
  const db = getDb();
  const local = db
    .prepare(`SELECT id, carddav_uid FROM contact_groups WHERE address_book_id = ?`)
    .all(bookId) as { id: string; carddav_uid: string | null }[];
  for (const row of local) {
    if (row.carddav_uid && !remoteUids.has(row.carddav_uid)) {
      db.prepare(`DELETE FROM contact_groups WHERE id = ?`).run(row.id);
    }
  }
}

/** Map of contact-row id -> labels inherited from group cards, matched by
 *  (book, member UID). */
function groupLabelsByContactId(): Map<string, string[]> {
  const db = getDb();
  const groups = db.prepare(`SELECT * FROM contact_groups WHERE deleted = 0`).all() as unknown as ContactGroup[];
  const byBookUid = new Map<string, string[]>(); // "bookId|uid" -> [names]
  for (const g of groups) {
    let members: string[] = [];
    try { const v = JSON.parse(g.member_uids || "[]"); if (Array.isArray(v)) members = v; } catch { /* ignore */ }
    for (const uid of members) {
      const k = `${g.address_book_id}|${uid}`;
      const arr = byBookUid.get(k) ?? byBookUid.set(k, []).get(k)!;
      if (g.name && !arr.includes(g.name)) arr.push(g.name);
    }
  }
  const rows = db.prepare(`SELECT id, address_book_id, carddav_uid FROM contacts WHERE deleted = 0`).all() as
    { id: string; address_book_id: string; carddav_uid: string | null }[];
  const byId = new Map<string, string[]>();
  for (const r of rows) {
    if (!r.carddav_uid) continue;
    const names = byBookUid.get(`${r.address_book_id}|${r.carddav_uid}`);
    if (names && names.length) byId.set(r.id, names);
  }
  return byId;
}

/** Contacts decorated with group-derived `group_labels` for the renderer. Keeps
 *  the stored `categories` column untouched (so it round-trips), merging group
 *  membership only for display/filter. */
export function contactsAllForUi(): Contact[] {
  const contacts = contactsAll();
  const byId = groupLabelsByContactId();
  return contacts.map((c) => {
    const names = byId.get(c.id);
    return names && names.length ? { ...c, group_labels: names.join(", ") } : c;
  });
}
