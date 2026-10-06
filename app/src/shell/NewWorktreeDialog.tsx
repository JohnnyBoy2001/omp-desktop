/** New worktree: branch name ⇒ `git_worktree_create` (new branch at the folder's HEAD) ⇒ omp session (`default`) in it. */
import { LoaderCircle } from "lucide-react";
import { useState } from "react";
import { errorMessage, gitApi } from "../panes/api";
import { closeModal, describeError, launchSession, notify } from "../state";
import type { WorktreeSource } from "../state";
import { Modal } from "./Modal";

export function NewWorktreeDialog({ source }: { source: WorktreeSource }) {
  const [branch, setBranch] = useState("");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = branch.trim();

  const create = async () => {
    if (!name || creating) return;
    setCreating(true);
    setError(null);
    let path: string;
    try {
      ({ path } = await gitApi.createWorktree(source.cwd, name));
    } catch (err) {
      // Invalid name, branch or folder already exists, …: stay open so the name can be fixed.
      setError(errorMessage(err));
      setCreating(false);
      return;
    }
    closeModal();
    try {
      await launchSession({ cwd: path, profile: "default" });
    } catch (err) {
      notify("error", "Worktree created, but its session did not start", `${path}: ${describeError(err)}`);
    }
  };

  return (
    <Modal
      title="New worktree"
      onClose={closeModal}
      width={520}
      footer={
        <>
          <button type="button" className="btn" onClick={closeModal}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" disabled={creating || !name} onClick={() => void create()}>
            {creating && <LoaderCircle size={14} className="spin" />}
            Create and start session
          </button>
        </>
      }
    >
      <form
        className="ns-form"
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <label className="ns-label" htmlFor="wt-branch">
          New branch
        </label>
        <input
          id="wt-branch"
          className="field ns-cwd"
          value={branch}
          spellCheck={false}
          placeholder="feature/name"
          disabled={creating}
          onChange={(e) => setBranch(e.target.value)}
          autoFocus
        />
        <div className="wt-hint faint">
          From the current commit of <span title={source.cwd}>{source.cwd}</span>, checked out in{" "}
          {source.mainRoot ? `${source.mainRoot}\\.worktrees\\` : "the repository's .worktrees folder"} (folder name: the
          branch with / replaced by -).
        </div>
        {error && <div className="ns-error">{error}</div>}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}
