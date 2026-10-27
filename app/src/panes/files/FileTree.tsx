/** Lazy, gitignore-aware workspace tree for the Files tab. Keyed by root + filter by the parent. */
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ChevronDown, ChevronRight, File, Folder, FolderOpen, Link } from "lucide-react";
import { errorMessage, fsApi } from "../api";
import type { DirEntry } from "../api";
import type { TreeMarks } from "../gitStatus";
import { parentDir, relativeTo } from "../paths";
import { subscribeFs } from "../watch";
import { cwdKey } from "../../state";

type DirState = { entries: DirEntry[]; truncated: boolean; error: string | null };

type Props = {
  root: string;
  showIgnored: boolean;
  expanded: string[];
  /** Root-relative path of the active editor file (highlighted). */
  activePath: string | null;
  /** Git changes under the root (null outside a repository or when clean). */
  marks: TreeMarks | null;
  onToggleDir: (path: string) => void;
  onOpenFile: (path: string) => void;
  /**
   * Right-click, or the context-menu key / Shift+F10, on a file row: `at` is where its menu opens, `opener` the row
   * (focus returns there). Returns whether a menu opens (otherwise the event is left alone).
   */
  onFileMenu: (path: string, at: { x: number; y: number }, opener: HTMLElement) => boolean;
};

const RELIST_DEBOUNCE_MS = 250;

export function FileTree({ root, showIgnored, expanded, activePath, marks, onToggleDir, onOpenFile, onFileMenu }: Props) {
  const [dirs, setDirs] = useState<Record<string, DirState>>({});
  const dirsRef = useRef(dirs);
  dirsRef.current = dirs;
  /** Directories with a listing request in flight (avoids duplicate first loads). */
  const inflight = useRef(new Set<string>());

  const loadDir = useCallback(
    (dir: string) => {
      inflight.current.add(dir);
      fsApi
        .list(root, dir, showIgnored)
        .then((listing) => {
          setDirs((prev) => ({ ...prev, [dir]: { entries: listing.entries, truncated: listing.truncated, error: null } }));
        })
        .catch((err) => {
          setDirs((prev) => ({ ...prev, [dir]: { entries: [], truncated: false, error: errorMessage(err) } }));
        })
        .finally(() => inflight.current.delete(dir));
    },
    [root, showIgnored],
  );

  // Load the root and every expanded directory not loaded yet.
  useEffect(() => {
    for (const dir of ["", ...expanded]) if (!(dir in dirs) && !inflight.current.has(dir)) loadDir(dir);
  }, [dirs, expanded, loadDir]);

  // Re-list loaded directories whose children changed on disk.
  useEffect(() => {
    let pending = new Set<string>();
    let timer: number | undefined;
    const flush = () => {
      const loaded = dirsRef.current;
      for (const dir of pending) if (dir in loaded) loadDir(dir);
      pending = new Set();
    };
    const unsubscribe = subscribeFs((change) => {
      if (change.overflow && relativeTo(change.root, root) !== null) {
        Object.keys(dirsRef.current).forEach((dir) => pending.add(dir));
      }
      for (const abs of change.paths) {
        const rel = relativeTo(root, abs);
        if (rel === null || rel === "") continue;
        pending.add(parentDir(rel));
        pending.add(rel); // a directory itself may have been replaced
      }
      if (pending.size === 0) return;
      clearTimeout(timer);
      timer = setTimeout(flush, RELIST_DEBOUNCE_MS);
    });
    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, [root, loadDir]);

  const expandedSet = new Set(expanded);
  const activeKey = activePath === null ? null : cwdKey(activePath);

  const renderDir = (dir: string, depth: number): ReactNode[] => {
    const state = dirs[dir];
    if (!state) return [<div key={`${dir}/…`} className="rp-tree-row faint" style={{ paddingLeft: 8 + depth * 14 }}>Loading…</div>];
    if (state.error) {
      return [<div key={`${dir}/!`} className="rp-tree-row rp-error" style={{ paddingLeft: 8 + depth * 14 }} title={state.error}>{state.error}</div>];
    }
    const rows: ReactNode[] = [];
    for (const entry of state.entries) {
      const isDir = entry.kind === "dir";
      const open = isDir && expandedSet.has(entry.path);
      const key = entry.path.toLowerCase();
      const code = marks?.files.get(key) ?? null;
      const tone = code?.tone ?? (isDir ? marks?.dirs.get(key) : undefined);
      rows.push(
        <button
          key={entry.path}
          type="button"
          className={`rp-tree-row${!isDir && activeKey === cwdKey(entry.path) ? " active" : ""}`}
          style={{ paddingLeft: 8 + depth * 14 }}
          title={code ? `${entry.path} — ${code.label}` : entry.path}
          onClick={() => (isDir ? onToggleDir(entry.path) : onOpenFile(entry.path))}
          onContextMenu={(e) => {
            if (!isDir && onFileMenu(entry.path, { x: e.clientX, y: e.clientY }, e.currentTarget)) e.preventDefault();
          }}
          onKeyDown={(e) => {
            if (isDir || (e.key !== "ContextMenu" && !(e.key === "F10" && e.shiftKey))) return;
            const rect = e.currentTarget.getBoundingClientRect();
            if (onFileMenu(entry.path, { x: rect.left + 24, y: rect.bottom }, e.currentTarget)) e.preventDefault();
          }}
        >
          {isDir ? (open ? <ChevronDown size={12} /> : <ChevronRight size={12} />) : <span className="rp-tree-spacer" />}
          {isDir ? (open ? <FolderOpen size={14} /> : <Folder size={14} />) : <File size={14} />}
          <span className={`rp-tree-name${tone ? ` tone-${tone}` : ""}`}>{entry.name}</span>
          {entry.link ? <Link size={11} className="faint" /> : null}
          {code ? (
            <span className={`rp-tree-git tone-${code.tone}`} aria-label={code.label}>{code.letter}</span>
          ) : tone ? (
            <span className={`rp-tree-git-dot tone-${tone}`} aria-label="Contains changes" />
          ) : null}
        </button>,
      );
      if (open) rows.push(...renderDir(entry.path, depth + 1));
    }
    if (state.truncated) {
      rows.push(
        <div key={`${dir}/+`} className="rp-tree-row faint" style={{ paddingLeft: 8 + depth * 14 }}>
          Directory truncated (too many entries)
        </div>,
      );
    }
    if (state.entries.length === 0 && depth === 0) {
      rows.push(<div key="empty" className="rp-tree-row faint">Empty folder</div>);
    }
    return rows;
  };

  return <div className="rp-tree" role="tree">{renderDir("", 0)}</div>;
}
