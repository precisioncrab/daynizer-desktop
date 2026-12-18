import { useRef, useState } from "react";
import { readBackupZip } from "../cleanup/lib/unzip.js";

interface Found {
  books: { name: string; vcf: string; count: number }[];
  lists: { name: string; ics: string; count: number }[];
}
type Result = Awaited<ReturnType<Window["api"]["backup"]["restore"]>>;

interface Props {
  onClose: () => void;
  /** After a restore, so the new address books and lists show. */
  onRestored: () => void;
}

/** File > Restore from backup...: reads a "Back up everything" .zip (or any
 *  .zip of .vcf and .ics files) and brings back the address books and lists
 *  picked, each as a new one on this computer. Nothing already here changes. */
export default function RestoreBackupModal({ onClose, onRestored }: Props) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [fileName, setFileName] = useState("");
  const [found, setFound] = useState<Found | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Result | null>(null);

  async function open(file: File) {
    setError(null);
    setResult(null);
    setFound(null);
    setFileName(file.name);
    try {
      const f: Found = await readBackupZip(new Uint8Array(await file.arrayBuffer()));
      if (!f.books.length && !f.lists.length) throw new Error("This .zip has no address books (.vcf) or lists (.ics) in it.");
      setFound(f);
      setPicked(new Set([...f.books.map((_, i) => `b${i}`), ...f.lists.map((_, i) => `l${i}`)]));
    } catch (e: any) {
      setError(e?.message || String(e));
    }
  }

  async function restore() {
    if (!found) return;
    setBusy(true);
    setError(null);
    try {
      const r = await window.api.backup.restore({
        books: found.books.filter((_, i) => picked.has(`b${i}`)).map(({ name, vcf }) => ({ name, vcf })),
        lists: found.lists.filter((_, i) => picked.has(`l${i}`)).map(({ name, ics }) => ({ name, ics }))
      });
      setResult(r);
      onRestored();
    } catch (e: any) {
      setError(e?.message || String(e));
    } finally {
      setBusy(false);
    }
  }

  const toggle = (key: string) => setPicked((s) => {
    const next = new Set(s);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  const row = (key: string, name: string, detail: string) => (
    <label key={key} style={{ display: "flex", gap: 8, alignItems: "center", margin: "4px 0", fontWeight: "normal" }}>
      <input type="checkbox" checked={picked.has(key)} onChange={() => toggle(key)} disabled={busy || !!result} />
      <span>{name}</span>
      <span style={{ color: "var(--text-muted)", fontSize: 12 }}>{detail}</span>
    </label>
  );

  return (
    <div className="overlay" onClick={onClose}>
      <div className="settings-modal" style={{ position: "relative", maxWidth: 480 }} onClick={(e) => e.stopPropagation()}>
        <button className="modal-close" onClick={onClose}>×</button>
        <h2>Restore from backup</h2>

        <p style={{ color: "var(--text-muted)", fontSize: 13, marginTop: 0 }}>
          Pick a backup <code>.zip</code> (File &gt; Back up everything… makes one). Each address book and list in it
          comes back as a new one on this computer, named like the file; nothing already here changes. Settings can
          link one to a server later. If the originals are still on that server, choose a new address book or calendar
          there, or you'll have two of each.
        </p>

        <input
          ref={fileRef}
          type="file"
          accept=".zip,application/zip"
          style={{ display: "none" }}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) open(file);
          }}
        />

        {found && (
          <div style={{ marginTop: 6 }}>
            <div style={{ fontSize: 13, color: "var(--text-2)", marginBottom: 6 }}>In {fileName}:</div>
            {found.books.length > 0 && <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 8 }}>Address books</div>}
            {found.books.map((b, i) => row(`b${i}`, b.name, `${b.count} contact(s)`))}
            {found.lists.length > 0 && <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 8 }}>Lists and calendars</div>}
            {found.lists.map((l, i) => row(`l${i}`, l.name, `${l.count} task(s) and event(s)`))}
          </div>
        )}

        {error && <div style={{ color: "var(--danger)", marginTop: 12, fontSize: 13 }}>{error}</div>}

        {result && (
          <div style={{ marginTop: 14, background: "var(--bg-field)", borderRadius: 6, padding: "10px 12px", fontSize: 13, color: "var(--text-2)" }}>
            {result.books.map((b) => <div key={b.id}>Address book {b.name}: {b.contacts} contact(s).</div>)}
            {result.lists.map((l) => (
              <div key={l.id}>
                List {l.name}: {l.tasks} task(s), {l.events} event(s){l.skipped ? `, ${l.skipped} item(s) that couldn't be read were left out` : ""}.
              </div>
            ))}
          </div>
        )}

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 18 }}>
          <button onClick={onClose}>{result ? "Done" : "Cancel"}</button>
          {!result && (
            found ? (
              <button className="primary" onClick={restore} disabled={busy || picked.size === 0}>
                {busy ? "Restoring…" : "Restore"}
              </button>
            ) : (
              <button className="primary" onClick={() => fileRef.current?.click()}>Choose .zip…</button>
            )
          )}
        </div>
      </div>
    </div>
  );
}
