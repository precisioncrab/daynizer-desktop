import { useEffect, useMemo, useState } from "react";
import type { CaldavAccountPublic, CopyAllItem, CopyOutcome, CopyPlan, CopyProgress, DavKind } from "../types";
import { isKeptBoth } from "../syncNotices";

/** Copy to... (2026-11-20). Copies a list (calendar) or address book from one
 *  server account to another, server to server (electron/davcopy.ts): the
 *  source is only read, nothing on the target is overwritten, and the same
 *  items can be copied again safely (they count as "already there"). "all"
 *  copies every calendar and address book of an account (Settings > Accounts). */
export type CopyRequest =
  | { mode: "one"; kind: DavKind; sourceId: string; sourceName: string; sourceAccountId: string }
  | { mode: "all"; sourceAccountId: string };

interface Props {
  request: CopyRequest;
  accounts: CaldavAccountPublic[];
  onClose: () => void;
  /** After a copy: sync the target account so the copied items show up. */
  /** `only`: the one list or address book copied into, so just it syncs. */
  onCopied: (targetAccountId: string, only?: { listId?: string; bookId?: string }) => void;
}

const NEW = "__new__";
const kindWord = (k: DavKind) => (k === "calendar" ? "list" : "address book");

/** Accounts that can take this kind (CalDAV needs a CalDAV URL; CardDAV a CardDAV or server URL). */
function fits(a: CaldavAccountPublic, kind: DavKind | "all") {
  if (kind === "calendar") return !!a.server_url;
  if (kind === "addressbook") return !!(a.carddav_url || a.server_url);
  return true;
}

/** The report as plain text, for "Copy the report". */
function reportText(outcomes: CopyOutcome[]): string {
  const lines: string[] = [];
  for (const o of outcomes) {
    if (!o.report) { lines.push(`${o.sourceName}: could not run: ${o.error}`); continue; }
    const r = o.report;
    lines.push(`${o.sourceName}: copied ${r.copied}, already there ${r.already}, failed ${r.failed}. Source ${r.sourceCount} items, target ${r.targetCountAfter} items.${r.complete ? " Every item is on the target." : ` ${r.missing} not on the target.`}`);
    lines.push(`  ${r.sourceUrl} -> ${r.targetUrl}${r.createdTarget ? " (new)" : ""}`);
    for (const it of r.items) {
      lines.push(it.status === "failed"
        ? `  FAILED ${it.label ? `${it.label} ` : ""}(${it.name}): ${it.reason}`
        : `  renamed ${it.label ? `${it.label} ` : ""}(${it.name} -> ${it.targetName})`);
    }
  }
  return lines.join("\n");
}

export default function CopyToModal({ request, accounts, onClose, onCopied }: Props) {
  const kind = request.mode === "one" ? request.kind : "all";
  const targets = useMemo(
    () => accounts.filter((a) => fits(a, kind) && (request.mode === "one" || a.id !== request.sourceAccountId)),
    [accounts, kind, request]
  );
  const sourceLabel = accounts.find((a) => a.id === request.sourceAccountId)?.label ?? "";
  // Another account first: copying within one account is allowed but rare.
  const [targetId, setTargetId] = useState(() => (targets.find((a) => a.id !== request.sourceAccountId) ?? targets[0])?.id ?? "");
  const [plan, setPlan] = useState<CopyPlan | null>(null);
  const [allPlan, setAllPlan] = useState<CopyAllItem[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [targetUrl, setTargetUrl] = useState(NEW);
  // The name of a new list or address book on the target (starts as the source's name).
  const [newName, setNewName] = useState(request.mode === "one" ? request.sourceName : "");
  const [loading, setLoading] = useState(false);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<CopyProgress | null>(null);
  const [outcomes, setOutcomes] = useState<CopyOutcome[] | null>(null);
  const [error, setError] = useState("");
  const [copiedNote, setCopiedNote] = useState("");
  // The source account syncs first (waiting for a sync already running), so
  // the copy has the changes made here that weren't on the server yet.
  const [syncingFirst, setSyncingFirst] = useState(false);
  const [syncNote, setSyncNote] = useState("");
  // Bumped by "Allow access" (add-on) to read the target again.
  const [reload, setReload] = useState(0);

  // Every server address of the source and target accounts. The add-on needs
  // Thunderbird's permission for each; on the desktop ensureHostPermission is
  // always true.
  const serverUrls = useMemo(() => {
    const out: string[] = [];
    for (const a of accounts) {
      if (a.id !== request.sourceAccountId && a.id !== targetId) continue;
      for (const u of [a.server_url, a.carddav_url]) if (u && !out.includes(u)) out.push(u);
    }
    return out;
  }, [accounts, request.sourceAccountId, targetId]);

  // Must run straight from a click, before any await (Thunderbird only shows
  // the permission prompt during the click).
  function allowAccess() {
    window.api.accounts.ensureHostPermission(serverUrls).then((ok) => {
      if (ok) { setError(""); setReload((n) => n + 1); }
      else setError("Thunderbird didn't allow access to the servers, so nothing can be copied.");
    }).catch((e: any) => setError(e?.message || String(e)));
  }

  // Where the items can go on the chosen account.
  useEffect(() => {
    if (!targetId || outcomes) return;
    let gone = false;
    setLoading(true); setError(""); setPlan(null); setAllPlan(null);
    (async () => {
      try {
        if (request.mode === "one") {
          const p = await window.api.copy!.plan(request.kind, request.sourceId, targetId);
          if (gone) return;
          setPlan(p);
          setTargetUrl(p.sameFolderUrl ?? NEW);
        } else {
          const items = await window.api.copy!.allPlan(request.sourceAccountId, targetId);
          if (gone) return;
          setAllPlan(items);
          setPicked(new Set(items.map((i) => i.url)));
        }
      } catch (e: any) {
        if (!gone) setError(e?.message || String(e));
      } finally {
        if (!gone) setLoading(false);
      }
    })();
    return () => { gone = true; };
  }, [targetId, reload]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => window.api.on("copy:progress", (p: CopyProgress) => setProgress(p)), []);

  // Seconds spent reading the servers, shown after a few so it's clear it hasn't stuck.
  const [waited, setWaited] = useState(0);
  useEffect(() => {
    setWaited(0);
    if (!loading) return;
    const t = setInterval(() => setWaited((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [loading]);

  async function run() {
    // First, while the click still counts (see allowAccess).
    const allowed = window.api.accounts.ensureHostPermission(serverUrls);
    setRunning(true); setError(""); setProgress(null);
    try {
      if (!(await allowed)) throw new Error("Thunderbird didn't allow access to the servers, so nothing can be copied.");
      setSyncingFirst(true);
      setSyncNote("");
      try {
        // Copying one list or address book: sync just it (much faster than the whole account).
        const only = request.mode === "one" ? (request.kind === "calendar" ? { listId: request.sourceId } : { bookId: request.sourceId }) : undefined;
        const res = await window.api.accounts.sync(request.sourceAccountId, only);
        const all = res.flatMap((r) => r.errors ?? []);
        // "Both copies are kept" is a notice, not a change that failed: both
        // copies are on the server (review of round 4, minor).
        const errs = all.filter((e) => !isKeptBoth(e));
        const kept = all.filter(isKeptBoth);
        const parts: string[] = [];
        if (errs.length) {
          parts.push(`Before copying, the sync of ${sourceLabel} reported: ${errs.slice(0, 3).join("; ")}${errs.length > 3 ? ` (and ${errs.length - 3} more)` : ""}. A change it couldn't send to the server isn't in the copy.`);
        }
        if (kept.length) {
          parts.push(`${errs.length ? "It also said" : `Before copying, the sync of ${sourceLabel} said`}: ${kept.slice(0, 3).join(" ")}${kept.length > 3 ? ` (and ${kept.length - 3} more)` : ""} That is not an error: nothing was lost, and both copies are on the server.`);
        }
        if (parts.length) setSyncNote(parts.join(" "));
      } catch (e: any) {
        setSyncNote(`Before copying, ${sourceLabel} couldn't sync (${e?.message || e}), so changes made here since its last sync aren't in the copy.`);
      } finally {
        setSyncingFirst(false);
      }
      let out: CopyOutcome[];
      if (request.mode === "one") {
        out = [await window.api.copy!.one(request.kind, request.sourceId, targetId, targetUrl === NEW ? null : targetUrl, targetUrl === NEW ? (newName.trim() || null) : null)];
      } else {
        const items = (allPlan ?? []).filter((i) => picked.has(i.url)).map(({ kind, url, name }) => ({ kind, url, name }));
        out = await window.api.copy!.all(request.sourceAccountId, targetId, items);
      }
      setOutcomes(out);
      const linked = request.mode === "one" ? out[0]?.linkedId : null;
      onCopied(targetId, linked ? (request.mode === "one" && request.kind === "calendar" ? { listId: linked } : { bookId: linked }) : undefined);
    } catch (e: any) {
      setError(e?.message || String(e));
    } finally {
      setRunning(false);
    }
  }

  const targetLabel = accounts.find((a) => a.id === targetId)?.label ?? "";
  const title = request.mode === "one" ? `Copy "${request.sourceName}" to…` : `Copy everything from ${sourceLabel} to…`;
  const canRun = !!targetId && !loading && !running && (request.mode === "one" ? !!plan : picked.size > 0);

  return (
    <div className="overlay" onClick={running ? undefined : onClose}>
      <div className="settings-modal copy-to" style={{ position: "relative", width: 560, maxWidth: "92vw" }} onClick={(e) => e.stopPropagation()}>
        {!running && <button className="modal-close" onClick={onClose}>×</button>}
        <h2>{title}</h2>

        {!outcomes && (
          <>
            <p style={{ color: "var(--text-muted)", fontSize: 13, marginTop: 0 }}>
              Copies each item exactly as it is on the server, with its alarms, attendees and everything else.
              Nothing on {sourceLabel || "the source"} is changed, nothing already on the target is replaced,
              and copying again only adds what is missing.
            </p>

            <label>To account</label>
            {targets.length === 0 ? (
              <div style={{ fontSize: 13 }}>No account can take it. Add one in Settings &gt; Accounts first.</div>
            ) : (
              <select value={targetId} onChange={(e) => setTargetId(e.target.value)} disabled={running}>
                {targets.map((a) => (
                  <option key={a.id} value={a.id}>{a.label}{a.id === request.sourceAccountId ? " (the same account)" : ""}</option>
                ))}
              </select>
            )}

            {loading && (
              <div className="wait-note">
                <span className="wait-ring" />
                <span>
                  {request.mode === "all"
                    ? `Reading the calendars, lists and address books on ${sourceLabel} and ${targetLabel}. Please wait, this can take a minute.`
                    : `Reading what is on ${targetLabel}. Please wait.`}
                  {waited >= 5 && ` (${waited} s)`}
                </span>
              </div>
            )}

            {request.mode === "one" && plan && (
              <>
                <label style={{ marginTop: 10 }}>Into</label>
                <select value={targetUrl} onChange={(e) => setTargetUrl(e.target.value)} disabled={running}>
                  <option value={NEW}>New {kindWord(request.kind)} (same color and kind; name below)</option>
                  {plan.collections.map((c) => (
                    <option key={c.url} value={c.url}>
                      Existing: {c.name}{c.url === plan.sameFolderUrl ? " (same folder name, probably an earlier copy)" : ""}
                    </option>
                  ))}
                </select>
                {targetUrl === NEW && (
                  <>
                    <label style={{ marginTop: 10 }}>Name of the new {kindWord(request.kind)}</label>
                    <input value={newName} onChange={(e) => setNewName(e.target.value)} disabled={running} placeholder={plan.sourceName} />
                  </>
                )}
              </>
            )}

            {request.mode === "all" && allPlan && (
              <>
                <label style={{ marginTop: 10 }}>What to copy ({picked.size} of {allPlan.length})</label>
                {allPlan.length === 0 && <div style={{ fontSize: 13 }}>{sourceLabel} has no calendars or address books.</div>}
                <div style={{ maxHeight: 280, overflowY: "auto", border: "1px solid var(--border-strong)", borderRadius: 4, padding: "4px 8px" }}>
                  {allPlan.map((i) => (
                    <label key={i.url} className="copy-pick">
                      <input
                        type="checkbox"
                        checked={picked.has(i.url)}
                        disabled={running}
                        onChange={(e) => setPicked((was) => {
                          const next = new Set(was);
                          if (e.target.checked) next.add(i.url); else next.delete(i.url);
                          return next;
                        })}
                      />
                      <span className="copy-pick-name">{i.name} <span style={{ color: "var(--text-muted)" }}>({i.kind === "calendar" ? "calendar or list" : "address book"})</span></span>
                      <span className="copy-pick-where">{i.existingTargetUrl ? "into the existing one with its folder name" : "new"}</span>
                    </label>
                  ))}
                </div>
              </>
            )}

            {running && (
              <div style={{ marginTop: 14, fontSize: 13 }}>
                {syncingFirst
                  ? <div style={{ display: "flex", alignItems: "center", gap: 10 }}><span className="wait-ring" />Syncing {sourceLabel} first, so the copy has your latest changes…</div>
                  : <ProgressLine p={progress} />}
              </div>
            )}

            {error && <div style={{ color: "var(--danger, #d33)", fontSize: 13, marginTop: 10 }}>{error}</div>}
            {error && __ADDON__ && !running && (
              <div style={{ marginTop: 8 }}>
                <button onClick={allowAccess}>Allow access</button>
              </div>
            )}

            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 16 }}>
              <button onClick={onClose} disabled={running}>Cancel</button>
              <button onClick={run} disabled={!canRun}>{running ? "Copying…" : loading ? "Please wait…" : "Copy"}</button>
            </div>
          </>
        )}

        {outcomes && (
          <>
            <div style={{ maxHeight: 420, overflowY: "auto" }}>
              {outcomes.map((o, i) => <Outcome key={i} o={o} />)}
            </div>
            {syncNote && <p style={{ color: "var(--warn)", fontSize: 13 }}>{syncNote}</p>}
            <p style={{ color: "var(--text-muted)", fontSize: 12 }}>
              The copies now show under {targetLabel} after its sync. To see each item only once, right-click the old
              {request.mode === "one" && request.kind === "addressbook" ? " address book" : " list"} and choose Hide.
              {__ADDON__ ? "" : "The full report is also in sync.log."}
            </p>
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", alignItems: "center", marginTop: 8 }}>
              {copiedNote && <span style={{ fontSize: 12, color: "var(--text-muted)" }}>{copiedNote}</span>}
              <button onClick={async () => {
                try { await navigator.clipboard.writeText(reportText(outcomes)); setCopiedNote("Copied."); } catch { setCopiedNote("Couldn't copy."); }
              }}>Copy the report</button>
              <button onClick={onClose}>Close</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function ProgressLine({ p }: { p: CopyProgress | null }) {
  if (!p) return <div style={{ display: "flex", alignItems: "center", gap: 10 }}><span className="wait-ring" />Starting, please wait…</div>;
  const which = p.count && p.count > 1 ? `${p.collection} (${(p.index ?? 0) + 1} of ${p.count})` : p.collection ?? "";
  const step = p.phase === "reading" ? "reading the source"
    : p.phase === "creating" ? "making the new collection"
    : p.phase === "copying" ? `${p.done} of ${p.total} items`
    : p.phase === "checking" ? "checking both sides"
    : "done";
  const pct = p.phase === "copying" && p.total ? Math.round((p.done / p.total) * 100) : p.phase === "checking" || p.phase === "done" ? 100 : 0;
  return (
    <>
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        {p.phase !== "done" && <span className="wait-ring" />}
        <span>{which}{which ? ": " : ""}{step}</span>
      </div>
      <div style={{ height: 6, background: "var(--bg-field)", borderRadius: 3, marginTop: 6, overflow: "hidden" }}>
        <div style={{ width: `${pct}%`, height: "100%", background: "var(--accent, #4a8)" }} />
      </div>
    </>
  );
}

function Outcome({ o }: { o: CopyOutcome }) {
  if (!o.report) {
    return (
      <div style={{ marginBottom: 12 }}>
        <strong>{o.sourceName}</strong>
        <div style={{ color: "var(--danger, #d33)", fontSize: 13 }}>Could not run: {o.error}</div>
      </div>
    );
  }
  const r = o.report;
  const failed = r.items.filter((i) => i.status === "failed");
  const renamed = r.items.filter((i) => i.status !== "failed" && i.targetName);
  return (
    <div style={{ marginBottom: 12 }}>
      <strong>{o.sourceName}</strong>{r.createdTarget ? " (new on the target)" : " (into an existing one)"}
      <div style={{ fontSize: 13 }}>
        Copied {r.copied}, already there {r.already}, failed {r.failed}.
        {" "}Source: {r.sourceCount} item(s); target now: {r.targetCountAfter}.
      </div>
      <div style={{ fontSize: 13, color: r.complete ? "var(--text-muted)" : "var(--danger, #d33)" }}>
        {r.complete ? "✓ Every item is on the target." : `${r.missing} item(s) are not on the target.`}
        {o.linkedId ? "" : " (Couldn't add it to Daynizer; connect it in Settings.)"}
      </div>
      {failed.length > 0 && (
        <ul style={{ fontSize: 12, margin: "4px 0 0 0", paddingLeft: 18 }}>
          {failed.map((i) => <li key={i.name}><strong>{i.label ?? i.name}</strong>{i.label ? ` (${i.name})` : ""}: {i.reason}</li>)}
        </ul>
      )}
      {renamed.length > 0 && (
        <details style={{ fontSize: 12, marginTop: 4 }}>
          <summary>{renamed.length} copied under another file name (the target refused the original)</summary>
          <ul style={{ margin: 0, paddingLeft: 18 }}>
            {renamed.map((i) => <li key={i.name}>{i.label ?? i.name}: {i.name} → {i.targetName}</li>)}
          </ul>
        </details>
      )}
    </div>
  );
}
