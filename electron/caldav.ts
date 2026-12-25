import { createDAVClient } from "tsdav";

type Client = Awaited<ReturnType<typeof createDAVClient>>;
import { app, safeStorage } from "electron";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import {
  getDb,
  CaldavAccount,
  TaskList,
  Task,
  CalendarEvent,
  listsAll,
  listUpdate,
  listCreate,
  listFindByCalendar,
  davUrlKey,
  tasksByList,
  tasksByListWithUid,
  taskGet,
  taskCreate,
  taskUpdate,
  taskDelete,
  eventsByList,
  eventsByListWithUid,
  eventCreate,
  eventUpdate,
  eventDelete,
  eventsPruneMissing,
  tasksPruneMissing,
  remindersForOwner,
  mergeRemindersFromRemote,
  accountExists,
  listDetachForeignSyncIdentity,
  deleteTargetHref,
  sharesServerItem,
  uploadPatch,
  keepDirty,
  stillDeleted,
  broughtBackDuringDelete,
  movedCopyStored,
  eventGet,
  sameEtag,
  clearMovedTo,
  movedSnapshot,
  waitingMoveFrom
} from "./db.js";
import { taskToVTodo, parseVTodo, newUid, ParsedVTodo, eventToVEvent, parseVEvent, ParsedVEvent, EventOverride } from "./ical.js";

/** Append a timestamped line to sync.log in the app's user-data folder, so sync
 *  behavior can be diagnosed after the fact. Best-effort: never breaks sync. */
export function syncLog(line: string) {
  try {
    const file = path.join(app.getPath("userData"), "sync.log");
    try {
      if (fs.statSync(file).size > 1_000_000) fs.renameSync(file, `${file}.1`);
    } catch { /* file doesn't exist yet */ }
    fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
  } catch { /* logging must never break sync */ }
}

/** The UID a task uses on the server -- its stored caldav_uid once synced, else
 *  the same deterministic fallback taskToVTodo would generate. Used to fill a
 *  subtask's RELATED-TO with its PARENT's UID. */
function effectiveUid(t: Task, firstSend?: Map<string, string>): string {
  return t.caldav_uid || firstSend?.get(t.id) || `${t.id}@tasks-desktop`;
}
/** The parent's server UID for a subtask, or undefined if it has no parent. */
function parentUidFor(t: Task, firstSend?: Map<string, string>): string | undefined {
  if (!t.parent_id) return undefined;
  const p = taskGet(t.parent_id);
  return p ? effectiveUid(p, firstSend) : undefined;
}
/** The UID each task not yet on the server is sent under: its own
 *  `<id>@tasks-desktop`, unless this calendar already holds that UID (the
 *  server listed it in this sync, or another live task here has it). That
 *  happens when a moved task comes back to a list where its old copy was kept
 *  (both copies kept, after an edit on another device): the server refused the
 *  upload under that name on every sync, and the delete waiting in the list it
 *  came from waited for good (independent review 2026-12-24, R4-1). Then it
 *  gets `<id>-2@tasks-desktop` (or -3, and so on): the same on every sync until
 *  it is stored, so a subtask sent before or after it names it as its parent. */
function firstSendUids(tasks: Task[], listed: Set<string>): Map<string, string> {
  const taken = new Set(listed);
  for (const t of tasks) if (!t.deleted && t.caldav_uid) taken.add(t.caldav_uid);
  const out = new Map<string, string>();
  for (const t of tasks) {
    if (t.deleted || t.caldav_uid) continue;
    let uid = `${t.id}@tasks-desktop`;
    for (let n = 2; taken.has(uid); n++) uid = `${t.id}-${n}@tasks-desktop`;
    taken.add(uid);
    out.set(t.id, uid);
  }
  return out;
}
/** Map a RELATED-TO parent UID (from a pulled VTODO) back to a local task id.
 *  Matches either the parent's stored caldav_uid or its deterministic local
 *  UID. Searches within the same list (subtasks share their parent's list).
 *  Returns null if the parent isn't present locally yet. */
function localParentId(parentUid: string | null, listId: string): string | null {
  if (!parentUid) return null;
  const candidates = tasksByList(listId);
  const byUid = candidates.find((t) => t.caldav_uid === parentUid);
  if (byUid) return byUid.id;
  const m = parentUid.match(/^(.+)@tasks-desktop$/);
  if (m) {
    const byLocal = candidates.find((t) => t.id === m[1]);
    if (byLocal) return byLocal.id;
  }
  return null;
}

/** True when an error message (or an HTTP status) indicates the resource is
 *  absent on the server: a 404 (Not Found) or 410 (Gone). Used both for the
 *  "collection is dead" pull case and the "already deleted" delete case, where
 *  absence is the desired end state, not a failure. */
function isNotFound(msgOrStatus: string | number | undefined | null): boolean {
  if (msgOrStatus == null) return false;
  if (typeof msgOrStatus === "number") return msgOrStatus === 404 || msgOrStatus === 410;
  return /\b(404|410)\b/.test(msgOrStatus);
}

/** Compare two object URLs by path only (servers report absolute or relative). */
function samePath(a: string, b: string): boolean {
  const p = (u: string) => { try { return new URL(u, "http://x").pathname; } catch { return u; } };
  return p(a) === p(b);
}

/** Date equality that tolerates formatting differences (ms, timezone spelling)
 *  but distinguishes date-only from date+time values. */
function dateEq(a: string | null, b: string | null): boolean {
  if (!a || !b) return (a ?? null) === (b ?? null);
  const aDateOnly = a.length <= 10;
  const bDateOnly = b.length <= 10;
  if (aDateOnly !== bDateOnly) return false;
  return aDateOnly ? a === b : new Date(a).getTime() === new Date(b).getTime();
}

/** True when the remote VTODO carries the same content as the local task. Then
 *  an etag difference is just a version-stamp move, typically our own last
 *  push whose PUT response carried no ETag header, not a real remote edit. */
/** Whether the server's copy of an item has a reminder (an offset) that
 *  `local` doesn't, for the keep-both check after a move (review of round 5,
 *  m6). Only one added or changed there counts: Daynizer merges reminders from
 *  the server without removing any, some servers drop VALARMs, and a default
 *  reminder added here is never sent, so one missing on the server is not a
 *  change made there. `local` undefined (a snapshot from before reminders
 *  were recorded): nothing to compare. */
function newReminderOn(remote: number[], local: number[] | null | undefined): boolean {
  if (!Array.isArray(local)) return false;
  const have = new Set(local.map(Number));
  return remote.some((o) => !have.has(Number(o)));
}

function sameContent(local: Task, remote: ParsedVTodo): boolean {
  const norm = (s: string | null | undefined) => (s ?? "").trim();
  const tagSet = (s: string | null | undefined) =>
    norm(s).split(",").map((t) => t.trim()).filter(Boolean).sort().join(",");
  return (
    norm(local.title) === norm(remote.title) &&
    norm(local.notes) === norm(remote.notes) &&
    dateEq(local.due_date, remote.due_date) &&
    dateEq(local.start_date, remote.start_date) &&
    (local.priority || 0) === (remote.priority || 0) &&
    (local.completed ? 1 : 0) === remote.completed &&
    norm(local.recurrence) === norm(remote.recurrence) &&
    tagSet(local.tags) === tagSet(remote.tags)
  );
}

/** True when the remote VEVENT carries the same content as the local event.
 *  Same purpose as `sameContent` for tasks -- an etag-only move (typically our
 *  own last push) shouldn't be treated as a real remote edit. */
/** Parse the JSON-text exdates/overrides columns off a local event row. */
function localExdates(e: CalendarEvent): string[] {
  try { return JSON.parse(e.exdates || "[]"); } catch { return []; }
}
function localOverrides(e: CalendarEvent): EventOverride[] {
  try { return JSON.parse(e.overrides || "[]"); } catch { return []; }
}

/** Order-independent equality for a set of occurrence dates. */
function sameExdates(local: string[], remote: string[]): boolean {
  return [...local].sort().join("|") === [...remote].sort().join("|");
}

/** Order-independent equality for override lists, compared field-by-field. */
function sameOverrides(local: EventOverride[], remote: EventOverride[]): boolean {
  const norm = (o: EventOverride) =>
    JSON.stringify({
      recurrence_id: o.recurrence_id,
      title: o.title ?? "",
      notes: o.notes ?? "",
      location: o.location ?? "",
      start_date: o.start_date,
      end_date: o.end_date ?? null,
      all_day: o.all_day
    });
  return local.map(norm).sort().join("§") === remote.map(norm).sort().join("§");
}

function sameEventContent(local: CalendarEvent, remote: ParsedVEvent): boolean {
  const norm = (s: string | null | undefined) => (s ?? "").trim();
  const tagSet = (s: string | null | undefined) =>
    norm(s).split(",").map((t) => t.trim()).filter(Boolean).sort().join(",");
  return (
    norm(local.title) === norm(remote.title) &&
    norm(local.notes) === norm(remote.notes) &&
    norm(local.location) === norm(remote.location) &&
    dateEq(local.start_date, remote.start_date) &&
    dateEq(local.end_date, remote.end_date) &&
    (local.all_day ? 1 : 0) === remote.all_day &&
    norm(local.recurrence) === norm(remote.recurrence) &&
    tagSet(local.tags) === tagSet(remote.tags) &&
    sameExdates(localExdates(local), remote.exdates) &&
    sameOverrides(localOverrides(local), remote.overrides)
  );
}

export function encryptPassword(plain: string): string {
  if (safeStorage.isEncryptionAvailable()) {
    return safeStorage.encryptString(plain).toString("base64");
  }
  return Buffer.from(plain, "utf-8").toString("base64");
}

export function decryptPassword(enc: string): string {
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return safeStorage.decryptString(Buffer.from(enc, "base64"));
    }
  } catch {
    // fall through to base64 decode for unencrypted/legacy values
  }
  return Buffer.from(enc, "base64").toString("utf-8");
}

/** True for the built-in server's own loopback HTTPS URL (the auto-wired
 *  "self-account"). Scoped to loopback so nothing below ever weakens TLS for a
 *  real remote server (Synology/Nextcloud/Google). */
function isLoopbackHttps(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return h === "127.0.0.1" || h === "::1" || h === "localhost";
  } catch { return false; }
}

/** Minimal fetch built on Node's core http/https client, used ONLY for the
 *  built-in server's self-signed loopback account (C4). Two reasons Node's core
 *  client, not the default global `fetch` (undici), is used here:
 *    1. The cert is self-signed, so we set `rejectUnauthorized: false` (safe:
 *       loopback only).
 *    2. undici's strict HTTP/1.1 parser asserts (`assert(!this.paused)` →
 *       uncaught crash) on the bundled Radicale server's HTTPS response framing;
 *       Node's lenient llhttp client handles it fine.
 *  Implements just the Response surface tsdav uses (ok/status/statusText/url/
 *  redirected + headers.get() + text()). Redirects are returned as-is, never
 *  auto-followed, tsdav's service discovery sends `redirect:"manual"` and reads
 *  the Location header itself. Real remote accounts keep the default global
 *  fetch (unchanged, proven). */
function nodeLoopbackFetch(url: string, init: any = {}): Promise<any> {
  return nodeCoreFetch(url, init, { rejectUnauthorized: false });
}

/** Keep-alive agents for sync and Copy to... over Node's core client (fewer TLS
 *  handshakes for thousands of small requests). A connection the server closed
 *  while idle shows up as ECONNRESET on the next request; nodeCoreFetch retries
 *  that once on a fresh connection. */
const davAgents = {
  http: new http.Agent({ keepAlive: true, maxSockets: 8 }),
  https: new https.Agent({ keepAlive: true, maxSockets: 8 })
};

/** The fetch sync and Copy to... use for every real server. undici (the global
 *  fetch) crashes the whole app against Radicale over https: `assert(!this.paused)`
 *  in Parser.finish, thrown from a socket event, so no try/catch can stop it.
 *  It happens when Radicale closes the connection while the main process is busy
 *  for a moment and undici has paused reading. Seen 2026-11-20 in Copy to...
 *  (moved to this client then) and 2026-11-21 in regular sync to Radicale 3.9 on
 *  the Synology (moved to this client too). Node's core client reports the same
 *  trouble as a normal, catchable error. Certificates are checked as usual,
 *  unless Settings allows self-signed ones (NODE_TLS_REJECT_UNAUTHORIZED=0,
 *  which the core client honors too). Follows redirects unless told not to. */
export function nodeDavFetch(url: string, init: any = {}): Promise<any> {
  return nodeCoreFetch(url, init, { agents: davAgents, idleTimeoutMs: 60_000 });
}

function toBodyBuffer(raw: unknown): Buffer | null {
  if (raw == null) return null;
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof Uint8Array) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (raw instanceof ArrayBuffer) return Buffer.from(raw);
  return Buffer.from(String(raw), "utf8");
}

function nodeCoreFetch(
  url: string,
  init: any,
  opts: { rejectUnauthorized?: false; agents?: { http: http.Agent; https: https.Agent }; idleTimeoutMs?: number },
  hops = 0,
  retried = false
): Promise<any> {
  return new Promise((resolve, reject) => {
    let u: URL;
    try { u = new URL(url); } catch (e) { reject(e); return; }
    const isHttps = u.protocol === "https:";
    const mod = isHttps ? https : http;
    const body = toBodyBuffer(init.body);
    const headers: Record<string, string> = { ...(init.headers || {}) };
    // Radicale's bundled Python server does NOT read chunked request bodies, and
    // Node's http.request uses chunked transfer-encoding unless Content-Length is
    // set. Without an explicit length the server sees an EMPTY body, PUT fails
    // with 400 "Item contains 0 components" and REPORT/PROPFIND return nothing.
    // So always send a Content-Length for a bodied request.
    if (body && headers["Content-Length"] == null && headers["content-length"] == null) {
      headers["Content-Length"] = String(body.length);
    }
    const method = String(init.method || "GET").toUpperCase();
    const reqOpts: https.RequestOptions = {
      protocol: u.protocol,
      hostname: u.hostname.replace(/^\[|\]$/g, ""),
      port: u.port,
      path: `${u.pathname}${u.search}`,
      method,
      headers,
      timeout: opts.idleTimeoutMs ?? 30_000
    };
    // Left out unless asked for, so the core client keeps its own default
    // (checked, or not when Settings allows self-signed certificates).
    if (opts.rejectUnauthorized === false) reqOpts.rejectUnauthorized = false;
    if (opts.agents) reqOpts.agent = isHttps ? opts.agents.https : opts.agents.http;
    const req = mod.request(
      reqOpts,
      (res) => {
        const status0 = res.statusCode ?? 0;
        const location = res.headers.location;
        // fetch's redirect: "follow" (the default), for callers that don't send
        // "manual" (tsdav's discovery does and reads Location itself).
        if (init.redirect !== "manual" && location && [301, 302, 303, 307, 308].includes(status0) && hops < 5) {
          res.resume();
          const next = new URL(location, u).toString();
          const asGet = status0 === 303 || ((status0 === 301 || status0 === 302) && method === "POST");
          let nextInit = init;
          if (asGet) {
            const h: Record<string, string> = {};
            for (const [k, v] of Object.entries(init.headers || {})) if (!/^content-(length|type)$/i.test(k)) h[k] = v as string;
            nextInit = { ...init, method: "GET", body: undefined, headers: h };
          }
          resolve(nodeCoreFetch(next, nextInit, opts, hops + 1));
          return;
        }
        const chunks: Buffer[] = [];
        let ended = false;
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        // A connection that drops mid-answer: an error, never a half item.
        res.on("close", () => { if (!ended) reject(new Error("The connection closed before the answer was complete")); });
        res.on("end", () => {
          ended = true;
          const text = Buffer.concat(chunks).toString("utf8");
          const status = res.statusCode ?? 0;
          resolve({
            ok: status >= 200 && status < 300,
            status,
            statusText: res.statusMessage ?? "",
            url,
            redirected: hops > 0,
            headers: {
              get: (name: string) => {
                const v = res.headers[name.toLowerCase()];
                if (v == null) return null;
                return Array.isArray(v) ? v.join(", ") : String(v);
              }
            },
            text: async () => text,
            json: async () => JSON.parse(text),
            arrayBuffer: async () => {
              const b = Buffer.concat(chunks);
              return b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
            }
          });
        });
        res.on("error", reject);
      }
    );
    req.on("error", (e: NodeJS.ErrnoException) => {
      // A kept-open connection the server had already closed: the request never
      // reached it, so send it once more on a fresh connection (Node's advice
      // for keep-alive agents).
      if (req.reusedSocket && e.code === "ECONNRESET" && !retried) {
        resolve(nodeCoreFetch(url, init, opts, hops, true));
        return;
      }
      reject(e);
    });
    req.on("timeout", () => { req.destroy(new Error("Request timed out")); });
    if (body != null) req.write(body);
    req.end();
  });
}

/** The `fetch` override to hand tsdav for a given server URL: Node's core client
 *  for our self-signed loopback server, otherwise undefined (tsdav uses the
 *  default global fetch). Shared with carddav.ts so both clients treat the
 *  self-account the same way. */
export function loopbackFetchFor(url: string): typeof nodeLoopbackFetch | undefined {
  return isLoopbackHttps(url) ? nodeLoopbackFetch : undefined;
}

/** The fetch tsdav (sync, both CalDAV and CardDAV) and Copy to... (davcopy.ts)
 *  use for a server: Node's core client always (see nodeDavFetch), skipping the
 *  certificate check only for the built-in server's loopback address. The
 *  global fetch is never used for DAV since 2026-11-21. */
export function davFetchFor(url: string): (url: string, init?: any) => Promise<any> {
  return loopbackFetchFor(url) ?? nodeDavFetch;
}

async function clientFor(account: CaldavAccount): Promise<Client> {
  const client = await createDAVClient({
    serverUrl: account.server_url,
    credentials: {
      username: account.username,
      password: decryptPassword(account.password_enc)
    },
    authMethod: "Basic",
    defaultAccountType: "caldav",
    // Node's core client for every server (undici crashes on Radicale, see
    // nodeDavFetch); the built-in server's loopback address skips the cert check.
    fetch: davFetchFor(account.server_url) as any
  });
  return client;
}

/** Yield the main-process event loop so queued IPC (create/edit/load a task,
 *  save keystrokes) is serviced between chunks of a sync. node:sqlite is
 *  synchronous, so without this a large pull monopolizes the single thread and
 *  the UI is unresponsive until it finishes. Scheduling breather only -- it
 *  changes nothing about what syncs. */
function yieldTick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export interface DiscoveredCalendar {
  url: string;
  displayName: string;
  ctag: string | null;
  supportsTodo: boolean;
  color: string | null;
}

export async function testConnection(account: CaldavAccount): Promise<{ ok: boolean; message: string }> {
  try {
    const client = await clientFor(account);
    const calendars = await client.fetchCalendars();
    return { ok: true, message: `Connected. Found ${calendars.length} calendar(s).` };
  } catch (err: any) {
    return { ok: false, message: err?.message || String(err) };
  }
}

/** Coerce a CalDAV calendar-color property to a plain string (or null).
 *  tsdav returns whatever its XML parser produced for <calendar-color>. Most
 *  servers give a bare string ("#RRGGBBAA"), but some (e.g. Nextcloud's
 *  user-created task lists) return an object like { _cdata: "#0082C9FF" }.
 *  Passing a non-primitive straight into SQLite throws "Provided value cannot
 *  be bound to SQLite parameter 3" (the `color` column of the list INSERT),
 *  which previously made those lists impossible to connect. */
function normalizeCalendarColor(raw: unknown): string | null {
  if (raw == null) return null;
  if (typeof raw === "string") return raw.trim() || null;
  if (typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    const v = o._cdata ?? o._text ?? o["#text"] ?? o._;
    if (typeof v === "string") return v.trim() || null;
  }
  return null;
}

export async function discoverCalendars(account: CaldavAccount): Promise<DiscoveredCalendar[]> {
  const client = await clientFor(account);
  const calendars = await client.fetchCalendars();
  // Previously filtered to VTODO-capable calendars only, since linking was
  // task-only. Now that the calendar view pulls VEVENTs too, event-only
  // calendars (the common case for Google/Outlook-style setups where Tasks
  // and Calendar are separate collections) need to be linkable as well.
  return calendars
    .map((cal) => ({
      url: String(cal.url),
      displayName: String(cal.displayName || cal.url),
      ctag: (cal as any).ctag ?? null,
      supportsTodo: !((cal as any).components as string[] | undefined)
        || ((cal as any).components as string[]).includes("VTODO"),
      color: normalizeCalendarColor(cal.calendarColor ?? (cal as any).color)
    }));
}

/** Link a local list to a discovered remote calendar. Any other list previously
 *  linked to this same calendar is unlinked first, so a calendar only ever
 *  points at one list at a time. */
export function linkListToCalendar(listId: string, accountId: string, calendarUrl: string) {
  // Same guard as linkAddressBook: a stale account id from the renderer would
  // persist a link that every sync gate silently skips.
  if (!accountExists(accountId)) {
    throw new Error(`Cannot link calendar: account ${accountId} no longer exists. Reopen Settings and try again.`);
  }
  // Match by normalized key so a calendar already linked under http:// isn't
  // treated as different from the same calendar under https:// -- otherwise
  // relinking after a scheme change leaves a stale orphan behind.
  const key = davUrlKey(calendarUrl);
  const previouslyLinked = listsAll().filter(
    (l) => l.caldav_account_id === accountId && davUrlKey(l.caldav_calendar_url) === key && l.id !== listId
  );
  for (const l of previouslyLinked) {
    listUpdate(l.id, { caldav_account_id: null, caldav_calendar_url: null, caldav_ctag: null } as Partial<TaskList>);
  }
  // Rows synced with another calendar would otherwise be pruned as "deleted on
  // the server" by the next sync; they upload to this calendar instead.
  const current = listsAll().find((l) => l.id === listId);
  const sameCalendar = !!current && current.caldav_account_id === accountId && davUrlKey(current.caldav_calendar_url) === key;
  const detached = sameCalendar ? 0 : listDetachForeignSyncIdentity(listId, calendarUrl);
  if (detached) syncLog(`link: ${detached} item(s) of list ${listId} came from another calendar; they will upload to ${calendarUrl}`);
  listUpdate(listId, {
    caldav_account_id: accountId,
    caldav_calendar_url: calendarUrl,
    caldav_ctag: null,
    server_gone_at: null
  } as Partial<TaskList>);
}

/** Idempotent "connect this remote calendar" used by the Settings UI. If a
 *  local list is already linked to this calendar (matched by normalized URL,
 *  so http<->https reconnects are recognized), it is reused -- its stored URL
 *  refreshed to the current one -- instead of creating a duplicate. Only when
 *  no such list exists is a new one created. This is the single choke point
 *  that prevents the duplicate-local-list bug at its source. */
export function connectCalendar(
  accountId: string,
  calendarUrl: string,
  displayName: string,
  color?: string | null
): TaskList {
  const existing = listFindByCalendar(accountId, calendarUrl);
  if (existing) {
    // Refresh the raw URL to the current scheme/host so future exact-match
    // paths line up, but keep the user's name and existing tasks.
    return listUpdate(existing.id, { caldav_calendar_url: calendarUrl } as Partial<TaskList>);
  }
  const list = listCreate(displayName, color ?? undefined);
  linkListToCalendar(list.id, accountId, calendarUrl);
  return listsAll().find((l) => l.id === list.id)!;
}

/** XML-escape a text value for a DAV request body. */
function xmlEscape(v: string): string {
  return v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

/** Push a renamed list's title to the server as the calendar collection's
 *  DAV:displayname via PROPPATCH, so a rename in the app propagates to
 *  Nextcloud / Synology / Tasks.org instead of staying local. Best-effort: any
 *  failure (offline, or a server that rejects the property) is logged and
 *  thrown to the caller, which swallows it so the local rename still stands. */
export async function pushCalendarName(account: CaldavAccount, calendarUrl: string, name: string): Promise<void> {
  const client = await clientFor(account);
  const body =
    `<?xml version="1.0" encoding="utf-8"?>` +
    `<d:propertyupdate xmlns:d="DAV:"><d:set><d:prop>` +
    `<d:displayname>${xmlEscape(name)}</d:displayname>` +
    `</d:prop></d:set></d:propertyupdate>`;
  const res = await client.davRequest({
    url: calendarUrl,
    init: {
      method: "PROPPATCH",
      headers: { "content-type": "application/xml; charset=utf-8" },
      body
    },
    convertIncoming: false,
    parseOutgoing: false
  });
  const ok = !Array.isArray(res) || res.every((r) => r.ok !== false && (r.status ? r.status < 400 : true));
  syncLog(`PROPPATCH displayname ${calendarUrl} -> "${name}": ${ok ? "ok" : JSON.stringify(res)}`);
  if (!ok) throw new Error(`Server rejected displayname change (${JSON.stringify(res)})`);
}

/** Normalize an app color (#RGB / #RRGGBB / #RRGGBBAA) to Apple's #RRGGBBAA
 *  form, which is what the CalDAV `calendar-color` property expects and what
 *  DAVx5 / Apple Calendar read. Returns null for anything unparseable. */
function toAppleColor(c: string): string | null {
  let h = (c || "").trim();
  if (!h.startsWith("#")) return null;
  h = h.slice(1);
  if (h.length === 3) h = h.split("").map((x) => x + x).join(""); // #RGB -> RRGGBB
  if (h.length === 6) h = h + "FF";                               // add full opacity
  if (h.length !== 8 || !/^[0-9a-fA-F]{8}$/.test(h)) return null;
  return `#${h.toUpperCase()}`;
}

/** Push a list's color to the server as the calendar collection's Apple
 *  `calendar-color` property via PROPPATCH, so a color set in the app travels to
 *  other devices (DAVx5, Apple Calendar, another Daynizer) instead of staying
 *  local. Mirrors pushCalendarName: best-effort, logged + thrown, and the caller
 *  swallows any failure so the local color still stands. */
export async function pushCalendarColor(account: CaldavAccount, calendarUrl: string, color: string): Promise<void> {
  const value = toAppleColor(color);
  if (!value) return; // nothing sensible to send
  const client = await clientFor(account);
  const body =
    `<?xml version="1.0" encoding="utf-8"?>` +
    `<d:propertyupdate xmlns:d="DAV:" xmlns:ical="http://apple.com/ns/ical/"><d:set><d:prop>` +
    `<ical:calendar-color>${xmlEscape(value)}</ical:calendar-color>` +
    `</d:prop></d:set></d:propertyupdate>`;
  const res = await client.davRequest({
    url: calendarUrl,
    init: {
      method: "PROPPATCH",
      headers: { "content-type": "application/xml; charset=utf-8" },
      body
    },
    convertIncoming: false,
    parseOutgoing: false
  });
  const ok = !Array.isArray(res) || res.every((r) => r.ok !== false && (r.status ? r.status < 400 : true));
  syncLog(`PROPPATCH calendar-color ${calendarUrl} -> ${value}: ${ok ? "ok" : JSON.stringify(res)}`);
  if (!ok) throw new Error(`Server rejected calendar-color change (${JSON.stringify(res)})`);
}

/** Remove the calendar link from a list (sets it back to local-only). */
export function unlinkList(listId: string) {
  listUpdate(listId, {
    caldav_account_id: null,
    caldav_calendar_url: null,
    caldav_ctag: null
  } as Partial<TaskList>);
}

/** Delete a calendar collection on the server (HTTP DELETE on the collection URL).
 *  Removes the calendar and everything in it. NOTE: some servers (DAViCal, and
 *  Synology's CalDAV backend) return 405 Method Not Allowed on a collection
 *  DELETE -- the caller treats a throw here as "the server won't remove it",
 *  deletes the list locally anyway, and warns. Nextcloud/Radicale/Baikal honor
 *  it. Best-effort: throws on any non-2xx so the caller can react. */
export async function deleteServerCalendar(account: CaldavAccount, calendarUrl: string): Promise<void> {
  const client = await clientFor(account);
  const res = await client.davRequest({
    url: calendarUrl,
    init: { method: "DELETE", headers: {}, body: "" },
    convertIncoming: false,
    parseOutgoing: false
  });
  const first = Array.isArray(res) ? res[0] : (res as any);
  const status: number | undefined = first?.status;
  // 404/410: the calendar is already gone (deleted from another device), which
  // is what the caller wanted.
  const ok = !Array.isArray(res) || res.every((r) => (r.ok !== false && (r.status ? r.status < 400 : true)) || isNotFound(r.status));
  syncLog(`DELETE collection ${calendarUrl}: ${ok ? "ok" : JSON.stringify(res)}`);
  if (!ok) throw new Error(`Server rejected calendar delete${status ? ` (HTTP ${status})` : ""}`);
}

/** How many items a calendar on the server still holds, of any kind: tasks,
 *  events, and what Daynizer never lists or can't read (VJOURNAL notes, events
 *  with no master, anything else). One PROPFIND, Depth 1. Merge into asks
 *  before it deletes the emptied source calendar, which would delete those
 *  too (review of round 5, R5-2). Throws when the server doesn't answer with a
 *  listing, so the caller keeps the calendar. */
export async function serverCalendarItemCount(account: CaldavAccount, calendarUrl: string): Promise<number> {
  const client = await clientFor(account);
  const res = await client.propfind({ url: calendarUrl, props: { "d:getetag": {}, "d:resourcetype": {} }, depth: "1" });
  return countCollectionItems(res, calendarUrl, "calendar");
}

/** The members of a collection in a Depth 1 PROPFIND answer: every answered
 *  entry except the collection itself and sub-collections. Shared with
 *  carddav.ts. */
export function countCollectionItems(res: any[], collectionUrl: string, what: string): number {
  // Only a parsed multistatus answer is a listing (its entries carry
  // propStats); any other answer (an error, a page that isn't XML) says
  // nothing about what the collection holds.
  if (!Array.isArray(res) || !res.some((r) => Array.isArray(r?.propStats))) {
    const status = Array.isArray(res) ? res[0]?.status : undefined;
    throw new Error(`the server sent no listing of the ${what}${status ? ` (HTTP ${status})` : ""}`);
  }
  const pathOf = (u: string) => {
    let p = u;
    try { p = new URL(u, collectionUrl).pathname; } catch { /* keep as is */ }
    try { p = decodeURIComponent(p); } catch { /* keep as is */ }
    return p.replace(/\/+$/, "");
  };
  const own = pathOf(collectionUrl);
  let n = 0;
  for (const r of res) {
    if (r?.status && r.status >= 400) {
      // The collection itself not found or refused: no listing to trust.
      if (!r.href || pathOf(String(r.href)) === own) throw new Error(`the server refused to list the ${what} (HTTP ${r.status})`);
      continue;
    }
    if (!r?.href || pathOf(String(r.href)) === own) continue;
    const type = r.props?.resourcetype;
    if (type && typeof type === "object" && "collection" in type) continue;
    n++;
  }
  return n;
}

/** Create a new calendar on the server, make a local list, and link them together. */
/** `existingListId` (right-click a local list, Sync to server…): link that list
 *  instead of making a new one. */
/** The account's calendar home (where new calendars go). Prefers the
 *  principal's calendar-home-set, resolved via tsdav account discovery -- this
 *  works even when the server has ZERO calendars (e.g. a fresh Radicale user),
 *  which is exactly the case the old "derive from an existing calendar" approach
 *  could not handle. Falls back to deriving the home from an existing calendar
 *  for any server that doesn't cleanly advertise the home. */
export async function calendarHomeUrl(account: CaldavAccount): Promise<string> {
  const client = await clientFor(account);
  let calHomeUrl = "";
  try {
    const acct = await client.createAccount({
      account: { serverUrl: account.server_url, accountType: "caldav" },
      loadCollections: false,
      loadObjects: false
    });
    if (acct?.homeUrl) calHomeUrl = String(acct.homeUrl).replace(/\/?$/, "/");
  } catch {
    /* discovery failed -- fall back to the existing-calendar derivation below */
  }

  if (!calHomeUrl) {
    const calendars = await client.fetchCalendars();
    if (calendars.length === 0) {
      throw new Error(
        "Could not determine where to create the calendar: the server advertised no calendar-home-set and has no existing calendars to derive it from."
      );
    }
    const existingUrl = String(calendars[0].url).replace(/\/?$/, "/");
    calHomeUrl = existingUrl.replace(/[^/]+\/$/, "");
  }
  return calHomeUrl;
}

export async function createServerCalendar(account: CaldavAccount, name: string, existingListId?: string): Promise<TaskList> {
  const client = await clientFor(account);
  const calHomeUrl = await calendarHomeUrl(account);

  // Build a URL-safe slug from the name.
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "list";
  const newCalUrl = `${calHomeUrl}${slug}-${Date.now()}/`;

  // Declare the component set explicitly. A calendar created with only a
  // displayname gets an EMPTY <supported-calendar-component-set> on SabreDAV
  // (Synology's backend): Synology Calendar then hides it and Tasks.org refuses
  // to subscribe, even though DAVx5 still lists it. A list here holds both tasks
  // and events, so advertise VEVENT + VTODO. (tsdav serializes props via xml-js,
  // so the nested c:comp elements below become <c:comp name="…"/>.)
  await client.makeCalendar({
    url: newCalUrl,
    props: {
      displayname: name,
      "c:supported-calendar-component-set": {
        "c:comp": [
          { _attributes: { name: "VEVENT" } },
          { _attributes: { name: "VTODO" } }
        ]
      }
    } as any
  });

  const existing = existingListId ? listsAll().find((l) => l.id === existingListId) : undefined;
  if (existingListId && !existing) throw new Error("List not found");
  const newList = existing ?? listCreate(name);
  linkListToCalendar(newList.id, account.id, newCalUrl);
  return listsAll().find((l) => l.id === newList.id) ?? newList;
}

export interface SyncResult {
  listId: string;
  pulled: number;
  pushed: number;
  errors: string[];
  /** The list's calendar answered 404 (set by syncList; syncAccount decides). */
  gone?: boolean;
  /** The list's name, when its calendar was deleted on the server and the list
   *  became a local list here (see markListServerGone). */
  wentLocal?: string;
}

/** A list whose calendar was deleted on the server (another device deleted it)
 *  becomes a local list here: every task and event stays, unsynced edits
 *  included, and the sidebar marks it until the user picks Keep as local list,
 *  Sync to (account) or Delete. Nothing is deleted on its own. The rows keep
 *  their old sync identity; linkListToCalendar detaches it if the list is
 *  synced to a server again, so they upload instead of being pruned. */
function markListServerGone(list: TaskList) {
  listUpdate(list.id, {
    caldav_account_id: null,
    caldav_calendar_url: null,
    caldav_ctag: null,
    server_gone_at: new Date().toISOString()
  } as Partial<TaskList>);
  syncLog(`list "${list.name}": its calendar was deleted on the server (${list.caldav_calendar_url}); now a local list here, nothing deleted.`);
}

/** Two-way sync for every list linked to this account. */
/** `onlyListId`: just that list (Copy to...). */
export async function syncAccount(account: CaldavAccount, opts: { onlyListId?: string } = {}): Promise<SyncResult[]> {
  const client = await clientFor(account);

  // Best-effort: pull calendar colors from server and apply them to linked lists
  // on EVERY sync, so a color changed on another device (or another Daynizer
  // instance) repaints here without a reconnect. Match by davUrlKey, not the raw
  // URL string: the built-in server's port/scheme can move between runs (C4 TLS +
  // port re-homing), so an exact-string lookup would silently miss and the color
  // would never refresh.
  // The same answer says which calendars exist: a list whose calendar answers
  // 404 is only made local when this succeeded and doesn't name it (two
  // separate signs it was deleted, not a wrong address or a server hiccup).
  let serverCalendarKeys: Set<string> | null = null;
  try {
    const calendars = await client.fetchCalendars();
    const calByKey = new Map(calendars.map((c) => [davUrlKey(String(c.url)), c]));
    serverCalendarKeys = new Set(calByKey.keys());
    for (const list of listsAll().filter((l) => l.caldav_account_id === account.id && l.caldav_calendar_url)) {
      const cal = calByKey.get(davUrlKey(list.caldav_calendar_url!));
      const color = normalizeCalendarColor(cal?.calendarColor);
      if (color) listUpdate(list.id, { color } as Partial<TaskList>);
    }
  } catch { /* non-fatal */ }

  const linkedLists = listsAll().filter((l) => l.caldav_account_id === account.id && l.caldav_calendar_url && (!opts.onlyListId || l.id === opts.onlyListId));
  const results: SyncResult[] = [];
  for (const list of linkedLists) {
    const r = await syncList(client, list);
    results.push(r);
    if (r.gone) {
      if (serverCalendarKeys && !serverCalendarKeys.has(davUrlKey(list.caldav_calendar_url!))) {
        markListServerGone(list);
        r.errors = [];
        r.wentLocal = list.name;
      }
      continue;
    }
    // Two-way sync for this calendar's VEVENTs. Runs after task sync.
    // Recurring events stay read-only (server always wins); non-recurring
    // events get the same etag/dirty/conflict handling as tasks. Failures are
    // logged but never surfaced as sync errors (see syncEvents); only an old
    // copy kept after a move is (round 4).
    r.errors.push(...(await syncEvents(client, list)));
  }
  return results;
}

/** Two-way sync of VEVENTs for a linked list's calendar. Recurring events
 *  (have an RRULE) are still read-only, the server's version always wins, no
 *  local edits are possible for them yet (see docs/roadmap.md "Recurring
 *  event editing"). Non-recurring events get full create/edit/delete with the
 *  same etag/dirty/conflict-copy handling `syncList` uses for tasks. Returns
 *  what the user should be told (an old copy kept after a move, round 4);
 *  failures stay in the sync log. */
async function syncEvents(client: Client, list: TaskList): Promise<string[]> {
  const notices: string[] = [];
  const calendarUrl = list.caldav_calendar_url!;
  try {
    const objects = await Promise.race([
      client.fetchCalendarObjects({
        calendar: { url: calendarUrl } as any,
        filters: [
          {
            "comp-filter": {
              _attributes: { name: "VCALENDAR" },
              "comp-filter": {
                _attributes: { name: "VEVENT" }
              }
            }
          }
        ] as any
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("fetchCalendarObjects (events) timed out after 15s")), 15000)
      )
    ]);
    const remoteByUid = new Map<string, { url: string; etag: string; parsed: ParsedVEvent }>();
    const remoteUids = new Set<string>();
    let evParseIdx = 0;
    for (const obj of objects) {
      if ((evParseIdx++ % 20) === 0) await yieldTick();
      const parsed = parseVEvent(obj.data || "");
      if (!parsed) continue;
      remoteUids.add(parsed.uid);
      remoteByUid.set(parsed.uid, { url: obj.url, etag: obj.etag || "", parsed });
    }

    // Includes soft-deleted rows (unlike eventsByList) -- a local delete that
    // hasn't been pushed yet must not be mistaken for "never seen this event"
    // and resurrected by the pull loop below.
    const localByUid = eventsByListWithUid(list.id);

    let pulled = 0;
    let pushed = 0;

    // Pull.
    let evPullIdx = 0;
    for (const [uid, remote] of remoteByUid) {
      if ((evPullIdx++ % 20) === 0) await yieldTick();
      const parsed = remote.parsed;
      // Read the row again: the user may have edited it since the list above was
      // read (the sync lets the app answer between items), and an overwrite must
      // see that edit (Fable review 2026-12-16, finding 6). Gone meanwhile: skip it.
      const seen = localByUid.get(uid);
      const local = seen ? eventGet(seen.id) : undefined;
      // Moved since (Merge into, another list) or its server identity changed:
      // it isn't this item here any more, so leave it be (independent review
      // 2026-12-24, M2). Its tombstone, if any, is in the list above next time.
      if (seen && (!local || local.list_id !== list.id || local.caldav_uid !== uid)) continue;
      // Recurring events flow through the same etag/dirty/conflict path as
      // non-recurring ones (below), so local per-occurrence edits (exdates /
      // overrides) survive a pull instead of being clobbered by the server copy.
      if (local?.deleted) {
        // Already deleted locally, just not pushed yet -- don't resurrect it
        // here. The push-delete phase below removes it from the server this
        // same round.
        continue;
      }
      if (!local) {
        const created = eventCreate({
          list_id: list.id,
          title: parsed.title,
          notes: parsed.notes,
          location: parsed.location,
          start_date: parsed.start_date,
          end_date: parsed.end_date,
          all_day: parsed.all_day,
          recurrence: parsed.recurrence,
          exdates: JSON.stringify(parsed.exdates),
          overrides: JSON.stringify(parsed.overrides),
          tags: parsed.tags,
          caldav_uid: uid,
          caldav_href: remote.url,
          caldav_etag: remote.etag,
          dirty: 0
        });
        mergeRemindersFromRemote("event", created.id, parsed.reminderOffsets);
        pulled++;
        continue;
      }
      if (local.caldav_etag !== remote.etag) {
        if (sameEventContent(local, parsed)) {
          syncLog(`event etag-only catchup for "${local.title}" (${uid}): ${local.caldav_etag} -> ${remote.etag}`);
          eventUpdate(local.id, { caldav_href: remote.url, caldav_etag: remote.etag });
          mergeRemindersFromRemote("event", local.id, parsed.reminderOffsets);
          continue;
        }
        if (local.dirty) {
          syncLog(`CONFLICT on event "${local.title}" (${uid}): remote wins, local edits saved as "(conflicted copy)"`);
          const localOffsets = remindersForOwner("event", local.id).map((r) => r.offset_minutes);
          const conflictCopy = eventCreate({
            list_id: list.id,
            title: `${local.title} (conflicted copy)`,
            notes: local.notes,
            location: local.location,
            start_date: local.start_date,
            end_date: local.end_date,
            all_day: local.all_day,
            recurrence: local.recurrence,
            exdates: local.exdates,
            overrides: local.overrides,
            tags: local.tags,
            dirty: 1
          });
          // The copy exists to preserve local edits that hadn't synced yet --
          // that includes any reminders configured locally, not just the
          // core fields above.
          mergeRemindersFromRemote("event", conflictCopy.id, localOffsets);
        } else {
          syncLog(`pull overwrite of clean event "${local.title}" (${uid}): ${local.caldav_etag} -> ${remote.etag}`);
        }
        eventUpdate(local.id, {
          title: parsed.title,
          notes: parsed.notes,
          location: parsed.location,
          start_date: parsed.start_date,
          end_date: parsed.end_date,
          all_day: parsed.all_day,
          recurrence: parsed.recurrence,
          exdates: JSON.stringify(parsed.exdates),
          overrides: JSON.stringify(parsed.overrides),
          tags: parsed.tags,
          caldav_href: remote.url,
          caldav_etag: remote.etag
        });
        mergeRemindersFromRemote("event", local.id, parsed.reminderOffsets);
        pulled++;
      }
    }

    // Push: local events that are new or have unpushed edits, recurring or
    // not. A recurring master serializes its RRULE plus any EXDATEs (removed
    // occurrences) and per-occurrence overrides (RECURRENCE-ID VEVENTs) into
    // the single resource.
    const needEtagRefresh: { id: string; href: string; title: string }[] = [];
    const freshLocalEvents = eventsByList(list.id);
    for (const local of freshLocalEvents) {
      if (!local.caldav_uid) {
        const uid = newUid();
        const offsets = remindersForOwner("event", local.id).map((r) => r.offset_minutes);
        const { ics } = eventToVEvent(local, uid, offsets, localExdates(local), localOverrides(local));
        const filename = `${uid}.ics`;
        try {
          const created = await client.createCalendarObject({
            calendar: { url: calendarUrl } as any,
            filename,
            iCalString: ics
          });
          assertStored(created);
          const href = created.url || `${calendarUrl}${filename}`;
          const etag = created.headers?.get?.("etag") || null;
          eventUpdate(local.id, uploadPatch("events", local, { caldav_uid: uid, caldav_href: href, caldav_etag: etag }) as Partial<CalendarEvent>);
          if (!etag) needEtagRefresh.push({ id: local.id, href, title: local.title });
          // remoteUids was captured before this push, so it doesn't include
          // the object we just created -- without this, eventsPruneMissing
          // below would treat it as "deleted on the server" and hard-delete
          // the event we just successfully pushed.
          remoteUids.add(uid);
          syncLog(`pushed new event "${local.title}" (${uid})${etag ? "" : ", no etag in response"}`);
          pushed++;
        } catch (err: any) {
          syncLog(`push create FAILED for event "${local.title}": ${err?.message || err}`);
          // Event errors stay in the log, but a moved event's refusal is said:
          // the user sees it in its new calendar while phones show the old one.
          const from = waitingMoveFrom("events", local.id);
          if (from) notices.push(refusedMoveMessage(local.title, list.name, from, err));
        }
      } else {
        if (!local.dirty) continue;
        const remote = remoteByUid.get(local.caldav_uid);
        if (!remote) {
          // The object is gone from the server. The old code compared a null
          // remote etag against the stored one, never matched, and skipped --
          // on this sync and every future one, wedging the edit forever (this
          // is what stranded "pork delivery"). eventsPruneMissing won't clear
          // it either, since that deliberately skips dirty rows. Re-create it
          // under the same UID so the local edit survives.
          const offsets = remindersForOwner("event", local.id).map((r) => r.offset_minutes);
          // Serialize exdates + overrides here too, exactly like the new-event
          // and update push paths above/below. This re-create path came from the
          // etag-wedge fix, written before recurring events existed; without
          // these args a wedged recurring event would be re-created as a bare
          // series, silently dropping its per-occurrence deletions/edits.
          const { ics } = eventToVEvent(local, local.caldav_uid, offsets, localExdates(local), localOverrides(local));
          const filename = `${local.caldav_uid}.ics`;
          try {
            const created = await client.createCalendarObject({
              calendar: { url: calendarUrl } as any,
              filename,
              iCalString: ics
            });
            assertStored(created);
            const href = created.url || `${calendarUrl}${filename}`;
            const etag = created.headers?.get?.("etag") || null;
            eventUpdate(local.id, uploadPatch("events", local, { caldav_href: href, caldav_etag: etag }) as Partial<CalendarEvent>);
            if (!etag) needEtagRefresh.push({ id: local.id, href, title: local.title });
            remoteUids.add(local.caldav_uid);
            syncLog(`re-created missing event "${local.title}" (${local.caldav_uid}) to unwedge a dirty edit`);
            pushed++;
          } catch (err: any) {
            syncLog(`re-create FAILED for missing event "${local.title}": ${err?.message || err}`);
          }
          continue;
        }
        if (remote.etag !== local.caldav_etag) {
          // Genuine remote change; the pull phase already reconciled content.
          syncLog(`push skipped for dirty event "${local.title}": etag moved this round (${local.caldav_etag} vs ${remote.etag})`);
          continue;
        }
        const offsets = remindersForOwner("event", local.id).map((r) => r.offset_minutes);
        const { ics } = eventToVEvent(local, undefined, offsets, localExdates(local), localOverrides(local));
        // The address the server listed in this sync, not the stored one, which
        // can name a port the built-in server no longer uses (code review
        // 2026-12-24, finding 1); recorded so later syncs use it too.
        const href = remote.url || local.caldav_href || "";
        try {
          const updated = await client.updateCalendarObject({
            calendarObject: { url: href, data: ics, etag: local.caldav_etag || "" }
          });
          assertStored(updated);
          const etag = updated.headers?.get?.("etag") || null;
          eventUpdate(local.id, uploadPatch("events", local, { caldav_href: href, caldav_etag: etag || local.caldav_etag }) as Partial<CalendarEvent>);
          if (!etag) needEtagRefresh.push({ id: local.id, href, title: local.title });
          syncLog(`pushed update event "${local.title}" (${local.caldav_uid})${etag ? "" : ", no etag in response"}`);
          pushed++;
        } catch (err: any) {
          syncLog(`push update FAILED for event "${local.title}": ${err?.message || err}`);
        }
      }
    }

    if (needEtagRefresh.length) {
      try {
        const fresh = await client.fetchCalendarObjects({
          calendar: { url: calendarUrl } as any,
          objectUrls: needEtagRefresh.map((o) => o.href)
        });
        for (const o of needEtagRefresh) {
          const obj = fresh.find((f) => samePath(f.url, o.href));
          if (obj?.etag) eventUpdate(o.id, { caldav_etag: obj.etag, ...keepDirty("events", o.id) } as Partial<CalendarEvent>);
          syncLog(`etag refresh for event "${o.title}": ${obj?.etag ?? "NOT FOUND"}`);
        }
      } catch (err: any) {
        syncLog(`event etag refresh failed: ${err?.message || err}`);
      }
    }

    // Local deletions (soft-deleted events that were already synced).
    const db = getDb();
    const deletedWithRemote = db
      .prepare(`SELECT * FROM events WHERE list_id = ? AND deleted = 1 AND caldav_uid IS NOT NULL`)
      .all(list.id) as unknown as CalendarEvent[];
    for (const e of deletedWithRemote) {
      // Read again: Undo may have brought it back since the list above was read
      // (review 2026-12-24, M3). Then nothing is deleted, here or on the server.
      if (!(stillDeleted("events", e.id))) {
        syncLog(`event delete for "${e.title}" not sent: it was brought back`);
        continue;
      }
      // Left by a move (Merge into, or moved to another list): wait until the
      // moved copy is stored, so the item is never only gone (Fable review
      // 2026-12-16, finding 3). The tombstone stays and is tried every sync.
      if (e.moved_to && !(movedCopyStored("events", e.moved_to, e.list_id))) {
        syncLog(`event delete for "${e.title}" waits: its moved copy is not stored yet`);
        continue;
      }
      // When the server listed this UID here in this sync, its listed address is
      // used, so a stored href in another form (the built-in server moved to
      // another port) still deletes it (code review 2026-12-24, finding 1).
      const eTarget = deleteTargetHref(e.caldav_href, calendarUrl, remoteByUid.get(e.caldav_uid!)?.url);
      // Another row here still uses this server item (by its stored address or
      // the one the delete would go to): drop only this row.
      if (sharesServerItem(db, "events", e.id, list.id, e.caldav_uid, [e.caldav_href, eTarget])) {
        syncLog(`event delete for "${e.title}" kept on the server: another copy here still uses it`);
        eventDelete(e.id, true);
        continue;
      }
      // A delete for an item outside this calendar (left from before the list was
      // linked here) is never sent: drop only this row (Fable review 2026-12-16, finding 2).
      if (!eTarget) {
        syncLog(`event delete for "${e.title}" not sent: its server copy is not in this calendar`);
        eventDelete(e.id, true);
        continue;
      }
      // A move's delete whose old copy was changed on another device since
      // the move: both are kept, as for tasks (independent review 2026-12-24,
      // round 4).
      const movedRow = e.moved_to ? eventGet(e.moved_to) : undefined;
      const isMove = !!movedRow && !movedRow.deleted && movedRow.list_id !== e.list_id;
      const listed = remoteByUid.get(e.caldav_uid!);
      // As for tasks: a moved copy deleted since, and an old copy this sync
      // can't read (R5-3).
      const unreadAfterMovedGone = !!e.moved_to && (!movedRow || !!movedRow.deleted) && !listed;
      // Compared with the moved copy now and with the event at the move, so a
      // copy only written again elsewhere is not taken for a change (R4-2).
      // Reminders too, as for tasks (review of round 5, m6).
      const eAtMove = movedSnapshot<CalendarEvent & { reminders?: number[] }>(e);
      const eMovedOffsets = isMove && listed ? remindersForOwner("event", movedRow!.id).map((r) => r.offset_minutes) : [];
      const changedElsewhere = isMove && !!listed && !sameEtag(listed.etag, e.caldav_etag)
        && (!sameEventContent(movedRow!, listed.parsed) || newReminderOn(listed.parsed.reminderOffsets, eMovedOffsets))
        && (!eAtMove || !sameEventContent(eAtMove, listed.parsed) || newReminderOn(listed.parsed.reminderOffsets, eAtMove.reminders));
      // A meeting (an ORGANIZER or ATTENDEE in the server's copy): deleting the
      // old copy would make a server that schedules (Nextcloud, iCloud, Google,
      // Fastmail, SOGo) send the attendees a cancellation, or the organizer a
      // decline, and the moved copy has neither (Daynizer doesn't model them).
      // So it is kept, the same way (review of round 5, R5-1). An old copy this
      // sync can't read is handled as before.
      const meeting = isMove && !!listed && listed.parsed.meeting;
      if (changedElsewhere || meeting) {
        const parsed = listed!.parsed;
        eventUpdate(e.id, {
          title: parsed.title,
          notes: parsed.notes,
          location: parsed.location,
          start_date: parsed.start_date,
          end_date: parsed.end_date,
          all_day: parsed.all_day,
          recurrence: parsed.recurrence,
          exdates: JSON.stringify(parsed.exdates),
          overrides: JSON.stringify(parsed.overrides),
          tags: parsed.tags,
          deleted: 0,
          caldav_href: listed!.url,
          caldav_etag: listed!.etag
        });
        clearMovedTo("events", e.id);
        mergeRemindersFromRemote("event", e.id, parsed.reminderOffsets);
        if (changedElsewhere) {
          syncLog(`event "${parsed.title}" (${e.caldav_uid}) was changed on another device after its move: its old copy is kept in "${list.name}"`);
          notices.push(`"${parsed.title}" was changed on another device after it was moved to another calendar, so both copies are kept: this one in "${list.name}" and the moved one in its new calendar.`);
        } else {
          syncLog(`event "${parsed.title}" (${e.caldav_uid}) is a meeting: its old copy is kept in "${list.name}", not deleted, so no cancellation or decline is sent`);
          notices.push(meetingKeptMessage(parsed.title, list.name));
        }
        continue;
      }
      // Same guard as tasks: only hard-delete locally once the server copy is
      // gone (2xx or 404/410). A failed delete keeps the tombstone so the pull
      // can't resurrect the event and it retries next sync.
      let gone = false;
      try {
        let res: any = await client.deleteCalendarObject({
          calendarObject: { url: eTarget, etag: (isMove && listed ? listed.etag : e.caldav_etag) || "" }
        });
        // 412: the server copy changed since our last pull (e.g. edited on a phone).
        // The pull skips deleted rows, so this stale etag would fail every sync
        // forever. The user deleted it here, so the delete wins: retry without If-Match.
        // Not for a move's delete, which the next sync checks again (round 4).
        if (res?.status === 412 && !isMove && !unreadAfterMovedGone) {
          syncLog(`delete got 412 for "${e.title}" (${e.caldav_uid}), retrying without etag`);
          res = await client.deleteCalendarObject({ calendarObject: { url: eTarget, etag: "" } });
        }
        gone = res?.ok === true || isNotFound(res?.status);
        if (!gone && unreadAfterMovedGone && res?.status === 412) {
          // Left on the server, the delete cleared (R5-3, as for tasks).
          syncLog(`event delete for "${e.title}" dropped: its moved copy was deleted, and its old copy was changed into one this sync can't read; that copy is left on the server`);
          eventDelete(e.id, true);
          notices.push(leftUnreadCopyMessage(e.title, list.name));
          continue;
        }
        if (!gone) {
          syncLog(`event delete kept pending for "${e.title}" (${e.caldav_uid}): HTTP ${res?.status ?? "?"}`);
          // A move's delete refused for an old copy this sync didn't list (one
          // the parser can't read): it waits, but is said (review of round 4).
          if (isMove && !listed && res?.status === 412) notices.push(unreadMoveMessage(e.title, "calendar", list.name));
        }
      } catch (err: any) {
        syncLog(`event delete FAILED for "${e.title}": ${err?.message || err}`);
      }
      // Brought back while its DELETE was on its way: keep it, and send it again.
      if (gone && (broughtBackDuringDelete("events", e.id))) syncLog(`event "${e.title}" was brought back during its delete: it is sent again next sync`);
      else if (gone) eventDelete(e.id, true);
    }

    eventsPruneMissing(list.id, remoteUids);
    syncLog(`events: synced list "${list.name}": pulled ${pulled}, pushed ${pushed}`);
  } catch (err: any) {
    const msg = err?.message || String(err);
    if (isNotFound(msg)) {
      // Same dead-collection case as the task pull; already non-fatal here
      // (event errors never surface as sync errors), just log it clearly.
      syncLog(`events: list "${list.name}" calendar is gone on the server (404 at ${calendarUrl}); skipped.`);
    } else {
      syncLog(`events sync FAILED for list "${list.name}": ${msg}`);
    }
  }
  return notices;
}

async function syncList(client: Client, list: TaskList): Promise<SyncResult> {
  const result: SyncResult = { listId: list.id, pulled: 0, pushed: 0, errors: [] };
  const calendarUrl = list.caldav_calendar_url!;
  syncLog(`--- sync start: list "${list.name}" (${calendarUrl})`);

  try {
    const calendar = { url: calendarUrl } as any;
    // tsdav defaults to a VEVENT comp-filter when none is given, which silently
    // excludes VTODO items (our tasks) from the server's response. Request VTODO
    // explicitly so to-dos actually come back.
    console.log(`[caldav] fetchCalendarObjects starting for ${calendarUrl}`);
    let objects: Awaited<ReturnType<typeof client.fetchCalendarObjects>>;
    try {
      objects = await Promise.race([
        client.fetchCalendarObjects({
          calendar,
          filters: [
            {
              "comp-filter": {
                _attributes: { name: "VCALENDAR" },
                "comp-filter": {
                  _attributes: { name: "VTODO" }
                }
              }
            }
          ] as any
        }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("fetchCalendarObjects timed out after 15s")), 15000))
      ]);
    } catch (err: any) {
      // A 404 on the collection query means this list is linked to a calendar
      // that no longer exists on the server (deleted, or moved to a new URL).
      // tsdav throws "Collection query failed: 404 ...". Nothing can pull or
      // push against a dead collection, so stop this list with a clear,
      // actionable message instead of the raw library error -- and DON'T run
      // the delete phase below, so pending deletions stay queued for a
      // re-linked calendar rather than being silently dropped.
      const msg = err?.message || String(err);
      if (isNotFound(msg)) {
        const clear = `List "${list.name}" is linked to a calendar that no longer exists on the server (404 at ${calendarUrl}). Re-link this list to a current calendar in Settings, or remove it.`;
        syncLog(clear);
        result.errors.push(clear);
        result.gone = true;
        return result;
      }
      throw err;
    }
    console.log(`[caldav] fetchCalendarObjects returned ${objects.length} object(s) for ${calendarUrl}`);
    const remoteByUid = new Map<string, { url: string; etag: string; data: string }>();
    let tParseIdx = 0;
    for (const obj of objects) {
      if ((tParseIdx++ % 20) === 0) await yieldTick();
      const parsed = parseVTodo(obj.data || "");
      if (parsed) remoteByUid.set(parsed.uid, { url: obj.url, etag: obj.etag || "", data: obj.data || "" });
    }

    // Includes soft-deleted rows -- a local delete not yet pushed must not be
    // mistaken for "never seen this task" and resurrected by the pull loop.
    const localByUid = tasksByListWithUid(list.id);

    // Pull: remote items that are new or changed (by etag) get applied locally.
    let tPullIdx = 0;
    for (const [uid, remote] of remoteByUid) {
      if ((tPullIdx++ % 20) === 0) await yieldTick();
      const parsed = parseVTodo(remote.data)!;
      // Read the row again: the user may have edited it since the list above was
      // read (the sync lets the app answer between items), and an overwrite must
      // see that edit (Fable review 2026-12-16, finding 6). Gone meanwhile: skip it.
      const seen = localByUid.get(uid);
      const local = seen ? taskGet(seen.id) : undefined;
      // Moved since (Merge into, another list) or its server identity changed:
      // it isn't this item here any more, so leave it be (independent review
      // 2026-12-24, M2). Its tombstone, if any, is in the list above next time.
      if (seen && (!local || local.list_id !== list.id || local.caldav_uid !== uid)) continue;
      if (local?.deleted) {
        // Deleted locally, not yet pushed -- don't resurrect it. The push-delete
        // phase below removes it from the server this same round.
        continue;
      }
      if (!local) {
        const created = taskCreate({
          list_id: list.id,
          title: parsed.title,
          notes: parsed.notes,
          due_date: parsed.due_date,
          start_date: parsed.start_date,
          priority: parsed.priority,
          completed: parsed.completed,
          completed_at: parsed.completed_at,
          recurrence: parsed.recurrence,
          tags: parsed.tags,
          // Nest under the RELATED-TO parent when it's already present
          // locally. When the parent hasn't been created yet (map iteration is
          // unordered, and Nextcloud/Tasks.org emit nested VTODOs this way),
          // this resolves to null here and is healed by the reconcile pass that
          // runs right after this loop.
          parent_id: localParentId(parsed.parent_uid, list.id),
          caldav_uid: uid,
          caldav_href: remote.url,
          caldav_etag: remote.etag
        });
        mergeRemindersFromRemote("task", created.id, parsed.reminderOffsets);
        result.pulled++;
      } else if (local.caldav_etag !== remote.etag) {
        if (sameContent(local, parsed)) {
          // Same content, different version stamp, usually our own previous
          // push whose PUT response carried no ETag header. Record the etag;
          // there is nothing to pull and nothing left to push.
          syncLog(`etag-only catchup for "${local.title}" (${uid}): ${local.caldav_etag} -> ${remote.etag}`);
          taskUpdate(local.id, { caldav_href: remote.url, caldav_etag: remote.etag });
          mergeRemindersFromRemote("task", local.id, parsed.reminderOffsets);
          continue;
        }
        if (local.dirty) {
          // Both sides changed since the last sync. The remote version wins on
          // the synced task, but the local edits are preserved as a new,
          // unsynced task (which the push phase below uploads), so neither
          // side's work is silently lost.
          syncLog(`CONFLICT on "${local.title}" (${uid}): remote wins, local edits saved as "(conflicted copy)"`);
          const localOffsets = remindersForOwner("task", local.id).map((r) => r.offset_minutes);
          const conflictCopy = taskCreate({
            list_id: list.id,
            parent_id: local.parent_id,
            title: `${local.title} (conflicted copy)`,
            notes: local.notes,
            due_date: local.due_date,
            start_date: local.start_date,
            priority: local.priority,
            completed: local.completed,
            completed_at: local.completed_at,
            recurrence: local.recurrence,
            tags: local.tags
          });
          // The copy exists to preserve local edits that hadn't synced yet --
          // that includes any reminders configured locally, not just the
          // core fields above.
          mergeRemindersFromRemote("task", conflictCopy.id, localOffsets);
        } else {
          syncLog(`pull overwrite of clean task "${local.title}" (${uid}): ${local.caldav_etag} -> ${remote.etag}`);
        }
        taskUpdate(local.id, {
          title: parsed.title,
          notes: parsed.notes,
          due_date: parsed.due_date,
          start_date: parsed.start_date,
          priority: parsed.priority,
          completed: parsed.completed,
          completed_at: parsed.completed_at,
          recurrence: parsed.recurrence,
          tags: parsed.tags,
          caldav_href: remote.url,
          caldav_etag: remote.etag
        });
        mergeRemindersFromRemote("task", local.id, parsed.reminderOffsets);
        result.pulled++;
      }
    }

    // Remote deletes: a clean synced task whose uid is no longer on the server was
    // deleted on another device, so remove it here too (code review 2026-11-10,
    // finding 2). Only reached after a successful full fetch (a failed or timed-out
    // fetch throws above). The uid set comes from every UID line in the raw data,
    // not just the objects parseVTodo accepted, so a task the parser can't read is
    // never mistaken for a deleted one. Runs before the push, so tasks created in
    // this round (no uid yet) can't be pruned.
    // Also what the push below checks a new task's UID against (R4-1).
    const presentUids = new Set<string>(remoteByUid.keys());
    {
      for (const obj of objects) {
        const unfolded = (obj.data || "").replace(/\r?\n[ \t]/g, "");
        for (const m of unfolded.matchAll(/^UID(?:;[^:\r\n]*)?:(.*)$/gim)) presentUids.add(m[1].trim());
      }
      const pruned = tasksPruneMissing(list.id, presentUids);
      if (pruned) syncLog(`tasks: removed ${pruned} task(s) deleted on the server from list "${list.name}"`);
      if (pruned && objects.length === 0) {
        syncLog(`WARNING: the server listed no objects at all for "${list.name}" (${calendarUrl}); that emptied the list. If the calendar was re-created or restored on the server, the tasks are gone here too.`);
      }
    }

    // Reconcile subtask nesting now that EVERY pulled task exists locally.
    // The pull loop above creates tasks in unordered map order, so a child can
    // be inserted before its parent and orphan to the top level; the etag
    // update path also never re-resolves parent_id, so such an orphan would
    // otherwise never re-nest. Re-derive each child's parent from its
    // RELATED-TO here. A sync write (carries caldav_etag) that keeps the
    // child's own dirty flag: a clean child stays clean (no re-push), a child
    // with an unpushed local edit stays dirty so the push below sends it. We only SET a resolved
    // parent; we don't clear one when the server reports none, to avoid
    // clobbering local nesting that hasn't been pushed yet.
    {
      const afterPull = tasksByList(list.id);
      const byUidNow = new Map<string, Task>();
      for (const t of afterPull) if (t.caldav_uid) byUidNow.set(t.caldav_uid, t);
      for (const [uid, remote] of remoteByUid) {
        const parsed2 = parseVTodo(remote.data);
        if (!parsed2 || !parsed2.parent_uid) continue;
        const child = byUidNow.get(uid);
        if (!child) continue;
        const resolved = localParentId(parsed2.parent_uid, list.id);
        if (resolved && resolved !== child.id && child.parent_id !== resolved) {
          syncLog(`re-nesting "${child.title}" (${uid}) under parent ${parsed2.parent_uid}`);
          // Keep the child's dirty flag: a sync write would otherwise clear it and
          // drop an edit made here that hasn't been pushed yet (it pushes below).
          taskUpdate(child.id, { parent_id: resolved, caldav_etag: child.caldav_etag, dirty: child.dirty });
        }
      }
    }

    // Push: local items with no UID (new) or modified after last known etag.
    // Servers commonly omit the ETag header on PUT responses; anything pushed
    // without one gets its real etag fetched afterwards (see below) so the
    // next sync doesn't mistake our own upload for a remote change.
    const needEtagRefresh: { id: string; href: string; title: string }[] = [];
    const freshLocalTasks = tasksByList(list.id);
    const firstSend = firstSendUids(freshLocalTasks, presentUids);
    let tPushIdx = 0;
    for (const local of freshLocalTasks) {
      if ((tPushIdx++ % 20) === 0) await yieldTick();
      if (local.deleted) continue;
      if (!local.caldav_uid) {
        // Use the DETERMINISTIC uid (`${id}@tasks-desktop`) rather than a random
        // one, so subtask nesting is order-independent: a child pushed before its
        // parent computes the parent's RELATED-TO via effectiveUid() → the same
        // `${parentId}@tasks-desktop`, and when the parent is pushed here it lands
        // on that exact uid instead of a random one that would never match.
        // `firstSend` holds it, or another when this calendar has it (R4-1).
        const uid = effectiveUid(local, firstSend);
        const offsets = remindersForOwner("task", local.id).map((r) => r.offset_minutes);
        const { ics } = taskToVTodo(local, uid, offsets, parentUidFor(local, firstSend));
        const filename = `${uid}.ics`;
        try {
          const created = await client.createCalendarObject({
            calendar: { url: calendarUrl } as any,
            filename,
            iCalString: ics
          });
          assertStored(created);
          const href = created.url || `${calendarUrl}${filename}`;
          const etag = created.headers?.get?.("etag") || null;
          taskUpdate(local.id, uploadPatch("tasks", local, {
            caldav_uid: uid,
            caldav_href: href,
            caldav_etag: etag
          }) as Partial<Task>);
          if (!etag) needEtagRefresh.push({ id: local.id, href, title: local.title });
          syncLog(`pushed new "${local.title}" (${uid})${etag ? "" : ", no etag in response"}`);
          result.pushed++;
        } catch (err: any) {
          syncLog(`push create FAILED for "${local.title}": ${err?.message || err}`);
          const from = waitingMoveFrom("tasks", local.id);
          result.errors.push(from ? refusedMoveMessage(local.title, list.name, from, err) : `Create failed for "${local.title}": ${err?.message || err}`);
        }
      } else {
        // Only push tasks the user actually changed since the last sync.
        // Re-uploading unchanged tasks churns server etags, which makes every
        // OTHER device see a phantom "remote change" and clobber its own
        // pending local edits with stale data.
        if (!local.dirty) continue;
        const remote = remoteByUid.get(local.caldav_uid);
        if (!remote) {
          // Gone from the server. See the matching comment in the event push:
          // comparing a null remote etag skipped this row on every future sync,
          // and pruneMissing skips dirty rows, so the edit could never escape.
          const offsets = remindersForOwner("task", local.id).map((r) => r.offset_minutes);
          const { ics } = taskToVTodo(local, local.caldav_uid, offsets, parentUidFor(local, firstSend));
          const filename = `${local.caldav_uid}.ics`;
          try {
            const created = await client.createCalendarObject({
              calendar: { url: calendarUrl } as any,
              filename,
              iCalString: ics
            });
            assertStored(created);
            const href = created.url || `${calendarUrl}${filename}`;
            const etag = created.headers?.get?.("etag") || null;
            taskUpdate(local.id, uploadPatch("tasks", local, { caldav_href: href, caldav_etag: etag }) as Partial<Task>);
            if (!etag) needEtagRefresh.push({ id: local.id, href, title: local.title });
            // No uid bookkeeping needed: the task prune runs before this push,
            // so it can't mistake this just-created object for a remote delete.
            syncLog(`re-created missing "${local.title}" (${local.caldav_uid}) to unwedge a dirty edit`);
            result.pushed++;
          } catch (err: any) {
            syncLog(`re-create FAILED for missing "${local.title}": ${err?.message || err}`);
            result.errors.push(`Re-create failed for "${local.title}": ${err?.message || err}`);
          }
          continue;
        }
        if (remote.etag !== local.caldav_etag) {
          // Real content conflicts were already handled in the pull phase.
          syncLog(`push skipped for dirty "${local.title}": etag moved this round (${local.caldav_etag} vs ${remote.etag})`);
          continue;
        }
        const offsets = remindersForOwner("task", local.id).map((r) => r.offset_minutes);
        const { ics } = taskToVTodo(local, undefined, offsets, parentUidFor(local, firstSend));
        // The address the server listed in this sync, not the stored one, which
        // can name a port the built-in server no longer uses (code review
        // 2026-12-24, finding 1); recorded so later syncs use it too.
        const href = remote.url || local.caldav_href || "";
        try {
          const updated = await client.updateCalendarObject({
            calendarObject: {
              url: href,
              data: ics,
              etag: local.caldav_etag || ""
            }
          });
          assertStored(updated);
          const etag = updated.headers?.get?.("etag") || null;
          taskUpdate(local.id, uploadPatch("tasks", local, {
            caldav_href: href,
            caldav_etag: etag || local.caldav_etag
          }) as Partial<Task>);
          if (!etag) needEtagRefresh.push({ id: local.id, href, title: local.title });
          syncLog(`pushed update "${local.title}" (${local.caldav_uid})${etag ? "" : ", no etag in response"}`);
          result.pushed++;
        } catch (err: any) {
          syncLog(`push update FAILED for "${local.title}": ${err?.message || err}`);
          result.errors.push(`Update failed for "${local.title}": ${err?.message || err}`);
        }
      }
    }

    // Fetch real etags for anything the server didn't stamp on PUT.
    if (needEtagRefresh.length) {
      try {
        const fresh = await client.fetchCalendarObjects({
          calendar: { url: calendarUrl } as any,
          objectUrls: needEtagRefresh.map((o) => o.href)
        });
        for (const o of needEtagRefresh) {
          const obj = fresh.find((f) => samePath(f.url, o.href));
          if (obj?.etag) taskUpdate(o.id, { caldav_etag: obj.etag, ...keepDirty("tasks", o.id) } as Partial<Task>);
          syncLog(`etag refresh for "${o.title}": ${obj?.etag ?? "NOT FOUND"}`);
        }
      } catch (err: any) {
        // Non-fatal: the content comparison in the pull phase makes a stale
        // etag self-healing on the next sync.
        syncLog(`etag refresh failed: ${err?.message || err}`);
      }
    }

    // Handle local deletions (soft-deleted tasks that still have a caldav_uid).
    const db = getDb();
    const deletedWithRemote = db
      .prepare(`SELECT * FROM tasks WHERE list_id = ? AND deleted = 1 AND caldav_uid IS NOT NULL`)
      .all(list.id) as unknown as Task[];
    for (const t of deletedWithRemote) {
      // Read again: Undo may have brought it back since the list above was read
      // (review 2026-12-24, M3). Then nothing is deleted, here or on the server.
      if (!(stillDeleted("tasks", t.id))) {
        syncLog(`task delete for "${t.title}" not sent: it was brought back`);
        continue;
      }
      // Left by a move (Merge into, or moved to another list): wait until the
      // moved copy is stored, so the item is never only gone (Fable review
      // 2026-12-16, finding 3). The tombstone stays and is tried every sync.
      if (t.moved_to && !(movedCopyStored("tasks", t.moved_to, t.list_id))) {
        syncLog(`task delete for "${t.title}" waits: its moved copy is not stored yet`);
        continue;
      }
      // When the server listed this UID here in this sync, its listed address is
      // used, so a stored href in another form (the built-in server moved to
      // another port) still deletes it (code review 2026-12-24, finding 1).
      const target = deleteTargetHref(t.caldav_href, calendarUrl, remoteByUid.get(t.caldav_uid!)?.url);
      // Another row here still uses this server item (by its stored address or
      // the one the delete would go to): drop only this row.
      if (sharesServerItem(db, "tasks", t.id, list.id, t.caldav_uid, [t.caldav_href, target])) {
        syncLog(`task delete for "${t.title}" kept on the server: another copy here still uses it`);
        taskDelete(t.id, true);
        continue;
      }
      // A delete for an item outside this calendar (left from before the list was
      // linked here) is never sent: drop only this row (Fable review 2026-12-16, finding 2).
      if (!target) {
        syncLog(`task delete for "${t.title}" not sent: its server copy is not in this calendar`);
        taskDelete(t.id, true);
        continue;
      }
      // A delete left by a move, for a moved copy that is now stored in another
      // list: the old copy may have been edited on another device meanwhile
      // (the wait can last days when the new list's server refuses the item).
      // When the server's copy changed since the move and holds something the
      // moved copy doesn't, both are kept: the old one is a live task in this
      // list again, and the sync says so (independent review 2026-12-24,
      // round 4). Its content is not merged into the moved copy, which may be
      // in another account and hold edits of its own.
      const movedRow = t.moved_to ? taskGet(t.moved_to) : undefined;
      const isMove = !!movedRow && !movedRow.deleted && movedRow.list_id !== t.list_id;
      const listed = remoteByUid.get(t.caldav_uid!);
      // Its moved copy was deleted since (here, or on another device) while
      // this delete waited, and the old copy is one this sync can't read: it
      // is deleted only if unchanged (R5-3, see unreadMoveMessage).
      const unreadAfterMovedGone = !!t.moved_to && (!movedRow || !!movedRow.deleted) && !listed;
      if (isMove && listed && !sameEtag(listed.etag, t.caldav_etag)) {
        const parsed = parseVTodo(listed.data)!;
        // Compared with the moved copy now and with the task at the move, so a
        // copy only written again elsewhere is not taken for a change (R4-2).
        // Reminders too: one the server's copy has that the moved copy, or the
        // task at the move, doesn't is a change made there (review of round 5, m6).
        const atMove = movedSnapshot<Task & { reminders?: number[] }>(t);
        const movedOffsets = remindersForOwner("task", movedRow!.id).map((r) => r.offset_minutes);
        const differsNow = !sameContent(movedRow!, parsed) || newReminderOn(parsed.reminderOffsets, movedOffsets);
        const differsAtMove = !atMove || !sameContent(atMove, parsed) || newReminderOn(parsed.reminderOffsets, atMove.reminders);
        if (differsNow && differsAtMove) {
          taskUpdate(t.id, {
            title: parsed.title,
            notes: parsed.notes,
            due_date: parsed.due_date,
            start_date: parsed.start_date,
            priority: parsed.priority,
            completed: parsed.completed,
            completed_at: parsed.completed_at,
            recurrence: parsed.recurrence,
            tags: parsed.tags,
            parent_id: localParentId(parsed.parent_uid, list.id),
            deleted: 0,
            caldav_href: listed.url,
            caldav_etag: listed.etag
          });
          clearMovedTo("tasks", t.id);
          mergeRemindersFromRemote("task", t.id, parsed.reminderOffsets);
          syncLog(`task "${parsed.title}" (${t.caldav_uid}) was changed on another device after its move: its old copy is kept in "${list.name}"`);
          result.errors.push(`"${parsed.title}" was changed on another device after it was moved to another list, so both copies are kept: this one in "${list.name}" and the moved one in its new list.`);
          continue;
        }
      }
      // Only hard-delete locally once the server copy is actually gone.
      // deleteCalendarObject returns a Response (it does NOT throw on an HTTP
      // error status), so a failed delete used to be ignored while the local
      // tombstone was destroyed anyway -- the next pull then re-created the
      // task from the still-present server copy (the "deleted tasks come back"
      // bug). Now: 2xx or 404/410 means gone -> complete the delete locally;
      // anything else (network throw, 5xx, 412) keeps the tombstone so the pull
      // can't resurrect it (it skips deleted rows) and it retries next sync.
      let gone = false;
      try {
        // A move's delete names the version the server listed (checked above);
        // any other names the one recorded here.
        let res: any = await client.deleteCalendarObject({
          calendarObject: { url: target, etag: (isMove && listed ? listed.etag : t.caldav_etag) || "" }
        });
        // 412: the server copy changed since our last pull (e.g. edited on a phone).
        // The pull skips deleted rows, so this stale etag would fail every sync
        // forever. The user deleted it here, so the delete wins: retry without If-Match.
        // Not for a move's delete: there it was changed during this sync, and
        // the next sync checks it again (round 4).
        // Nor for an old copy this sync can't read whose moved copy was
        // deleted: see below.
        if (res?.status === 412 && !isMove && !unreadAfterMovedGone) {
          syncLog(`delete got 412 for "${t.title}" (${t.caldav_uid}), retrying without etag`);
          res = await client.deleteCalendarObject({ calendarObject: { url: target, etag: "" } });
        }
        gone = res?.ok === true || isNotFound(res?.status);
        if (!gone && unreadAfterMovedGone && res?.status === 412) {
          // Changed on another device into something this sync can't read,
          // and the moved copy is deleted: the user never saw that version,
          // so it is left on the server and the delete is cleared. Before,
          // the delete went again without If-Match, and deleting the moved
          // copy (as the old message advised) left no copy anywhere (review
          // of round 5, R5-3).
          syncLog(`task delete for "${t.title}" dropped: its moved copy was deleted, and its old copy was changed into one this sync can't read; that copy is left on the server`);
          taskDelete(t.id, true);
          result.errors.push(leftUnreadCopyMessage(t.title, list.name));
          continue;
        }
        if (!gone && isMove && res?.status === 412 && listed) {
          syncLog(`task delete for "${t.title}" waits: its old copy changed during this sync, checked again next sync`);
        } else if (!gone && isMove && res?.status === 412) {
          // The server didn't list the old copy in this sync (the parser can't
          // read it), so there is nothing to compare: it waits, but is said
          // instead of waiting in silence for good (review of round 4).
          syncLog(`task delete for "${t.title}" waits: HTTP 412 for an old copy this sync didn't list`);
          result.errors.push(unreadMoveMessage(t.title, "list", list.name));
        } else if (!gone) {
          const detail = `HTTP ${res?.status ?? "?"}${res?.statusText ? ` ${res.statusText}` : ""}`;
          result.errors.push(`Delete failed for "${t.title}": ${detail}, will retry next sync`);
          syncLog(`task delete kept pending for "${t.title}" (${t.caldav_uid}): ${detail}`);
        }
      } catch (err: any) {
        result.errors.push(`Delete failed for "${t.title}": ${err?.message || err}, will retry next sync`);
        syncLog(`task delete threw for "${t.title}" (${t.caldav_uid}): ${err?.message || err}`);
      }
      // Brought back while its DELETE was on its way: keep it, and send it again.
      if (gone && (broughtBackDuringDelete("tasks", t.id))) syncLog(`task "${t.title}" was brought back during its delete: it is sent again next sync`);
      else if (gone) taskDelete(t.id, true);
    }
  } catch (err: any) {
    syncLog(`sync FAILED for list "${list.name}": ${err?.message || err}`);
    result.errors.push(err?.message || String(err));
  }

  syncLog(`--- sync done: list "${list.name}": pulled ${result.pulled}, pushed ${result.pushed}, errors ${result.errors.length}`);
  return result;
}


/** The sync error for a move's delete refused with 412 for an old copy this
 *  sync's listing didn't hold (one the parser can't read), so there is nothing
 *  to compare: the delete waits as before, but no longer in silence (review of
 *  round 4, minor). */
export function unreadMoveMessage(title: string, kind: "list" | "calendar" | "address book", from: string): string {
  // Not "delete the copy you don't want": deleting the moved copy here used to
  // delete the old one too (review of round 5, R5-3). Now it leaves it alone
  // (leftUnreadCopyMessage), and the advice names only steps that keep a copy.
  return `"${title}" was moved to another ${kind}, but its old copy in "${from}" can't be deleted: the server says it was changed, and Daynizer can't read that copy to check what changed. Both copies stay, so nothing is lost. To see the old one, open "${from}" on another device, and delete it there if you don't want it; deleting the moved copy here leaves the old one alone.`;
}

/** The notice when a moved event's old copy is a meeting (it has an
 *  ORGANIZER or ATTENDEE), so it is kept instead of deleted: deleting it would
 *  send the others a cancellation, or decline the invitation (review of round
 *  5, R5-1). Worded like the other "both copies are kept" notices, so Merge
 *  into and Copy to... read it as one (src/syncNotices.ts). */
export function meetingKeptMessage(title: string, from: string): string {
  return `"${title}" has other people on it (an organizer or attendees), so both copies are kept: this one in "${from}" and the moved one in its new calendar. Deleting the one in "${from}" would send them a cancellation, or decline the invitation; if you don't want it, delete it in the app the invitation came to.`;
}

/** The sync error when the moved copy of an item was deleted while its old
 *  copy's delete waited on an old copy the sync can't read (unreadMoveMessage):
 *  that old copy is left on the server, unseen here, and its delete is cleared
 *  (review of round 5, R5-3). */
export function leftUnreadCopyMessage(title: string, from: string): string {
  return `The moved copy of "${title}" was deleted, but its old copy in "${from}" was changed on another device and Daynizer can't read it, so that copy was kept on the server. If you don't want it, delete it on the other device.`;
}

/** The sync error for a moved item whose upload to its new list or address
 *  book was refused, in plain words instead of the raw HTTP error: what
 *  happened, why when the status says, and that its old copy stays (the delete
 *  it left waits, see movedCopyStored), so nothing is lost and the user knows
 *  where it still is (review of round 4, minor). */
export function refusedMoveMessage(title: string, where: string, from: string, err: any): string {
  const msg = String(err?.message || err || "");
  const status = Number(msg.match(/HTTP (\d{3})/)?.[1] || 0);
  const why =
    status === 413 ? "it is too large for that server" :
    status === 403 || status === 405 ? "that server doesn't let Daynizer add items there (it may be read-only)" :
    status === 507 ? "that server is full" :
    status === 409 || status === 412 ? "an item with the same name is already there" :
    `the server refused it (${msg.replace(/^the server refused it: /, "") || "no reason given"})`;
  return `"${title}" couldn't be stored in "${where}": ${why}. Its old copy stays in "${from}" until then, so nothing is lost; Daynizer tries again at every sync.`;
}

/** Throws when the server refused an upload. tsdav's create and update calls
 *  return the HTTP response and do not throw on an error status, so a refused
 *  upload (403 read-only, 409/412 conflict, 413 too large, 5xx) used to be
 *  recorded as sent: the row was marked clean, and the next sync's prune
 *  deleted it here too. Now the caller's catch reports it and the row stays
 *  waiting for the next sync (Fable review 2026-12-16, finding 1). */
function assertStored(res: any): void {
  if (res && typeof res.ok === "boolean" && !res.ok) {
    throw new Error(`the server refused it: HTTP ${res.status ?? "?"}${res.statusText ? ` ${res.statusText}` : ""}`);
  }
}
