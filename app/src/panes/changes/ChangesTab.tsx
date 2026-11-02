/**
 * Changes tab: the branch's net (pull request) changes against its base, or the uncommitted working-tree changes
 * (with discard), for the session's repository; Monaco diff of the selected file.
 */
import { useCallback, useEffect, useState } from "react";
import { CircleCheck, FileCode2, FolderOpen, GitBranch, LoaderCircle, RefreshCw, TriangleAlert, Undo2 } from "lucide-react";
import { errorMessage, gitApi } from "../api";
import type { DiffBase, StatusEntry } from "../api";
import { autoScope, branchFor, useBranch } from "../branch";
import { statusCode } from "../gitStatus";
import { joinPath, relativeTo } from "../paths";
import { PaneEmpty } from "../PaneEmpty";
import { invalidateBranchReview } from "../review";
import { updatePanel, usePanelState } from "../store";
import type { ChangeViewMode, ChangesScope } from "../store";
import { baseName, notify } from "../../state";
import { useRepo } from "../repo";
import { openFileInFiles } from "../files/actions";
import { BranchView } from "./BranchView";
import { DiffView } from "./DiffView";

type Props = { sessionKey: string; cwd: string | null };

/** Entries with differences between the working tree and `base`. */
function relevant(files: StatusEntry[], base: DiffBase): StatusEntry[] {
  return base === "head" ? files : files.filter((f) => f.kind === "untracked" || f.worktree !== ".");
}

const SCOPES: { id: ChangesScope; label: string; title: string }[] = [
  { id: "branch", label: "Branch", title: "Everything the pull request will contain: commits, staged, unstaged and new files vs the base" },
  { id: "uncommitted", label: "Uncommitted", title: "Changes since the last commit" },
];

export function ChangesTab({ sessionKey, cwd }: Props) {
  const repo = useRepo(cwd);
  const panel = usePanelState(sessionKey);
  const { base, selected, view = "split" } = panel.changes;
  const chosen = panel.changes.scope ?? null;
  const repoRoot = repo.status?.repoRoot ?? null;
  const branch = useBranch(repoRoot, chosen !== "uncommitted", repo.generation);
  const auto = autoScope(branch.changes);
  const [confirm, setConfirm] = useState<StatusEntry | null>(null);
  const [busy, setBusy] = useState(false);

  const setChanges = useCallback((patch: Partial<typeof panel.changes>) =>
    updatePanel(sessionKey, (s) => ({ ...s, changes: { ...s.changes, ...patch } })), [sessionKey]);
  const onViewChange = useCallback((next: ChangeViewMode) => setChanges({ view: next }), [setChanges]);

  // The default scope is decided once per session, from the first branch result (Uncommitted if that fails).
  const decided = chosen ?? (branch.error && !branch.changes ? "uncommitted" : auto);
  useEffect(() => {
    if (!chosen && repoRoot && decided) updatePanel(sessionKey, (s) => ({ ...s, changes: { ...s.changes, scope: decided } }));
  }, [chosen, decided, repoRoot, sessionKey]);

  if (!cwd) return <PaneEmpty icon={<FolderOpen size={22} />} title="No working folder">This session has no working directory.</PaneEmpty>;
  const status = repo.status;
  if (!status) {
    return repo.error ? (
      <PaneEmpty
        icon={<TriangleAlert size={22} />}
        title="Couldn't read git status"
        actions={<button type="button" className="btn" onClick={repo.refresh}>Try again</button>}
      >
        {repo.error}
      </PaneEmpty>
    ) : (
      <PaneEmpty icon={<LoaderCircle size={22} className="spin" />} title="Reading git status…" />
    );
  }
  if (!status.repoRoot) {
    return (
      <PaneEmpty
        icon={<GitBranch size={22} />}
        title="Not a git repository"
        actions={
          <button type="button" className="btn" onClick={() => updatePanel(sessionKey, (s) => ({ ...s, tab: "files" }))}>
            <FolderOpen size={14} /> Browse files
          </button>
        }
      >
        <span title={cwd}>{baseName(cwd)}</span> isn't inside a git repository, so there are no changes to review. Files
        and Terminal still work here.
      </PaneEmpty>
    );
  }
  const root = status.repoRoot;
  const files = relevant(status.files, base);
  const entry = files.find((f) => f.path === selected) ?? files[0] ?? null;

  const discard = async (target: StatusEntry) => {
    setConfirm(null);
    setBusy(true);
    try {
      await gitApi.discard(root, target.path, target.origPath, base, target.kind === "untracked");
    } catch (err) {
      notify("error", "Discard failed", errorMessage(err));
    } finally {
      setBusy(false);
      repo.refresh();
    }
  };

  const openInFiles = (path: string) => {
    const rel = relativeTo(cwd, joinPath(root, path));
    if (rel !== null) openFileInFiles(sessionKey, cwd, rel);
    else openFileInFiles(sessionKey, root, path);
  };

  const info = status.branch;
  const detached = !info || info.head === "(detached)";
  // Commits not pushed: ahead of the upstream, or (no upstream) on no remote branch at all (from the branch diff).
  const unpushed = info?.upstream ? info.ahead : (branch.changes?.unpushed ?? null);
  return (
    <div className="rp-changes">
      <div className="rp-toolbar">
        <GitBranch size={14} className="faint" />
        <span className="rp-toolbar-title" title={root}>
          {detached ? `detached at ${info?.oid?.slice(0, 7) ?? "?"}` : info.head}
          {info?.upstream ? (
            <span className="faint" title={`${info.ahead} to push, ${info.behind} to pull vs ${info.upstream}`}>
              {" "}
              ↑{info.ahead} ↓{info.behind}
            </span>
          ) : null}
        </span>
        {unpushed ? (
          <span
            className="badge badge-warn"
            title={
              info?.upstream
                ? `${unpushed} commit${unpushed === 1 ? "" : "s"} not pushed to ${info.upstream}`
                : `No upstream branch: ${unpushed} commit${unpushed === 1 ? "" : "s"} on no remote branch`
            }
          >
            {unpushed >= 1000 ? "1000+" : unpushed} unpushed
          </span>
        ) : null}
        {!detached && info?.oid && !info.upstream && !unpushed ? (
          <span className="badge" title="This branch doesn't track a remote branch (no upstream).">
            no upstream
          </span>
        ) : null}
        <div className="rp-segmented" role="radiogroup" aria-label="Changes scope">
          {SCOPES.map((s) => (
            <button
              key={s.id}
              type="button"
              role="radio"
              aria-checked={decided === s.id}
              className={decided === s.id ? "active" : ""}
              title={s.title}
              onClick={() => setChanges({ scope: s.id })}
            >
              {s.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="icon-btn"
          title="Refresh"
          onClick={() => {
            if (decided !== "uncommitted") {
              invalidateBranchReview(root);
              branchFor(root).refresh();
              branchFor(root).refreshPr();
            }
            repo.refresh();
          }}
        >
          <RefreshCw size={14} className={repo.loading || branch.loading ? "spin" : undefined} />
        </button>
      </div>
      {repo.error ? <div className="rp-banner rp-banner-error">{repo.error}</div> : null}
      {decided === null ? (
        <PaneEmpty icon={<LoaderCircle size={22} className="spin" />} title="Comparing with the base branch…" />
      ) : decided === "branch" ? (
        <BranchView
          repoRoot={root}
          branch={branch}
          selected={selected}
          onSelect={(path) => setChanges({ selected: path })}
          onOpen={openInFiles}
          onShowUncommitted={() => setChanges({ scope: "uncommitted" })}
          view={view}
          onViewChange={onViewChange}
        />
      ) : (
        <>
          <div className="rp-toolbar rp-base-bar">
            <span className="faint">Compare with</span>
            <div className="rp-segmented" role="radiogroup" aria-label="Compare working tree with">
              {(["head", "index"] as const).map((b) => (
                <button
                  key={b}
                  type="button"
                  role="radio"
                  aria-checked={base === b}
                  className={base === b ? "active" : ""}
                  title={b === "head" ? "All changes since the last commit" : "Unstaged changes only"}
                  onClick={() => setChanges({ base: b })}
                >
                  {b === "head" ? "HEAD" : "Index"}
                </button>
              ))}
            </div>
          </div>
          {confirm ? (
            <div className="rp-banner rp-banner-warn">
              <span>
                {confirm.kind === "untracked"
                  ? `Delete untracked file ${confirm.path}?`
                  : `Discard all ${base === "head" ? "changes (staged and unstaged)" : "unstaged changes"} to ${confirm.path}?`}{" "}
                This cannot be undone.
              </span>
              <button type="button" className="btn btn-primary" onClick={() => void discard(confirm)}>Discard</button>
              <button type="button" className="btn btn-ghost" onClick={() => setConfirm(null)}>Cancel</button>
            </div>
          ) : null}
          {files.length === 0 ? (
            <PaneEmpty icon={<CircleCheck size={22} />} title={base === "index" ? "No unstaged changes" : "No changes"}>
              {base === "index"
                ? "Everything in the working tree is staged."
                : "The working tree matches the last commit. Edits made by the agent show up here."}
            </PaneEmpty>
          ) : (
            <>
              <div className="rp-change-list" role="listbox" aria-label="Changed files">
                {files.map((f) => {
                  const code = statusCode(f, base);
                  const slash = f.path.lastIndexOf("/");
                  return (
                    <div
                      key={`${f.path}|${f.origPath ?? ""}`}
                      className={`rp-change-row${f === entry ? " active" : ""}`}
                      role="option"
                      aria-selected={f === entry}
                      onClick={() => setChanges({ selected: f.path })}
                      title={f.origPath ? `${f.origPath} → ${f.path}` : f.path}
                    >
                      <span className={`rp-status-letter tone-${code.tone}`} title={code.label}>{code.letter}</span>
                      <span className="rp-change-name">{f.path.slice(slash + 1)}</span>
                      <span className="rp-change-dir faint">{slash > 0 ? f.path.slice(0, slash) : ""}</span>
                      <button
                        type="button"
                        className="icon-btn"
                        title="Open in Files"
                        onClick={(e) => {
                          e.stopPropagation();
                          openInFiles(f.path);
                        }}
                      >
                        <FileCode2 size={13} />
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        title={f.kind === "untracked" ? "Delete file" : "Discard changes"}
                        disabled={busy}
                        onClick={(e) => {
                          e.stopPropagation();
                          setConfirm(f);
                        }}
                      >
                        <Undo2 size={13} />
                      </button>
                    </div>
                  );
                })}
                {status.truncated ? <div className="rp-change-row faint">List truncated (too many changes).</div> : null}
              </div>
              {entry ? (
                entry.submodule ? (
                  <div className="rp-empty">{entry.path} is a submodule; open it to see its changes.</div>
                ) : (
                  <DiffView
                    key={`${entry.path}|${base}`}
                    repoRoot={root}
                    path={entry.path}
                    origPath={entry.origPath}
                    source={{ kind: "worktree", base }}
                    refreshKey={repo.generation}
                    onChanged={repo.refresh}
                    view={view}
                    onViewChange={onViewChange}
                  />
                )
              ) : null}
            </>
          )}
        </>
      )}
    </div>
  );
}
