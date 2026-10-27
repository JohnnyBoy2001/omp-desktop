/** Files tab: workspace tree + editable Monaco tabs (Ctrl+S, dirty markers, disk-change prompts). */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { Circle, Code2, Eye, EyeOff, FileSearch, FileText, FolderOpen, Save, X } from "lucide-react";
import { errorMessage, findVsCodeEditor, openInVsCode } from "../api";
import { fileName, joinPath, relativeTo } from "../paths";
import { editorKey, updatePanel, usePanelState, usePanesStore } from "../store";
import type { EditorTabRef } from "../store";
import { baseName, cwdKey, notify } from "../../state";
import { CodeEditor } from "../editor/CodeEditor";
import { closeDocument, openDocument, peekDocument, useDocument } from "../editor/documents";
import type { EditorDocument } from "../editor/documents";
import { treeMarks } from "../gitStatus";
import { useRepo } from "../repo";
import { FileTree } from "./FileTree";
import { openFileInFiles } from "./actions";
import { closeNavDocument, navSupported, runFileReferences } from "./lsp";
import { NavNoticeBanner, ReferencesPanel, ServerActivityLabel } from "./ReferencesPanel";
import { PaneEmpty } from "../PaneEmpty";
import { ContextMenu } from "../../shell/ContextMenu";
import type { MenuPoint } from "../../shell/ContextMenu";

type Props = { sessionKey: string; cwd: string | null };

const MIN_TREE = 120;

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const ENCODING_LABEL: Record<string, string> = {
  utf8: "UTF-8",
  utf8bom: "UTF-8 with BOM",
  utf16le: "UTF-16 LE",
  utf16be: "UTF-16 BE",
  windows1252: "Windows 1252",
};

function vsCode(editor: string, root: string, path?: string, line?: number, column?: number): void {
  openInVsCode(root, path, line, column).catch((err) => notify("error", `Could not open ${editor}`, errorMessage(err)));
}

function TabLabel({ tab, active, onSelect, onClose }: { tab: EditorTabRef; active: boolean; onSelect: () => void; onClose: () => void }) {
  const snap = useDocument(peekDocument(tab.root, tab.path));
  return (
    <div className={`rp-subtab${active ? " active" : ""}`} role="tab" aria-selected={active} title={joinPath(tab.root, tab.path)}>
      <button type="button" className="rp-subtab-label" onClick={onSelect} onAuxClick={(e) => e.button === 1 && onClose()}>
        {fileName(tab.path)}
      </button>
      <button type="button" className="icon-btn rp-subtab-close" title={snap.dirty ? "Unsaved changes — close" : "Close"} onClick={onClose}>
        {snap.dirty ? <Circle size={9} fill="currentColor" /> : <X size={12} />}
      </button>
    </div>
  );
}

function Banner({ doc }: { doc: EditorDocument }) {
  const snap = useDocument(doc);
  if (snap.conflict === "changed" || snap.conflict === "saveConflict") {
    return (
      <div className="rp-banner rp-banner-warn">
        <span>{snap.conflict === "changed" ? "This file changed on disk and you have unsaved edits." : "The file changed on disk since it was opened — save would overwrite it."}</span>
        <button type="button" className="btn btn-ghost" onClick={() => void doc.reload()}>Reload from disk</button>
        {snap.conflict === "saveConflict" ? (
          <button type="button" className="btn btn-ghost" onClick={() => void doc.save(true)}>Overwrite</button>
        ) : (
          <button type="button" className="btn btn-ghost" onClick={() => doc.keepMine()}>Keep my edits</button>
        )}
      </div>
    );
  }
  if (snap.conflict === "deleted") {
    return (
      <div className="rp-banner rp-banner-warn">
        <span>This file was deleted on disk. Saving will recreate it.</span>
        <button type="button" className="btn btn-ghost" onClick={() => doc.keepMine()}>OK</button>
      </div>
    );
  }
  if (snap.deleted) return <div className="rp-banner">Deleted on disk — Ctrl+S recreates it.</div>;
  if (snap.error && snap.status === "text") return <div className="rp-banner rp-banner-error">{snap.error}</div>;
  return null;
}

export function FilesTab({ sessionKey, cwd }: Props) {
  const panel = usePanelState(sessionKey);
  const { tabs, active, expanded, showIgnored, treeWidth } = panel.files;
  const [cursor, setCursor] = useState({ line: 1, column: 1 });
  const [closing, setClosing] = useState<EditorTabRef | null>(null);
  /** Files tree context menu: the file (root-relative), where it opens, and the row focus returns to. */
  const [fileMenu, setFileMenu] = useState<{ path: string; at: MenuPoint; opener: HTMLElement } | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const repoStatus = useRepo(cwd).status;
  const marks = useMemo(() => (cwd ? treeMarks(repoStatus, cwd) : null), [repoStatus, cwd]);

  const activeTab = tabs.find((t) => editorKey(t) === active) ?? tabs[tabs.length - 1] ?? null;
  const doc = activeTab ? openDocument(activeTab.root, activeTab.path) : null;
  const snap = useDocument(doc);
  const onCursor = useCallback((line: number, column: number) => setCursor({ line, column }), []);
  // "VS Code" until the lookup names the installed VS Code-family editor; with none installed, clicking reports it.
  const [editor, setEditor] = useState("VS Code");
  useEffect(() => {
    findVsCodeEditor().then(
      (name) => {
        if (name) setEditor(name);
      },
      () => {},
    );
  }, []);

  const setFiles = (patch: Partial<typeof panel.files>) =>
    updatePanel(sessionKey, (s) => ({ ...s, files: { ...s.files, ...patch } }));

  const toggleDir = (path: string) =>
    updatePanel(sessionKey, (s) => {
      const open = s.files.expanded.includes(path);
      const next = open ? s.files.expanded.filter((p) => p !== path && !p.startsWith(`${path}/`)) : [...s.files.expanded, path];
      return { ...s, files: { ...s.files, expanded: next } };
    });

  const finishClose = (tab: EditorTabRef) => {
    setClosing(null);
    updatePanel(sessionKey, (s) => {
      const key = editorKey(tab);
      const idx = s.files.tabs.findIndex((t) => editorKey(t) === key);
      const next = s.files.tabs.filter((t) => editorKey(t) !== key);
      const nextActive = s.files.active === key ? (next[Math.min(idx, next.length - 1)] ? editorKey(next[Math.min(idx, next.length - 1)]) : null) : s.files.active;
      return { ...s, files: { ...s.files, tabs: next, active: nextActive } };
    });
    // Models are shared by path across sessions: dispose only when no panel still shows the file.
    const abs = cwdKey(joinPath(tab.root, tab.path));
    const stillOpen = Object.values(usePanesStore.getState().sessions).some((s) =>
      s.files.tabs.some((t) => cwdKey(joinPath(t.root, t.path)) === abs),
    );
    const existing = peekDocument(tab.root, tab.path);
    if (!stillOpen && existing) closeDocument(existing);
    if (!stillOpen) closeNavDocument(joinPath(tab.root, tab.path));
  };

  const requestClose = (tab: EditorTabRef) => {
    if (peekDocument(tab.root, tab.path)?.snapshot.dirty) {
      setFiles({ active: editorKey(tab) });
      setClosing(tab);
    } else {
      finishClose(tab);
    }
  };

  const startResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    const body = bodyRef.current;
    if (!body) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const left = body.getBoundingClientRect().left;
    const max = Math.max(MIN_TREE, body.clientWidth * 0.7);
    const move = (ev: PointerEvent) => setFiles({ treeWidth: Math.round(Math.min(max, Math.max(MIN_TREE, ev.clientX - left))) });
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  if (!cwd) return <PaneEmpty icon={<FolderOpen size={22} />} title="No working folder">This session has no working directory.</PaneEmpty>;
  const activeRel = activeTab ? relativeTo(cwd, joinPath(activeTab.root, activeTab.path)) : null;

  return (
    <div className="rp-files" ref={bodyRef}>
      <div className="rp-files-tree" style={{ width: treeWidth }}>
        <div className="rp-toolbar">
          <span className="rp-toolbar-title" title={cwd}>{baseName(cwd)}</span>
          <button
            type="button"
            className="icon-btn"
            title={showIgnored ? "Hide git-ignored files" : "Show git-ignored files"}
            onClick={() => setFiles({ showIgnored: !showIgnored })}
          >
            {showIgnored ? <EyeOff size={14} /> : <Eye size={14} />}
          </button>
          <button type="button" className="icon-btn" title={`Open folder in ${editor}`} onClick={() => vsCode(editor, cwd)}>
            <Code2 size={14} />
          </button>
        </div>
        <FileTree
          key={`${cwd}|${showIgnored}`}
          root={cwd}
          showIgnored={showIgnored}
          expanded={expanded}
          activePath={activeRel}
          marks={marks}
          onToggleDir={toggleDir}
          onOpenFile={(path) => openFileInFiles(sessionKey, cwd, path)}
          onFileMenu={(path, at, opener) => {
            if (!navSupported(path)) return false;
            setFileMenu({ path, at, opener });
            return true;
          }}
        />
        {fileMenu ? (
          <ContextMenu
            label="File actions"
            at={fileMenu.at}
            onClose={(restoreFocus) => {
              if (restoreFocus) fileMenu.opener.focus();
              setFileMenu(null);
            }}
          >
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="ctx-item"
              onClick={() => {
                fileMenu.opener.focus();
                setFileMenu(null);
                runFileReferences(sessionKey, cwd, fileMenu.path);
              }}
            >
              <FileSearch size={14} />
              <span>Find files that use this file</span>
            </button>
          </ContextMenu>
        ) : null}
      </div>
      <div className="rp-splitter" onPointerDown={startResize} role="separator" aria-orientation="vertical" />
      <div className="rp-files-editor">
        <div className="rp-subtabs" role="tablist">
          {tabs.map((tab) => (
            <TabLabel
              key={editorKey(tab)}
              tab={tab}
              active={tab === activeTab}
              onSelect={() => setFiles({ active: editorKey(tab) })}
              onClose={() => requestClose(tab)}
            />
          ))}
        </div>
        {closing && doc && editorKey(closing) === editorKey(activeTab ?? closing) ? (
          <div className="rp-banner rp-banner-warn">
            <span>Save changes to {fileName(closing.path)} before closing?</span>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void doc.save().then((ok) => ok && finishClose(closing))}
            >
              Save
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => finishClose(closing)}>Don't save</button>
            <button type="button" className="btn btn-ghost" onClick={() => setClosing(null)}>Cancel</button>
          </div>
        ) : null}
        {doc && activeTab ? (
          <>
            <Banner doc={doc} />
            <NavNoticeBanner sessionKey={sessionKey} />
            {snap.status === "text" ? (
              <CodeEditor doc={doc} ready={snap.status === "text"} nav={{ sessionKey, root: cwd }} onCursor={onCursor} />
            ) : (
              <div className="rp-empty">
                {snap.status === "loading" && "Loading…"}
                {snap.status === "binary" && `Binary file (${formatSize(snap.size)}) — not shown.`}
                {snap.status === "tooLarge" && `File too large to edit here (${formatSize(snap.size)}).`}
                {snap.status === "error" && (snap.error ?? "Could not open the file.")}
                {snap.status !== "loading" ? (
                  <button type="button" className="btn" onClick={() => vsCode(editor, activeTab.root, activeTab.path)}>
                    Open in {editor}
                  </button>
                ) : null}
              </div>
            )}
            <div className="rp-statusbar">
              <span className="rp-status-path" title={doc.absPath}>{activeTab.path}</span>
              <ServerActivityLabel path={doc.absPath} />
              {snap.status === "text" ? (
                <>
                  <span>Ln {cursor.line}, Col {cursor.column}</span>
                  <span>{ENCODING_LABEL[snap.encoding] ?? snap.encoding}</span>
                  <span>{snap.eol === "crlf" ? "CRLF" : "LF"}</span>
                  <button type="button" className="icon-btn" title="Save (Ctrl+S)" disabled={!snap.dirty || snap.saving} onClick={() => void doc.save()}>
                    <Save size={13} />
                  </button>
                </>
              ) : null}
              <button
                type="button"
                className="btn btn-ghost rp-status-btn"
                title={`Open this file in ${editor} at the cursor`}
                onClick={() => vsCode(editor, activeTab.root, activeTab.path, cursor.line, cursor.column)}
              >
                <Code2 size={13} /> Open in {editor}
              </button>
            </div>
          </>
        ) : (
          <PaneEmpty icon={<FileText size={22} />} title="No file open">
            Pick a file in the tree to view or edit it.
          </PaneEmpty>
        )}
        <ReferencesPanel sessionKey={sessionKey} editorName={editor} />
      </div>
    </div>
  );
}
