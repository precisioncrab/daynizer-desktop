import { useEffect, useRef, useState } from "react";
import { SavedView } from "../views";
import { ThemePref } from "../theme";

interface MenuItem {
  label: string;
  hint?: string;
  onClick?: () => void;
  disabled?: boolean;
  /** Radio-style check mark (View > Theme). */
  checked?: boolean;
  /** Opens to the side on hover (View > Saved Views). */
  submenu?: MenuItem[];
  separator?: boolean;
}
interface Menu {
  title: string;
  items: MenuItem[];
  /** A top item with no list: clicking it runs this at once (Sync, 2026-11-14). */
  onClick?: () => void;
}

interface Props {
  onNewTask: () => void;
  onNewList: () => void;
  onBackup: () => void;
  onRestore: () => void;
  onUndo: () => void;
  onSettings: () => void;
  onSearch: () => void;
  onAbout: () => void;
  onSync: () => void;
  onSetView: (v: "tasks" | "calendar" | "contacts") => void;
  onFilters: () => void;
  onContactsSidebar: () => void;
  onMoreApps: () => void;
  savedViews: SavedView[];
  onApplyView: (v: SavedView) => void;
  onSaveView: () => void;
  theme: ThemePref;
  onSetTheme: (t: ThemePref) => void;
  syncing: boolean;
}

/** File / Edit / View / Account / Sync menu bar for the Thunderbird add-on,
 *  which has no native application menu (that was Electron-only). Every item
 *  calls a function already living in App.tsx, mirroring electron/main.ts's
 *  buildMenu(). Rendered only in the add-on (see isAddon in App.tsx). */
export default function AddonMenuBar(props: Props) {
  const [open, setOpen] = useState<string | null>(null);
  const [openSub, setOpenSub] = useState<string | null>(null);
  const barRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function handler(e: MouseEvent) {
      if (barRef.current && !barRef.current.contains(e.target as Node)) setOpen(null);
    }
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);
  useEffect(() => { setOpenSub(null); }, [open]);

  const savedViewItems: MenuItem[] = [
    { label: "Save Current View…", onClick: props.onSaveView },
    { label: "", separator: true },
    ...(props.savedViews.length
      ? props.savedViews.map((v) => ({ label: v.name, onClick: () => props.onApplyView(v) }))
      : [{ label: "No saved views yet", disabled: true }])
  ];

  const themeItems: MenuItem[] = ([
    ["system", "Match System"],
    ["light", "Light Mode"],
    ["dark", "Dark Mode"]
  ] as [ThemePref, string][]).map(([t, label]) => ({ label, checked: props.theme === t, onClick: () => props.onSetTheme(t) }));

  const menus: Menu[] = [
    {
      title: "File",
      items: [
        { label: "New Task", hint: "Ctrl+N", onClick: props.onNewTask },
        { label: "New List", hint: "Ctrl+Shift+N", onClick: props.onNewList },
        { label: "Back up everything…", onClick: props.onBackup },
        { label: "Restore from backup…", onClick: props.onRestore }
      ]
    },
    {
      title: "Edit",
      items: [
        { label: "Undo", hint: "Ctrl+Z", onClick: props.onUndo },
        { label: "Cut", hint: "Ctrl+X", onClick: () => { try { document.execCommand("cut"); } catch { /* ignore */ } } },
        { label: "Copy", hint: "Ctrl+C", onClick: () => { try { document.execCommand("copy"); } catch { /* ignore */ } } },
        { label: "Paste", hint: "Ctrl+V", onClick: () => { try { document.execCommand("paste"); } catch { /* ignore */ } } },
        { label: "Select All", hint: "Ctrl+A", onClick: () => { try { document.execCommand("selectAll"); } catch { /* ignore */ } } },
        { label: "Settings…", hint: "Ctrl+,", onClick: props.onSettings }
      ]
    },
    {
      title: "View",
      items: [
        { label: "Tasks", onClick: () => props.onSetView("tasks") },
        { label: "Calendar", onClick: () => props.onSetView("calendar") },
        { label: "Contacts", onClick: () => props.onSetView("contacts") },
        { label: "", separator: true },
        { label: "Filters…", onClick: props.onFilters },
        { label: "Contacts Sidebar…", onClick: props.onContactsSidebar },
        { label: "Saved Views", submenu: savedViewItems },
        { label: "Theme", submenu: themeItems },
        { label: "", separator: true },
        { label: "Find / Search", hint: "Ctrl+F", onClick: props.onSearch },
        { label: "More from Precision Crab…", onClick: props.onMoreApps },
        { label: "About", onClick: props.onAbout }
      ]
    },
    {
      title: "Account",
      items: [{ label: "CalDAV / CardDAV Accounts…", onClick: props.onSettings }]
    },
    {
      title: props.syncing ? "Syncing…" : "Sync",
      items: [],
      onClick: props.onSync
    }
  ];

  function renderItems(items: MenuItem[], keyPrefix: string, nested = false) {
    return items.map((item, i) => {
      const key = `${keyPrefix}-${i}`;
      if (item.separator) return <div key={key} className="menu-separator" />;
      if (item.submenu) {
        return (
          <div
            key={key}
            className="menu-dropdown-item has-submenu"
            onMouseEnter={() => setOpenSub(item.label)}
            onClick={() => setOpenSub(openSub === item.label ? null : item.label)}
          >
            <span>{item.label}</span>
            <span className="menu-hint">▸</span>
            {openSub === item.label && (
              <div className="menu-dropdown menu-submenu" onClick={(e) => e.stopPropagation()}>
                {renderItems(item.submenu, key, true)}
              </div>
            )}
          </div>
        );
      }
      return (
        <div
          key={key}
          className={`menu-dropdown-item ${item.disabled ? "disabled" : ""}`}
          onMouseEnter={nested ? undefined : () => setOpenSub(null)}
          onClick={() => { if (item.disabled) return; item.onClick?.(); setOpen(null); }}
        >
          <span>{item.checked !== undefined && <span className="menu-check">{item.checked ? "✓" : ""}</span>}{item.label}</span>
          {item.hint && <span className="menu-hint">{item.hint}</span>}
        </div>
      );
    });
  }

  return (
    <div className="menu-bar" ref={barRef}>
      {menus.map((menu) => (
        <div className="menu-bar-item" key={menu.title}>
          <button
            className={`menu-bar-title ${open === menu.title ? "active" : ""}`}
            onClick={() => {
              if (menu.onClick) { setOpen(null); menu.onClick(); return; }
              setOpen(open === menu.title ? null : menu.title);
            }}
            onMouseEnter={() => { if (open) setOpen(menu.onClick ? null : menu.title); }}
            title={menu.onClick ? "Sync now" : undefined}
          >
            {menu.title}
          </button>
          {open === menu.title && menu.items.length > 0 && (
            <div className="menu-dropdown">{renderItems(menu.items, menu.title)}</div>
          )}
        </div>
      ))}
    </div>
  );
}
