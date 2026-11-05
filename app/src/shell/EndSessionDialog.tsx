/** Confirms interrupting the busy session captured when the End session action ran. */
import { LoaderCircle } from "lucide-react";
import { useRef, useState } from "react";
import type { LiveSession } from "../host";
import { host } from "../host";
import { closeModal, describeError, endSession, notify, sessionTitle, useHostStatus, useLiveSession, useSessions, useUi } from "../state";
import { Modal } from "./Modal";

function sameSession(source: LiveSession, current: LiveSession | undefined): current is LiveSession {
  return !!current && current.pid === source.pid && current.ptyId === source.ptyId &&
    (current.bridge?.sessionId ?? current.sessionId) === (source.bridge?.sessionId ?? source.sessionId);
}

export function EndSessionDialog({ source }: { source: LiveSession }) {
  const current = useLiveSession(source.instanceId);
  const hostStatus = useHostStatus();
  const [ending, setEnding] = useState(false);
  const endingRef = useRef(false);
  const available = hostStatus.state === "connected" && sameSession(source, current);
  const ownsModal = () => {
    const ui = useUi.getState();
    return ui.modal === "endSession" && ui.endSource === source;
  };
  const close = () => {
    if (!endingRef.current && ownsModal()) closeModal();
  };
  const end = async () => {
    if (endingRef.current || !ownsModal()) return;
    const latest = useSessions.getState().live.find((row) => row.instanceId === source.instanceId);
    if (host.status.state !== "connected" || !sameSession(source, latest)) return;
    endingRef.current = true;
    setEnding(true);
    try {
      await endSession(latest);
      if (ownsModal()) closeModal();
    } catch (err) {
      notify("error", "End session", describeError(err));
    } finally {
      endingRef.current = false;
      if (ownsModal()) setEnding(false);
    }
  };

  return (
    <Modal
      title="End session"
      onClose={close}
      footer={
        <>
          <button type="button" className="btn" disabled={ending} onClick={close}>
            Cancel
          </button>
          <button type="button" className="btn btn-danger" disabled={ending || !available} onClick={() => void end()}>
            {ending && <LoaderCircle size={14} className="spin" />}
            Interrupt and end
          </button>
        </>
      }
    >
      <p><strong>{sessionTitle(source)}</strong> has a running turn. Ending this session will interrupt it.</p>
      <p>The saved conversation stays in Previous sessions.</p>
      {!available && <div className="ns-error" role="alert">This session is no longer available. Close and reopen End session.</div>}
    </Modal>
  );
}
