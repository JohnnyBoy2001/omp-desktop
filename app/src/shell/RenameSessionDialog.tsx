/** Renames the clicked live session through OMP's native, persisted rename action. */
import { LoaderCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { bridgeCall, host } from "../host";
import type { LiveSession } from "../host";
import { closeModal, describeError, useHostStatus, useLiveSession, useSessions, useUi } from "../state";
import { Modal } from "./Modal";

function targetProblem(source: LiveSession, current: LiveSession | undefined): string | null {
  if (!current || current.status !== "live") return "This session is no longer live.";
  // Bridge pushes arrive before registry polling; room generation can rotate without changing the session.
  const sessionId = source.bridge?.sessionId ?? source.sessionId;
  const currentId = current.bridge?.sessionId ?? current.sessionId;
  if (current.pid !== source.pid || !sessionId || currentId !== sessionId) {
    return "This process is now running a different session. Close and reopen Rename.";
  }
  if (!current.bridge || !current.bridge.live) return "The OMP Desktop bridge is not connected to a live session.";
  return null;
}

export function RenameSessionDialog({ source }: { source: LiveSession }) {
  const current = useLiveSession(source.instanceId);
  const hostStatus = useHostStatus();
  const [draft, setDraft] = useState(() => source.bridge?.title || source.name || "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const savingRef = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    input.current?.select();
    return () => {
      mounted.current = false;
    };
  }, []);

  const ownsModal = () => {
    const ui = useUi.getState();
    return ui.modal === "renameSession" && ui.renameSource === source;
  };
  const close = () => {
    if (!savingRef.current && ownsModal()) closeModal();
  };
  const unavailable = hostStatus.state !== "connected" ? "The OMP Desktop host is disconnected." : targetProblem(source, current);

  const rename = async () => {
    if (savingRef.current || !ownsModal()) return;
    const name = draft.trim();
    if (!name) return;
    // Re-read at submit time, not just at render time, so a recently ended/switched session cannot be targeted.
    const latest = useSessions.getState().live.find((row) => row.instanceId === source.instanceId);
    const problem = host.status.state !== "connected" ? "The OMP Desktop host is disconnected." : targetProblem(source, latest);
    if (problem) {
      setError(problem);
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      await bridgeCall(source.instanceId, "rename", { name });
      // The palette can replace even a saving dialog; never close another modal on a late response.
      if (mounted.current && ownsModal()) closeModal();
    } catch (err) {
      if (mounted.current && ownsModal()) setError(describeError(err));
    } finally {
      savingRef.current = false;
      if (mounted.current && ownsModal()) setSaving(false);
    }
  };

  return (
    <Modal
      title="Rename session"
      onClose={close}
      footer={
        <>
          <button type="button" className="btn" disabled={saving} onClick={close}>
            Cancel
          </button>
          <button type="submit" form="rename-session-form" className="btn btn-primary" disabled={saving || !!unavailable || !draft.trim()}>
            {saving && <LoaderCircle size={14} className="spin" />}
            Rename
          </button>
        </>
      }
    >
      <form
        id="rename-session-form"
        className="ns-form"
        onSubmit={(e) => {
          e.preventDefault();
          void rename();
        }}
      >
        <label className="ns-label" htmlFor="rename-session-name">
          Session name
        </label>
        <input
          ref={input}
          id="rename-session-name"
          className="field"
          value={draft}
          disabled={saving || !!unavailable}
          spellCheck={false}
          autoFocus
          onChange={(e) => setDraft(e.target.value)}
        />
        {(unavailable || error) && (
          <div className="ns-error" role="alert">
            {unavailable ?? error}
          </div>
        )}
      </form>
    </Modal>
  );
}
