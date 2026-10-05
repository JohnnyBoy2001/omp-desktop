/** Monaco diff of one changed file (base vs working tree) with per-hunk discard from the gutter. */
import { useEffect, useRef, useState } from "react";
import type { editor } from "monaco-editor";
import { errorMessage, fsApi, gitApi } from "../api";
import type { DiffBase, FileDiff, StatusEntry } from "../api";
import { joinPath } from "../paths";
import { subscribeFs } from "../watch";
import { cwdKey } from "../../state";
import { useMonaco } from "../editor/monaco";

type Props = {
  repoRoot: string;
  entry: StatusEntry;
  base: DiffBase;
  /** Bumped by the parent when git status refreshed (the file may have changed). */
  statusStamp: string;
  onChanged: () => void;
};

type Hunk = editor.ILineChange;

/** Modified-side line the hunk's gutter action sits on. */
function anchorLine(change: Hunk): number {
  // A pure deletion reports the modified line it follows (0 = top of file).
  return Math.max(1, change.modifiedStartLineNumber);
}

/** Working-tree text with one hunk reverted to the base side (line numbers per Monaco ILineChange). */
export function revertHunk(original: string, modified: string, change: Hunk): string {
  const o = original.split("\n");
  const m = modified.split("\n");
  const baseLines = change.originalEndLineNumber === 0 ? [] : o.slice(change.originalStartLineNumber - 1, change.originalEndLineNumber);
  if (change.modifiedEndLineNumber === 0) {
    // Pure deletion: re-insert the base lines after modified line `modifiedStartLineNumber`.
    return [...m.slice(0, change.modifiedStartLineNumber), ...baseLines, ...m.slice(change.modifiedStartLineNumber)].join("\n");
  }
  return [...m.slice(0, change.modifiedStartLineNumber - 1), ...baseLines, ...m.slice(change.modifiedEndLineNumber)].join("\n");
}

function sideText(side: FileDiff["original"]): string | null {
  if (side.kind === "text") return side.text;
  if (side.kind === "missing") return "";
  return null;
}

function describeSide(side: FileDiff["original"], label: string): string | null {
  if (side.kind === "binary") return `${label}: binary file (${side.size} bytes)`;
  if (side.kind === "tooLarge") return `${label}: too large to diff (${side.size} bytes)`;
  return null;
}

export function DiffView({ repoRoot, entry, base, statusStamp, onChanged }: Props) {
  const monaco = useMonaco();
  const container = useRef<HTMLDivElement>(null);
  const editorRef = useRef<editor.IStandaloneDiffEditor | null>(null);
  const [diff, setDiff] = useState<FileDiff | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hunks, setHunks] = useState<Hunk[]>([]);
  const [pendingHunk, setPendingHunk] = useState<Hunk | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const pendingRef = useRef(setPendingHunk);
  const hunksRef = useRef<Hunk[]>([]);
  hunksRef.current = hunks;

  // Fetch both sides.
  useEffect(() => {
    let cancelled = false;
    gitApi
      .diff(repoRoot, entry.path, entry.origPath, base)
      .then((d) => {
        if (cancelled) return;
        setDiff(d);
        setError(null);
      })
      .catch((err) => !cancelled && setError(errorMessage(err)));
    return () => {
      cancelled = true;
    };
  }, [repoRoot, entry.path, entry.origPath, base, statusStamp, reloadTick]);

  // Refetch when the file itself changes on disk.
  useEffect(() => {
    const abs = cwdKey(joinPath(repoRoot, entry.path));
    return subscribeFs((change) => {
      if (change.paths.some((p) => cwdKey(p) === abs)) setReloadTick((t) => t + 1);
    });
  }, [repoRoot, entry.path]);

  // One diff editor for the view's lifetime.
  useEffect(() => {
    if (!monaco || !container.current) return;
    const fontFamily = getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim();
    const instance = monaco.editor.createDiffEditor(container.current, {
      readOnly: true,
      originalEditable: false,
      automaticLayout: true,
      renderMarginRevertIcon: false,
      useInlineViewWhenSpaceIsLimited: true,
      renderSideBySideInlineBreakpoint: 700,
      minimap: { enabled: false },
      glyphMargin: true,
      scrollBeyondLastLine: false,
      fontSize: 13,
      fontFamily: fontFamily || undefined,
      hideUnchangedRegions: { enabled: true, contextLineCount: 3, minimumLineCount: 6, revealLineCount: 20 },
    });
    const modifiedEditor = instance.getModifiedEditor();
    modifiedEditor.updateOptions({ glyphMargin: true });
    modifiedEditor.onMouseDown((e) => {
      if (e.target.type !== monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN) return;
      const line = e.target.position?.lineNumber;
      const hunk = hunksRef.current.find((h) => anchorLine(h) === line);
      if (hunk) pendingRef.current(hunk);
    });
    instance.onDidUpdateDiff(() => setHunks(instance.getLineChanges() ?? []));
    editorRef.current = instance;
    return () => {
      const model = instance.getModel();
      instance.dispose();
      model?.original.dispose();
      model?.modified.dispose();
      editorRef.current = null;
    };
  }, [monaco]);

  // Swap models when the diff content changes.
  useEffect(() => {
    const instance = editorRef.current;
    if (!monaco || !instance || !diff) return;
    const original = sideText(diff.original);
    const modified = sideText(diff.modified);
    // The parent keys this view by file, so a previous model is the same file: keep the scroll.
    const previous = instance.getModel();
    const viewState = previous ? instance.saveViewState() : null;
    if (original === null || modified === null) {
      instance.setModel(null);
    } else {
      const uriFor = (side: string) => monaco.Uri.from({ scheme: "omp-diff", path: `/${side}/${Date.now()}/${entry.path}` });
      const originalModel = monaco.editor.createModel(original, undefined, uriFor("base"));
      const modifiedModel = monaco.editor.createModel(modified, undefined, uriFor("worktree"));
      instance.setModel({ original: originalModel, modified: modifiedModel });
      if (viewState) instance.restoreViewState(viewState);
    }
    previous?.original.dispose();
    previous?.modified.dispose();
    setPendingHunk(null);
  }, [diff, monaco, entry.path]);

  // Gutter markers on each hunk's first line.
  useEffect(() => {
    const instance = editorRef.current;
    if (!monaco || !instance || !diff || diff.version === null) return;
    const modifiedEditor = instance.getModifiedEditor();
    const decorations = modifiedEditor.createDecorationsCollection(
      hunks.map((h) => ({
        range: new monaco.Range(anchorLine(h), 1, anchorLine(h), 1),
        options: { glyphMarginClassName: "rp-glyph-discard", glyphMarginHoverMessage: { value: "Discard this change" } },
      })),
    );
    return () => decorations.clear();
  }, [hunks, monaco, diff]);

  const discardHunk = async (hunk: Hunk) => {
    setPendingHunk(null);
    if (!diff || diff.modified.kind !== "text" || diff.version === null) return;
    const original = sideText(diff.original) ?? "";
    const next = revertHunk(original, diff.modified.text, hunk);
    try {
      await fsApi.write(repoRoot, entry.path, next, diff.modified.eol, diff.modified.encoding, diff.version);
      onChanged();
      setReloadTick((t) => t + 1);
    } catch (err) {
      setError(`Could not discard the change: ${errorMessage(err)}`);
      setReloadTick((t) => t + 1);
    }
  };

  const goTo = (direction: "next" | "previous") => editorRef.current?.goToDiff(direction);
  const notice = diff ? (describeSide(diff.original, "Base") ?? describeSide(diff.modified, "Working tree")) : null;

  return (
    <div className="rp-diff">
      <div className="rp-toolbar rp-diff-toolbar">
        <span className="faint">
          {hunks.length} change{hunks.length === 1 ? "" : "s"}
          {diff?.version !== null && hunks.length > 0 ? " · click ↶ in the gutter to discard one" : ""}
        </span>
        <span className="rp-spacer" />
        <button type="button" className="btn btn-ghost" disabled={hunks.length === 0} onClick={() => goTo("previous")}>
          Prev
        </button>
        <button type="button" className="btn btn-ghost" disabled={hunks.length === 0} onClick={() => goTo("next")}>
          Next
        </button>
      </div>
      {pendingHunk ? (
        <div className="rp-banner rp-banner-warn">
          <span>
            Discard the change at line {anchorLine(pendingHunk)}? The working-tree file is rewritten to match{" "}
            {base === "head" ? "HEAD" : "the index"} for these lines.
          </span>
          <button type="button" className="btn btn-primary" onClick={() => void discardHunk(pendingHunk)}>Discard</button>
          <button type="button" className="btn btn-ghost" onClick={() => setPendingHunk(null)}>Cancel</button>
        </div>
      ) : null}
      {error ? <div className="rp-banner rp-banner-error">{error}</div> : null}
      {notice ? <div className="rp-empty">{notice}</div> : null}
      <div ref={container} className="rp-monaco" data-keyscope="local" hidden={notice !== null} />
    </div>
  );
}

