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
  due_date: string | null;
  start_date: string | null;
  priority: 0 | 1 | 5 | 9;
  completed: 0 | 1;
  completed_at: string | null;
  recurrence: string | null;
  tags: string;
  sort_order: number;
  caldav_uid: string | null;
  caldav_href: string | null;
  caldav_etag: string | null;
  deleted: 0 | 1;
  dirty?: 0 | 1;
  created_at: string;
  updated_at: string;
}

export interface CalendarEvent {
  id: string;
  list_id: string;
  title: string;
  notes: string;
  location: string;
  start_date: string;
  end_date: string | null;
  all_day: 0 | 1;
  recurrence: string | null;
  /** JSON array of removed occurrence-start strings (EXDATE). */
  exdates?: string;
  /** JSON array of EventOverride objects (per-occurrence edits). */
  overrides?: string;
  tags: string;
  caldav_uid: string | null;
  caldav_href: string | null;
  caldav_etag: string | null;
  deleted: 0 | 1;
  dirty?: 0 | 1;
  created_at: string;
  updated_at: string;
}

/** A single-occurrence override of a recurring event, keyed by the original
 *  occurrence start it replaces (its RECURRENCE-ID). Mirrors electron/ical.ts. */
export interface EventOverride {
  recurrence_id: string;
  title?: string;
  notes?: string;
  location?: string;
  start_date: string;
  end_date: string | null;
  all_day: 0 | 1;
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

// ---------- Copy to... (electron/davcopy.ts, electron/copyTo.ts) ----------
export type DavKind = "calendar" | "addressbook";
export interface CopyItemResult {
  name: string;
  uid: string | null;
  label: string | null;
  status: "copied" | "already" | "failed";
  reason?: string;
  targetName?: string;
}
export interface CopyReport {
  kind: DavKind;
  sourceUrl: string;
  targetUrl: string;
  sourceName: string;
  createdTarget: boolean;
  sourceCount: number;
  targetCountBefore: number;
  targetCountAfter: number;
  copied: number;
  already: number;
  failed: number;
  missing: number;
  complete: boolean;
  items: CopyItemResult[];
}
export interface CopyOutcome {
  sourceName: string;
  kind: DavKind;
  report: CopyReport | null;
  error: string | null;
  linkedId: string | null;
}
export interface CopyPlan {
  sourceName: string;
  collections: { url: string; name: string }[];
  sameFolderUrl: string | null;
}
export interface CopyAllItem { kind: DavKind; url: string; name: string; existingTargetUrl: string | null }
export interface CopyProgress {
  phase: "reading" | "creating" | "copying" | "checking" | "done";
  done: number;
  total: number;
  collection?: string;
  index?: number;
  count?: number;
}

export interface CaldavAccountPublic {
  id: string;
  label: string;
  server_url: string;
  carddav_url: string | null;
  username: string;
  principal_url: string | null;
  last_sync_at: string | null;
  last_sync_status: string | null;
  created_at: string;
}

export interface DiscoveredCalendar {
  url: string;
  displayName: string;
  ctag: string | null;
  supportsTodo: boolean;
  color: string | null;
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

export interface TypedValue { type: string; value: string; }
export interface PostalAddress {
  type: string;
  street: string;
  city: string;
  region: string;
  postal: string;
  country: string;
}

/** A contact row. The multi-value fields (phones/emails/addresses/urls/impps/
 *  related) are JSON-text as stored in the DB -- parse before use. */
export interface Contact {
  id: string;
  address_book_id: string;
  fn: string;
  prefix: string;
  first_name: string;
  middle_name: string;
  last_name: string;
  suffix: string;
  nickname: string;
  org: string;
  title: string;
  bday: string | null;
  anniversary: string | null;
  notes: string;
  categories: string;
  photo: string;
  phones: string;
  emails: string;
  addresses: string;
  urls: string;
  impps: string;
  related: string;
  raw_vcard: string;
  carddav_uid: string | null;
  carddav_href: string | null;
  carddav_etag: string | null;
  deleted: 0 | 1;
  dirty?: 0 | 1;
  sequence: number;
  created_at: string;
  updated_at: string;
  /** Labels inherited from CardDAV group cards (Synology labels), decorated by
   *  the main process; merged with this contact's own CATEGORIES for display. */
  group_labels?: string;
}

export interface DiscoveredAddressBook {
  url: string;
  displayName: string;
  ctag: string | null;
}

/** Built-in sync server status (renderer twin of electron/serverManager.ts's
 *  ServerStatus). One base URL serves both CalDAV and CardDAV. */
export interface ServerStatus {
  feature: boolean;        // compiled-in
  enabled: boolean;        // user wants it running
  available: boolean;      // frozen binary present for this platform
  running: boolean;        // spawned + health-checked
  configured: boolean;     // first-run setup card dismissed
  port: number | null;     // port bound right now
  preferredPort: number;   // port the user asked for
  baseUrl: string | null;  // LAN URL: give to phones / other apps
  localUrl: string | null; // 127.0.0.1 URL: for a client on THIS machine
  username: string;
  error: string | null;
  note: string | null;     // non-fatal note (e.g. preferred port was taken)
  lastActivity: number | null; // epoch ms of the last request from another device
  platform: string;        // process.platform: "win32" gates the firewall control
}
export interface ServerInfo extends ServerStatus { password: string; }

export const PRIORITY_LABELS: Record<number, string> = {
  0: "None",
  1: "High",
  5: "Medium",
  9: "Low"
};

export const PRIORITY_COLORS: Record<number, string> = {
  0: "#6b7280",
  1: "#e5484d",
  5: "#e8a23d",
  9: "#4a90d9"
};

declare global {
  interface Window {
    api: {
      /** Absent in the Thunderbird add-on shim -- always optional-chain. */
      app?: {
        version: () => Promise<string>;
        installUpdate: () => Promise<void>;
        /** A newer release: on macOS/Linux found on GitHub, on Windows already
         *  downloaded (null if none yet). Later finds arrive as
         *  api.on("update:manual", info). */
        manualUpdate: () => Promise<ManualUpdate | null>;
      };
      /** Absent in the Thunderbird add-on shim -- always optional-chain. */
      settings?: {
        all: () => Promise<Record<string, string>>;
        set: (key: string, value: string) => Promise<void>;
      };
      lists: {
        all: () => Promise<TaskList[]>;
        create: (name: string, color?: string) => Promise<TaskList>;
        update: (id: string, patch: Partial<TaskList>) => Promise<TaskList>;
        delete: (id: string) => Promise<void>;
        export: (id: string) => Promise<{ ok: boolean; canceled?: boolean; count?: number; path?: string }>;
        merge: (sourceId: string, targetId: string) => Promise<{ tasks: number; events: number }>;
        rowCount: (id: string) => Promise<number>;
        waitingMoves: (id: string) => Promise<number>;
      };
      /** File > Back up everything: every list as .ics; saving the .zip (desktop: a save dialog; add-on: a download). */
      backup: {
        lists: () => Promise<{ name: string; ics: string; count: number }[]>;
        /** File > Restore from backup: every address book and list comes back as a new local one. */
        restore: (input: { books: { name: string; vcf: string }[]; lists: { name: string; ics: string }[] }) => Promise<{
          books: { name: string; id: string; contacts: number }[];
          lists: { name: string; id: string; tasks: number; events: number; skipped: number }[];
        }>;
        saveZip: (fileName: string, bytes: Uint8Array) => Promise<{ ok: boolean; canceled?: boolean; path?: string }>;
      };
      tasks: {
        all: () => Promise<Task[]>;
        byList: (listId: string) => Promise<Task[]>;
        subtasks: (parentId: string) => Promise<Task[]>;
        create: (input: Partial<Task> & { list_id: string; title: string }) => Promise<Task>;
        update: (id: string, patch: Partial<Task>) => Promise<Task>;
        toggleComplete: (id: string) => Promise<Task>;
        /** Returns the ids marked deleted (soft delete); empty for a hard delete. */
        delete: (id: string, hard?: boolean) => Promise<string[]>;
      };
      /** Absent in the Thunderbird add-on shim -- always optional-chain. */
      events?: {
        all: () => Promise<CalendarEvent[]>;
        create: (input: Partial<CalendarEvent> & { list_id: string; title: string; start_date: string }) => Promise<CalendarEvent>;
        update: (id: string, patch: Partial<CalendarEvent>) => Promise<CalendarEvent>;
        delete: (id: string, hard?: boolean) => Promise<void>;
      };
      /** Absent in the Thunderbird add-on shim -- always optional-chain. */
      addressbooks?: {
        all: () => Promise<AddressBook[]>;
        /** Contacts moved out of this book whose new card isn't stored yet. */
        waitingMoves: (id: string) => Promise<number>;
        create: (name: string, color?: string) => Promise<AddressBook>;
        update: (id: string, patch: Partial<AddressBook>) => Promise<AddressBook>;
        delete: (id: string) => Promise<void>;
        discover: (accountId: string) => Promise<DiscoveredAddressBook[]>;
        link: (bookId: string, accountId: string, url: string) => Promise<void>;
        connect: (accountId: string, url: string, displayName: string) => Promise<AddressBook>;
        unlink: (bookId: string) => Promise<void>;
        /** Create a new address book ON THE SERVER (MKCOL) + link a local book.
         *  Absent in the add-on shim -- optional-chain. */
        createServer?: (accountId: string, name: string) => Promise<AddressBook>;
        /** Delete an address book collection ON THE SERVER (DELETE). Throws if the
         *  server refuses (e.g. DAViCal/Synology 405 on collection DELETE) --
         *  caller deletes locally anyway and warns. Absent in the add-on shim. */
        deleteServer?: (accountId: string, addressBookUrl: string) => Promise<void>;
      };
      /** Copy to... (desktop only for now; absent in the add-on shim). */
      copy?: {
        plan: (kind: DavKind, sourceId: string, targetAccountId: string) => Promise<CopyPlan>;
        one: (kind: DavKind, sourceId: string, targetAccountId: string, targetUrl: string | null, newName?: string | null) => Promise<CopyOutcome>;
        allPlan: (sourceAccountId: string, targetAccountId: string) => Promise<CopyAllItem[]>;
        all: (sourceAccountId: string, targetAccountId: string, items: { kind: DavKind; url: string; name: string }[]) => Promise<CopyOutcome[]>;
      };
      /** Absent in the Thunderbird add-on shim -- always optional-chain. */
      maintenance?: {
        dedupe: (dryRun?: boolean) => Promise<{
          listsMerged: number; listsRenamedLocal: number;
          booksMerged: number; booksRenamedLocal: number;
          contactsRemoved: number; details: string[];
        }>;
      };
      /** Absent in the Thunderbird add-on shim -- always optional-chain. */
      contacts?: {
        all: () => Promise<Contact[]>;
        byBook: (bookId: string) => Promise<Contact[]>;
        create: (input: Partial<Contact> & { address_book_id: string }) => Promise<Contact>;
        update: (id: string, patch: Partial<Contact>) => Promise<Contact>;
        delete: (id: string, hard?: boolean) => Promise<void>;
        /** `newBook`: make a new local address book first, with this name (the file's when empty). */
        import: (opts: { label: string; bookId: string; createNew: boolean; newBook?: string }) => Promise<{
          canceled?: boolean; total?: number; labeled?: number; matched?: number; created?: number; skipped?: number;
          /** The address book they went into, and its name when it's new. */
          bookId?: string; bookName?: string;
        }>;
        merge: (keeperId: string, loserIds: string[], patch: Partial<Contact>) => Promise<Contact>;
        /** Whole vCards of the live contacts (all, or these ids), for the
         *  clean-up tools, which edit cards line by line. */
        vcards: (ids?: string[]) => Promise<{ id: string; address_book_id: string; uid: string; vcf: string }[]>;
        /** Saves a whole vCard onto a contact; lines Daynizer doesn't model are kept. */
        saveVCard: (id: string, vcf: string) => Promise<Contact>;
        createVCard: (bookId: string, vcf: string) => Promise<Contact>;
      };
      /** Absent in the Thunderbird add-on shim -- always optional-chain. */
      reminders?: {
        for: (ownerType: "task" | "event", ownerId: string) => Promise<Reminder[]>;
        create: (ownerType: "task" | "event", ownerId: string, offsetMinutes: number) => Promise<Reminder>;
        delete: (id: string) => Promise<void>;
      };
      accounts: {
        all: () => Promise<CaldavAccountPublic[]>;
        // No-op (always true) under Electron, which has no CORS/permission
        // model to satisfy. Under the Thunderbird add-on, requests the
        // optional host permission for this server's origin -- must be
        // called from a click handler (user gesture), which is why it's a
        // separate call the UI makes before testConnection/create/sync,
        // not something bundled invisibly into those.
        ensureHostPermission: (serverUrls: string | string[]) => Promise<boolean>;
        create: (input: { label: string; server_url: string; username: string; password: string }) => Promise<CaldavAccountPublic>;
        update: (id: string, patch: any) => Promise<CaldavAccountPublic>;
        delete: (id: string) => Promise<void>;
        testConnection: (account: any) => Promise<{ ok: boolean; message: string }>;
        discoverCalendars: (accountId: string) => Promise<DiscoveredCalendar[]>;
        linkList: (listId: string, accountId: string, calendarUrl: string) => Promise<void>;
        connectCalendar: (accountId: string, calendarUrl: string, displayName: string, color?: string | null) => Promise<TaskList>;
        unlinkList: (listId: string) => Promise<void>;
        /** `only`: just one list or address book (Copy to...). */
        sync: (accountId: string, only?: { listId?: string; bookId?: string }) => Promise<{ listId: string; pulled: number; pushed: number; errors: string[]; wentLocal?: string }[]>;
        createServerCalendar: (accountId: string, name: string, existingListId?: string) => Promise<TaskList>;
        deleteServerCalendar: (accountId: string, calendarUrl: string) => Promise<void>;
        /** How many items the calendar holds on the server, of any kind
         *  (Merge into asks before it deletes the source, R5-2). */
        serverCalendarItemCount: (accountId: string, calendarUrl: string) => Promise<number>;
        /** Auto-create default collections (Calendar / Contacts) on a server
         *  that has none yet. No-op where collections already exist. Absent in
         *  the add-on shim -- optional-chain. */
        bootstrapDefaults?: (accountId: string) => Promise<{ calendar?: string; addressBook?: string }>;
      };
      /** Built-in sync server (Electron desktop only; absent in the add-on shim
       *  -- always optional-chain). One base URL serves CalDAV + CardDAV. */
      server?: {
        status: () => Promise<ServerStatus>;
        info: () => Promise<ServerInfo>;
        start: () => Promise<ServerStatus>;
        stop: () => Promise<ServerStatus>;
        restart: () => Promise<ServerStatus>;
        setEnabled: (on: boolean) => Promise<ServerStatus>;
        setPort: (port: number) => Promise<ServerStatus>;
        setCredentials: (opts: { username?: string; password?: string }) => Promise<ServerStatus>;
        regeneratePassword: () => Promise<ServerInfo>;
        markConfigured: () => Promise<ServerStatus>;
        openFirewall: () => Promise<{ ok: boolean; message: string }>;
      };
      /** Freemium tier (Thunderbird add-on only; absent on desktop -- always
       *  optional-chain). activate() verifies the key with Gumroad once. */
      entitlement?: {
        get: () => Promise<Entitlement>;
        activate: (licenseKey: string) => Promise<Entitlement>;
        deactivate: () => Promise<Entitlement>;
      };
      /** Native menu (Electron desktop only; absent in the add-on shim --
       *  always optional-chain). Feeds View > Saved Views. */
      menu?: {
        setSavedViews: (views: { id: string; name: string }[]) => void;
      };
      on: (channel: string, callback: (...args: any[]) => void) => () => void;
    };
  }
}

/** Mirrors thunderbird-addon/background/entitlement.ts. */
/** A newer Daynizer release; `kind` picks the update instructions shown.
 *  "windows" = downloaded by the app itself, ready to install on restart. */
export interface ManualUpdate {
  version: string;
  url: string;
  kind: "flatpak" | "deb" | "appimage" | "mac" | "linux" | "windows";
}

export interface Entitlement {
  tier: "pro" | "trial" | "free";
  licensed: boolean;
  licenseEmail?: string;
  trialEndsAt: string;
  trialDaysLeft: number;
}
