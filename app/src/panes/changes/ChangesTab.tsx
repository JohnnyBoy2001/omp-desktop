/** Changes tab: git changes of the session's repository with a Monaco diff and discard actions. */
import { useState } from "react";
import { FileCode2, GitBranch, RefreshCw, Undo2 } from "lucide-react";
import { errorMessage, gitApi } from "../api";
import type { DiffBase, StatusEntry } from "../api";
import { joinPath, relativeTo } from "../paths";
import { updatePanel, usePanelState } from "../store";
import { notify } from "../../state";
import { useRepo } from "../repo";
import { openFileInFiles } from "../files/actions";
import { DiffView } from "./DiffView";

type Props = { sessionKey: string; cwd: string | null };

/** Letter + tone of the change between `base` and the working tree. */
function statusCode(entry: StatusEntry, base: DiffBase): { letter: string; tone: string; label: string } {
  if (entry.kind === "untracked") return { letter: "U", tone: "success", label: "Untracked" };
  if (entry.kind === "unmerged") return { letter: "!", tone: "danger", label: "Conflict" };
  if (entry.kind === "renamed" && base === "head") return { letter: "R", tone: "info", label: "Renamed" };
  // vs index only the worktree column matters; vs HEAD both columns combine.
  const codes = base === "index" ? entry.worktree : entry.index + entry.worktree;
  if (codes.includes("D")) return { letter: "D", tone: "danger", label: "Deleted" };
  if (codes.includes("A")) return { letter: "A", tone: "success", label: "Added" };
  if (codes.includes("T")) return { letter: "T", tone: "warn", label: "Type changed" };
  return { letter: "M", tone: "warn", label: "Modified" };
}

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

  if (!cwd) return <div className="rp-empty">This session has no working directory.</div>;
  const status = repo.status;
  if (!status) {
    return <div className="rp-empty">{repo.error ? repo.error : repo.loading ? "Reading git status…" : ""}</div>;
  }
  if (!status.repoRoot) return <div className="rp-empty">{cwd} is not inside a git repository.</div>;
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
        <div className="rp-empty">No changes{base === "index" ? " outside the index" : ""}.</div>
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
                statusStamp={`${entry.index}${entry.worktree}${entry.origPath ?? ""}`}
                onChanged={repo.refresh}
              />
            )
          ) : null}
        </>
      )}
    </div>
  );
}
