/** Monaco diff of one changed file (base vs working tree) with per-hunk discard from the gutter. */
import { useEffect, useRef, useState } from "react";
import type { editor } from "monaco-editor";
import { errorMessage, fsApi, gitApi } from "../api";
import type { DiffBase, DiffSide, FileDiff } from "../api";
import { joinPath } from "../paths";
import { subscribeFs } from "../watch";
import { cwdKey } from "../../state";
import { useMonaco } from "../editor/monaco";

/** Where the base side comes from. */
export type DiffSource =
  /** HEAD or the index vs the working tree: hunks can be discarded. */
  | { kind: "worktree"; base: DiffBase }
  /** The file at the branch's merge base vs the working tree (pull request view): read-only. */
  | { kind: "branch"; mergeBase: string };

type Props = {
  repoRoot: string;
  path: string;
  /** Source path of a rename (the base side is read from it). */
  origPath: string | null;
  source: DiffSource;
  /** Bumped by the parent after every git status refresh (agent turn end, file change, manual refresh). */
  refreshKey: number;
  onChanged: () => void;
};

type Hunk = editor.ILineChange;

/**
 * Diff computation state of the models currently shown: `computing` until Monaco's worker reports a result for
 * them, `failed` when it never did (or reported nothing for differing texts) even after a fresh retry.
 */
type Phase = "computing" | "ready" | "failed";

/** How long Monaco's diff worker may take before the view model is recreated (then reported as failed). */
const DIFF_TIMEOUT_MS = 8000;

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

function sideText(side: DiffSide): string | null {
  if (side.kind === "text") return side.text;
  if (side.kind === "missing") return "";
  return null;
}

function describeSide(side: DiffSide, label: string): string | null {
  if (side.kind === "binary") return `${label}: binary file (${side.size} bytes)`;
  if (side.kind === "tooLarge") return `${label}: too large to diff (${side.size} bytes)`;
  return null;
}

function sameSide(a: DiffSide, b: DiffSide): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "text" && b.kind === "text") return a.text === b.text && a.eol === b.eol && a.encoding === b.encoding;
  if ((a.kind === "binary" || a.kind === "tooLarge") && (b.kind === "binary" || b.kind === "tooLarge")) return a.size === b.size;
  return true;
}

const EOL_LABEL = { lf: "LF", crlf: "CRLF" } as const;

/** What changed when both sides hold the same text (line endings or encoding only). */
function metadataChange(diff: FileDiff): string | null {
  const { original: o, modified: m } = diff;
  if (o.kind !== "text" || m.kind !== "text") return null;
  if (o.eol !== m.eol) return `Only line endings changed (${EOL_LABEL[o.eol]} → ${EOL_LABEL[m.eol]}).`;
  if (o.encoding !== m.encoding) return "Only the file encoding changed.";
  return "No content changes.";
}

export function DiffView({ repoRoot, path, origPath, source, refreshKey, onChanged }: Props) {
  const monaco = useMonaco();
  const container = useRef<HTMLDivElement>(null);
  const editorRef = useRef<editor.IStandaloneDiffEditor | null>(null);
  /** View model currently shown; owned here (Monaco only disposes view models it created itself). */
  const viewModelRef = useRef<editor.IDiffEditorViewModel | null>(null);
  const [diff, setDiff] = useState<FileDiff | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hunks, setHunks] = useState<Hunk[]>([]);
  const [phase, setPhase] = useState<Phase>("computing");
  const [pendingHunk, setPendingHunk] = useState<Hunk | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  /** Bumped to rebuild the view model for unchanged content (diff retry). */
  const [recomputeTick, setRecomputeTick] = useState(0);
  /** Content whose one automatic retry has been used. */
  const retriedFor = useRef<FileDiff | null>(null);
  const pendingRef = useRef(setPendingHunk);
  const hunksRef = useRef<Hunk[]>([]);
  hunksRef.current = hunks;
  const mergeBase = source.kind === "branch" ? source.mergeBase : null;
  const base = source.kind === "worktree" ? source.base : "head";
  /** Branch diffs are read-only: their base is a commit, not what discarding restores. */
  const discardable = mergeBase === null;
  const discardableRef = useRef(discardable);
  discardableRef.current = discardable;

  // Fetch both sides; refetched after every status refresh and on changes to the file itself.
  useEffect(() => {
    let cancelled = false;
    (mergeBase === null ? gitApi.diff(repoRoot, path, origPath, base) : gitApi.branchDiff(repoRoot, mergeBase, path, origPath))
      .then((d) => {
        if (cancelled) return;
        // Status refreshes refetch on every file change in the repo: keep what is shown when nothing changed.
        setDiff((prev) =>
          prev && prev.version === d.version && sameSide(prev.original, d.original) && sameSide(prev.modified, d.modified)
            ? prev
            : d,
        );
        setError(null);
      })
      .catch((err) => !cancelled && setError(errorMessage(err)));
    return () => {
      cancelled = true;
    };
  }, [repoRoot, path, origPath, base, mergeBase, refreshKey, reloadTick]);
  // Refetch when the file itself changes on disk.
  useEffect(() => {
    const abs = cwdKey(joinPath(repoRoot, path));
    return subscribeFs((change) => {
      if (change.paths.some((p) => cwdKey(p) === abs)) setReloadTick((t) => t + 1);
    });
  }, [repoRoot, path]);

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
      // Whitespace edits are real changes here: hunks can be discarded, and a whitespace-only edit must not read as none.
      ignoreTrimWhitespace: false,
      minimap: { enabled: false },
      // The narrow panel has no room for a change map beside the scrollbar.
      renderOverviewRuler: false,
      glyphMargin: true,
      scrollBeyondLastLine: false,
      fontSize: 13,
      fontFamily: fontFamily || undefined,
      hideUnchangedRegions: { enabled: true, contextLineCount: 3, minimumLineCount: 6, revealLineCount: 20 },
    });
    const modifiedEditor = instance.getModifiedEditor();
    modifiedEditor.updateOptions({ glyphMargin: true });
    modifiedEditor.onMouseDown((e) => {
      if (!discardableRef.current || e.target.type !== monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN) return;
      const line = e.target.position?.lineNumber;
      const hunk = hunksRef.current.find((h) => anchorLine(h) === line);
      if (hunk) pendingRef.current(hunk);
    });
    editorRef.current = instance;
    return () => {
      const viewModel = viewModelRef.current;
      instance.dispose();
      viewModel?.dispose();
      viewModel?.model.original.dispose();
      viewModel?.model.modified.dispose();
      viewModelRef.current = null;
      editorRef.current = null;
    };
  }, [monaco]);

  // Show the fetched content: a fresh view model per content, then wait for (and verify) its diff.
  useEffect(() => {
    const instance = editorRef.current;
    if (!monaco || !instance || !diff) return;
    const original = sideText(diff.original);
    const modified = sideText(diff.modified);
    // The parent keys this view by file, so a previous model is the same file: keep the scroll.
    const previous = viewModelRef.current;
    const viewState = previous ? instance.saveViewState() : null;
    let viewModel: editor.IDiffEditorViewModel | null = null;
    if (original === null || modified === null) {
      instance.setModel(null);
    } else {
      const uriFor = (side: string) => monaco.Uri.from({ scheme: "omp-diff", path: `/${side}/${Date.now()}/${path}` });
      viewModel = instance.createViewModel({
        original: monaco.editor.createModel(original, undefined, uriFor("base")),
        modified: monaco.editor.createModel(modified, undefined, uriFor("worktree")),
      });
      instance.setModel(viewModel);
      if (viewState) instance.restoreViewState(viewState);
    }
    viewModelRef.current = viewModel;
    // Disposing the previous view model cancels its pending diff before its models go away.
    previous?.dispose();
    previous?.model.original.dispose();
    previous?.model.modified.dispose();
    setPendingHunk(null);
    setHunks([]);
    setPhase(viewModel ? "computing" : "ready");
    if (!viewModel) return;
    // A diff that never arrives (e.g. a worker that died mid-request) or comes back empty for differing texts is
    // retried once with a fresh view model, then reported instead of reading as "0 changes".
    const giveUp = () => {
      if (retriedFor.current === diff) {
        setPhase("failed");
      } else {
        retriedFor.current = diff;
        setRecomputeTick((t) => t + 1);
      }
    };
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      giveUp();
    }, DIFF_TIMEOUT_MS);
    void viewModel.waitForDiff().then(() => {
      if (settled || viewModelRef.current !== viewModel) return;
      settled = true;
      clearTimeout(timer);
      const changes = instance.getLineChanges() ?? [];
      if (changes.length === 0 && original !== modified) {
        giveUp();
        return;
      }
      setHunks(changes);
      setPhase("ready");
    });
    return () => {
      settled = true;
      clearTimeout(timer);
    };
  }, [diff, monaco, path, recomputeTick]);

  // Gutter markers on each hunk's first line.
  useEffect(() => {
    const instance = editorRef.current;
    if (!discardable || !monaco || !instance || !diff || diff.version === null) return;
    const modifiedEditor = instance.getModifiedEditor();
    const decorations = modifiedEditor.createDecorationsCollection(
      hunks.map((h) => ({
        range: new monaco.Range(anchorLine(h), 1, anchorLine(h), 1),
        options: { glyphMarginClassName: "rp-glyph-discard", glyphMarginHoverMessage: { value: "Discard this change" } },
      })),
    );
    return () => decorations.clear();
  }, [hunks, monaco, diff, discardable]);

  const discardHunk = async (hunk: Hunk) => {
    setPendingHunk(null);
    if (!diff || diff.modified.kind !== "text" || diff.version === null) return;
    const original = sideText(diff.original) ?? "";
    const next = revertHunk(original, diff.modified.text, hunk);
    try {
      await fsApi.write(repoRoot, path, next, diff.modified.eol, diff.modified.encoding, diff.version);
      onChanged();
      setReloadTick((t) => t + 1);
    } catch (err) {
      setError(`Could not discard the change: ${errorMessage(err)}`);
      setReloadTick((t) => t + 1);
    }
  };

  const goTo = (direction: "next" | "previous") => editorRef.current?.goToDiff(direction);
  const notice = diff ? (describeSide(diff.original, "Base") ?? describeSide(diff.modified, "Working tree")) : null;
  const retry = () => {
    retriedFor.current = null;
    setReloadTick((t) => t + 1);
    setRecomputeTick((t) => t + 1);
  };
  let summary: string | null = null;
  if (notice === null) {
    if (!diff || phase === "computing") summary = "Comparing…";
    else if (phase === "failed") summary = "Diff unavailable";
    else if (hunks.length > 0) {
      summary = `${hunks.length} change${hunks.length === 1 ? "" : "s"}`;
      if (discardable && diff.version !== null) summary += " · click ↶ in the gutter to discard one";
    } else summary = metadataChange(diff) ?? "No changes.";
  }

  return (
    <div className="rp-diff">
      <div className="rp-toolbar rp-diff-toolbar">
        <span className="faint">{summary}</span>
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
      {phase === "failed" ? (
        <div className="rp-banner rp-banner-error">
          <span>The diff could not be computed for this file.</span>
          <button type="button" className="btn" onClick={retry}>Retry</button>
        </div>
      ) : null}
      {notice ? <div className="rp-empty">{notice}</div> : null}
      <div ref={container} className="rp-monaco" data-keyscope="local" hidden={notice !== null} />
    </div>
  );
}

