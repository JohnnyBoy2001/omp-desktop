/** Changes tab: git changes of the session's repository with a Monaco diff and discard actions. */
import { useState } from "react";
import { CircleCheck, FileCode2, FolderOpen, GitBranch, LoaderCircle, RefreshCw, TriangleAlert, Undo2 } from "lucide-react";
import { errorMessage, gitApi } from "../api";
import type { DiffBase, StatusEntry } from "../api";
import { statusCode } from "../gitStatus";
import { joinPath, relativeTo } from "../paths";
import { PaneEmpty } from "../PaneEmpty";
import { updatePanel, usePanelState } from "../store";
import { baseName, notify } from "../../state";
import { useRepo } from "../repo";
import { openFileInFiles } from "../files/actions";
import { DiffView } from "./DiffView";

type Props = { sessionKey: string; cwd: string | null };

/** Entries with differences between the working tree and `base`. */
function relevant(files: StatusEntry[], base: DiffBase): StatusEntry[] {
  return base === "head" ? files : files.filter((f) => f.kind === "untracked" || f.worktree !== ".");
}

export function ChangesTab({ sessionKey, cwd }: Props) {
  const repo = useRepo(cwd);
  const panel = usePanelState(sessionKey);
  const { base, selected } = panel.changes;
  const [confirm, setConfirm] = useState<StatusEntry | null>(null);
  const [busy, setBusy] = useState(false);

  const setChanges = (patch: Partial<typeof panel.changes>) =>
    updatePanel(sessionKey, (s) => ({ ...s, changes: { ...s.changes, ...patch } }));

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
  const repoRoot = status.repoRoot;
  const files = relevant(status.files, base);
  const entry = files.find((f) => f.path === selected) ?? files[0] ?? null;

  const discard = async (target: StatusEntry) => {
    setConfirm(null);
    setBusy(true);
    try {
      await gitApi.discard(repoRoot, target.path, target.origPath, base, target.kind === "untracked");
    } catch (err) {
      notify("error", "Discard failed", errorMessage(err));
    } finally {
      setBusy(false);
      repo.refresh();
    }
  };

  const openInFiles = (target: StatusEntry) => {
    const abs = joinPath(repoRoot, target.path);
    const rel = relativeTo(cwd, abs);
    if (rel !== null) openFileInFiles(sessionKey, cwd, rel);
    else openFileInFiles(sessionKey, repoRoot, target.path);
  };

  const branch = status.branch;
  return (
    <div className="rp-changes">
      <div className="rp-toolbar">
        <GitBranch size={14} className="faint" />
        <span className="rp-toolbar-title" title={repoRoot}>
          {branch?.head ?? "?"}
          {branch && (branch.ahead > 0 || branch.behind > 0) ? (
            <span className="faint"> ↑{branch.ahead} ↓{branch.behind}</span>
          ) : null}
        </span>
        <span className="rp-spacer" />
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
        <button type="button" className="icon-btn" title="Refresh" onClick={repo.refresh}>
          <RefreshCw size={14} className={repo.loading ? "spin" : undefined} />
        </button>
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
      {repo.error ? <div className="rp-banner rp-banner-error">{repo.error}</div> : null}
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
                      openInFiles(f);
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
                repoRoot={repoRoot}
                entry={entry}
                base={base}
                refreshKey={repo.generation}
                onChanged={repo.refresh}
              />
            )
          ) : null}
        </>
      )}
    </div>
  );
}
