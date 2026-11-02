/** Shared read-only Changes renderer, with explicit layouts and Uncommitted hunk discard. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { editor } from "monaco-editor";
import { errorMessage, fsApi, gitApi } from "../api";
import type { BranchEntry, DiffBase, DiffSide, FileDiff, ReviewIdentity } from "../api";
import { joinPath } from "../paths";
import { subscribeFs } from "../watch";
import { cwdKey } from "../../state";
import { useMonaco } from "../editor/monaco";
import type { ChangeViewMode } from "../store";

/** Where the base side comes from. */
export type DiffSource =
  /** HEAD or the index vs the working tree: hunks can be discarded. */
  | { kind: "worktree"; base: DiffBase }
  /** The file at the branch's merge base vs the working tree (pull request view): read-only. */
  | { kind: "branch"; mergeBase: string; status: BranchEntry["status"] };

/** Trust/readiness of the latest accepted snapshot in the active rendering mode. */
export type DiffReviewState = {
  path: string;
  mergeBase: string | null;
  /** Validation epoch captured by the file fetch, never relabeled by later props or view-mode changes. */
  reviewEpoch: number;
  identity: ReviewIdentity | null;
  ready: boolean;
  loading: boolean;
  error: string | null;
};

type Props = {
  repoRoot: string;
  path: string;
  /** Source path of a rename (the base side is read from it). */
  origPath: string | null;
  source: DiffSource;
  /** Bumped by the parent after every git status refresh (agent turn end, file change, manual refresh). */
  refreshKey: number;
  /** Branch review invalidation fence; changing it requests a genuinely fresh selected-file snapshot. */
  reviewEpoch?: number;
  onChanged: () => void;
  view?: ChangeViewMode;
  onViewChange?: (view: ChangeViewMode) => void;
  collapsed?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
  headerActions?: ReactNode;
  onReviewStateChange?: (state: DiffReviewState) => void;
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
  if (side.kind === "tooLarge") return `${label}: too large to display (${side.size} bytes)`;
  return null;
}

function sameSide(a: DiffSide, b: DiffSide): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "text" && b.kind === "text") return a.text === b.text && a.eol === b.eol && a.encoding === b.encoding;
  if (a.kind === "binary" && b.kind === "binary") return a.size === b.size;
  if (a.kind === "tooLarge" && b.kind === "tooLarge") return a.size === b.size && a.limit === b.limit;
  return true;
}

function sameIdentity(a: ReviewIdentity | null | undefined, b: ReviewIdentity | null | undefined): boolean {
  if (!a || !b) return a === b;
  if (a.kind !== b.kind) return false;
  if (a.kind === "token" && b.kind === "token") return a.token === b.token;
  if (a.kind === "unavailable" && b.kind === "unavailable") return a.reason === b.reason;
  return a.kind === "error" && b.kind === "error" && a.message === b.message;
}

type Models = {
  diff: FileDiff;
  original: editor.ITextModel | null;
  modified: editor.ITextModel | null;
  viewModel: editor.IDiffEditorViewModel | null;
  phase: Phase;
  renderedModes: Set<ChangeViewMode>;
};

function disposeModels(models: Models | null): void {
  models?.viewModel?.dispose();
  models?.original?.dispose();
  models?.modified?.dispose();
}

type ViewStates = {
  key: string;
  split: editor.IDiffEditorViewState | null;
  inline: editor.IDiffEditorViewState | null;
  file: editor.ICodeEditorViewState | null;
};

let modelId = 0;

const VIEW_MODES: { value: ChangeViewMode; label: string }[] = [
  { value: "split", label: "Side by side" },
  { value: "inline", label: "Inline" },
  { value: "file", label: "Current file" },
];

const ENCODING_LABEL = {
  utf8: "UTF-8", utf8bom: "UTF-8 BOM", utf16le: "UTF-16 LE", utf16be: "UTF-16 BE", windows1252: "Windows-1252",
} as const;

const EOL_LABEL = { lf: "LF", crlf: "CRLF" } as const;

/** What changed when both sides hold the same text (line endings or encoding only). */
function metadataChange(diff: FileDiff): string | null {
  const { original: o, modified: m } = diff;
  if (o.kind === "missing" && m.kind === "text") return "Added empty file.";
  if (m.kind === "missing" && o.kind === "text") return "Deleted empty file.";
  if (o.kind === "missing" && m.kind === "missing") return "File is absent from both sides.";
  if (o.kind !== "text" || m.kind !== "text") return null;
  const changes: string[] = [];
  if (o.eol !== m.eol) changes.push(`line endings (${EOL_LABEL[o.eol]} → ${EOL_LABEL[m.eol]})`);
  if (o.encoding !== m.encoding) changes.push(`encoding (${ENCODING_LABEL[o.encoding]} → ${ENCODING_LABEL[m.encoding]})`);
  if (changes.length > 0) return `Only ${changes.join(" and ")} changed.`;
  return "No text changes.";
}

export function DiffView({
  repoRoot, path, origPath, source, refreshKey, onChanged, reviewEpoch = 0,
  view, onViewChange, collapsed = false, onCollapsedChange, headerActions, onReviewStateChange,
}: Props) {
  const monaco = useMonaco();
  const container = useRef<HTMLDivElement>(null);
  const fileContainer = useRef<HTMLDivElement>(null);
  const editorRef = useRef<editor.IStandaloneDiffEditor | null>(null);
  const fileEditorRef = useRef<editor.IStandaloneCodeEditor | null>(null);
  const modelsRef = useRef<Models | null>(null);
  const [localView, setLocalView] = useState<ChangeViewMode>("split");
  const mode = view ?? localView;
  const mergeBase = source.kind === "branch" ? source.mergeBase : null;
  const base = source.kind === "worktree" ? source.base : "head";
  const status = source.kind === "branch" ? source.status : null;
  const key = JSON.stringify([repoRoot, path, origPath, base, mergeBase, status]);
  const context = useRef({ key, path, mergeBase, mode, refreshKey, reviewEpoch });
  context.current = { key, path, mergeBase, mode, refreshKey, reviewEpoch };
  const callback = useRef(onReviewStateChange);
  callback.current = onReviewStateChange;
  const [snapshot, setSnapshot] = useState<{ key: string; diff: FileDiff; reviewEpoch: number } | null>(null);
  const snapshotRef = useRef(snapshot);
  const diff = snapshot?.key === key ? snapshot.diff : null;
  const acceptedReviewEpoch = snapshot?.key === key ? snapshot.reviewEpoch : null;
  const [loading, setLoading] = useState(true);
  const loadingRef = useRef(true);
  const [error, setError] = useState<string | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [hunks, setHunks] = useState<Hunk[]>([]);
  const [phase, setPhase] = useState<Phase>("computing");
  const [pendingHunk, setPendingHunk] = useState<Hunk | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [recomputeTick, setRecomputeTick] = useState(0);
  /** Explicit Retry also recreates text models if their construction failed; automatic worker retries do not. */
  const [modelRetryTick, setModelRetryTick] = useState(0);
  const fetchSequence = useRef(0);
  const requestReviewEpoch = useRef(reviewEpoch);
  const requestError = useRef<string | null>(null);
  const retriedFor = useRef<FileDiff | null>(null);
  const hunksRef = useRef(hunks);
  hunksRef.current = hunks;
  const appliedMode = useRef<ChangeViewMode>(mode);
  const appliedModels = useRef<Models | null>(null);
  const viewStates = useRef<ViewStates>({ key, split: null, inline: null, file: null });
  const lastEmitted = useRef<{ key: string; state: DiffReviewState } | null>(null);

  // Callback identity is not a dependency: parent state updates must not cause feedback loops.
  const emit = useCallback((ready: boolean, pending: boolean, message: string | null, failedRequestEpoch?: number) => {
    const current = context.current;
    const accepted = snapshotRef.current?.key === current.key ? snapshotRef.current : null;
    const requestState = pending || failedRequestEpoch !== undefined || requestError.current !== null;
    const state: DiffReviewState = {
      path: current.path, mergeBase: current.mergeBase,
      reviewEpoch: requestState ? failedRequestEpoch ?? requestReviewEpoch.current : accepted?.reviewEpoch ?? current.reviewEpoch,
      identity: requestState ? null : accepted?.diff.review ?? null,
      ready: ready && !requestState && accepted?.reviewEpoch === current.reviewEpoch,
      loading: pending, error: message ?? requestError.current,
    };
    const previous = lastEmitted.current;
    if (previous?.key === current.key && previous.state.path === state.path && previous.state.mergeBase === state.mergeBase &&
      previous.state.reviewEpoch === state.reviewEpoch &&
      sameIdentity(previous.state.identity, state.identity) && previous.state.ready === state.ready &&
      previous.state.loading === state.loading && previous.state.error === state.error) return;
    lastEmitted.current = { key: current.key, state };
    callback.current?.(state);
  }, []);

  const invalidate = useCallback(() => {
    // Fence a reply immediately, not only after React schedules the refetch. Multiple events coalesce naturally.
    fetchSequence.current++;
    loadingRef.current = true;
    requestReviewEpoch.current = context.current.reviewEpoch;
    requestError.current = null;
    setLoading(true);
    setPendingHunk(null);
    emit(false, true, null);
    setReloadTick((tick) => tick + 1);
  }, [emit]);

  useLayoutEffect(() => {
    const sequence = ++fetchSequence.current;
    let cancelled = false;
    requestReviewEpoch.current = reviewEpoch;
    requestError.current = null;
    loadingRef.current = true;
    setLoading(true);
    setError(null);
    setPendingHunk(null);
    emit(false, true, null);
    const current = () => !cancelled && fetchSequence.current === sequence && context.current.key === key &&
      context.current.reviewEpoch === reviewEpoch;
    void (async () => {
      try {
        const next = mergeBase === null
          ? await gitApi.diff(repoRoot, path, origPath, base)
          : await gitApi.branchDiff(repoRoot, mergeBase, { path, origPath, status: status! });
        if (!current()) return;
        const previous = snapshotRef.current;
        // Raw identity participates even when decoded text, metadata and stat-based version are unchanged.
        const unchanged = previous?.key === key && previous.diff.version === next.version &&
          sameSide(previous.diff.original, next.original) && sameSide(previous.diff.modified, next.modified) &&
          sameIdentity(previous.diff.review, next.review);
        const accepted = unchanged && previous.reviewEpoch === reviewEpoch
          ? previous : { key, diff: unchanged ? previous.diff : next, reviewEpoch };
        snapshotRef.current = accepted;
        setSnapshot(accepted);
        setError(null);
        loadingRef.current = false;
        setLoading(false);
      } catch (err) {
        if (!current()) return;
        const message = errorMessage(err);
        requestError.current = message;
        setError(message);
        loadingRef.current = false;
        setLoading(false);
        emit(false, false, message, reviewEpoch);
      }
    })();
    return () => {
      cancelled = true;
      if (fetchSequence.current === sequence) fetchSequence.current++;
    };
  }, [repoRoot, path, origPath, base, mergeBase, status, key, refreshKey, reviewEpoch, reloadTick, emit]);

  useEffect(() => {
    const absolute = cwdKey(joinPath(repoRoot, path));
    const original = origPath ? cwdKey(joinPath(repoRoot, origPath)) : null;
    const root = cwdKey(repoRoot);
    return subscribeFs((change) => {
      const watchedRoot = cwdKey(change.root);
      const relevantRoot = root === watchedRoot || root.startsWith(`${watchedRoot}\\`) || watchedRoot.startsWith(`${root}\\`);
      const relevantPath = change.paths.some((changed) => {
        const changedKey = cwdKey(changed);
        return absolute === changedKey || absolute.startsWith(`${changedKey}\\`) ||
          (original !== null && (original === changedKey || original.startsWith(`${changedKey}\\`)));
      });
      if ((relevantRoot && (change.git || change.overflow)) || relevantPath) invalidate();
    });
  }, [repoRoot, path, origPath, invalidate]);

  const saveView = useCallback((active: ChangeViewMode) => {
    if (active === "file") {
      if (fileEditorRef.current?.getModel()) viewStates.current.file = fileEditorRef.current.saveViewState();
    } else if (editorRef.current?.getModel()) viewStates.current[active] = editorRef.current.saveViewState();
  }, []);

  const canDiscard = source.kind === "worktree" && mode !== "file" && !collapsed && !loading && !error &&
    !renderError && phase === "ready" && diff?.version != null;
  const discardableRef = useRef(canDiscard);
  discardableRef.current = canDiscard;

  // One diff editor for this component's lifetime. Current file creates its standalone editor only on first use.
  useLayoutEffect(() => {
    if (!monaco || !container.current) return;
    const fontFamily = getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim();
    const instance = monaco.editor.createDiffEditor(container.current, {
      readOnly: true, originalEditable: false, automaticLayout: true,
      renderMarginRevertIcon: false, renderSideBySide: true, useInlineViewWhenSpaceIsLimited: false,
      // Avoid treating Monaco's time-limited, partial diff as a successful review. Our timeout handles worker failure.
      maxComputationTime: 0,
      ignoreTrimWhitespace: false, minimap: { enabled: false }, renderOverviewRuler: false,
      glyphMargin: true, scrollBeyondLastLine: false, fontSize: 13, fontFamily: fontFamily || undefined,
      hideUnchangedRegions: { enabled: true, contextLineCount: 3, minimumLineCount: 6, revealLineCount: 20 },
    });
    const mouse = instance.getModifiedEditor().onMouseDown((event) => {
      if (!discardableRef.current || loadingRef.current || event.target.type !== monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN) return;
      const line = event.target.position?.lineNumber;
      const hunk = hunksRef.current.find((candidate) => anchorLine(candidate) === line);
      if (hunk) setPendingHunk(hunk);
    });
    editorRef.current = instance;
    return () => {
      mouse.dispose();
      // Both consumers detach before the owner disposes a shared text model or its diff view model.
      fileEditorRef.current?.setModel(null);
      instance.setModel(null);
      fileEditorRef.current?.dispose();
      fileEditorRef.current = null;
      instance.dispose();
      editorRef.current = null;
      disposeModels(modelsRef.current);
      modelsRef.current = null;
      appliedModels.current = null;
    };
  }, [monaco]);

  // Text ownership is separate from view models: a worker retry neither copies text nor disturbs Current file.
  useLayoutEffect(() => {
    const instance = editorRef.current;
    if (!monaco || !instance) return;
    saveView(appliedMode.current);
    if (viewStates.current.key !== key) viewStates.current = { key, split: null, inline: null, file: null };
    const previous = modelsRef.current;
    const next: Models | null = diff ? {
      diff, original: null, modified: null, viewModel: null, phase: "computing", renderedModes: new Set(),
    } : null;
    let message: string | null = null;
    if (next) {
      const original = sideText(next.diff.original);
      const modified = sideText(next.diff.modified);
      if (original !== null && modified !== null) {
        try {
          const id = ++modelId;
          next.original = monaco.editor.createModel(original, undefined, monaco.Uri.from({ scheme: "omp-diff", path: `/base/${id}/${path}` }));
          next.modified = monaco.editor.createModel(modified, undefined, monaco.Uri.from({ scheme: "omp-diff", path: `/worktree/${id}/${path}` }));
        } catch (err) {
          disposeModels(next);
          next.original = null;
          next.modified = null;
          message = `Could not display this file: ${errorMessage(err)}`;
        }
      } else next.phase = "ready";
    }
    fileEditorRef.current?.setModel(next?.diff.modified.kind === "text" ? next.modified : null);
    instance.setModel(null);
    modelsRef.current = next;
    disposeModels(previous);
    setRenderError(message);
    setHunks([]);
    setPendingHunk(null);
    setPhase(next?.phase ?? "computing");
  }, [diff, monaco, key, path, modelRetryTick, saveView]);

  // Trust only the currently attached worker result. Retry once with a fresh view model, then show a real error.
  useLayoutEffect(() => {
    const instance = editorRef.current;
    const models = modelsRef.current;
    if (!instance || !models || !models.original || !models.modified || models.diff !== diff) return;
    if (appliedMode.current !== "file") saveView(appliedMode.current);
    const previous = models.viewModel;
    let created: editor.IDiffEditorViewModel | null = null;
    try {
      created = instance.createViewModel({ original: models.original, modified: models.modified });
      instance.setModel(created);
    } catch (err) {
      instance.setModel(null);
      created?.dispose();
      previous?.dispose();
      models.viewModel = null;
      models.phase = "failed";
      setDiffError(`The diff could not be displayed: ${errorMessage(err)}`);
      setPhase("failed");
      return;
    }
    const viewModel = created;
    models.viewModel = viewModel;
    previous?.dispose();
    const active = context.current.mode;
    const initial = instance.saveViewState();
    viewStates.current.split ??= initial;
    viewStates.current.inline ??= initial;
    if (active !== "file" && viewStates.current[active]) instance.restoreViewState(viewStates.current[active]!);
    models.phase = "computing";
    models.renderedModes.delete("split");
    models.renderedModes.delete("inline");
    setPhase("computing");
    setDiffError(null);
    setHunks([]);
    setPendingHunk(null);
    let settled = false;
    const giveUp = () => {
      if (modelsRef.current !== models || models.viewModel !== viewModel) return;
      if (retriedFor.current === diff) {
        models.phase = "failed";
        setPhase("failed");
      } else {
        retriedFor.current = diff;
        setRecomputeTick((tick) => tick + 1);
      }
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      giveUp();
    }, DIFF_TIMEOUT_MS);
    void viewModel.waitForDiff().then(() => {
      if (settled || modelsRef.current !== models || models.viewModel !== viewModel) return;
      settled = true;
      clearTimeout(timer);
      const changes = instance.getLineChanges();
      if (changes === null || (changes.length === 0 && sideText(models.diff.original) !== sideText(models.diff.modified))) {
        giveUp();
        return;
      }
      models.phase = "ready";
      setHunks(changes);
      setPhase("ready");
    }).catch(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      giveUp();
    });
    return () => {
      settled = true;
      clearTimeout(timer);
    };
  }, [diff, monaco, key, recomputeTick, modelRetryTick, saveView]);

  useLayoutEffect(() => {
    const instance = editorRef.current;
    const models = modelsRef.current;
    if (!monaco || !instance) return;
    if (appliedModels.current === models && appliedMode.current !== mode) saveView(appliedMode.current);
    const restore = appliedModels.current !== models || appliedMode.current !== mode;
    if (restore) emit(false, loadingRef.current, null);
    appliedMode.current = mode;
    appliedModels.current = models;
    if (mode === "file") {
      setPendingHunk(null);
      try {
        if (!fileEditorRef.current && fileContainer.current) {
          const fontFamily = getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim();
          fileEditorRef.current = monaco.editor.create(fileContainer.current, {
            model: null, readOnly: true, automaticLayout: true, lineNumbers: "on",
            minimap: { enabled: false }, glyphMargin: false, scrollBeyondLastLine: false,
            fontSize: 13, fontFamily: fontFamily || undefined,
          });
        }
        if (models?.diff.modified.kind === "text" && !models.modified) {
          // A non-text base has no diff model: allocate just this current-side model, only when requested.
          models.modified = monaco.editor.createModel(models.diff.modified.text, undefined,
            monaco.Uri.from({ scheme: "omp-diff", path: `/worktree/${++modelId}/${path}` }));
        }
        fileEditorRef.current?.setModel(models?.diff.modified.kind === "text" ? models.modified : null);
        if (restore && viewStates.current.file) fileEditorRef.current?.restoreViewState(viewStates.current.file);
      } catch (err) {
        setRenderError(`Could not display this file: ${errorMessage(err)}`);
      }
    } else {
      instance.updateOptions({ renderSideBySide: mode === "split", useInlineViewWhenSpaceIsLimited: false });
      if (restore && viewStates.current[mode]) instance.restoreViewState(viewStates.current[mode]!);
    }
  }, [mode, monaco, diff, key, path, modelRetryTick, saveView, emit]);

  useEffect(() => {
    const instance = editorRef.current;
    if (!canDiscard || !monaco || !instance) return;
    const decorations = instance.getModifiedEditor().createDecorationsCollection(hunks.map((hunk) => ({
      range: new monaco.Range(anchorLine(hunk), 1, anchorLine(hunk), 1),
      options: { glyphMarginClassName: "rp-glyph-discard", glyphMarginHoverMessage: { value: "Discard this change" } },
    })));
    return () => decorations.clear();
  }, [hunks, monaco, diff, canDiscard]);

  const unsupportedEntry = diff?.review?.kind === "unavailable" &&
    (diff.review.reason === "symlink" || diff.review.reason === "submodule")
    ? `This ${diff.review.reason === "symlink" ? "symbolic link" : "submodule"} cannot be displayed or marked Viewed.` : null;
  const notice = diff ? unsupportedEntry ?? (mode === "file"
    ? describeSide(diff.modified, "Current file") ?? (diff.modified.kind === "missing"
      ? (source.kind === "branch" ? "Deleted on this branch." : "Missing from the working tree.") : null)
    : [describeSide(diff.original, "Base"), describeSide(diff.modified, "Working tree")].filter(Boolean).join(" · ") || null) : null;
  const identityError = diff?.review?.kind === "error" ? diff.review.message : null;
  const activeError = error ?? renderError ?? identityError ?? (mode !== "file" && phase === "failed"
    ? diffError ?? "The diff could not be computed for this file." : null);
  const activePhase = mode === "file" ? null : phase;

  // Readiness follows an accepted active render; Current file deliberately does not await the diff worker.
  useLayoutEffect(() => {
    const models = modelsRef.current;
    const sequence = fetchSequence.current;
    const eligible = !!diff && !!models && models.diff === diff && acceptedReviewEpoch === reviewEpoch &&
      !loadingRef.current && !activeError &&
      (mode === "file" || notice !== null || models.phase === "ready");
    if (!eligible || !models) {
      emit(false, loadingRef.current, activeError, error === null ? undefined : requestReviewEpoch.current);
      return;
    }
    if (collapsed) {
      emit(models.renderedModes.has(mode), false, null);
      return;
    }
    emit(false, false, null);
    const frame = requestAnimationFrame(() => {
      if (fetchSequence.current !== sequence || context.current.key !== key || context.current.mode !== mode ||
        context.current.refreshKey !== refreshKey || context.current.reviewEpoch !== reviewEpoch ||
        snapshotRef.current?.reviewEpoch !== acceptedReviewEpoch || modelsRef.current !== models) return;
      if (notice === null) {
        if (mode === "file") {
          const fileEditor = fileEditorRef.current;
          if (!fileEditor || !models.modified || fileEditor.getModel() !== models.modified) return;
          fileEditor.layout();
          fileEditor.render(true);
        } else {
          const instance = editorRef.current;
          if (!instance || instance.getModel() !== models.viewModel?.model || models.phase !== "ready") return;
          instance.layout();
          instance.getOriginalEditor().render(true);
          instance.getModifiedEditor().render(true);
        }
      }
      models.renderedModes.add(mode);
      emit(true, false, null);
    });
    return () => cancelAnimationFrame(frame);
  }, [diff, key, mode, monaco, loading, activeError, error, activePhase, notice, collapsed, refreshKey,
    reviewEpoch, acceptedReviewEpoch, modelRetryTick, emit]);

  const changeView = (next: ChangeViewMode) => {
    if (next === mode) return;
    emit(false, loadingRef.current, null);
    setPendingHunk(null);
    if (view === undefined) setLocalView(next);
    onViewChange?.(next);
  };

  const discardHunk = async (hunk: Hunk) => {
    setPendingHunk(null);
    if (!canDiscard || loadingRef.current || !diff || diff.modified.kind !== "text" || diff.version === null) return;
    setActionError(null);
    const next = revertHunk(sideText(diff.original) ?? "", diff.modified.text, hunk);
    try {
      await fsApi.write(repoRoot, path, next, diff.modified.eol, diff.modified.encoding, diff.version);
      invalidate();
      onChanged();
    } catch (err) {
      setActionError(`Could not discard the change: ${errorMessage(err)}`);
      invalidate();
    }
  };

  const retry = () => {
    retriedFor.current = null;
    setActionError(null);
    setRenderError(null);
    setModelRetryTick((tick) => tick + 1);
    invalidate();
  };
  const navigationDisabled = collapsed || mode === "file" || loading || !!activeError || phase !== "ready" || hunks.length === 0;
  let summary: string;
  if (loading) summary = diff ? "Refreshing…" : "Loading file…";
  else if (activeError) summary = "View unavailable";
  else if (mode === "file") summary = "Current file · read-only";
  else if (notice) summary = "Preview unavailable";
  else if (!diff || phase === "computing") summary = "Comparing…";
  else if (hunks.length > 0) {
    summary = `${hunks.length} change${hunks.length === 1 ? "" : "s"}`;
    if (canDiscard) summary += " · click ↶ in the gutter to discard one";
  } else summary = diff ? metadataChange(diff) ?? "No changes." : "No changes.";
  const metadataSides = diff ? (mode === "file"
    ? [{ label: "Current file", side: diff.modified }]
    : [{ label: "Base", side: diff.original }, { label: "Working tree", side: diff.modified }]) : [];

  return (
    <div className={`rp-diff${collapsed ? " is-collapsed" : ""}`}>
      <div className="rp-toolbar rp-diff-toolbar">
        <div className="rp-segmented rp-diff-modes" role="radiogroup" aria-label="Code view">
          {VIEW_MODES.map((option, index) => (
            <button type="button" key={option.value} role="radio" aria-checked={mode === option.value}
              className={mode === option.value ? "active" : ""} tabIndex={mode === option.value ? 0 : -1}
              data-view={option.value} onClick={() => changeView(option.value)}
              onKeyDown={(event) => {
                let target: number;
                if (event.key === "ArrowRight" || event.key === "ArrowDown") target = (index + 1) % VIEW_MODES.length;
                else if (event.key === "ArrowLeft" || event.key === "ArrowUp") target = (index + VIEW_MODES.length - 1) % VIEW_MODES.length;
                else if (event.key === "Home") target = 0;
                else if (event.key === "End") target = VIEW_MODES.length - 1;
                else return;
                event.preventDefault();
                const next = VIEW_MODES[target].value;
                changeView(next);
                event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(`[data-view="${next}"]`)?.focus();
              }}>{option.label}</button>
          ))}
        </div>
        <span className="rp-spacer" />
        <div className="rp-diff-actions">
          {headerActions}
          {onCollapsedChange ? <button type="button" className="btn btn-ghost" aria-expanded={!collapsed}
            onClick={() => onCollapsedChange(!collapsed)}>{collapsed ? "Show code" : "Hide code"}</button> : null}
          <button type="button" className="btn btn-ghost" disabled={navigationDisabled}
            onClick={() => editorRef.current?.goToDiff("previous")}>Prev</button>
          <button type="button" className="btn btn-ghost" disabled={navigationDisabled}
            onClick={() => editorRef.current?.goToDiff("next")}>Next</button>
        </div>
        <span className="rp-diff-summary faint" role="status">{summary}</span>
      </div>
      <div className="rp-diff-body" hidden={collapsed} aria-busy={loading}>
        {pendingHunk && canDiscard ? <div className="rp-banner rp-banner-warn">
          <span>Discard the change at line {anchorLine(pendingHunk)}? The working-tree file is rewritten to match{" "}
            {base === "head" ? "HEAD" : "the index"} for these lines.</span>
          <button type="button" className="btn btn-primary" onClick={() => void discardHunk(pendingHunk)}>Discard</button>
          <button type="button" className="btn btn-ghost" onClick={() => setPendingHunk(null)}>Cancel</button>
        </div> : null}
        {actionError ? <div className="rp-banner rp-banner-error"><span>{actionError}</span>
          <button type="button" className="btn btn-ghost" onClick={() => setActionError(null)}>Dismiss</button></div> : null}
        {loading && diff ? <div className="rp-banner rp-banner-warn">Refreshing this file. Previously loaded code is shown and may be out of date.</div> : null}
        {activeError ? <div className="rp-banner rp-banner-error"><span>{activeError}{diff ? " Previously loaded code may be out of date." : ""}</span>
          <button type="button" className="btn" onClick={retry}>Retry</button></div> : null}
        {metadataSides.some(({ side }) => side.kind === "text") ? <div className="rp-diff-metadata">
          {metadataSides.map(({ label, side }) => side.kind === "text" ? <div className="rp-diff-side-meta" key={label}>
            <span className="faint">{label}</span>
            <span className="rp-diff-chip" title="Detected line endings">{EOL_LABEL[side.eol]}</span>
            <span className="rp-diff-chip">{ENCODING_LABEL[side.encoding]}</span>
            {side.text.length > 0 && !side.text.endsWith("\n") ? <span className="rp-diff-chip">No final newline</span> : null}
          </div> : null)}
        </div> : null}
        {notice ? <div className="rp-empty">{notice}</div> : null}
        <div ref={container} className="rp-monaco rp-diff-editor" data-keyscope="local" hidden={mode === "file" || notice !== null || !diff} />
        <div ref={fileContainer} className="rp-monaco rp-diff-editor" data-keyscope="local" hidden={mode !== "file" || notice !== null || !diff} />
        {!diff && !activeError ? <div className="rp-empty">Loading file…</div> : null}
      </div>
    </div>
  );
}

