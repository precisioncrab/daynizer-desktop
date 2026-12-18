import { useEffect, useState } from "react";
import { openExternal } from "./ProWall";

/** "Enjoying Daynizer?" bar at the bottom of the main column (same place as
 *  TrialBanner and UpdateBanner). Not shown in the first 30 days, then once
 *  a week: it stays up until the user closes it or clicks its button, and the
 *  next time it comes back with the next message. Settings > Notifications
 *  turns it off for good. Everything lives in localStorage, nothing is sent. */

const DAY = 24 * 60 * 60 * 1000;
const GAP = 7 * DAY;
/** Wait after install (or after updating to the first version with the bar). */
const FIRST_WAIT = 30 * DAY;

const DUE_KEY = "nudgeDueAt";
const INDEX_KEY = "nudgeIndex";
export const NUDGE_OFF_KEY = "nudgeOff";
/** Fired on window when Settings changes NUDGE_OFF_KEY, so an open bar hides at once. */
export const NUDGE_OFF_EVENT = "daynizer-nudge-off";

const ATN_URL = "https://addons.thunderbird.net/en-US/thunderbird/addon/daynizer/";
const APPS_URL = "https://precisioncrab.com/apps/";

type Nudge = { text: string; button: string; url: string };

const DESKTOP: Nudge[] = [
  { text: "Enjoying Daynizer? Consider donating", button: "Donate", url: "https://github.com/sponsors/precisioncrab" },
  // The desktop app has no review page of its own yet: the add-on's ATN listing for now.
  { text: "Enjoying Daynizer? Leave us a review", button: "Leave a review", url: ATN_URL },
  { text: "Enjoying Daynizer? Try our other apps", button: "See our apps", url: APPS_URL },
  { text: "Enjoying Daynizer? Try Daynizer for Thunderbird", button: "Get it", url: ATN_URL }
];

const ADDON: Nudge[] = [
  { text: "Enjoying Daynizer? Leave us a review", button: "Leave a review", url: ATN_URL },
  { text: "Enjoying Daynizer? Try our other applications", button: "See our apps", url: APPS_URL }
];

function read(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function write(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* not remembered */ }
}

/** Due time; the first run starts the 30-day wait. */
function dueAt(): number {
  const stored = Number(read(DUE_KEY));
  if (stored > 0) return stored;
  const first = Date.now() + FIRST_WAIT;
  write(DUE_KEY, String(first));
  return first;
}

export default function NudgeBanner({
  isAddon,
  blocked
}: {
  isAddon: boolean;
  /** Another bar (trial, update) is showing: never stack two. */
  blocked: boolean;
}) {
  const [now, setNow] = useState(() => Date.now());
  const [due, setDue] = useState(dueAt);
  const [off, setOff] = useState(() => read(NUDGE_OFF_KEY) === "1");

  // The desktop app can run in the tray for days: look again every hour.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60 * 60 * 1000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    const onChange = () => setOff(read(NUDGE_OFF_KEY) === "1");
    window.addEventListener(NUDGE_OFF_EVENT, onChange);
    return () => window.removeEventListener(NUDGE_OFF_EVENT, onChange);
  }, []);

  if (off || blocked || now < due) return null;

  const list = isAddon ? ADDON : DESKTOP;
  const index = (Number(read(INDEX_KEY)) || 0) % list.length;
  const nudge = list[index];

  const done = () => {
    const next = Date.now() + GAP;
    write(DUE_KEY, String(next));
    write(INDEX_KEY, String((index + 1) % list.length));
    setDue(next);
  };

  const button = { fontSize: 13, padding: "5px 14px" };

  return (
    <div
      role="status"
      style={{
        display: "flex",
        alignItems: "center",
        gap: 12,
        padding: "10px 16px",
        fontSize: 13.5,
        color: "var(--text-2)",
        background: "var(--bg-bar)",
        borderTop: "1px solid var(--border)",
        marginTop: "auto",
        flexShrink: 0
      }}
    >
      <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
        {nudge.text}
      </span>
      <button
        style={button}
        onClick={() => {
          openExternal(nudge.url);
          done();
        }}
      >
        {nudge.button}
      </button>
      <button style={button} title="Close (comes back in a week; turn it off in Settings > Notifications)" onClick={done}>
        ×
      </button>
    </div>
  );
}
