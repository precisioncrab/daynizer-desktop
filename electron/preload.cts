import { contextBridge, ipcRenderer } from "electron";

const api = {
  app: {
    version: () => ipcRenderer.invoke("app:version"),
    installUpdate: () => ipcRenderer.invoke("update:install"),
    manualUpdate: () => ipcRenderer.invoke("update:manualInfo")
  },
  settings: {
    all: () => ipcRenderer.invoke("settings:all"),
    set: (key: string, value: string) => ipcRenderer.invoke("settings:set", key, value)
  },
  lists: {
    all: () => ipcRenderer.invoke("lists:all"),
    create: (name: string, color?: string) => ipcRenderer.invoke("lists:create", name, color),
    update: (id: string, patch: any) => ipcRenderer.invoke("lists:update", id, patch),
    delete: (id: string) => ipcRenderer.invoke("lists:delete", id),
    merge: (sourceId: string, targetId: string) => ipcRenderer.invoke("lists:merge", sourceId, targetId),
    rowCount: (id: string) => ipcRenderer.invoke("lists:rowCount", id),
    waitingMoves: (id: string) => ipcRenderer.invoke("lists:waitingMoves", id),
    export: (id: string) => ipcRenderer.invoke("lists:export", id)
  },
  backup: {
    lists: () => ipcRenderer.invoke("backup:lists"),
    restore: (input: any) => ipcRenderer.invoke("backup:restore", input),
    saveZip: (fileName: string, bytes: Uint8Array) => ipcRenderer.invoke("files:saveZip", fileName, bytes)
  },
  tasks: {
    all: () => ipcRenderer.invoke("tasks:all"),
    byList: (listId: string) => ipcRenderer.invoke("tasks:byList", listId),
    subtasks: (parentId: string) => ipcRenderer.invoke("tasks:subtasks", parentId),
    create: (input: any) => ipcRenderer.invoke("tasks:create", input),
    update: (id: string, patch: any) => ipcRenderer.invoke("tasks:update", id, patch),
    toggleComplete: (id: string) => ipcRenderer.invoke("tasks:toggleComplete", id),
    delete: (id: string, hard?: boolean) => ipcRenderer.invoke("tasks:delete", id, hard)
  },
  events: {
    all: () => ipcRenderer.invoke("events:all"),
    create: (input: any) => ipcRenderer.invoke("events:create", input),
    update: (id: string, patch: any) => ipcRenderer.invoke("events:update", id, patch),
    delete: (id: string, hard?: boolean) => ipcRenderer.invoke("events:delete", id, hard)
  },
  addressbooks: {
    all: () => ipcRenderer.invoke("addressbooks:all"),
    waitingMoves: (id: string) => ipcRenderer.invoke("addressbooks:waitingMoves", id),
    create: (name: string, color?: string) => ipcRenderer.invoke("addressbooks:create", name, color),
    update: (id: string, patch: any) => ipcRenderer.invoke("addressbooks:update", id, patch),
    delete: (id: string) => ipcRenderer.invoke("addressbooks:delete", id),
    discover: (accountId: string) => ipcRenderer.invoke("addressbooks:discover", accountId),
    link: (bookId: string, accountId: string, url: string) => ipcRenderer.invoke("addressbooks:link", bookId, accountId, url),
    connect: (accountId: string, url: string, displayName: string) => ipcRenderer.invoke("addressbooks:connect", accountId, url, displayName),
    unlink: (bookId: string) => ipcRenderer.invoke("addressbooks:unlink", bookId),
    createServer: (accountId: string, name: string) => ipcRenderer.invoke("addressbooks:createServer", accountId, name),
    deleteServer: (accountId: string, addressBookUrl: string) => ipcRenderer.invoke("addressbooks:deleteServer", accountId, addressBookUrl)
  },
  copy: {
    plan: (kind: string, sourceId: string, targetAccountId: string) => ipcRenderer.invoke("copy:plan", kind, sourceId, targetAccountId),
    one: (kind: string, sourceId: string, targetAccountId: string, targetUrl: string | null, newName?: string | null) =>
      ipcRenderer.invoke("copy:one", kind, sourceId, targetAccountId, targetUrl, newName ?? null),
    allPlan: (sourceAccountId: string, targetAccountId: string) => ipcRenderer.invoke("copy:allPlan", sourceAccountId, targetAccountId),
    all: (sourceAccountId: string, targetAccountId: string, items: any[]) => ipcRenderer.invoke("copy:all", sourceAccountId, targetAccountId, items)
  },
  maintenance: {
    dedupe: (dryRun?: boolean) => ipcRenderer.invoke("maintenance:dedupe", dryRun)
  },
  contacts: {
    all: () => ipcRenderer.invoke("contacts:all"),
    byBook: (bookId: string) => ipcRenderer.invoke("contacts:byBook", bookId),
    create: (input: any) => ipcRenderer.invoke("contacts:create", input),
    update: (id: string, patch: any) => ipcRenderer.invoke("contacts:update", id, patch),
    delete: (id: string, hard?: boolean) => ipcRenderer.invoke("contacts:delete", id, hard),
    import: (opts: { label: string; bookId: string; createNew: boolean; newBook?: string }) => ipcRenderer.invoke("contacts:import", opts),
    merge: (keeperId: string, loserIds: string[], patch: any) => ipcRenderer.invoke("contacts:merge", keeperId, loserIds, patch),
    vcards: (ids?: string[]) => ipcRenderer.invoke("contacts:vcards", ids),
    saveVCard: (id: string, vcf: string) => ipcRenderer.invoke("contacts:saveVCard", id, vcf),
    createVCard: (bookId: string, vcf: string) => ipcRenderer.invoke("contacts:createVCard", bookId, vcf)
  },
  reminders: {
    for: (ownerType: "task" | "event", ownerId: string) => ipcRenderer.invoke("reminders:for", ownerType, ownerId),
    create: (ownerType: "task" | "event", ownerId: string, offsetMinutes: number) =>
      ipcRenderer.invoke("reminders:create", ownerType, ownerId, offsetMinutes),
    delete: (id: string) => ipcRenderer.invoke("reminders:delete", id)
  },
  accounts: {
    all: () => ipcRenderer.invoke("accounts:all"),
    // Electron has no CORS/host-permission model to satisfy -- see
    // src/types.ts's comment on this method for why it exists at all.
    ensureHostPermission: async (_serverUrl: string) => true,
    create: (input: any) => ipcRenderer.invoke("accounts:create", input),
    update: (id: string, patch: any) => ipcRenderer.invoke("accounts:update", id, patch),
    delete: (id: string) => ipcRenderer.invoke("accounts:delete", id),
    testConnection: (account: any) => ipcRenderer.invoke("accounts:testConnection", account),
    discoverCalendars: (accountId: string) => ipcRenderer.invoke("accounts:discoverCalendars", accountId),
    linkList: (listId: string, accountId: string, calendarUrl: string) =>
      ipcRenderer.invoke("accounts:linkList", listId, accountId, calendarUrl),
    connectCalendar: (accountId: string, calendarUrl: string, displayName: string, color?: string | null) =>
      ipcRenderer.invoke("accounts:connectCalendar", accountId, calendarUrl, displayName, color),
    unlinkList: (listId: string) => ipcRenderer.invoke("accounts:unlinkList", listId),
    sync: (accountId: string, only?: { listId?: string; bookId?: string }) => ipcRenderer.invoke("accounts:sync", accountId, only),
    createServerCalendar: (accountId: string, name: string, existingListId?: string) =>
      ipcRenderer.invoke("accounts:createServerCalendar", accountId, name, existingListId),
    deleteServerCalendar: (accountId: string, calendarUrl: string) => ipcRenderer.invoke("accounts:deleteServerCalendar", accountId, calendarUrl),
    serverCalendarItemCount: (accountId: string, calendarUrl: string) => ipcRenderer.invoke("accounts:serverCalendarItemCount", accountId, calendarUrl),
    bootstrapDefaults: (accountId: string) => ipcRenderer.invoke("accounts:bootstrapDefaults", accountId)
  },
  // Built-in sync server (Phase B2). status()/info() read current state; info()
  // also returns the generated password for the pairing/manual-add screen (C3).
  // start/stop/restart drive the supervised child. Subscribe to live changes via
  // api.on("server:status", (status) => …).
  server: {
    status: () => ipcRenderer.invoke("server:status"),
    info: () => ipcRenderer.invoke("server:info"),
    start: () => ipcRenderer.invoke("server:start"),
    stop: () => ipcRenderer.invoke("server:stop"),
    restart: () => ipcRenderer.invoke("server:restart"),
    setEnabled: (on: boolean) => ipcRenderer.invoke("server:setEnabled", on),
    setPort: (port: number) => ipcRenderer.invoke("server:setPort", port),
    setCredentials: (opts: { username?: string; password?: string }) => ipcRenderer.invoke("server:setCredentials", opts),
    regeneratePassword: () => ipcRenderer.invoke("server:regeneratePassword"),
    markConfigured: () => ipcRenderer.invoke("server:markConfigured"),
    openFirewall: () => ipcRenderer.invoke("server:openFirewall")
  },
  menu: {
    setSavedViews: (views: { id: string; name: string }[]) => ipcRenderer.send("menu:savedViews", views)
  },
  on: (channel: string, callback: (...args: any[]) => void) => {
    const listener = (_e: any, ...args: any[]) => callback(...args);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  }
};

contextBridge.exposeInMainWorld("api", api);

export type Api = typeof api;
