import React, { useEffect, useLayoutEffect, useMemo, useState, useCallback } from "react";
import Sidebar from "./components/Sidebar";
import AddonMenuBar from "./components/AddonMenuBar";
import TaskTable from "./components/TaskTable";
import DetailPanel from "./components/DetailPanel";
import ContextMenu, { Item as MenuItem } from "./components/ContextMenu";
import SettingsModal from "./components/SettingsModal";
import AboutModal from "./components/AboutModal";
import CalendarView, { CalendarShow } from "./components/CalendarView";
import TodayPane from "./components/TodayPane";
import ContactsRail from "./components/ContactsRail";
import EventDetailPanel from "./components/EventDetailPanel";
import ContactsView from "./components/ContactsView";
import MailingListView from "./components/MailingListView";
import ImportVCardModal from "./components/ImportVCardModal";
import CopyToModal, { type CopyRequest } from "./components/CopyToModal";
import RestoreBackupModal from "./components/RestoreBackupModal";
import { loadHiddenLists, storeHiddenLists } from "./listsHidden";
import { isKeptBoth } from "./syncNotices";
import { mergeSourceKept } from "./mergeSource";
import ContactsSidebar, { CleanupItem } from "./components/ContactsSidebar";
import ContactDetailPanel from "./components/ContactDetailPanel";
import { ContactFilter, LabelColors, contactCategories, contactGroupLabels, contactLabels, dropFromFilter, filterBooks, filterFirstBook, filterHas, toggleInFilter } from "./contactUtils";
import { createCleanup, VIEWS as CLEANUP_VIEWS } from "./cleanup/controller.js";
import { makeZip } from "./cleanup/lib/zip.js";
import { safeFileName, todayStamp } from "./cleanup/lib/backup.js";
import { omemoTier } from "./cleanup/lib/omemo.js";
import { LINKS as CLEANUP_LINKS, openLink } from "./cleanup/lib/links.js";
import "./cleanup/cleanup.css";
import ContactsSidebarModal, { SidebarPart, loadSidebarHidden, storeSidebarHidden } from "./components/ContactsSidebarModal";
import MoreAppsModal from "./components/MoreAppsModal";
import {
  ThunderbirdBook, readThunderbirdBooks, sameAsDaynizer, shownThunderbirdBooks, setThunderbirdSameShown, thunderbirdShadowed, onThunderbirdChange, thunderbirdAddressBooks, thunderbirdContacts,
  isThunderbirdId, thunderbirdBookOf, renameThunderbirdBook, splitThunderbirdId, addToThunderbirdList, removeFromThunderbirdList
} from "./thunderbirdBooks";
import { HiddenItems, loadHiddenItems, storeHiddenItems, withHidden, loadThunderbirdBookColors, storeThunderbirdBookColors } from "./contactsHidden";
import ProWall from "./components/ProWall";
import TrialBanner from "./components/TrialBanner";
import { Task, TaskList, CaldavAccountPublic, CalendarEvent, Contact, AddressBook, EventOverride, Entitlement, ManualUpdate } from "./types";
import UpdateBanner from "./components/UpdateBanner";
import NudgeBanner from "./components/NudgeBanner";
import { selectWidth } from "./selectWidth";
import { readStoredDate } from "./dates";
import { ThemePref, applyTheme, getThemePref, normalizeTheme } from "./theme";
import { RRule } from "rrule";
import {
  TaskScope, CalendarLists, SavedView, DueFilter, TaskDisplayMode, EventDisplayMode, SortMode, CalView, HiddenFilters,
  TasksFilterKey,
  loadSavedViews, saveSavedViews, nextSelection, pruneSelection, selectionLabel,
  loadCalendarLists, storeCalendarLists, readDefaultView, writeDefaultView, loadHiddenFilters, storeHiddenFilters,
  DEFAULT_TASKS_VIEW_KEY, DEFAULT_CALENDAR_VIEW_KEY
} from "./views";
import {
  useFitLevel, clip, DUE_LABELS, SORT_LABELS, HIDE_COMPLETED_FIT, SHOW_SCHEDULED_FIT, SAVE_VIEW_FIT
} from "./filters";
import FitSelect from "./components/FitSelect";
import FiltersModal from "./components/FiltersModal";

/** Running as the Thunderbird add-on (a WebExtension page), not the desktop app. */
const IS_ADDON = typeof (globalThis as any).browser !== "undefined" && !!(globalThis as any).browser?.runtime?.id;

/** The Contacts tab's clean-up pages (Contacts Cleanup's, src/cleanup/), by sidebar category. */
type CleanupView = "duplicates" | "copies" | "phones" | "names" | "labels" | "chat" | "history";
const CLEANUP_GROUPS: Record<"cleanup" | "chat" | "more", CleanupView[]> = {
  cleanup: ["duplicates", "copies", "phones", "names", "labels"],
  chat: ["chat"],
  more: ["history"]
};
const isCleanupView = (v: string): v is CleanupView => v in CLEANUP_VIEWS;

/** What each tab shows when the app opens: the saved views, plus the default
 *  views chosen in Settings (Tasks: All Tasks / Today & Overdue / a view;
 *  Calendar: last used / All lists / a view). Computed once per mount. */
function computeStartup() {
  const views = loadSavedViews();
  const tasksDefault = readDefaultView(DEFAULT_TASKS_VIEW_KEY);
  const calendarDefault = readDefaultView(DEFAULT_CALENDAR_VIEW_KEY);
  const taskView = views.find((v) => v.id === tasksDefault) ?? null;
  const calView = views.find((v) => v.id === calendarDefault) ?? null;
  const scope: TaskScope = tasksDefault === "today" ? "today" : taskView ? taskView.lists : "all";
  const calendarLists: CalendarLists =
    calendarDefault === "all" ? "all"
      : calView ? (calView.lists === "today" ? "all" : calView.lists)
      : loadCalendarLists();
  // A default view that carries its tab's hidden filters brings them along.
  const stored = loadHiddenFilters();
  const hidden: HiddenFilters = {
    calendar: (calView?.origin === "calendar" && calView.calendar?.hidden) || stored.calendar,
    tasks: (taskView?.origin === "tasks" && taskView.tasks?.hidden) || stored.tasks
  };
  return { views, scope, taskView, calView, calendarLists, hidden };
}

/** Epoch ms for an occurrence key, tolerant of date-only vs datetime, so a
 *  RECURRENCE-ID / EXDATE matches the occurrence regardless of string format. */
function occEpoch(v: string): number {
  return new Date(v.length <= 10 ? `${v}T00:00:00Z` : v).getTime();
}
function parseJsonArr<T>(s: string | undefined): T[] {
  try { const v = JSON.parse(s || "[]"); return Array.isArray(v) ? v : []; } catch { return []; }
}
/** Cap a recurrence rule so its last occurrence falls strictly before
 *  `boundary` (the split occurrence). Used by the "this and following" split. */
function addUntilToRule(rruleStr: string, boundary: string): string {
  try {
    const opts = RRule.parseString(rruleStr);
    delete (opts as any).count; // UNTIL and COUNT are mutually exclusive
    opts.until = new Date(occEpoch(boundary) - 1000);
    return RRule.optionsToString(opts).replace(/^RRULE:/, "");
  } catch {
    return rruleStr;
  }
}

export default function App() {
  const [startup] = useState(computeStartup);
  const [lists, setLists] = useState<TaskList[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [mainView, setMainView] = useState<"tasks" | "calendar" | "contacts">("tasks");
  const [calendarShow, setCalendarShow] = useState<CalendarShow>(
    () => (startup.calView?.origin === "calendar" && startup.calView.calendar?.show)
      || (localStorage.getItem("calendarShow") as CalendarShow) || "both"
  );
  // The calendar's own list selection ("all" or list ids), separate from the
  // Tasks tab's: click a list in the sidebar (or the List: picker) to isolate
  // the calendar to it, Ctrl/Cmd+click to add more.
  const [calendarListFilter, setCalendarListFilter] = useState<CalendarLists>(startup.calendarLists);
  useEffect(() => { storeCalendarLists(calendarListFilter); }, [calendarListFilter]);
  // Calendar filters, owned here (not in CalendarView) so saved views can set them.
  const calViewFilters = startup.calView?.origin === "calendar" ? startup.calView.calendar : undefined;
  const [calendarCategory, setCalendarCategory] = useState(
    () => startup.calView?.categoryFilter ?? localStorage.getItem("calendarCategoryFilter") ?? "all"
  );
  const [calendarTaskDisplay, setCalendarTaskDisplay] = useState<TaskDisplayMode>(
    () => calViewFilters?.taskDisplayMode ?? ((localStorage.getItem("calendarTaskDisplayMode") as TaskDisplayMode) || "due")
  );
  // Events default to the full start..end range (multi-day events span every day).
  const [calendarEventDisplay, setCalendarEventDisplay] = useState<EventDisplayMode>(
    () => calViewFilters?.eventDisplayMode ?? ((localStorage.getItem("calendarEventDisplayMode") as EventDisplayMode) || "range")
  );
  const [calView, setCalView] = useState<CalView>(
    () => calViewFilters?.calView ?? ((localStorage.getItem("calendarView") as CalView) || "dayGridMonth")
  );
  useEffect(() => { localStorage.setItem("calendarView", calView); }, [calView]);
  // Toolbar filters hidden via View > Filters (per tab). Hidden ones still apply.
  const [hiddenFilters, setHiddenFilters] = useState<HiddenFilters>(startup.hidden);
  useEffect(() => { storeHiddenFilters(hiddenFilters); }, [hiddenFilters]);
  const [showFilters, setShowFilters] = useState(false);
  // Bumped by View > Saved Views > Save Current View… on the Calendar tab.
  const [calendarSaveSignal, setCalendarSaveSignal] = useState(0);
  useEffect(() => { localStorage.setItem("calendarCategoryFilter", calendarCategory); }, [calendarCategory]);
  useEffect(() => { localStorage.setItem("calendarTaskDisplayMode", calendarTaskDisplay); }, [calendarTaskDisplay]);
  useEffect(() => { localStorage.setItem("calendarEventDisplayMode", calendarEventDisplay); }, [calendarEventDisplay]);
  const [accounts, setAccounts] = useState<CaldavAccountPublic[]>([]);
  // The Tasks tab's selection: "all", "today" or list ids (first = where new
  // tasks go). Separate from the calendar's.
  const [scope, setScope] = useState<TaskScope>(startup.scope);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  // One-shot signal: the id of a task/event just created, so its detail panel
  // focuses+selects the title field. Cleared once the panel consumes it.
  const [focusTitleId, setFocusTitleId] = useState<string | null>(null);
  // User-chosen default destinations for new tasks/events (from Settings). Empty
  // = no explicit choice; the fallback chain in defaultListId/defaultEventListId
  // then prefers a synced list over a local one.
  const [defaultTaskList, setDefaultTaskList] = useState("");
  const [defaultEventList, setDefaultEventList] = useState("");
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [addressBooks, setAddressBooks] = useState<AddressBook[]>([]);
  const [selectedContactId, setSelectedContactId] = useState<string | null>(null);
  const [contactFilter, setContactFilter] = useState<ContactFilter>({ kind: "all" });
  const [labelColors, setLabelColors] = useState<LabelColors>({});
  // The Contacts tab shows the contact list, or one of the clean-up pages.
  const [contactsMode, setContactsMode] = useState<"list" | CleanupView>("list");
  // Parts of the Contacts tab's left pane hidden under View > Contacts Sidebar….
  const [sidebarHidden, setSidebarHidden] = useState<SidebarPart[]>(loadSidebarHidden);
  const [showSidebarParts, setShowSidebarParts] = useState(false);
  // Address books (with their contacts) and labels hidden one at a time (src/contactsHidden.ts).
  const [hiddenItems, setHiddenItems] = useState<HiddenItems>(loadHiddenItems);
  const [showMoreApps, setShowMoreApps] = useState(false);
  // The specific occurrence (RECURRENCE-ID) the user opened, set when a
  // recurring event is clicked on the calendar; null when selected another way.
  const [selectedEventOccurrence, setSelectedEventOccurrence] = useState<string | null>(null);
  // Experimental: collapses the Today pane + detail panel column, and/or the
  // sidebar, so the calendar/task table can use the freed width.
  const [railCollapsed, setRailCollapsed] = useState(() => localStorage.getItem("railCollapsed") === "1");
  useEffect(() => { localStorage.setItem("railCollapsed", railCollapsed ? "1" : "0"); }, [railCollapsed]);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => localStorage.getItem("sidebarCollapsed") === "1");
  useEffect(() => { localStorage.setItem("sidebarCollapsed", sidebarCollapsed ? "1" : "0"); }, [sidebarCollapsed]);
  // Task and event selection are mutually exclusive -- the right rail shows
  // one detail panel at a time. Selecting something re-expands the rail if
  // it was collapsed, so its details are actually visible.
  function selectTask(id: string | null) {
    setSelectedEventId(null);
    setSelectedContactId(null);
    setSelectedTaskId(id);
    if (id) setRailCollapsed(false);
  }
  function selectEvent(id: string | null, occurrenceStart: string | null = null) {
    setSelectedTaskId(null);
    setSelectedContactId(null);
    setSelectedEventId(id);
    setSelectedEventOccurrence(occurrenceStart);
    if (id) setRailCollapsed(false);
  }
  function selectContact(id: string | null) {
    setSelectedTaskId(null);
    setSelectedEventId(null);
    setSelectedContactId(id);
    if (id) setRailCollapsed(false);
  }

  // One-level undo. Each mutating task action records an inverse closure here,
  // overwriting any previous one (single level, as requested). Ctrl/Cmd+Z runs
  // it. Closures only issue the reversing IPC calls; undoLast handles the
  // refresh, selection cleanup, and sync scheduling.
  const lastActionRef = React.useRef<null | (() => Promise<void>)>(null);
  async function undoLast() {
    const action = lastActionRef.current;
    if (!action) return;
    lastActionRef.current = null; // consume, one level only
    await action();
    const fresh = await window.api.tasks.all();
    setTasks(fresh);
    if (selectedTaskId && !fresh.some((t) => t.id === selectedTaskId)) selectTask(null);
    // Events can also be undone (delete/edit/create), so refresh them too and
    // fix the event selection if the undone action changed what exists.
    const freshEvents = (await window.api.events?.all()) ?? [];
    setEvents(freshEvents);
    if (selectedEventId && !freshEvents.some((e) => e.id === selectedEventId)) selectEvent(null);
    scheduleDirtySync();
  }
  // Keep a live ref so the menu's IPC listener (registered once) always calls
  // the current undoLast closure rather than a stale first-render one.
  const undoRef = React.useRef(undoLast);
  undoRef.current = undoLast;

  // A default Tasks view saved from the Tasks tab also restores its filters.
  const startupTaskFilters = startup.taskView?.origin === "tasks" ? startup.taskView.tasks : undefined;
  const [search, setSearch] = useState(startupTaskFilters?.search ?? "");
  const [menu, setMenu] = useState<{ x: number; y: number; taskId: string } | null>(null);
  // Right-click on the empty space in the task list.
  const [blankMenu, setBlankMenu] = useState<{ x: number; y: number } | null>(null);
  // Right-click on a contact: its labels, and (Thunderbird's contacts) its book's mailing lists.
  const [contactMenu, setContactMenu] = useState<{ x: number; y: number; contact: Contact } | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [copyRequest, setCopyRequest] = useState<CopyRequest | null>(null);
  const [showRestore, setShowRestore] = useState(false);
  const [hiddenListIds, setHiddenListIds] = useState<string[]>(loadHiddenLists);
  const [settingsPane, setSettingsPane] = useState<"accounts" | "calendars" | "contacts" | "sync" | "server" | "notifications" | "license" | undefined>(undefined);
  // Freemium tier (Thunderbird add-on only; window.api.entitlement is absent on
  // desktop, so everything stays unlocked there). Calendar and Contacts are
  // walled on the free tier; the walls only hide views, never touch data.
  const [entitlement, setEntitlement] = useState<Entitlement | null>(null);
  const loadEntitlement = useCallback(async () => {
    const e = await window.api.entitlement?.get();
    if (e) setEntitlement(e);
  }, []);
  useEffect(() => { loadEntitlement(); }, [loadEntitlement]);
  const proLocked = entitlement?.tier === "free";
  // "Update available" notice: macOS/Linux (main checks GitHub) and Windows
  // (once the update is downloaded). Absent in the add-on.
  const [manualUpdate, setManualUpdate] = useState<ManualUpdate | null>(null);
  useEffect(() => {
    window.api.app?.manualUpdate?.().then((u) => { if (u) setManualUpdate(u); }).catch(() => {});
    return window.api.on("update:manual", (u: ManualUpdate) => setManualUpdate(u));
  }, []);
  const openLicense = () => { setSettingsPane("license"); setShowSettings(true); };
  const [showAbout, setShowAbout] = useState(false);
  const [showImport, setShowImport] = useState(false);

  // First-run cue for the built-in sync server: if it's enabled but the setup
  // card hasn't been dismissed yet, open Settings to the Sync Server pane so the
  // user sees (and can change) the auto-generated username/password once.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const s = await window.api.server?.status();
        // Only when the server is actually in this build: the pane's "Got it"
        // (which sets configured) shows only then, so without `available`
        // Settings reopened at every launch with no way to dismiss it.
        if (!cancelled && s && s.feature && s.available && s.enabled && !s.configured) {
          setSettingsPane("server");
          setShowSettings(true);
        }
      } catch { /* no server IPC (add-on), skip */ }
    })();
    return () => { cancelled = true; };
  }, []);

  // The main process auto-creates/updates Daynizer's own account against the
  // built-in server; refresh lists/accounts/contacts when it signals it's ready
  // so the account and its default Calendar/Contacts appear without a restart.
  useEffect(() => {
    if (!window.api.server) return;
    return window.api.on("server:accountReady", () => {
      loadLists(); loadTasks(); loadAccounts(); loadAddressBooks(); loadContacts();
    });
  }, []);
  const [syncing, setSyncing] = useState(false);
  const [syncMsg, setSyncMsg] = useState<string | null>(null);
  const [forceAddingList, setForceAddingList] = useState(false);
  const [hideCompleted, setHideCompleted] = useState(
    () => startupTaskFilters?.hideCompleted ?? localStorage.getItem("hideCompleted") === "1"
  );
  const [dueFilter, setDueFilter] = useState<DueFilter>(startupTaskFilters?.dueFilter ?? "all");
  const [categoryFilter, setCategoryFilter] = useState(startup.taskView?.categoryFilter ?? "all");
  // Persisted like hideCompleted/sortMode beside it -- without this the toggle
  // silently reset to "hidden" on every relaunch.
  const [showScheduled, setShowScheduled] = useState(
    () => startupTaskFilters?.showScheduled ?? localStorage.getItem("showScheduled") === "1"
  );
  const [sortMode, setSortMode] = useState<SortMode>(
    () => startupTaskFilters?.sortMode ?? ((localStorage.getItem("sortMode") as SortMode) || "priority")
  );
  // The category select shows a short label when closed and expands to the
  // full description while focused/open (FitSelect does the same for Due/Sort).
  const [categoryFocused, setCategoryFocused] = useState(false);
  const [savedViews, setSavedViews] = useState<SavedView[]>(startup.views);
  const [savingView, setSavingView] = useState(false);
  const [viewName, setViewName] = useState("");
  // Settings -> default views ("" = built-in default; see computeStartup).
  const [defaultTasksView, setDefaultTasksView] = useState(() => readDefaultView(DEFAULT_TASKS_VIEW_KEY));
  const [defaultCalendarView, setDefaultCalendarView] = useState(() => readDefaultView(DEFAULT_CALENDAR_VIEW_KEY));
  useEffect(() => { writeDefaultView(DEFAULT_TASKS_VIEW_KEY, defaultTasksView); }, [defaultTasksView]);
  useEffect(() => { writeDefaultView(DEFAULT_CALENDAR_VIEW_KEY, defaultCalendarView); }, [defaultCalendarView]);

  useEffect(() => {
    localStorage.setItem("hideCompleted", hideCompleted ? "1" : "0");
  }, [hideCompleted]);
  useEffect(() => {
    localStorage.setItem("sortMode", sortMode);
  }, [sortMode]);
  useEffect(() => {
    localStorage.setItem("showScheduled", showScheduled ? "1" : "0");
  }, [showScheduled]);
  useEffect(() => { saveSavedViews(savedViews); }, [savedViews]);
  useEffect(() => {
    localStorage.setItem("calendarShow", calendarShow);
  }, [calendarShow]);

  /** Switch the Tasks tab's lists, resetting the due/category filters (they
   *  rarely make sense carried over to different lists). Saved views set
   *  scope directly instead, since they bring their own filters. */
  function changeScope(next: TaskScope) {
    setScope(next);
    setDueFilter("all");
    setCategoryFilter("all");
  }

  /** Sidebar click on the current tab: plain = only that list, Ctrl/Cmd =
   *  add/remove. The Tasks and Calendar tabs keep separate selections. */
  function selectSidebarList(id: string, additive: boolean) {
    if (mainView === "calendar") {
      setCalendarListFilter((prev) => nextSelection(prev, id, additive) as CalendarLists);
    } else {
      changeScope(nextSelection(scope, id, additive));
    }
  }

  /** Open a saved view on the current tab. Its lists and category always
   *  apply; its other filters only on the tab it was saved from. */
  function applySavedView(v: SavedView) {
    const known = new Set(lists.map((l) => l.id));
    if (mainView === "calendar") {
      setCalendarListFilter(pruneSelection(v.lists === "today" ? "all" : v.lists, known) as CalendarLists);
      setCalendarCategory(v.categoryFilter);
      if (v.origin === "calendar" && v.calendar) {
        const c = v.calendar;
        setCalendarShow(c.show);
        setCalendarTaskDisplay(c.taskDisplayMode);
        setCalendarEventDisplay(c.eventDisplayMode);
        if (c.calView) setCalView(c.calView);
        if (c.hidden) setHiddenFilters((h) => ({ ...h, calendar: c.hidden! }));
      }
    } else {
      // From the Contacts tab, a view opens on the Tasks tab.
      if (mainView === "contacts") setMainView("tasks");
      setScope(pruneSelection(v.lists, known));
      setCategoryFilter(v.categoryFilter);
      if (v.origin === "tasks" && v.tasks) {
        const t = v.tasks;
        setSearch(t.search);
        setDueFilter(t.dueFilter);
        setHideCompleted(t.hideCompleted);
        setShowScheduled(t.showScheduled);
        if (t.sortMode) setSortMode(t.sortMode);
        if (t.hidden) setHiddenFilters((h) => ({ ...h, tasks: t.hidden! }));
      }
    }
  }

  /** View > Filters: show or hide one toolbar filter on a tab. */
  function setFilterShown(tab: keyof HiddenFilters, key: string, shown: boolean) {
    setHiddenFilters((h) => {
      const rest = (h[tab] as string[]).filter((k) => k !== key);
      return { ...h, [tab]: shown ? rest : [...rest, key] } as HiddenFilters;
    });
  }

  /** View > Saved Views > Save Current View…: opens the name box on the tab
   *  you're on (Tasks from the Contacts tab). */
  function startSavingView() {
    if (mainView === "calendar") { setCalendarSaveSignal((n) => n + 1); return; }
    if (mainView === "contacts") setMainView("tasks");
    setSavingView(true);
  }

  function addSavedView(v: Omit<SavedView, "id">) {
    setSavedViews((prev) => [...prev, { ...v, name: v.name.trim() || "Untitled view", id: String(Date.now()) }]);
  }

  function saveCurrentView(name: string) {
    addSavedView({
      name,
      origin: "tasks",
      lists: scope,
      categoryFilter,
      tasks: { search, dueFilter, hideCompleted, showScheduled, sortMode, hidden: hiddenFilters.tasks }
    });
    setSavingView(false);
    setViewName("");
  }

  function saveCalendarView(name: string) {
    addSavedView({
      name,
      origin: "calendar",
      lists: calendarListFilter,
      categoryFilter: calendarCategory,
      calendar: {
        show: calendarShow, taskDisplayMode: calendarTaskDisplay, eventDisplayMode: calendarEventDisplay,
        calView, hidden: hiddenFilters.calendar
      }
    });
  }

  function deleteSavedView(id: string) {
    setSavedViews((prev) => prev.filter((v) => v.id !== id));
    if (defaultTasksView === id) setDefaultTasksView("");
    if (defaultCalendarView === id) setDefaultCalendarView("");
  }

  const searchInputRef = React.useRef<HTMLInputElement>(null);
  const syncInFlight = React.useRef(false);
  // Latest runSync without retriggering the timer effect on every render.
  const runSyncRef = React.useRef<(auto?: boolean) => void>(() => {});
  const [syncEveryMin, setSyncEveryMin] = useState(60);
  // Manual "first day of week" override (0=Sun..6=Sat), or null to follow the
  // OS/locale default -- see dates.ts's weekStartDay(). CalendarView is
  // keyed on this below so editing it in Settings remounts the calendar with
  // the new value instead of needing a full app restart.
  const [firstDayOverride, setFirstDayOverride] = useState<number | null>(null);

  useEffect(() => { runSyncRef.current = runSync; });

  // View > Theme. Saved per computer in the "theme" setting. On desktop main.ts
  // owns the native menu, saves the choice itself and tells us via
  // shortcut:set-theme; the add-on's menu bar calls chooseTheme directly.
  const [themePref, setThemePref] = useState<ThemePref>(getThemePref);
  useEffect(() => {
    window.api.settings?.all().then((s: Record<string, string>) => {
      const t = normalizeTheme(s.theme);
      applyTheme(t);
      setThemePref(t);
    }).catch(() => {});
  }, []);
  function chooseTheme(t: ThemePref) {
    applyTheme(t);
    setThemePref(t);
    window.api.settings?.set("theme", t);
  }

  // Read the auto-sync interval at startup and again whenever Settings closes
  // (the user may have just changed it).
  useEffect(() => {
    if (showSettings) return;
    window.api.settings?.all().then((s: Record<string, string>) => {
      const v = parseInt(s.syncIntervalMinutes ?? "60", 10);
      setSyncEveryMin(Number.isFinite(v) && v >= 0 ? v : 60);
      setDefaultTaskList(s.defaultTaskListId ?? "");
      setDefaultEventList(s.defaultEventListId ?? "");
      const fd = s.firstDayOfWeek;
      setFirstDayOverride(fd !== undefined && fd !== "" ? parseInt(fd, 10) : null);
    }).catch(() => {});
  }, [showSettings]);

  // Background auto-sync. 0 = manual only.
  useEffect(() => {
    if (!syncEveryMin) return;
    const id = setInterval(() => runSyncRef.current(true), syncEveryMin * 60_000);
    return () => clearInterval(id);
  }, [syncEveryMin]);

  // Sync once shortly after launch, mirroring Tasks.org's "sync when the app
  // is opened" behavior. Small delay so it doesn't race the initial list/task
  // load or the window still painting in.
  useEffect(() => {
    const t = setTimeout(() => runSyncRef.current(true), 1500);
    return () => clearTimeout(t);
  }, []);

  // Debounced "sync after edits", mirrors Tasks.org's dirty-row watcher:
  // creating/editing/completing/deleting a task schedules a quiet auto-sync
  // ~1 minute after the *last* change, so rapid edits collapse into one sync
  // instead of one per keystroke/save.
  const dirtySyncTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleDirtySync = useCallback(() => {
    if (dirtySyncTimer.current) clearTimeout(dirtySyncTimer.current);
    dirtySyncTimer.current = setTimeout(() => {
      dirtySyncTimer.current = null;
      runSyncRef.current(true);
    }, 60_000);
  }, []);
  useEffect(() => () => { if (dirtySyncTimer.current) clearTimeout(dirtySyncTimer.current); }, []);

  const loadLists = useCallback(async () => setLists(await window.api.lists.all()), []);
  const loadTasks = useCallback(async () => setTasks(await window.api.tasks.all()), []);
  const loadAccounts = useCallback(async () => setAccounts(await window.api.accounts.all()), []);
  // Absent in the Thunderbird add-on shim -- always optional-chain.
  const loadEvents = useCallback(async () => setEvents((await window.api.events?.all()) ?? []), []);
  const loadContacts = useCallback(async () => setContacts((await window.api.contacts?.all()) ?? []), []);
  const loadAddressBooks = useCallback(async () => setAddressBooks((await window.api.addressbooks?.all()) ?? []), []);
  const loadLabelColors = useCallback(async () => {
    const s = (await window.api.settings?.all()) ?? {};
    try { setLabelColors(JSON.parse(s.contactLabelColors || "{}")); } catch { setLabelColors({}); }
  }, []);

  useEffect(() => { loadLists(); loadTasks(); loadAccounts(); loadEvents(); loadContacts(); loadAddressBooks(); loadLabelColors(); }, [loadLists, loadTasks, loadAccounts, loadEvents, loadContacts, loadAddressBooks, loadLabelColors]);

  // ---------- Contacts clean-up pages (Contacts Cleanup's, src/cleanup/) ----------
  // The controller lives for the whole window and draws its page into the two
  // elements below. Its hooks read the latest closures through this ref.
  const [, setCleanupTick] = useState(0);
  const cleanupHooks = React.useRef<{
    onChanged: () => void;
    onApplied: (entry: any) => void;
    omemoPromo: () => boolean;
    onSetView: (view: string) => void;
    hideChatList: () => boolean;
    scopeBooks: () => string[];
  }>({ onChanged: () => {}, onApplied: () => {}, omemoPromo: () => false, onSetView: () => {}, hideChatList: () => false, scopeBooks: () => [] });
  const cleanup = useMemo(() => {
    let tickQueued = false;
    return createCleanup({
      addon: IS_ADDON,
      omemoPromo: () => cleanupHooks.current.omemoPromo(),
      onChanged: () => cleanupHooks.current.onChanged(),
      onApplied: (entry: any) => cleanupHooks.current.onApplied(entry),
      onSetView: (view: string) => cleanupHooks.current.onSetView(view),
      hideChatList: () => cleanupHooks.current.hideChatList(),
      scopeBooks: () => cleanupHooks.current.scopeBooks(),
      // Back up first… on Merge multiple: the desktop's save dialog, the add-on's download.
      saveZip: async (files: { name: string; text: string }[], fileName: string) =>
        !!(await window.api.backup.saveZip(fileName, makeZip(files)))?.ok,
      // Counts and busy state for the sidebar: one redraw per frame at most.
      onUpdate: () => {
        if (tickQueued) return;
        tickQueued = true;
        requestAnimationFrame(() => { tickQueued = false; setCleanupTick((t) => t + 1); });
      }
    });
  }, []);
  cleanupHooks.current = {
    onChanged: () => { loadContacts(); scheduleDirtySync(); },
    // Edit > Undo (Ctrl+Z) undoes the last clean-up change too.
    onApplied: (entry) => { lastActionRef.current = async () => { await cleanup.undo(entry); }; },
    // OMEMO for Thunderbird is offered only in the add-on's trial and free tier (never with Pro, never on desktop).
    omemoPromo: () => entitlement?.tier === "trial" || entitlement?.tier === "free",
    onSetView: (view) => { setMainView("contacts"); setContactsMode(isCleanupView(view) ? view : "list"); },
    hideChatList: () => sidebarHidden.includes("chat") || sidebarHidden.includes("chat.list"),
    // The clean-up tools work on the address books selected in the sidebar (all when none is).
    scopeBooks: () => filterBooks(contactFilter)
  };
  const scopeKey = filterBooks(contactFilter).join("|");
  useEffect(() => { cleanup.scopeChanged(); }, [scopeKey]);

  /** View > Contacts Sidebar…: shows or hides a part of the left pane (an open page that's hidden closes). */
  function setSidebarPartShown(part: SidebarPart, shown: boolean) {
    const next = shown ? sidebarHidden.filter((p) => p !== part) : [...new Set([...sidebarHidden, part])];
    setSidebarHidden(next);
    storeSidebarHidden(next);
    const pageOf: Partial<Record<SidebarPart, CleanupView[]>> = {
      "cleanup.duplicates": ["duplicates"], "cleanup.copies": ["copies"], "cleanup.phones": ["phones"],
      "cleanup.names": ["names"], "cleanup.labels": ["labels"], chat: ["chat"], "chat.chat": ["chat"], more: ["history"]
    };
    if (!shown && contactsMode !== "list" && pageOf[part]?.includes(contactsMode)) setContactsMode("list");
    // The Chat page draws its Chat list tab from this too.
    requestAnimationFrame(() => cleanup.ctx.render());
  }
  // Add-on: Thunderbird's own address books (Settings > Contacts), editable since the
  // add-on's Manifest V2 move (0.9.0); read again whenever Thunderbird changes a contact or book.
  const [tbAllBooks, setTbAllBooks] = useState<ThunderbirdBook[]>([]);
  // Copies add-ons can't change (one contact ID in two of Thunderbird's books): card id -> the other book.
  const [tbLocked, setTbLocked] = useState<Map<string, string>>(new Map());
  const loadThunderbirdBooks = useCallback(async () => {
    let books: ThunderbirdBook[] = [];
    try { books = await sameAsDaynizer(await readThunderbirdBooks()); } catch { books = []; }
    setTbAllBooks(books);
    setTbLocked(await thunderbirdShadowed(books).catch(() => new Map<string, string>()));
  }, []);
  // A Thunderbird book that's the same server book as one of Daynizer's (Synology Contacts and
  // My Contacts, say) stays hidden, so its contacts don't show twice, unless shown from the sidebar.
  const [tbSameShownTick, setTbSameShownTick] = useState(0);
  const tbBooks = useMemo(() => {
    void tbSameShownTick; // the setting is read again after Show or Hide
    return shownThunderbirdBooks(tbAllBooks);
  }, [tbAllBooks, tbSameShownTick]);
  const showSameThunderbirdBook = useCallback((id: string, on: boolean) => {
    setThunderbirdSameShown(id, on);
    setTbSameShownTick((n) => n + 1);
  }, []);
  const sameThunderbirdBooks = useMemo(() => tbAllBooks.filter((b) => b.sameAs).map((b) => ({
    id: b.id, name: b.name, sameAs: b.sameAs!, shown: tbBooks.some((s) => s.id === b.id)
  })), [tbAllBooks, tbBooks]);
  // Right-click > Delete on one of Thunderbird's books: the clean-up pages' dialog (asks, can't be undone).
  const deleteThunderbirdBookAsked = useCallback(async (id: string) => {
    const b = tbAllBooks.find((x) => x.id === id);
    if (!b) return;
    if (await cleanup.ctx.deleteBook({ id: b.id, name: `${b.name} (Thunderbird)`, contacts: b.cards, lists: b.lists })) {
      setContactFilter((f) => dropFromFilter(f, "book", id));
      loadThunderbirdBooks();
    }
  }, [tbAllBooks, cleanup, loadThunderbirdBooks]);
  // The sidebar's note about such a book can be closed once read (Settings > Contacts still has Show).
  const [dismissedSameNotes, setDismissedSameNotes] = useState<string[]>(() => {
    try { return JSON.parse(localStorage.getItem("dismissedThunderbirdSameNotes") || "[]"); } catch { return []; }
  });
  const dismissSameNote = useCallback((id: string) => {
    setDismissedSameNotes((was) => {
      const next = [...was.filter((x) => x !== id), id];
      try { localStorage.setItem("dismissedThunderbirdSameNotes", JSON.stringify(next)); } catch { /* not remembered */ }
      return next;
    });
  }, []);
  useEffect(() => {
    if (!IS_ADDON) return;
    loadThunderbirdBooks();
    return onThunderbirdChange(loadThunderbirdBooks);
  }, [loadThunderbirdBooks]);
  // Thunderbird doesn't keep a color for its books; Daynizer remembers one on this computer.
  const [tbColors, setTbColors] = useState<Record<string, string>>(loadThunderbirdBookColors);
  const setThunderbirdBookColor = useCallback((id: string, color: string) => {
    setTbColors((was) => {
      const next = { ...was, [id]: color };
      storeThunderbirdBookColors(next);
      return next;
    });
  }, []);
  const renameThunderbirdBookAsked = useCallback(async (id: string, name: string) => {
    try {
      await renameThunderbirdBook(id, name);
    } catch (err: any) {
      setSyncMsg(`Thunderbird didn't rename the address book: ${err?.message || err}`);
      setTimeout(() => setSyncMsg(null), 8000);
    }
    await loadThunderbirdBooks();
  }, [loadThunderbirdBooks]);
  const tbAddressBooks = useMemo(
    () => thunderbirdAddressBooks(tbBooks).map((b) => (tbColors[b.id] ? { ...b, color: tbColors[b.id] } : b)),
    [tbBooks, tbColors]
  );
  const tbBookNames = useMemo(() => Object.fromEntries(tbBooks.map((b) => [b.id, b.name])), [tbBooks]);
  const daynizerBookNames = useMemo(() => Object.fromEntries(addressBooks.map((b) => [b.id, b.name])), [addressBooks]);
  // Daynizer's contacts and Thunderbird's, for the list, the sidebar counts and labels, and birthdays.
  const shownContacts = useMemo(() => (tbBooks.length ? [...contacts, ...thunderbirdContacts(tbBooks)] : contacts), [contacts, tbBooks]);
  // The Contacts tab's list, counts and labels leave out the books hidden one at a time (birthdays don't).
  const hiddenBookSet = useMemo(() => new Set(hiddenItems.books), [hiddenItems]);
  const listedContacts = useMemo(
    () => (hiddenBookSet.size ? shownContacts.filter((c) => !hiddenBookSet.has(c.address_book_id)) : shownContacts),
    [shownContacts, hiddenBookSet]
  );
  const setItemHidden = useCallback((kind: "books" | "labels", id: string, hidden: boolean) => {
    setHiddenItems((was) => {
      const next = withHidden(was, kind, id, hidden);
      storeHiddenItems(next);
      return next;
    });
    if (hidden) setContactFilter((f) => dropFromFilter(f, kind === "books" ? "book" : "label", id));
  }, []);
  useEffect(() => { cleanup.contactsChanged(); }, [contacts, addressBooks, tbBooks, hiddenItems, cleanup]);

  // Add-on: Thunderbird's mailing lists, under their address book in the sidebar (Contacts Cleanup 0.1.26),
  // and who's on each (contact ids "tb:<book>»<UID>"; a list holds contacts of its own book).
  const tbLists = useMemo(
    () => tbBooks.filter((b) => !hiddenBookSet.has(b.id)).flatMap((b) => b.lists.map((l) => ({ id: l.id, parentId: l.parentId, name: l.name, count: l.members.length }))),
    [tbBooks, hiddenBookSet]
  );
  const tbListMembers = useMemo(
    () => new Map(tbBooks.flatMap((b) => b.lists.map((l) => [l.id, new Set(l.members.map((m) => `${l.parentId}»${m}`))] as [string, Set<string>]))),
    [tbBooks]
  );
  /** The editor's Mailing lists for a Thunderbird contact: its book's lists, and whether it's on each. */
  const mailingListsOf = (id: string | null) => {
    const at = id ? splitThunderbirdId(id) : null;
    const book = at ? tbAllBooks.find((b) => b.id === thunderbirdBookOf(id)) : null;
    return at && book ? book.lists.map((l) => ({ id: l.id, name: l.name, member: l.members.includes(at.uid) })) : undefined;
  };
  /** The editor's ticks, after its Save: puts the contact on lists or takes it off (Thunderbird skips one without an email address). */
  async function setContactLists(id: string, changes: { listId: string; add: boolean }[]) {
    for (const c of changes) {
      try {
        await (c.add ? addToThunderbirdList(c.listId, id) : removeFromThunderbirdList(c.listId, id));
      } catch (err) {
        contactError(err);
      }
    }
    await loadThunderbirdBooks();
  }
  /** Puts contacts on a Thunderbird mailing list or takes them off, as one change Undo reverses (the list's page, a contact's right-click). */
  async function applyListChanges(listId: string, listName: string, changes: { id: string; add: boolean; name: string }[]): Promise<boolean> {
    if (!changes.length) return false;
    const adding = changes.filter((c) => c.add).length;
    const removing = changes.length - adding;
    const one = changes.length === 1 ? changes[0] : null;
    const title = one
      ? (one.add ? `Put ${one.name} on the mailing list ${listName}` : `Took ${one.name} off the mailing list ${listName}`)
      : `Mailing list ${listName}: ${[adding ? `put ${adding} on` : "", removing ? `took ${removing} off` : ""].filter(Boolean).join(", ")}`;
    const entry = await cleanup.ctx.apply(title, changes.map((c) => ({ type: "listMember", listId, id: c.id, add: c.add, label: c.name })));
    await loadThunderbirdBooks();
    return Boolean(entry);
  }
  /** A contact's right-click: gives it a label or takes one off. */
  async function setContactLabel(c: Contact, label: string, on: boolean) {
    const own = contactCategories(c);
    const next = on ? [...own, label] : own.filter((l) => l.toLowerCase() !== label.toLowerCase());
    await updateContact(c.id, { categories: next.join(", ") });
    cleanup.ctx.toast(on ? `Gave ${c.fn || "the contact"} the label ${label}.` : `Took the label ${label} off ${c.fn || "the contact"}.`);
  }
  /** The right-click menu on a contact (Contacts Cleanup 0.1.27): Labels and, for Thunderbird's contacts, Mailing lists. */
  function contactMenuItems(c: Contact): MenuItem[] {
    const name = c.fn || "this contact";
    if (tbLocked.has(c.id)) {
      return [{ label: `Can't change this copy (also in ${tbLocked.get(c.id)}): sort it out under In several books`, disabled: true, onClick: () => {} }];
    }
    const own = new Set(contactCategories(c).map((l) => l.toLowerCase()));
    // A label from a server label group (Synology) isn't on the card itself; it's changed on the server.
    const fromGroup = new Set(contactGroupLabels(c).map((l) => l.toLowerCase()));
    const labels = [...new Set([...listedContacts.flatMap((x) => contactLabels(x)), ...contactLabels(c)])].sort((a, b) => a.localeCompare(b));
    const items: MenuItem[] = [{
      label: "Labels",
      submenu: [
        ...labels.map((l) => {
          const has = own.has(l.toLowerCase());
          const group = !has && fromGroup.has(l.toLowerCase());
          return {
            label: l,
            checked: has || group,
            disabled: group,
            title: group ? "From a label group on your server; change it there." : undefined,
            onClick: () => setContactLabel(c, l, !has),
          };
        }),
        ...(labels.length ? [{ separator: true as const }] : []),
        { label: "New label…", onClick: async () => {
          const text = await cleanup.ctx.askName({ title: `New label for ${name}`, value: "", ok: "Add" });
          if (text) await setContactLabel(c, text, true);
        } },
      ],
    }];
    const lists = IS_ADDON ? mailingListsOf(c.id) : undefined;
    if (lists) {
      let email = false;
      try { email = (JSON.parse(c.emails || "[]") as { value?: string }[]).some((e) => String(e?.value ?? "").trim()); } catch { /* none */ }
      items.push({
        label: "Mailing lists",
        submenu: lists.length
          ? [
            ...lists.map((l) => ({
              label: l.name,
              checked: l.member,
              // Taking someone off always works; putting them on needs an email address.
              disabled: !l.member && !email,
              title: !l.member && !email ? "Thunderbird only puts contacts with an email address on a mailing list." : undefined,
              onClick: () => { applyListChanges(l.id, l.name, [{ id: c.id, add: !l.member, name }]); },
            })),
            ...(email ? [] : [{ separator: true as const }, { label: "Add an email address first to put them on a list", disabled: true, onClick: () => {} }]),
          ]
          : [{ label: `${tbBookNames[c.address_book_id] ?? "This address book"} has no mailing lists`, disabled: true, onClick: () => {} }],
      });
    }
    return items;
  }
  /** A new message in Thunderbird to everyone with the label who has an email address (one per address). */
  function writeToLabel(label: string, field: "to" | "bcc") {
    const key = label.toLowerCase();
    const withLabel = listedContacts.filter((c) => !c.deleted && contactLabels(c).some((l) => l.toLowerCase() === key));
    const seen = new Set<string>();
    const recipients: string[] = [];
    for (const c of withLabel) {
      let address = "";
      try { address = String(JSON.parse(c.emails || "[]")[0]?.value ?? "").trim(); } catch { /* no email */ }
      if (!address || seen.has(address.toLowerCase())) continue;
      seen.add(address.toLowerCase());
      const name = (c.fn || "").trim();
      recipients.push(!name ? address : /[",.;:<>@()[\]\\]/.test(name) ? `"${name.replace(/(["\\])/g, "\\$1")}" <${address}>` : `${name} <${address}>`);
    }
    cleanup.writeTo({ [field]: recipients });
    const missing = withLabel.length - recipients.length;
    if (missing > 0) cleanup.ctx.toast(`${missing} contact${missing > 1 ? "s" : ""} with the label ${label} ${missing > 1 ? "have" : "has"} no email address, or the same one as another, and ${missing > 1 ? "aren't" : "isn't"} in the message.`);
  }

  // Live ref for the menu's New Task (Ctrl+N): the listener below is registered
  // once, so calling createTaskInScope directly would use the first render's
  // lists/selection/default (empty) and ignore the selected list.
  const createTaskRef = React.useRef(createTaskInScope);
  createTaskRef.current = createTaskInScope;
  // Same for View > Saved Views (they depend on the current tab and lists).
  const savedViewMenuRef = React.useRef({ apply: (_id: string) => {}, save: () => {} });
  savedViewMenuRef.current = {
    apply: (id: string) => { const v = savedViews.find((x) => x.id === id); if (v) applySavedView(v); },
    save: startSavingView
  };

  // The desktop's native View > Saved Views submenu lists the views by name,
  // so main rebuilds the menu whenever they change (absent in the add-on).
  useEffect(() => {
    window.api.menu?.setSavedViews(savedViews.map((v) => ({ id: v.id, name: v.name })));
  }, [savedViews]);

  useEffect(() => {
    const offs = [
      window.api.on("shortcut:new-task", () => createTaskRef.current()),
      window.api.on("shortcut:open-filters", () => setShowFilters(true)),
      window.api.on("shortcut:contacts-sidebar", () => setShowSidebarParts(true)),
      window.api.on("shortcut:more-apps", () => setShowMoreApps(true)),
      window.api.on("shortcut:apply-view", (id: string) => savedViewMenuRef.current.apply(id)),
      window.api.on("shortcut:save-view", () => savedViewMenuRef.current.save()),
      window.api.on("shortcut:new-list", () => setForceAddingList(true)),
      window.api.on("shortcut:backup", () => backupEverything()),
      window.api.on("shortcut:restore", () => setShowRestore(true)),
      window.api.on("shortcut:focus-search", () => searchInputRef.current?.focus()),
      window.api.on("shortcut:sync-now", () => runSync()),
      window.api.on("shortcut:undo", () => undoRef.current()),
      window.api.on("shortcut:open-settings", () => setShowSettings(true)),
      window.api.on("shortcut:open-about", () => setShowAbout(true)),
      window.api.on("shortcut:set-theme", (t: string) => { const v = normalizeTheme(t); applyTheme(v); setThemePref(v); }),
      window.api.on("notify:select-task", (id: string) => {
        setScope("all"); setDueFilter("all"); setCategoryFilter("all"); setMainView("tasks"); selectTask(id);
      }),
      window.api.on("notify:select-event", (id: string) => { setMainView("calendar"); selectEvent(id); })
    ];
    return () => offs.forEach((off) => off());
  }, []);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      // Only fields you type in keep the key (native undo while editing); a
      // checkbox, dropdown or button with focus doesn't block Ctrl+Z.
      const el = document.activeElement as HTMLElement | null;
      const tag = (el?.tagName || "").toLowerCase();
      const textInput = tag === "input" && !/^(checkbox|radio|button|submit|reset|range|color|file|image)$/i.test((el as HTMLInputElement).type);
      const typing = textInput || tag === "textarea" || Boolean(el?.isContentEditable);
      if ((e.ctrlKey || e.metaKey) && (e.key === "z" || e.key === "Z") && !e.shiftKey) {
        if (typing) return;
        e.preventDefault();
        undoLast().catch((err) => console.error("[undo] failed", err));
        return;
      }
      // Delete and N stay off in any form control, as before.
      if (typing || tag === "input" || tag === "select") return;
      if (e.key === "Delete" || e.key === "Backspace") {
        if (selectedTaskId) { e.preventDefault(); deleteTask(selectedTaskId); }
      }
      if (e.key === "n" && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        createTaskInScope();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  // Lists hidden on this computer (right-click > Hide) and their tasks and events
  // are left out of the sidebar, the task views, the calendar and the Today pane.
  const hiddenListSet = useMemo(() => new Set(hiddenListIds), [hiddenListIds]);
  const shownLists = useMemo(() => (hiddenListSet.size ? lists.filter((l) => !hiddenListSet.has(l.id)) : lists), [lists, hiddenListSet]);
  const hiddenLists = useMemo(() => lists.filter((l) => hiddenListSet.has(l.id)), [lists, hiddenListSet]);
  const shownTasks = useMemo(() => (hiddenListSet.size ? tasks.filter((t) => !hiddenListSet.has(t.list_id)) : tasks), [tasks, hiddenListSet]);
  const shownEvents = useMemo(() => (hiddenListSet.size ? events.filter((e) => !hiddenListSet.has(e.list_id)) : events), [events, hiddenListSet]);
  function setListHidden(id: string, hidden: boolean) {
    setHiddenListIds((was) => {
      const next = hidden ? [...new Set([...was, id])] : was.filter((x) => x !== id);
      storeHiddenLists(next);
      return next;
    });
    if (hidden) {
      const remaining = new Set(lists.filter((l) => l.id !== id && !hiddenListSet.has(l.id)).map((l) => l.id));
      setScope((prev) => pruneSelection(prev, remaining));
      setCalendarListFilter((prev) => pruneSelection(prev, remaining) as CalendarLists);
    }
  }

  const visibleTasks = useMemo(() => {
    // A subtask whose parent is gone (removed by a sync, or never pulled) was
    // drawn nowhere: the table nests subtasks under a shown parent only. It
    // shows at the top level instead (Fable review 2026-12-16).
    const known = new Set(shownTasks.map((t) => t.id));
    const tasks = shownTasks.map((t) => (t.parent_id && !known.has(t.parent_id) ? { ...t, parent_id: null } : t));
    let base = tasks;
    if (scope === "today") {
      const now = new Date();
      base = tasks.filter((t) => {
        // readStoredDate: new Date("YYYY-MM-DD") is UTC midnight, which west of
        // UTC is the evening before, so tomorrow's all-day tasks showed here.
        const due = readStoredDate(t.due_date);
        if (!due) return false;
        return !t.completed && (due.toDateString() === now.toDateString() || due < now);
      });
      // include parents of matching subtasks for context, and their other subtasks
      const ids = new Set(base.map((t) => t.id));
      const parentIds = new Set(base.map((t) => t.parent_id).filter(Boolean) as string[]);
      base = tasks.filter((t) => ids.has(t.id) || parentIds.has(t.id) || (t.parent_id && ids.has(t.parent_id)));
    } else if (Array.isArray(scope)) {
      base = tasks.filter((t) => scope.includes(t.list_id));
    }
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      const matchIds = new Set(
        tasks.filter((t) => t.title.toLowerCase().includes(q) || t.notes.toLowerCase().includes(q) || t.tags.toLowerCase().includes(q)).map((t) => t.id)
      );
      // The table only renders subtasks nested under a visible parent, so a
      // matching subtask must pull its parent in (shown for context), and a
      // matching parent keeps its subtasks.
      const matchedParentIds = new Set(
        tasks.filter((t) => matchIds.has(t.id) && t.parent_id).map((t) => t.parent_id as string)
      );
      base = base.filter(
        (t) => matchIds.has(t.id) || matchedParentIds.has(t.id) || (t.parent_id && matchIds.has(t.parent_id))
      );
    }
    if (hideCompleted) {
      base = base.filter((t) => !t.completed);
    }
    if (!showScheduled) {
      // "Hide until": tasks whose start date hasn't arrived stay out of sight
      // (Tasks.org behavior). Toggle "Show scheduled" to reveal them.
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, "0");
      const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
      base = base.filter((t) => {
        if (!t.start_date || t.completed) return true;
        const started = t.start_date.length <= 10 ? t.start_date <= today : new Date(t.start_date) <= now;
        if (started) return true;
        // Not started yet -- but due wins over hide-until. A task that is due
        // today or overdue must never be invisible just because someone set a
        // later start date; that silently buries work that is already late.
        if (!t.due_date) return false;
        return t.due_date.length <= 10 ? t.due_date <= today : new Date(t.due_date) <= now;
      });
    }
    if (categoryFilter !== "all" && scope !== "today") {
      base = base.filter((t) => {
        const cats = (t.tags || "").split(",").map((c) => c.trim()).filter(Boolean);
        return cats.includes(categoryFilter);
      });
    }
    if (dueFilter !== "all" && scope !== "today") {
      const now = new Date();
      const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const endOfDay = new Date(startOfToday); endOfDay.setDate(endOfDay.getDate() + 1);
      const endOfWeek = new Date(startOfToday); endOfWeek.setDate(endOfWeek.getDate() + (7 - startOfToday.getDay()));
      const endOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
      base = base.filter((t) => {
        const due = readStoredDate(t.due_date);
        if (!due) return false;
        if (dueFilter === "today") return due < endOfDay;
        if (dueFilter === "week") return due < endOfWeek;
        if (dueFilter === "month") return due < endOfMonth;
        return true;
      });
    }
    const prioRank: Record<number, number> = { 1: 0, 5: 1, 9: 2, 0: 3 };
    const byPriority = (a: Task, b: Task) => (prioRank[a.priority] ?? 3) - (prioRank[b.priority] ?? 3);
    const byDue = (a: Task, b: Task) => {
      if (a.due_date === b.due_date) return 0;
      if (!a.due_date) return 1;
      if (!b.due_date) return -1;
      return a.due_date < b.due_date ? -1 : 1;
    };
    base = [...base].sort((a, b) => {
      if (sortMode === "manual") return a.sort_order - b.sort_order;
      // Completed tasks sink to the bottom in every non-manual mode.
      if (!!a.completed !== !!b.completed) return a.completed ? 1 : -1;
      if (sortMode === "priority") {
        return byPriority(a, b) || byDue(a, b) || a.title.localeCompare(b.title);
      }
      if (sortMode === "due") {
        return byDue(a, b) || byPriority(a, b) || a.title.localeCompare(b.title);
      }
      return a.title.localeCompare(b.title);
    });
    return base;
  }, [shownTasks, scope, search, hideCompleted, dueFilter, categoryFilter, showScheduled, sortMode]);

  const allCategories = useMemo(() => {
    const seen = new Set<string>();
    for (const t of tasks) {
      (t.tags || "").split(",").map((c) => c.trim()).filter(Boolean).forEach((c) => seen.add(c));
    }
    for (const e of events) {
      (e.tags || "").split(",").map((c) => c.trim()).filter(Boolean).forEach((c) => seen.add(c));
    }
    return [...seen].sort();
  }, [tasks, events]);

  const categoriesInScope = useMemo(() => {
    if (scope === "today") return [];
    if (scope === "all") return allCategories;
    const scopeTasks = tasks.filter((t) => scope.includes(t.list_id));
    const seen = new Set<string>();
    for (const t of scopeTasks) {
      (t.tags || "").split(",").map((c) => c.trim()).filter(Boolean).forEach((c) => seen.add(c));
    }
    return [...seen].sort();
  }, [tasks, scope, allCategories]);

  const selectedTask = tasks.find((t) => t.id === selectedTaskId) || null;
  const subtasksOfSelected = selectedTask ? tasks.filter((t) => t.parent_id === selectedTask.id) : [];

  /** Fallback when no explicit default/context applies: prefer a synced list
   *  (one linked to a CalDAV calendar) over a local-only one, so new items don't
   *  silently land somewhere that never syncs. Last resort is the first list. */
  function firstSyncedListId(): string {
    return lists.find((l) => l.caldav_calendar_url)?.id ?? lists[0]?.id;
  }

  /** Where a new item goes: a selected list wins (creating there is
   *  intentional; with several selected, the first one chosen that still
   *  exists). With "all"/"today" selected, the configured default if it still
   *  exists, else synced-first. */
  function listForNewItem(selection: TaskScope, configuredDefault: string): string {
    if (Array.isArray(selection)) {
      const picked = selection.find((id) => lists.some((l) => l.id === id));
      if (picked) return picked;
    }
    if (configuredDefault && lists.some((l) => l.id === configuredDefault)) return configuredDefault;
    return firstSyncedListId();
  }

  /** New task from the toolbar, "n", Ctrl+N or the menu: follows the selection
   *  of the tab you're on (the Calendar tab keeps its own). */
  function defaultListId(): string {
    return listForNewItem(mainView === "calendar" ? calendarListFilter : scope, defaultTaskList);
  }

  function defaultEventListId(): string {
    return listForNewItem(calendarListFilter, defaultEventList);
  }

  async function createEventOnDate(dateStr: string) {
    const list_id = defaultEventListId();
    if (!list_id) return;
    // A full ISO datetime (from a week/day-view time-slot click) carries a
    // real start time -- default a 1-hour span, editable after in the panel.
    // A plain "YYYY-MM-DD" (month-view day click) stays an all-day event,
    // same as before.
    const hasTime = dateStr.length > 10;
    const e = await window.api.events?.create({
      list_id,
      title: "New event",
      start_date: dateStr,
      all_day: hasTime ? 0 : 1,
      end_date: hasTime ? new Date(new Date(dateStr).getTime() + 60 * 60 * 1000).toISOString() : null
    });
    if (!e) return;
    await loadEvents();
    selectEvent(e.id);
    setFocusTitleId(e.id);
    scheduleDirtySync();
    // Undo a just-created event by removing it outright (it isn't on the server yet).
    lastActionRef.current = async () => { await window.api.events?.delete(e.id, true); };
  }

  async function updateEvent(id: string, patch: Partial<CalendarEvent>) {
    const prev = events.find((e) => e.id === id);
    const before = prev
      ? (Object.fromEntries(Object.keys(patch).map((k) => [k, (prev as any)[k]])) as Partial<CalendarEvent>)
      : null;
    await window.api.events?.update(id, patch);
    await loadEvents();
    scheduleDirtySync();
    if (before) lastActionRef.current = async () => { await window.api.events?.update(id, before); };
  }

  async function deleteEvent(id: string) {
    await window.api.events?.delete(id);
    if (selectedEventId === id) selectEvent(null);
    await loadEvents();
    scheduleDirtySync();
    // Soft delete (deleted=1); undo just clears the flag, same as tasks.
    lastActionRef.current = async () => { await window.api.events?.update(id, { deleted: 0 } as Partial<CalendarEvent>); };
  }

  async function createContact() {
    // Fallback chain: never silently pick a local book when a synced one exists.
    // addressBooks[0] alone resolved to the unsynced "Contacts" book and stranded
    // contacts where nothing could ever push them. Matches the import modal's logic.
    // (An explicit book filter still wins, creating into a local book you picked
    // yourself is intent, not an accident. Never one of Thunderbird's books: new contacts go
    // into Daynizer's, and the add-on's background refuses contacts:create there.)
    const picked = filterFirstBook(contactFilter);
    const book =
      picked && !isThunderbirdId(picked)
        ? picked
        : (addressBooks.find((b) => b.carddav_addressbook_url)?.id ?? addressBooks[0]?.id);
    if (!book) return;
    const c = await window.api.contacts?.create({ address_book_id: book, fn: "New contact", first_name: "New", last_name: "contact" });
    if (!c) return;
    await loadContacts();
    selectContact(c.id);
    scheduleDirtySync();
  }

  async function createAddressBook(name: string, color?: string) {
    await window.api.addressbooks?.create(name, color);
    await loadAddressBooks();
  }

  async function setBookColor(id: string, color: string) {
    await window.api.addressbooks?.update(id, { color } as Partial<AddressBook>);
    await loadAddressBooks();
  }

  async function renameAddressBook(id: string, name: string) {
    // The main process pushes the new name to the server (PROPPATCH) when the
    // book is linked, mirroring list rename; here we just persist + reload.
    await window.api.addressbooks?.update(id, { name } as Partial<AddressBook>);
    await loadAddressBooks();
  }

  async function createServerBook(name: string, accountId: string, color?: string) {
    // Fall back to a local book if this build's bridge has no server-create
    // (e.g. the Thunderbird add-on shim), so the choice never silently no-ops.
    if (!window.api.addressbooks?.createServer) { await createAddressBook(name, color); return; }
    try {
      const newBook: any = await window.api.addressbooks.createServer(accountId, name);
      // Stamp the chosen color locally (the server book carries none of its own).
      if (color && newBook?.id) await window.api.addressbooks.update(newBook.id, { color } as Partial<AddressBook>);
      await loadAddressBooks();
      setSyncMsg(`Created "${name}" on server, syncing…`);
      await syncAccountNow(accountId);
      await loadContacts();
      setSyncMsg(`Created "${name}" on server.`);
      setTimeout(() => setSyncMsg(null), 4000);
    } catch (err: any) {
      setSyncMsg(`Server address book creation failed: ${err?.message || err}`);
      setTimeout(() => setSyncMsg(null), 6000);
    }
  }

  async function disconnectBook(b: AddressBook) {
    if (!window.confirm(`Disconnect "${b.name}" from CardDAV?\n\nIt stops syncing but its contacts stay on this computer. Nothing is deleted on the server.`)) return;
    await window.api.addressbooks?.unlink(b.id);
    await loadAddressBooks();
    await loadContacts();
  }

  // "Delete": remove the address book and its contacts from Daynizer, AND from
  // the server when the book is linked (collection DELETE on its URL). If the
  // server refuses (DAViCal / Synology return 405 on collection DELETE), delete
  // locally anyway and warn that the server address book is still there.
  async function deleteBook(b: AddressBook) {
    const n = contacts.filter((c) => c.address_book_id === b.id && !c.deleted).length;
    const linked = !!(b.carddav_account_id && b.carddav_addressbook_url);
    // Contacts moved out of it whose new book hasn't stored them yet: their
    // only server card is in this book (independent review 2026-12-24, S4).
    const waiting = linked ? await (window.api.addressbooks?.waitingMoves?.(b.id) ?? Promise.resolve(0)).catch(() => 0) : 0;
    const waitNote = waiting > 0
      ? ` ${waiting} contact${waiting === 1 ? "" : "s"} moved out of it ${waiting === 1 ? "hasn't" : "haven't"} reached ${waiting === 1 ? "its" : "their"} new address book on the server yet: ${waiting === 1 ? "its only server card is" : "their only server cards are"} in this one and would be deleted with it. Sync first and check the sync errors.`
      : "";
    const confirmMsg = linked
      ? `Delete "${b.name}" and its ${n} contact(s)? This also removes it from the server.${waitNote}`
      : `Delete "${b.name}" and its ${n} contact(s)? This is a local-only address book.`;
    if (!window.confirm(confirmMsg)) return;
    if (linked) {
      try {
        await window.api.addressbooks?.deleteServer?.(b.carddav_account_id!, b.carddav_addressbook_url!);
      } catch (err: any) {
        setSyncMsg(`Address book deleted here, but couldn't be removed on the server: ${err?.message || err}`);
        setTimeout(() => setSyncMsg(null), 8000);
      }
    }
    await window.api.addressbooks?.delete(b.id);
    setContactFilter((f) => dropFromFilter(f, "book", b.id));
    await loadAddressBooks();
    await loadContacts();
  }

  async function setLabelColor(label: string, color: string | null) {
    const next = { ...labelColors };
    if (color) next[label] = color; else delete next[label];
    setLabelColors(next);
    await window.api.settings?.set("contactLabelColors", JSON.stringify(next));
  }

  /** Delete a contact label: strip that CATEGORIES value from every contact
   *  carrying it, then reload + schedule a sync so the removal reaches CardDAV.
   *  Note: a label that a contact inherits only from a CardDAV group card
   *  (group_labels) is not removed here, that would need editing the group
   *  card itself; this handles the category-based labels created in-app. */
  async function deleteLabel(label: string) {
    // Thunderbird's shown contacts too (add-on); the background saves those in Thunderbird.
    const affected = listedContacts.filter(
      (c) => !c.deleted && contactCategories(c).some((x) => x.toLowerCase() === label.toLowerCase())
    );
    if (!window.confirm(
      `Delete the label "${label}"?\n\nIt will be removed from ${affected.length} contact(s). The contacts themselves are not deleted.`
    )) return;
    for (const c of affected) {
      const next = contactCategories(c)
        .filter((x) => x.toLowerCase() !== label.toLowerCase())
        .join(", ");
      await window.api.contacts?.update(c.id, { categories: next });
    }
    setContactFilter((f) => dropFromFilter(f, "label", label));
    if (labelColors[label]) await setLabelColor(label, null);
    await loadContacts();
    if (affected.some((c) => isThunderbirdId(c.id))) await loadThunderbirdBooks();
    scheduleDirtySync();
  }

  /** Rename a label on every listed contact that carries it (own CATEGORIES), keeping its color. */
  async function renameLabel(label: string, name: string) {
    const key = label.toLowerCase();
    const affected = listedContacts.filter((c) => !c.deleted && contactCategories(c).some((x) => x.toLowerCase() === key));
    const failed: string[] = [];
    for (const c of affected) {
      const kept = contactCategories(c).filter((x) => x.toLowerCase() !== key);
      const next = kept.some((x) => x.toLowerCase() === name.toLowerCase()) ? kept : [...kept, name];
      try {
        await window.api.contacts?.update(c.id, { categories: next.join(", ") });
      } catch (err: any) {
        failed.push(`${c.fn || c.id}: ${err?.message || err}`);
      }
    }
    if (labelColors[label]) {
      const colors = { ...labelColors, [name]: labelColors[label] };
      delete colors[label];
      setLabelColors(colors);
      await window.api.settings?.set("contactLabelColors", JSON.stringify(colors));
    }
    setContactFilter((f) => (filterHas(f, "label", label) ? toggleInFilter(toggleInFilter(f, "label", label), "label", name) : f));
    await loadContacts();
    if (affected.some((c) => isThunderbirdId(c.id))) await loadThunderbirdBooks();
    scheduleDirtySync();
    if (failed.length) {
      setSyncMsg(`Renamed the label on ${affected.length - failed.length} of ${affected.length} contacts. ${failed[0]}`);
      setTimeout(() => setSyncMsg(null), 10000);
    }
  }

  // A change Daynizer can't make says why in the Contacts tab's message bar (the clean-up
  // tools' toast): in the add-on, Thunderbird refuses a change to the copy of a contact it
  // doesn't let add-ons reach, or to a contact in a read-only book (background/thunderbird.ts).
  const contactError = (err: unknown) => cleanup.ctx.toast(err instanceof Error ? err.message : String(err), { error: true });

  async function updateContact(id: string, patch: Partial<Contact>) {
    try {
      await window.api.contacts?.update(id, patch);
    } catch (err) {
      contactError(err);
      await loadContacts();
      return;
    }
    // Copies linked under Clean up > In several books follow the edit.
    await cleanup.followLinked(id);
    await loadContacts();
    scheduleDirtySync();
  }

  async function deleteContact(id: string) {
    // Daynizer's own deletes can come back from the server's copy; Thunderbird's are gone for good.
    if (isThunderbirdId(id) && !window.confirm("Delete this contact from Thunderbird's address book?\n\nDaynizer can't undo this. Thunderbird syncs the delete like any other.")) return;
    try {
      await window.api.contacts?.delete(id);
    } catch (err) {
      contactError(err);
      return;
    }
    if (selectedContactId === id) selectContact(null);
    await loadContacts();
    scheduleDirtySync();
  }

  /** Edit just one occurrence ("this") or the occurrence onward ("following")
   *  of a recurring event. "all" edits go through updateEvent directly. */
  async function updateEventScoped(scope: "this" | "following", masterId: string, occurrenceStart: string, patch: Partial<CalendarEvent>) {
    const ev = events.find((e) => e.id === masterId);
    if (!ev) return;
    if (scope === "this") {
      const overrides = parseJsonArr<EventOverride>(ev.overrides)
        .filter((o) => occEpoch(o.recurrence_id) !== occEpoch(occurrenceStart));
      overrides.push({
        recurrence_id: occurrenceStart,
        title: patch.title,
        notes: patch.notes,
        location: patch.location,
        start_date: patch.start_date!,
        end_date: patch.end_date ?? null,
        all_day: patch.all_day ?? ev.all_day
      });
      // Editing an occurrence also un-skips it if it had been deleted before.
      const exdates = parseJsonArr<string>(ev.exdates).filter((x) => occEpoch(x) !== occEpoch(occurrenceStart));
      await updateEvent(masterId, { overrides: JSON.stringify(overrides), exdates: JSON.stringify(exdates) });
      return;
    }
    // "following": cap the existing series before this occurrence, then start a
    // fresh series from here carrying the edited fields.
    await window.api.events?.update(masterId, { recurrence: addUntilToRule(ev.recurrence!, occurrenceStart) });
    await window.api.events?.create({
      list_id: ev.list_id,
      title: patch.title ?? ev.title,
      notes: patch.notes ?? ev.notes,
      location: patch.location ?? ev.location,
      start_date: patch.start_date!,
      end_date: patch.end_date ?? null,
      all_day: patch.all_day ?? ev.all_day,
      recurrence: ev.recurrence,
      tags: patch.tags ?? ev.tags
    });
    await loadEvents();
    scheduleDirtySync();
  }

  /** Delete just one occurrence ("this", via EXDATE) or the occurrence onward
   *  ("following", via a truncating UNTIL) of a recurring event. */
  async function deleteEventScoped(scope: "this" | "following", masterId: string, occurrenceStart: string) {
    const ev = events.find((e) => e.id === masterId);
    if (!ev) return;
    if (scope === "this") {
      const exdates = parseJsonArr<string>(ev.exdates);
      if (!exdates.some((x) => occEpoch(x) === occEpoch(occurrenceStart))) exdates.push(occurrenceStart);
      const overrides = parseJsonArr<EventOverride>(ev.overrides)
        .filter((o) => occEpoch(o.recurrence_id) !== occEpoch(occurrenceStart));
      await updateEvent(masterId, { exdates: JSON.stringify(exdates), overrides: JSON.stringify(overrides) });
      return;
    }
    await updateEvent(masterId, { recurrence: addUntilToRule(ev.recurrence!, occurrenceStart) });
  }

  /** "New Task" on a calendar day's right-click menu -- creates a task due
   *  that day, using the same list-picking rule as the calendar's own
   *  new-event creation. A full ISO datetime (week/day-view time-slot click)
   *  carries a real time, so it's used as the start with the due date
   *  defaulted a 1-hour span later, same as events -- a plain "YYYY-MM-DD"
   *  (month-view day click) stays a due-date-only task, same as before. */
  async function createTaskOnDate(dateStr: string) {
    // Tasks created from the calendar honor the default TASK list (not the
    // default event calendar). A calendar list selection still wins, since
    // that's the collection the user is looking at.
    const list_id = listForNewItem(calendarListFilter, defaultTaskList);
    if (!list_id) return;
    const hasTime = dateStr.length > 10;
    const t = await window.api.tasks.create({
      list_id,
      title: "New task",
      due_date: hasTime ? new Date(new Date(dateStr).getTime() + 60 * 60 * 1000).toISOString() : dateStr,
      start_date: hasTime ? dateStr : null
    });
    await loadTasks();
    selectTask(t.id);
    setFocusTitleId(t.id);
    scheduleDirtySync();
    lastActionRef.current = async () => { await undoTaskCreate(t.id); };
  }

  /** Drop `draggedId` in front of `targetId` among its visible siblings and
   *  renumber that sibling group. Only touches sort_order, which the DB layer
   *  treats as sync-irrelevant (no dirty flag, nothing re-pushed to CalDAV). */
  async function reorderTask(draggedId: string, targetId: string) {
    const dragged = tasks.find((t) => t.id === draggedId);
    const target = tasks.find((t) => t.id === targetId);
    if (!dragged || !target || dragged.id === target.id) return;
    if ((dragged.parent_id ?? null) !== (target.parent_id ?? null)) return; // siblings only
    const siblings = visibleTasks.filter((t) => (t.parent_id ?? null) === (dragged.parent_id ?? null));
    const beforeOrders = siblings.map((t) => ({ id: t.id, sort_order: t.sort_order }));
    const ids = siblings.map((t) => t.id).filter((id) => id !== draggedId);
    ids.splice(ids.indexOf(targetId), 0, draggedId);
    await Promise.all(
      ids.map((id, i) => {
        const t = siblings.find((x) => x.id === id)!;
        return t.sort_order === i ? Promise.resolve() : window.api.tasks.update(id, { sort_order: i } as Partial<Task>);
      })
    );
    await loadTasks();
    lastActionRef.current = async () => {
      for (const s of beforeOrders) await window.api.tasks.update(s.id, { sort_order: s.sort_order } as Partial<Task>);
    };
  }

  /** Pushes the due date forward. Timed tasks keep their clock time. */
  async function snoozeTask(id: string, until: "tomorrow" | "3days" | "nextweek") {
    const t = tasks.find((x) => x.id === id);
    if (!t) return;
    const now = new Date();
    const base = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    if (until === "tomorrow") base.setDate(base.getDate() + 1);
    else if (until === "3days") base.setDate(base.getDate() + 3);
    else base.setDate(base.getDate() + ((8 - base.getDay()) % 7 || 7)); // next Monday
    let due: string;
    if (t.due_date && t.due_date.length > 10) {
      const old = new Date(t.due_date);
      base.setHours(old.getHours(), old.getMinutes(), 0, 0);
      due = base.toISOString();
    } else {
      const pad = (n: number) => String(n).padStart(2, "0");
      due = `${base.getFullYear()}-${pad(base.getMonth() + 1)}-${pad(base.getDate())}`;
    }
    const beforeDue = { due_date: t.due_date } as Partial<Task>;
    await window.api.tasks.update(id, { due_date: due } as Partial<Task>);
    await loadTasks();
    scheduleDirtySync();
    lastActionRef.current = async () => { await window.api.tasks.update(id, beforeDue); };
  }

  async function createTaskInScope() {
    const list_id = defaultListId();
    if (!list_id) return;
    const t = await window.api.tasks.create({ list_id, title: "New task" });
    await loadTasks();
    selectTask(t.id);
    setFocusTitleId(t.id);
    scheduleDirtySync();
    lastActionRef.current = async () => { await undoTaskCreate(t.id); };
  }

  /** A task's edit, plus any subtasks typed in the detail panel before Save:
   *  one Undo step undoes all of it. (The subtasks used to be a separate Undo
   *  step racing the edit's, so Undo took back the edit and left the subtask:
   *  Arlis's test 2026-12-16.) */
  async function updateTask(id: string, patch: Partial<Task>, newSubtasks: string[] = []) {
    const prev = tasks.find((t) => t.id === id);
    const before = prev
      ? (Object.fromEntries(Object.keys(patch).map((k) => [k, (prev as any)[k]])) as Partial<Task>)
      : null;
    const updated = await window.api.tasks.update(id, patch);
    const created: string[] = [];
    for (const title of newSubtasks) {
      created.push((await window.api.tasks.create({ list_id: updated.list_id, parent_id: id, title })).id);
    }
    await loadTasks();
    scheduleDirtySync();
    if (before || created.length) {
      lastActionRef.current = async () => {
        for (const c of created.reverse()) await undoTaskCreate(c);
        if (before) await window.api.tasks.update(id, before);
      };
    }
  }

  async function toggleComplete(id: string) {
    const prev = tasks.find((t) => t.id === id);
    // Capture every field toggleComplete might change (a recurring task
    // reschedules instead of completing, moving due/start dates).
    const before = prev
      ? ({ completed: prev.completed, completed_at: prev.completed_at, due_date: prev.due_date, start_date: prev.start_date } as Partial<Task>)
      : null;
    await window.api.tasks.toggleComplete(id);
    await loadTasks();
    scheduleDirtySync();
    if (before) lastActionRef.current = async () => { await window.api.tasks.update(id, before); };
  }

  async function deleteTask(id: string) {
    // Delete cascades to the whole subtree (subtasks at any depth). The DB returns
    // the ids it just marked deleted, so undo un-deletes exactly those.
    const parentOf = new Map(tasks.map((t) => [t.id, t.parent_id ?? null] as const));
    const deleted = await window.api.tasks.delete(id);
    const affectedIds = Array.isArray(deleted) && deleted.length ? deleted : [id];
    if (selectedTaskId === id) selectTask(null);
    await loadTasks();
    scheduleDirtySync();
    lastActionRef.current = async () => {
      // A sync may already have finished the delete, removing some or all rows
      // (code review 2026-11-11, finding 4). Restore what's still here, parents
      // first (affectedIds is root first). A subtask whose parent couldn't come
      // back stays deleted instead of reappearing at the top level.
      const inSet = new Set(affectedIds);
      const restored = new Set<string>();
      for (const tid of affectedIds) {
        const parent = parentOf.get(tid) ?? null;
        if (tid !== affectedIds[0] && parent && inSet.has(parent) && !restored.has(parent)) continue;
        try {
          await window.api.tasks.update(tid, { deleted: 0 } as Partial<Task>);
          restored.add(tid);
        } catch {
          // Row already removed by the sync's server delete.
        }
      }
      if (restored.size < affectedIds.length) {
        const n = affectedIds.length;
        setSyncMsg(
          restored.size === 0
            ? `Couldn't undo: the delete already synced to the server.`
            : `Restored ${restored.size} of ${n} tasks; the rest were already deleted on the server.`
        );
        setTimeout(() => setSyncMsg(null), 8000);
      }
    };
  }

  async function addSubtask(parentId: string, title: string) {
    const parent = tasks.find((t) => t.id === parentId);
    if (!parent) return;
    const t = await window.api.tasks.create({ list_id: parent.list_id, parent_id: parentId, title });
    await loadTasks();
    scheduleDirtySync();
    lastActionRef.current = async () => { await undoTaskCreate(t.id); };
  }

  async function createList(name: string, color?: string) {
    await window.api.lists.create(name, color);
    await loadLists();
  }

  async function createServerList(name: string, accountId: string, color?: string) {
    try {
      const newList = await window.api.accounts.createServerCalendar(accountId, name);
      // The server collection has no color of its own; stamp the chosen (or a
      // varied auto) color onto the local list so it isn't just another blue one.
      if (color) await window.api.lists.update(newList.id, { color } as Partial<TaskList>);
      await loadLists();
      changeScope([newList.id]);
      setSyncMsg(`Created "${name}" on server, syncing…`);
      await syncAccountNow(accountId);
      setSyncMsg(`Created "${name}" on server.`);
      setTimeout(() => setSyncMsg(null), 4000);
    } catch (err: any) {
      setSyncMsg(`Server list creation failed: ${err?.message || err}`);
      setTimeout(() => setSyncMsg(null), 6000);
    }
  }

  async function setListColor(id: string, color: string) {
    await window.api.lists.update(id, { color } as Partial<TaskList>);
    await loadLists();
  }

  // "Delete": remove the list and its tasks from Daynizer, AND from the server
  // when the list is linked (collection DELETE on the calendar URL). If the
  // server refuses (DAViCal / Synology return 405 on collection DELETE), delete
  // locally anyway and warn that the server calendar is still there.
  async function deleteList(id: string) {
    const list = lists.find((l) => l.id === id);
    if (list?.caldav_account_id && list.caldav_calendar_url) {
      try {
        await window.api.accounts.deleteServerCalendar(list.caldav_account_id, list.caldav_calendar_url);
      } catch (err: any) {
        setSyncMsg(`List deleted here, but its calendar couldn't be removed on the server: ${err?.message || err}`);
        setTimeout(() => setSyncMsg(null), 8000);
      }
    }
    await window.api.lists.delete(id);
    const remaining = new Set(lists.filter((l) => l.id !== id).map((l) => l.id));
    setScope((prev) => pruneSelection(prev, remaining));
    setCalendarListFilter((prev) => pruneSelection(prev, remaining) as CalendarLists);
    await loadLists();
    await loadTasks();
    await loadEvents();
  }

  /** Right-click a list, Merge into… (2026-11-14). Moves every task and event,
   *  syncs the target's account first and then the source's (new copies made on
   *  the target; an old server copy is deleted only once its new copy is stored,
   *  see movedCopyStored), then deletes the emptied list, and its calendar on
   *  the server, only once nothing is left waiting to be removed there (Fable
   *  review 2026-12-16, finding 3). */
  async function mergeList(sourceId: string, targetId: string) {
    const source = lists.find((l) => l.id === sourceId);
    const target = lists.find((l) => l.id === targetId);
    if (!source || !target) return;
    let msg: string;
    try {
      const moved = await window.api.lists.merge(sourceId, targetId);
      setSyncMsg(`Moved ${moved.tasks} task(s) and ${moved.events} event(s) into "${target.name}", syncing…`);
      await loadTasks();
      await loadEvents();
      // The target first, so its new copies are stored before the source's old
      // ones may be deleted; the source again when both are on one account and
      // its list came first in that sync.
      const accountIds = [...new Set([target.caldav_account_id, source.caldav_account_id].filter(Boolean))] as string[];
      // What these syncs say when they keep both copies of an item changed on
      // another device after the move: shown here, since the copy kept is in
      // the list being merged (review of round 4, minor).
      const kept: string[] = [];
      const note = (res: { errors: string[] }[]) => { for (const r of res) for (const e of r.errors) if (isKeptBoth(e) && !kept.includes(e)) kept.push(e); };
      for (const id of accountIds) {
        try { note(await window.api.accounts.sync(id)); } catch { /* checked below: the list stays if anything is left */ }
      }
      if (source.caldav_account_id && (await window.api.lists.rowCount(sourceId)) > 0) {
        try { note(await window.api.accounts.sync(source.caldav_account_id)); } catch { /* checked below */ }
      }
      if ((await window.api.lists.rowCount(sourceId)) === 0) {
        // Nothing left here; the server is asked too, since deleting the
        // calendar deletes what Daynizer doesn't show (R5-2).
        const keptMsg = await mergeSourceKept(source, target.name, (a, u) => window.api.accounts.serverCalendarItemCount(a, u));
        if (keptMsg) msg = keptMsg;
        else {
          await deleteList(sourceId);
          msg = `Merged "${source.name}" into "${target.name}".`;
        }
      } else {
        // Not "then delete it": deleting the list deletes what is in it, and an
        // item kept there by the sync (above) is the only copy of its edits.
        msg = `Moved into "${target.name}". "${source.name}" is kept, and its old copies stay on the server, until "${target.name}" has stored every item (check the sync errors). Sync again later, and check what is left in "${source.name}" before you delete it: an item changed on another device after the move stays there.`;
      }
      if (kept.length) msg += ` ${kept.join(" ")}`;
      if (mainView !== "calendar" && mainView !== "contacts") changeScope([targetId]);
    } catch (err: any) {
      msg = `Merge failed: ${err?.message || err}`;
    }
    await loadLists();
    await loadTasks();
    await loadEvents();
    setSyncMsg(msg);
    setTimeout(() => setSyncMsg(null), msg.length > 300 ? 20000 : 8000);
  }

  /** Right-click a local list, Sync to server… (2026-11-14): make a calendar
   *  with the list's name on the account and link this list to it. */
  async function syncListToServer(listId: string, accountId: string) {
    const list = lists.find((l) => l.id === listId);
    if (!list) return;
    try {
      setSyncMsg(`Creating "${list.name}" on the server…`);
      await window.api.accounts.createServerCalendar(accountId, list.name, listId);
      await loadLists();
      setSyncMsg(`Created "${list.name}" on the server, syncing…`);
      await syncAccountNow(accountId);
      setSyncMsg(`"${list.name}" now syncs with the server.`);
    } catch (err: any) {
      setSyncMsg(`Couldn't create "${list.name}" on the server: ${err?.message || err}`);
    }
    setTimeout(() => setSyncMsg(null), 6000);
  }

  async function renameList(id: string, name: string) {
    await window.api.lists.update(id, { name } as Partial<TaskList>);
    await loadLists();
  }

  /** File > Back up everything: one .zip with every address book (.vcf, from the
   *  clean-up tools, so Thunderbird's own books too in the add-on) and every
   *  list or calendar (.ics), files any address book, calendar or server imports. */
  async function backupEverything() {
    try {
      const contacts = await cleanup.backupFiles("Contacts/");
      const lists = await window.api.backup.lists();
      const used = new Map<string, number>();
      const listFiles = lists.filter((l) => l.count > 0).map((l) => {
        const base = safeFileName(l.name, "List");
        const n = (used.get(base.toLowerCase()) ?? 0) + 1;
        used.set(base.toLowerCase(), n);
        return { name: `Lists/${n === 1 ? base : `${base} (${n})`}.ics`, text: l.ics };
      });
      const files = [...contacts.files, ...listFiles];
      if (!files.length) {
        setSyncMsg("Nothing to back up yet.");
        setTimeout(() => setSyncMsg(null), 5000);
        return;
      }
      const fileName = `Daynizer backup ${todayStamp()}.zip`;
      const res = await window.api.backup.saveZip(fileName, makeZip(files));
      if (res?.ok) {
        const items = listFiles.length ? lists.reduce((n, l) => n + l.count, 0) : 0;
        setSyncMsg(`Backed up ${contacts.contacts} contact(s) from ${contacts.books} address book(s) and ${items} task(s) and event(s) from ${listFiles.length} list(s) to ${res.path}`);
        setTimeout(() => setSyncMsg(null), 8000);
      }
    } catch (err: any) {
      setSyncMsg(`Backup failed: ${err?.message || err}`);
      setTimeout(() => setSyncMsg(null), 8000);
    }
  }

  /** Undo of a new task: removed outright while it was never uploaded; once it
   *  was, deleted the normal way so the next sync deletes it on the server too.
   *  (A hard delete of an uploaded task left its server copy, which the next
   *  sync pulled back as a new task: Fable review 2026-12-16, finding 8.) */
  async function undoTaskCreate(id: string) {
    const row = (await window.api.tasks.all()).find((x) => x.id === id);
    await window.api.tasks.delete(id, !row?.caldav_uid);
  }

  async function exportList(id: string) {
    try {
      const res = await window.api.lists.export(id);
      if (res?.ok) {
        setSyncMsg(`Exported ${res.count} item(s) to ${res.path}`);
        setTimeout(() => setSyncMsg(null), 5000);
      }
    } catch (err: any) {
      setSyncMsg(`Export failed: ${err?.message || err}`);
      setTimeout(() => setSyncMsg(null), 6000);
    }
  }

  // "Unlink": make a linked list local-only. Unlink from CalDAV so no future
  // sync touches the server, but KEEP the list and its tasks here (and on the
  // server) -- syncing simply stops for this list. (Contrast deleteList, which
  // removes both copies.)
  /** Right-click a list marked "Deleted on server", Keep as local list: clears
   *  the mark; the list and its tasks stay as they are. */
  async function keepListLocal(id: string) {
    await window.api.lists.update(id, { server_gone_at: null });
    await loadLists();
  }

  /** The sync message: errors first, then lists whose calendar was deleted on
   *  the server and that are now local here (sync marks them in the sidebar). */
  function syncSummary(pulled: number, pushed: number, errors: string[], wentLocal: string[]): string {
    const gone = wentLocal.length
      ? `${wentLocal.length === 1 ? "1 list was" : `${wentLocal.length} lists were`} deleted on the server and ${wentLocal.length === 1 ? "is" : "are"} now local here: ${wentLocal.join(", ")}.`
      : "";
    if (errors.length) return `Synced with errors: ${errors[0]}${gone ? ` ${gone}` : ""}`;
    return gone ? `Synced: ${pulled} pulled, ${pushed} pushed. ${gone}` : `Synced: ${pulled} pulled, ${pushed} pushed.`;
  }

  async function removeList(id: string) {
    const list = lists.find((l) => l.id === id);
    if (list?.caldav_account_id) await window.api.accounts.unlinkList(id);
    await loadLists();
    await loadTasks();
  }

  /** @param auto true for timer-driven background syncs: quiet unless something
   *  was pulled/pushed or went wrong. Manual syncs always show a result. */
  async function runSync(auto = false) {
    if (syncInFlight.current) return;
    syncInFlight.current = true;
    setSyncing(true);
    if (!auto) setSyncMsg(null);
    let msgHold = 6000;
    try {
      const accounts = await window.api.accounts.all();
      let pulled = 0, pushed = 0, errors: string[] = [];
      const wentLocal: string[] = [];
      for (const acc of accounts) {
        const res = await window.api.accounts.sync(acc.id);
        for (const r of res) { pulled += r.pulled; pushed += r.pushed; errors.push(...r.errors); if (r.wentLocal) wentLocal.push(r.wentLocal); }
      }
      if (wentLocal.length) msgHold = 15000;
      await loadTasks();
      await loadLists();
      await loadEvents();
      await loadContacts();
      await loadAddressBooks();
      if (errors.length || wentLocal.length || !auto || pulled || pushed) setSyncMsg(syncSummary(pulled, pushed, errors, wentLocal));
    } catch (err: any) {
      setSyncMsg(err?.message || String(err));
    } finally {
      syncInFlight.current = false;
      setSyncing(false);
      setTimeout(() => setSyncMsg(null), msgHold);
    }
  }

  /** Sync a single account immediately (used right after linking a calendar to a list,
   *  so its tasks show up without waiting for the next manual Sync Now). */
  async function syncAccountNow(accountId: string, only?: { listId?: string; bookId?: string }) {
    const res = await window.api.accounts.sync(accountId, only);
    await loadTasks();
    await loadLists();
    await loadEvents();
    // Contacts + address books must reload too, or a book linked/synced here
    // (e.g. from Settings) won't show its pulled contacts until the next full
    // "Sync now". Mirrors runSync's full reload.
    await loadContacts();
    await loadAddressBooks();
    return res;
  }

  /** Same as syncAccountNow but surfaces a toolbar message, used by the sidebar's
   *  per-list "Sync now" right-click action. */
  async function syncListAccount(accountId: string, only?: { listId?: string; bookId?: string }) {
    setSyncing(true);
    setSyncMsg(null);
    try {
      const res = await syncAccountNow(accountId, only);
      let pulled = 0, pushed = 0, errors: string[] = [];
      const wentLocal: string[] = [];
      for (const r of res) { pulled += r.pulled; pushed += r.pushed; errors.push(...r.errors); if (r.wentLocal) wentLocal.push(r.wentLocal); }
      setSyncMsg(syncSummary(pulled, pushed, errors, wentLocal));
    } catch (err: any) {
      setSyncMsg(err?.message || String(err));
    } finally {
      setSyncing(false);
      setTimeout(() => setSyncMsg(null), 6000);
    }
  }

  const scopeTitle =
    scope === "all" ? "All Tasks"
      : scope === "today" ? "Today & Overdue"
      : selectionLabel(scope, (id) => lists.find((l) => l.id === id)?.name) || "Tasks";

  // The Tasks filter row stays on one line: labels shorten as it squeezes.
  const tasksToolbarRef = React.useRef<HTMLDivElement>(null);
  const tasksShown = (k: TasksFilterKey) => !hiddenFilters.tasks.includes(k);
  const tasksFitLevel = useFitLevel(tasksToolbarRef, [
    scope === "today" ? "today" : "lists", dueFilter, categoryFilter, categoriesInScope.length > 0, sortMode,
    hiddenFilters.tasks.join(","), savingView
  ].join("|"));
  const categoryFilterLabel = categoryFocused
    ? (categoryFilter === "all" ? "Category: All" : `Category: ${categoryFilter}`)
    : (categoryFilter === "all" ? "All" : clip(categoryFilter, [40, 16, 10][tasksFitLevel]));

  // In the Thunderbird add-on there's no native File/Edit/View/… menu bar (that
  // was Electron-only), so we render an in-app toolbar there. Detected via the
  // WebExtension `browser` global; the Electron desktop keeps its native menu.
  const isAddon = IS_ADDON;

  // The clean-up page showing in the Contacts tab (null: the contact list, or another tab).
  const contactsOpen = mainView === "contacts" && !proLocked;
  const cleanupView = contactsOpen && contactsMode !== "list" ? contactsMode : null;
  // Read the contacts for the clean-up pages (and the sidebar counts) once the Contacts tab is first shown.
  useEffect(() => { if (contactsOpen) cleanup.start(); }, [contactsOpen, cleanup]);
  // The page draws itself into these: the main column and the right-hand panel
  // (a detached one while the panel is folded away).
  const cleanupMainRef = React.useRef<HTMLDivElement>(null);
  const cleanupRailRef = React.useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!cleanupView || !cleanupMainRef.current) return;
    cleanup.mount(cleanupView, cleanupMainRef.current, cleanupRailRef.current ?? document.createElement("div"));
    return () => cleanup.unmount();
  }, [cleanupView, railCollapsed, cleanup]);
  const cleanupItem = (id: CleanupView): CleanupItem => ({
    id, title: CLEANUP_VIEWS[id].title, dot: CLEANUP_VIEWS[id].dot, count: cleanup.count(id)
  });
  // Under Chat, in the add-on: OMEMO for Thunderbird's settings once it answers; offers to get it only in the trial and free tier.
  const omemoLink = (() => {
    if (!IS_ADDON) return null;
    const tier = omemoTier(cleanup.omemoStatus());
    const promo = cleanupHooks.current.omemoPromo();
    if (tier === "none") {
      return promo ? { text: "Get OMEMO for Thunderbird", icon: "↗", title: "End-to-end encrypted XMPP chat in Thunderbird. Opens its page in your web browser.", onClick: () => openLink(CLEANUP_LINKS.omemo) } : null;
    }
    if (tier === "free" && promo) {
      return { text: "Get OMEMO for Thunderbird + Calls", icon: "↗", title: "OMEMO for Thunderbird + Calls adds audio calls in Thunderbird, with JMP.chat numbers, Cheogram, Conversations and other XMPP apps. Opens its page in your web browser.", onClick: () => openLink(CLEANUP_LINKS.omemoPro) };
    }
    return { text: "OMEMO settings", icon: "⚙", title: "Open the OMEMO add-on's settings", onClick: () => cleanup.openOmemoSettings() };
  })();

  // Every label currently in use across all contacts, for the "add existing
  // label" dropdown in the contact editor (own CATEGORIES + group-card labels).
  const existingLabels = useMemo(() => {
    const set = new Set<string>();
    for (const c of shownContacts) for (const l of contactLabels(c)) set.add(l);
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [shownContacts]);

  return (
    <div className={`app ${railCollapsed ? "rail-collapsed" : ""} ${sidebarCollapsed ? "sidebar-collapsed" : ""}`}>
      {mainView === "contacts" && !proLocked ? (
        <ContactsSidebar
          addressBooks={addressBooks.filter((b) => !hiddenBookSet.has(b.id))}
          contacts={listedContacts}
          accounts={accounts.map((a) => ({ id: a.id, label: a.label }))}
          filter={contactFilter}
          onSelect={(f, keepPage) => { setContactFilter(f); if (!keepPage) setContactsMode("list"); }}
          onCreateBook={createAddressBook}
          onCreateServerBook={createServerBook}
          onSetBookColor={setBookColor}
          onRenameBook={renameAddressBook}
          labelColors={labelColors}
          onSetLabelColor={setLabelColor}
          onDeleteLabel={deleteLabel}
          onRenameLabel={renameLabel}
          hiddenLabels={hiddenItems.labels}
          hiddenBookCount={addressBooks.filter((b) => hiddenBookSet.has(b.id)).length}
          hiddenThunderbirdBookCount={tbAddressBooks.filter((b) => hiddenBookSet.has(b.id)).length}
          onHide={(kind, id) => setItemHidden(kind, id, true)}
          onShowHidden={() => setShowSidebarParts(true)}
          thunderbirdLists={tbLists}
          onNewThunderbirdList={IS_ADDON ? async (bookId) => {
            const id = await cleanup.newMailingList(bookId);
            await loadThunderbirdBooks();
            if (id) { setContactFilter({ kind: "list", value: id }); setContactsMode("list"); }
          } : undefined}
          onWriteToList={IS_ADDON ? (id, field) => cleanup.writeTo({ [field]: [{ id, type: "mailingList" }] }) : undefined}
          onRenameThunderbirdList={IS_ADDON ? async (id, name) => { await cleanup.renameMailingList(id, name); await loadThunderbirdBooks(); } : undefined}
          onThunderbirdListToLabel={IS_ADDON ? async (id) => { await cleanup.mailingListToLabel(id); await loadThunderbirdBooks(); } : undefined}
          onDeleteThunderbirdList={IS_ADDON ? async (id) => {
            await cleanup.deleteMailingList(id);
            await loadThunderbirdBooks();
            setContactFilter((f) => dropFromFilter(f, "list", id));
          } : undefined}
          onWriteToLabel={IS_ADDON ? writeToLabel : undefined}
          thunderbirdBookColors={tbColors}
          onSetThunderbirdBookColor={setThunderbirdBookColor}
          onRenameThunderbirdBook={renameThunderbirdBookAsked}
          onDisconnectBook={disconnectBook}
          onCopyBook={window.api.copy && !proLocked ? (b) => {
            if (b.carddav_account_id) setCopyRequest({ mode: "one", kind: "addressbook", sourceId: b.id, sourceName: b.name, sourceAccountId: b.carddav_account_id });
          } : undefined}
          onDeleteBook={deleteBook}
          onSync={() => runSync()}
          syncing={syncing}
          onOpenSettings={() => setShowSettings(true)}
          collapsed={sidebarCollapsed}
          onToggleCollapsed={() => setSidebarCollapsed(!sidebarCollapsed)}
          nav={{
            view: cleanupView,
            cleanup: CLEANUP_GROUPS.cleanup.filter((id) => !sidebarHidden.includes(`cleanup.${id}` as SidebarPart)).map(cleanupItem),
            chat: sidebarHidden.includes("chat") || sidebarHidden.includes("chat.chat") ? [] : CLEANUP_GROUPS.chat.map(cleanupItem),
            more: sidebarHidden.includes("more") ? [] : CLEANUP_GROUPS.more.map(cleanupItem),
            onOpen: (view) => { if (isCleanupView(view)) setContactsMode(view); },
            omemoLink: sidebarHidden.includes("chat") || sidebarHidden.includes("chat.omemo") ? null : omemoLink
          }}
          hideBooks={sidebarHidden.includes("books")}
          thunderbirdBooks={sidebarHidden.includes("tbbooks") ? [] : tbAddressBooks.filter((b) => !hiddenBookSet.has(b.id))}
          sameThunderbirdBooks={sidebarHidden.includes("tbbooks") ? [] : sameThunderbirdBooks}
          onShowSameThunderbirdBook={showSameThunderbirdBook}
          dismissedSameNotes={dismissedSameNotes}
          onDismissSameNote={dismissSameNote}
          onDeleteThunderbirdBook={deleteThunderbirdBookAsked}
          hideLabels={sidebarHidden.includes("labels")}
        />
      ) : (
      <Sidebar
        lists={shownLists}
        tasks={shownTasks}
        accounts={accounts.filter((a) => a.server_url).map((a) => ({ id: a.id, label: a.label }))}
        mode={mainView === "calendar" ? "calendar" : "tasks"}
        selection={mainView === "calendar" ? calendarListFilter : scope}
        onSelect={selectSidebarList}
        onCreateList={createList}
        onCreateServerList={createServerList}
        onSetListColor={setListColor}
        onDeleteList={deleteList}
        onRemoveList={removeList}
        onKeepListLocal={keepListLocal}
        onRenameList={renameList}
        onExportList={exportList}
        onMergeList={mergeList}
        onSyncListToServer={syncListToServer}
        onSyncList={syncListAccount}
        onCopyList={window.api.copy && !proLocked ? (id) => {
          const l = lists.find((x) => x.id === id);
          if (l?.caldav_account_id) setCopyRequest({ mode: "one", kind: "calendar", sourceId: id, sourceName: l.name, sourceAccountId: l.caldav_account_id });
        } : undefined}
        hiddenLists={hiddenLists}
        onHideList={(id) => setListHidden(id, true)}
        onShowList={(id) => setListHidden(id, false)}
        onOpenSettings={() => setShowSettings(true)}
        onSync={() => runSync()}
        syncing={syncing}
        syncMsg={syncMsg}
        forceAdding={forceAddingList}
        onForceAddingHandled={() => setForceAddingList(false)}
        smartFilters={savedViews}
        onApplyFilter={applySavedView}
        onDeleteFilter={deleteSavedView}
        collapsed={sidebarCollapsed}
        onToggleCollapsed={() => setSidebarCollapsed(!sidebarCollapsed)}
      />
      )}

      <div className="main">
        {isAddon && (
          <AddonMenuBar
            onNewTask={() => createTaskInScope()}
            onNewList={() => setForceAddingList(true)}
            onBackup={() => backupEverything()}
            onRestore={() => setShowRestore(true)}
            onUndo={() => undoRef.current()}
            onSettings={() => setShowSettings(true)}
            onSearch={() => searchInputRef.current?.focus()}
            onAbout={() => setShowAbout(true)}
            onSync={() => runSync()}
            onSetView={setMainView}
            onFilters={() => setShowFilters(true)}
            onContactsSidebar={() => setShowSidebarParts(true)}
            onMoreApps={() => setShowMoreApps(true)}
            savedViews={savedViews}
            onApplyView={applySavedView}
            onSaveView={startSavingView}
            theme={themePref}
            onSetTheme={chooseTheme}
            syncing={syncing}
          />
        )}
        <div className="view-tabs">
          <button className={mainView === "tasks" ? "active" : ""} onClick={() => setMainView("tasks")}>Tasks</button>
          <button className={mainView === "calendar" ? "active" : ""} onClick={() => setMainView("calendar")}>Calendar</button>
          <button className={mainView === "contacts" ? "active" : ""} onClick={() => setMainView("contacts")}>Contacts</button>
        </div>
        {(mainView === "calendar" || mainView === "contacts") && proLocked && entitlement ? (
          <ProWall
            feature={mainView === "calendar" ? "Calendar" : "Contacts"}
            entitlement={entitlement}
            onEnterLicense={openLicense}
          />
        ) : mainView === "calendar" ? (
          <CalendarView
            // Remount (not just re-render) when the first-day-of-week setting
            // changes -- the underlying calendar library only reads it at
            // creation, same as the locale itself.
            key={`cal-${firstDayOverride ?? "auto"}`}
            firstDayOverride={firstDayOverride}
            events={shownEvents}
            tasks={shownTasks}
            lists={shownLists}
            calendarShow={calendarShow}
            onSetCalendarShow={setCalendarShow}
            selectedTaskId={selectedTaskId}
            selectedEventId={selectedEventId}
            onSelectTask={selectTask}
            onSelectEvent={selectEvent}
            onCreateEvent={createEventOnDate}
            onCreateTask={createTaskOnDate}
            listFilter={calendarListFilter}
            onSetListFilter={(id, additive) => setCalendarListFilter((prev) => nextSelection(prev, id, additive) as CalendarLists)}
            categoryFilter={calendarCategory}
            onSetCategoryFilter={setCalendarCategory}
            displayMode={calendarTaskDisplay}
            onSetDisplayMode={setCalendarTaskDisplay}
            eventDisplayMode={calendarEventDisplay}
            onSetEventDisplayMode={setCalendarEventDisplay}
            onSaveView={saveCalendarView}
            saveViewSignal={calendarSaveSignal}
            calView={calView}
            onSetCalView={setCalView}
            hiddenFilters={hiddenFilters.calendar}
            onUpdateEvent={updateEvent}
            onUpdateTask={updateTask}
          />
        ) : mainView === "contacts" ? (
          cleanupView ? (
            // A clean-up page draws itself in here (src/cleanup/controller.js).
            <div ref={cleanupMainRef} className="cleanup cleanup-main" />
          ) : IS_ADDON && contactFilter.kind === "list" && tbBooks.some((b) => b.lists.some((l) => l.id === (contactFilter as { value: string }).value)) ? (
            // One of Thunderbird's mailing lists on its own: its page, everyone in its book with a checkbox.
            (() => {
              const listId = (contactFilter as { value: string }).value;
              const book = tbBooks.find((b) => b.lists.some((l) => l.id === listId))!;
              const list = book.lists.find((l) => l.id === listId)!;
              return (
                <MailingListView
                  key={list.id}
                  list={{ id: list.id, name: list.name, parentId: list.parentId }}
                  bookName={book.name}
                  contacts={shownContacts}
                  members={tbListMembers.get(list.id) ?? new Set()}
                  locked={tbLocked}
                  selectedContactId={selectedContactId}
                  onSelect={selectContact}
                  onContextMenu={(e, c) => setContactMenu({ x: e.clientX, y: e.clientY, contact: c })}
                  onApply={(changes) => applyListChanges(list.id, list.name, changes)}
                />
              );
            })()
          ) : (
          <ContactsView
            contacts={listedContacts}
            onContactMenu={(e, c) => setContactMenu({ x: e.clientX, y: e.clientY, contact: c })}
            filter={contactFilter}
            labelColors={labelColors}
            selectedContactId={selectedContactId}
            onSelect={selectContact}
            onCreate={createContact}
            onImport={() => setShowImport(true)}
            onFindDuplicates={() => setContactsMode("duplicates")}
            duplicateCount={cleanup.count("duplicates") ?? 0}
            locked={tbLocked}
            listMembers={tbListMembers}
            thunderbirdBookNames={tbBookNames}
            daynizerBookNames={tbBooks.length ? daynizerBookNames : undefined}
          />
          )
        ) : (
        <>
        <div className="toolbar">
          <h2>{scopeTitle}</h2>
          <input
            ref={searchInputRef}
            className="search-box"
            placeholder="Search tasks (Ctrl+F)"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <button className="primary" onClick={createTaskInScope}>+ New task (Ctrl+N)</button>
        </div>
        <div ref={tasksToolbarRef} className={`toolbar-filters fit-toolbar fit-level-${tasksFitLevel}`}>
          {scope !== "today" && (<>
            {tasksShown("due") && (
              <FitSelect value={dueFilter} labels={DUE_LABELS} level={tasksFitLevel} onChange={setDueFilter}
                title="Show tasks due in this period" />
            )}
            {tasksShown("category") && categoriesInScope.length > 0 && (
              <select
                className="due-filter-select"
                value={categoryFilter}
                title={categoryFilter === "all" ? "Category: All" : `Category: ${categoryFilter}`}
                style={{ width: selectWidth(categoryFilterLabel) }}
                onFocus={() => setCategoryFocused(true)}
                onBlur={() => setCategoryFocused(false)}
                onChange={(e) => setCategoryFilter(e.target.value)}
              >
                <option value="all">{categoryFocused ? "Category: All" : "All"}</option>
                {categoriesInScope.map((c) => (
                  <option key={c} value={c}>{categoryFocused ? `Category: ${c}` : c === categoryFilter ? categoryFilterLabel : c}</option>
                ))}
              </select>
            )}
          </>)}
          {tasksShown("sort") && (
            <FitSelect value={sortMode} labels={SORT_LABELS} level={tasksFitLevel} onChange={setSortMode}
              title={sortMode === "manual" ? "Drag tasks to reorder them" : "Switch to Manual to drag-reorder tasks"} />
          )}
          <div className="toolbar-filters-right">
          {tasksShown("hideCompleted") && (
            <label className="hide-completed-toggle" title="Hide completed tasks">
              <input type="checkbox" checked={hideCompleted} onChange={(e) => setHideCompleted(e.target.checked)} />
              {HIDE_COMPLETED_FIT[tasksFitLevel]}
            </label>
          )}
          {tasksShown("showScheduled") && (
            <label className="hide-completed-toggle" title="Show tasks whose start date is still in the future">
              <input type="checkbox" checked={showScheduled} onChange={(e) => setShowScheduled(e.target.checked)} />
              {SHOW_SCHEDULED_FIT[tasksFitLevel]}
            </label>
          )}
          {savingView ? (
            <input
              className="save-view-input"
              autoFocus
              placeholder="View name… (Enter)"
              value={viewName}
              onChange={(e) => setViewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") saveCurrentView(viewName);
                if (e.key === "Escape") { setSavingView(false); setViewName(""); }
              }}
            />
          ) : (
            <button className="save-view-btn" title="Save the selected lists, search, filters and toggles as a view in the sidebar" onClick={() => setSavingView(true)}>
              {SAVE_VIEW_FIT[tasksFitLevel]}
            </button>
          )}
          </div>
        </div>
        {syncMsg && <div style={{ padding: "4px 16px", fontSize: 12, color: "var(--text-muted)" }}>{syncMsg}</div>}
        <TaskTable
          tasks={visibleTasks}
          forceExpand={!!search.trim()}
          selectedTaskId={selectedTaskId}
          onSelect={selectTask}
          onToggleComplete={toggleComplete}
          dragEnabled={sortMode === "manual"}
          onReorder={reorderTask}
          onContextMenu={(e, taskId) => {
            e.preventDefault();
            selectTask(taskId);
            setMenu({ x: e.clientX, y: e.clientY, taskId });
          }}
          onBlankContextMenu={(e) => setBlankMenu({ x: e.clientX, y: e.clientY })}
        />
        </>
        )}
        {manualUpdate && <UpdateBanner key={manualUpdate.version} update={manualUpdate} />}
        {entitlement && <TrialBanner entitlement={entitlement} onEnterLicense={openLicense} />}
        <NudgeBanner
          isAddon={IS_ADDON}
          blocked={
            (!!entitlement && entitlement.tier !== "pro")
            || (!!manualUpdate && (() => { try { return localStorage.getItem("dismissedUpdateVersion") !== manualUpdate.version; } catch { return true; } })())
          }
        />
      </div>

      <div className="right-rail">
        {mainView === "contacts" && !proLocked ? (
          <ContactsRail
            contacts={shownContacts}
            onSelectContact={selectContact}
            collapsed={railCollapsed}
            onToggleCollapsed={() => setRailCollapsed(!railCollapsed)}
          />
        ) : (
          <TodayPane
            tasks={shownTasks}
            events={shownEvents}
            lists={shownLists}
            onSelectTask={selectTask}
            onSelectEvent={selectEvent}
            collapsed={railCollapsed}
            onToggleCollapsed={() => setRailCollapsed(!railCollapsed)}
          />
        )}
        {!railCollapsed && (cleanupView ? (
          // The clean-up page's right-hand panel (its contact editor, help).
          <div ref={cleanupRailRef} className="cleanup cleanup-rail" />
        ) : selectedContactId ? (
          <ContactDetailPanel
            contact={shownContacts.find((c) => c.id === selectedContactId) || null}
            // A Thunderbird contact stays in its own book (Daynizer can't move it between them).
            addressBooks={isThunderbirdId(selectedContactId) ? tbAddressBooks.filter((b) => b.id === thunderbirdBookOf(selectedContactId)) : addressBooks}
            thunderbird={isThunderbirdId(selectedContactId)}
            lockedBy={selectedContactId ? tbLocked.get(selectedContactId) ?? null : null}
            existingLabels={existingLabels}
            onUpdate={updateContact}
            onDelete={deleteContact}
            mailingLists={mailingListsOf(selectedContactId)}
            onSetLists={setContactLists}
          />
        ) : selectedEventId ? (
          <EventDetailPanel
            event={events.find((e) => e.id === selectedEventId) || null}
            lists={lists}
            allCategories={allCategories}
            occurrenceStart={selectedEventOccurrence}
            onUpdate={updateEvent}
            onDelete={deleteEvent}
            onUpdateScoped={updateEventScoped}
            onDeleteScoped={deleteEventScoped}
            autoFocusTitle={focusTitleId === selectedEventId}
            onTitleFocused={() => setFocusTitleId(null)}
          />
        ) : (
          <DetailPanel
            task={selectedTask}
            lists={lists}
            subtasks={subtasksOfSelected}
            allCategories={allCategories}
            onUpdate={updateTask}
            onDelete={deleteTask}
            onAddSubtask={addSubtask}
            onToggleComplete={toggleComplete}
            onSelectTask={selectTask}
            autoFocusTitle={!!selectedTask && focusTitleId === selectedTask.id}
            onTitleFocused={() => setFocusTitleId(null)}
          />
        ))}
      </div>

      {contactMenu && (
        <ContextMenu
          x={contactMenu.x}
          y={contactMenu.y}
          onClose={() => setContactMenu(null)}
          items={contactMenuItems(contactMenu.contact)}
        />
      )}

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={[
            { label: "Mark complete / incomplete", onClick: () => toggleComplete(menu.taskId) },
            { label: "Snooze until tomorrow", onClick: () => snoozeTask(menu.taskId, "tomorrow") },
            { label: "Snooze 3 days", onClick: () => snoozeTask(menu.taskId, "3days") },
            { label: "Snooze until next week", onClick: () => snoozeTask(menu.taskId, "nextweek") },
            { label: "Duplicate", onClick: async () => {
                const t = tasks.find((x) => x.id === menu.taskId);
                if (t) { await window.api.tasks.create({ list_id: t.list_id, title: `${t.title} (copy)`, notes: t.notes, due_date: t.due_date, priority: t.priority, tags: t.tags }); await loadTasks(); scheduleDirtySync(); }
              } },
            { label: "Delete", danger: true, onClick: () => deleteTask(menu.taskId) }
          ]}
        />
      )}

      {blankMenu && (
        <ContextMenu
          x={blankMenu.x}
          y={blankMenu.y}
          onClose={() => setBlankMenu(null)}
          items={[{ label: "New Task", onClick: () => createTaskInScope() }]}
        />
      )}

      {showSettings && (
        <SettingsModal
          lists={lists}
          addressBooks={addressBooks}
          initialPane={settingsPane}
          onClose={() => { setShowSettings(false); setSettingsPane(undefined); loadEntitlement(); }}
          onEntitlementChanged={setEntitlement}
          onListsChanged={async () => {
            // Settings can now remove lists (Remove account or a disconnect, with
            // "Remove from Daynizer"), so drop them from the selections too and
            // reload events, or their calendar items linger until a restart.
            const fresh = await window.api.lists.all();
            setLists(fresh);
            const remaining = new Set(fresh.map((l) => l.id));
            setScope((prev) => pruneSelection(prev, remaining));
            setCalendarListFilter((prev) => pruneSelection(prev, remaining) as CalendarLists);
            const freshBooks = new Set(((await window.api.addressbooks?.all()) ?? []).map((b) => b.id));
            const goneBooks = addressBooks.filter((b) => !freshBooks.has(b.id)).map((b) => b.id);
            if (goneBooks.length) setContactFilter((f) => goneBooks.reduce((acc, id) => dropFromFilter(acc, "book", id), f));
            loadTasks(); loadEvents(); loadAccounts(); loadAddressBooks(); loadContacts();
          }}
          onSyncAccount={syncAccountNow}
          onReviewDuplicates={() => { setShowSettings(false); setMainView("contacts"); setContactsMode("duplicates"); }}
          onImportVCard={() => { setShowSettings(false); setMainView("contacts"); setShowImport(true); }}
          onThunderbirdBooksChanged={loadThunderbirdBooks}
          sameThunderbirdBooks={sameThunderbirdBooks}
          onShowSameThunderbirdBook={showSameThunderbirdBook}
          savedViews={savedViews.map((v) => ({ id: v.id, name: v.name }))}
          defaultTasksView={defaultTasksView}
          onSetDefaultTasksView={setDefaultTasksView}
          defaultCalendarView={defaultCalendarView}
          onSetDefaultCalendarView={setDefaultCalendarView}
          onCopyAccount={window.api.copy && !proLocked ? (id) => setCopyRequest({ mode: "all", sourceAccountId: id }) : undefined}
        />
      )}

      {copyRequest && (
        <CopyToModal
          request={copyRequest}
          accounts={accounts}
          onClose={() => setCopyRequest(null)}
          onCopied={async (targetId, only) => {
            await loadAccounts();
            // Shows "Syncing..." and the result in the toolbar, so the copied
            // items visibly arrive (it can take a while for a big book).
            await syncListAccount(targetId, only);
          }}
        />
      )}
      {showRestore && (
        <RestoreBackupModal
          onClose={() => setShowRestore(false)}
          onRestored={async () => {
            await loadLists();
            await loadTasks();
            await loadEvents();
            await loadAddressBooks();
            await loadContacts();
          }}
        />
      )}
      {showAbout && <AboutModal onClose={() => setShowAbout(false)} />}

      {showMoreApps && <MoreAppsModal isAddon={IS_ADDON} onClose={() => setShowMoreApps(false)} />}

      {showSidebarParts && (
        <ContactsSidebarModal
          hidden={sidebarHidden}
          onSetShown={setSidebarPartShown}
          chatList={IS_ADDON && omemoTier(cleanup.omemoStatus()) !== "none"}
          omemoLink={omemoLink?.text ?? null}
          thunderbird={tbBooks.length > 0}
          books={addressBooks.map((b) => ({ id: b.id, name: b.name, count: shownContacts.filter((c) => c.address_book_id === b.id && !c.deleted).length }))}
          thunderbirdBooks={tbAddressBooks.map((b) => ({ id: b.id, name: b.name, count: shownContacts.filter((c) => c.address_book_id === b.id).length }))}
          labels={[...new Set([...listedContacts.filter((c) => !c.deleted).flatMap(contactLabels), ...hiddenItems.labels])].sort((a, b) => a.localeCompare(b))}
          hiddenItems={hiddenItems}
          onSetItemShown={(kind, id, shown) => setItemHidden(kind, id, !shown)}
          onClose={() => setShowSidebarParts(false)}
        />
      )}

      {showFilters && (
        <FiltersModal
          firstTab={mainView === "calendar" ? "calendar" : "tasks"}
          hidden={hiddenFilters}
          onSetShown={setFilterShown}
          lists={lists}
          calendar={{
            calView, onCalView: setCalView,
            show: calendarShow, onShow: setCalendarShow,
            taskDisplay: calendarTaskDisplay, onTaskDisplay: setCalendarTaskDisplay,
            eventDisplay: calendarEventDisplay, onEventDisplay: setCalendarEventDisplay,
            lists: calendarListFilter,
            onLists: (id, additive) => setCalendarListFilter((prev) => nextSelection(prev, id, additive) as CalendarLists),
            category: calendarCategory, onCategory: setCalendarCategory, categories: allCategories
          }}
          tasks={{
            due: dueFilter, onDue: setDueFilter,
            category: categoryFilter, onCategory: setCategoryFilter,
            categories: categoriesInScope.length ? categoriesInScope : allCategories,
            sort: sortMode, onSort: setSortMode,
            hideCompleted, onHideCompleted: setHideCompleted,
            showScheduled, onShowScheduled: setShowScheduled
          }}
          onClose={() => setShowFilters(false)}
        />
      )}

      {showImport && (
        <ImportVCardModal
          addressBooks={addressBooks}
          thunderbirdBooks={IS_ADDON ? tbAllBooks.filter((b) => !b.readOnly).map((b) => ({ id: b.id, name: b.name })) : undefined}
          hiddenBooks={hiddenBookSet}
          defaultBookId={filterFirstBook(contactFilter) && !isThunderbirdId(filterFirstBook(contactFilter)) ? filterFirstBook(contactFilter) : (addressBooks.find((b) => b.carddav_addressbook_url)?.id ?? addressBooks[0]?.id ?? null)}
          onClose={() => setShowImport(false)}
          onImported={(bookId) => {
            loadContacts();
            scheduleDirtySync();
            // A new address book shows with what came in.
            if (bookId) {
              loadAddressBooks();
              if (IS_ADDON) loadThunderbirdBooks();
              setContactFilter({ kind: "book", value: bookId });
            }
          }}
        />
      )}
    </div>
  );
}
