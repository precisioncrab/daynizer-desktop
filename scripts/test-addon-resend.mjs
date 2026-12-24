// Checks that the add-on tab never sends a change to the background twice
// (Fable review 2026-12-16, smaller items: the api-shim retry). The tab
// retries a message that fails with "Receiving end does not exist", which is
// what a sleeping event page answers. A channel that only reads may be sent
// again; a change (a new task, a new server calendar) is sent once, after the
// background is known to be awake, so a failure after the background already
// ran it can never make a second copy. Loads the real tab/api-shim.ts with a
// stand-in for Thunderbird's runtime.sendMessage.
// Run from the repo root: node scripts/test-addon-resend.mjs
import { build } from "rolldown";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

process.removeAllListeners("warning");
const here = import.meta.dirname;
const out = mkdtempSync(join(tmpdir(), "daynizer-resend-test-"));
let failures = 0;
const check = (cond, label) => { console.log(`${cond ? "ok:  " : "FAIL:"} ${label}`); if (!cond) failures++; };

const NO_RECEIVER = "Could not establish connection. Receiving end does not exist.";
// How the stand-in background behaves: "asleep" fails the next message before
// it is handled (an event page starting up); "lost" handles the next message
// of that channel, then the answer is lost the same way.
let asleep = 0;
let lostAfter = null;
const handled = new Map();
const runtime = {
  getManifest: () => ({ version: "0.9.6" }),
  connect: () => ({ postMessage() {}, disconnect() {} }),
  sendMessage: async (msg) => {
    if (asleep > 0) { asleep--; throw new Error(NO_RECEIVER); }
    handled.set(msg.channel, (handled.get(msg.channel) || 0) + 1);
    if (lostAfter === msg.channel) { lostAfter = null; throw new Error(NO_RECEIVER); }
    return msg.channel === "tasks:all" ? [] : { id: "new-row", channel: msg.channel };
  }
};
const stub = new Proxy(() => {}, { get: (_t, p) => (p === "then" ? undefined : stub), apply: () => undefined });
globalThis.browser = new Proxy({ runtime }, { get: (t, p) => (p in t ? t[p] : stub) });
globalThis.messenger = globalThis.browser;
globalThis.window = globalThis;
// The tab's page-level listeners and alert(), recorded.
const pageListeners = {};
globalThis.addEventListener = (type, fn) => { (pageListeners[type] ||= []).push(fn); };
const alerts = [];
globalThis.alert = (m) => { alerts.push(String(m)); };
globalThis.document = stub;
globalThis.location = { reload() {} };

const entry = join(out, "entry.ts");
const tab = resolve(here, "../thunderbird-addon/tab/api-shim.ts").replace(/\\/g, "/");
writeFileSync(entry, `import "${tab}";\n`);
const file = join(out, "shim.mjs");

try {
  await build({
    input: entry,
    platform: "node",
    transform: { define: { __ADDON_EXPERIMENT__: "false", __ADDON__: "true", __ADDON_DEBUG__: "false" } },
    output: { file, format: "esm" },
    logLevel: "silent"
  });
  await import(pathToFileURL(file).href);
  const api = globalThis.api;

  // 1. The background ran tasks:create, then its answer was lost.
  handled.clear();
  lostAfter = "tasks:create";
  let err = "";
  try { await api.tasks.create({ title: "Buy milk" }); } catch (e) { err = String(e?.message || e); }
  check((handled.get("tasks:create") || 0) === 1, `a lost answer to tasks:create: the task is created once (${handled.get("tasks:create") || 0} times)`);
  check(err !== "", "and the tab is told it may not have worked");

  // 2. The same for a new server calendar.
  handled.clear();
  lostAfter = "accounts:createServerCalendar";
  try { await api.accounts.createServerCalendar("acc", "New list", null); } catch { /* expected */ }
  check((handled.get("accounts:createServerCalendar") || 0) === 1, `a lost answer to createServerCalendar: one calendar (${handled.get("accounts:createServerCalendar") || 0})`);

  // 3. A sleeping background: the change still goes through, once.
  handled.clear();
  asleep = 2;
  let made = null;
  try { made = await api.tasks.create({ title: "After a pause" }); } catch (e) { made = String(e?.message || e); }
  check(made?.id === "new-row" && handled.get("tasks:create") === 1, `a sleeping background: tasks:create still works, once (${JSON.stringify(made)})`);

  // 4. A read is simply sent again.
  handled.clear();
  asleep = 1;
  let rows = null;
  try { rows = await api.tasks.all(); } catch (e) { rows = String(e?.message || e); }
  check(Array.isArray(rows), "a sleeping background: tasks:all is sent again and answers");
  handled.clear();
  lostAfter = "tasks:all";
  rows = null;
  try { rows = await api.tasks.all(); } catch (e) { rows = String(e?.message || e); }
  check(Array.isArray(rows) && handled.get("tasks:all") === 2, "a lost answer to a read: sent again");

  // 5. The "may or may not have been saved" error reaches the user: callers
  //    don't catch it, so the tab shows it when it goes unhandled (independent
  //    review 2026-12-24, S3). Other unhandled errors are left as they were.
  handled.clear();
  lostAfter = "tasks:update";
  let lost = null;
  try { await api.tasks.update("t1", { title: "x" }); } catch (e) { lost = e; }
  const fire = (reason) => { const ev = { reason, preventDefault() { ev.prevented = true; } }; for (const fn of pageListeners.unhandledrejection || []) fn(ev); return ev; };
  const ev = fire(lost);
  check(alerts.length === 1 && /may or may not have been saved/.test(alerts[0]), `the tab shows it when nobody catches it (${alerts[0] || "nothing shown"})`);
  check(ev.prevented === true, "and it isn't also left as an unhandled error");
  fire(new Error("something else"));
  check(alerts.length === 1, "another unhandled error shows nothing new");
} catch (e) {
  failures++;
  console.log("FAIL: crashed:", e?.stack || e);
} finally {
  rmSync(out, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
