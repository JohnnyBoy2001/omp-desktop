/**
 * Remove worktree (folder menu on a linked worktree): ends every live session and closes every host PTY whose folder is
 * inside the worktree, waits until they are gone, then `git_worktree_remove` deletes the folder. The branch stays.
 */
import { CircleAlert, FolderGit2, LoaderCircle, MessageSquare, SquareTerminal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { host } from "../host";
import type { LiveSession, PtyInfo } from "../host";
import { errorCode, errorMessage, gitApi } from "../panes/api";
import type { GitStatus } from "../panes/api";
import { ptySnapshot, usePtys } from "../panes/terminal/ptys";
import { redeclareWatchedRoots } from "../panes/watch";
import {
  baseName,
  closeModal,
  cwdKey,
  describeError,
  endSession,
  notify,
  sessionBusy,
  sessionTitle,
  useLiveSessions,
  useSessions,
} from "../state";
import { Modal } from "./Modal";

/** Ended sessions and killed PTYs get this long to exit; host-owned sessions still running at `FORCE_AFTER_MS` are killed. */
const EXIT_TIMEOUT_MS = 20_000;
const FORCE_AFTER_MS = 10_000;
const EXIT_POLL_MS = 200;

type Targets = { sessions: LiveSession[]; ptys: PtyInfo[] };

/** Everything running in the worktree: live sessions by folder, and running host PTYs (terminals, starting omp) by spawn folder. */
function targetsIn(rootKey: string, live: LiveSession[], ptys: PtyInfo[]): Targets {
  const inside = (path: string) => {
    const key = cwdKey(path);
    return key === rootKey || key.startsWith(`${rootKey}\\`);
  };
  const sessions = live.filter((s) => inside(s.bridge?.cwd ?? s.cwd));
  const owned = new Set(sessions.map((s) => s.ptyId));
  return { sessions, ptys: ptys.filter((p) => !p.exited && !owned.has(p.ptyId) && inside(p.cwd)) };
}

/** Ends the sessions and kills the PTYs in the worktree, then waits until none is left. */
async function closeEverything(rootKey: string): Promise<void> {
  const { sessions, ptys } = targetsIn(rootKey, useSessions.getState().live, ptySnapshot().ptys);
  const failures: string[] = [];
  await Promise.all([
    ...sessions.map((s) => endSession(s).catch((err) => failures.push(`${sessionTitle(s)}: ${describeError(err)}`))),
    ...ptys.map((p) =>
      host.call("pty.kill", { ptyId: p.ptyId }).catch((err) => failures.push(`PTY ${p.ptyId}: ${describeError(err)}`)),
    ),
  ]);
  if (failures.length > 0) throw new Error(`Could not end everything:\n${failures.join("\n")}`);

  const started = Date.now();
  let forced = false;
  for (;;) {
    const left = targetsIn(rootKey, useSessions.getState().live, ptySnapshot().ptys);
    if (left.sessions.length === 0 && left.ptys.length === 0) return;
    const elapsed = Date.now() - started;
    if (!forced && elapsed >= FORCE_AFTER_MS) {
      forced = true;
      for (const s of left.sessions) {
        if (s.ptyId != null) host.call("pty.kill", { ptyId: s.ptyId }).catch(() => undefined);
      }
    }
    if (elapsed >= EXIT_TIMEOUT_MS) {
      const names = [...left.sessions.map(sessionTitle), ...left.ptys.map((p) => `PTY ${p.ptyId}`)];
      throw new Error(`Still running after ${EXIT_TIMEOUT_MS / 1000} s: ${names.join(", ")}`);
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, EXIT_POLL_MS);
    await promise;
  }
}

export function RemoveWorktreeDialog({ path }: { path: string }) {
  const rootKey = cwdKey(path);
  const live = useLiveSessions();
  const { ptys } = usePtys();
  const { sessions, ptys: others } = targetsIn(rootKey, live, ptys);
  const unreachable = sessions.filter((s) => !s.bridge && s.ptyId == null);
  const [status, setStatus] = useState<GitStatus | { error: string } | null>(null);
  const [force, setForce] = useState(false);
  /** Git refused a plain removal (`dirty`): changes appeared after the status was read. */
  const [refusedDirty, setRefusedDirty] = useState(false);
  const [phase, setPhase] = useState<"idle" | "ending" | "removing">("idle");
  const [error, setError] = useState<string | null>(null);
  // Closing the dialog doesn't stop the removal: its outcome then arrives as a notice.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    gitApi.status(path).then(
      (s) => !cancelled && setStatus(s),
      (err) => !cancelled && setStatus({ error: errorMessage(err) }),
    );
    return () => {
      cancelled = true;
    };
  }, [path]);

  const loaded = status !== null && !("error" in status) ? status : null;
  const changes = loaded?.files.length ?? 0;
  const needsForce = changes > 0 || refusedDirty;
  const branch = loaded?.branch?.head ?? null;
  const running = sessions.length + others.length;
  const blocked = unreachable.length > 0 || status === null || (needsForce && !force);

  const fail = (title: string, err: unknown) => {
    if (errorCode(err) === "dirty") setRefusedDirty(true);
    if (mounted.current) {
      setError(errorMessage(err));
      setPhase("idle");
    } else {
      notify("error", title, errorMessage(err));
    }
  };

  const remove = async () => {
    if (phase !== "idle" || blocked) return;
    setError(null);
    setPhase("ending");
    try {
      await closeEverything(rootKey);
    } catch (err) {
      fail("Remove worktree: sessions still running", err);
      return;
    }
    if (mounted.current) setPhase("removing");
    try {
      const removed = await gitApi.removeWorktree(path, needsForce && force);
      if (mounted.current) closeModal();
      notify("info", "Worktree removed", removed.branch ? `${removed.path} (branch ${removed.branch} kept)` : removed.path);
    } catch (err) {
      fail("Remove worktree failed", err);
    } finally {
      // The command stopped the file watchers inside the worktree; the panel's other roots (or, after a failure, these
      // too) are declared again.
      redeclareWatchedRoots();
    }
  };

  const action = running > 0 ? `End ${running === 1 ? "1 process" : `${running} processes`} and remove` : "Remove worktree";

  return (
    <Modal
      title="Remove worktree"
      onClose={closeModal}
      width={560}
      footer={
        <>
          <button type="button" className="btn" onClick={closeModal}>
            Cancel
          </button>
          <button type="button" className="btn btn-danger" disabled={phase !== "idle" || blocked} onClick={() => void remove()}>
            {phase !== "idle" && <LoaderCircle size={14} className="spin" />}
            {action}
          </button>
        </>
      }
    >
      <div className="ns-form">
        <div className="wt-head" title={path}>
          <div className="wt-head-label">
            <FolderGit2 size={14} />
            <span>{baseName(path)}</span>
          </div>
          <div className="wt-head-path faint">{path}</div>
        </div>
        <dl className="wt-preview">
          <dt>Branch</dt>
          <dd>{branch === null ? <span className="faint">{status === null ? "…" : "unknown"}</span> : `${branch} (kept)`}</dd>
          <dt>Changes</dt>
          <dd>
            {status === null ? (
              <span className="faint">…</span>
            ) : "error" in status ? (
              <span className="rw-warn">{status.error}</span>
            ) : changes === 0 ? (
              "none"
            ) : (
              <span className="rw-warn">
                {changes}
                {loaded?.truncated ? "+" : ""} uncommitted {changes === 1 ? "change" : "changes"}
              </span>
            )}
          </dd>
        </dl>
        <div className="ns-label">Closes</div>
        {running === 0 ? (
          <div className="faint wt-hint">No sessions or terminals are open in this worktree.</div>
        ) : (
          <ul className="rw-list">
            {sessions.map((s) => {
              const cannot = !s.bridge && s.ptyId == null;
              return (
                <li key={s.instanceId} className="rw-row" title={s.bridge?.cwd ?? s.cwd}>
                  <MessageSquare size={14} />
                  <span className="rw-name">{sessionTitle(s)}</span>
                  {cannot ? (
                    <span className="rw-warn">No OMP Desktop bridge: exit it from its terminal</span>
                  ) : (
                    sessionBusy(s) && <span className="rw-warn">Turn running: interrupted</span>
                  )}
                </li>
              );
            })}
            {others.map((p) => (
              <li key={p.ptyId} className="rw-row" title={p.cwd}>
                <SquareTerminal size={14} />
                <span className="rw-name">{p.kind === "shell" ? "Terminal" : "Starting OMP session"}</span>
                <span className="faint">PID {p.pid}</span>
              </li>
            ))}
          </ul>
        )}
        {needsForce && (
          <label className="rw-force">
            <input type="checkbox" checked={force} disabled={phase !== "idle"} onChange={(e) => setForce(e.target.checked)} />
            <span>Discard uncommitted changes and untracked files</span>
          </label>
        )}
        <div className="faint wt-hint">
          The folder is deleted, including ignored files such as build output. The branch and its commits stay.
        </div>
        {phase !== "idle" && (
          <div className="wt-busy faint" role="status">
            <LoaderCircle size={13} className="spin" />
            {phase === "ending" ? "Ending sessions and terminals…" : "Removing worktree…"}
          </div>
        )}
        {error && (
          <div className="ns-error rw-error">
            <CircleAlert size={14} />
            <span>{error}</span>
          </div>
        )}
      </div>
    </Modal>
  );
}
