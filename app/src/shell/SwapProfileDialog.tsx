/** Confirms swapping a live session to another profile, warning that live session context will be replaced. */
import { AlertTriangle, LoaderCircle } from "lucide-react";
import { useRef, useState } from "react";
import type { LiveSession } from "../host";
import { host } from "../host";
import {
  closeModal,
  describeError,
  notify,
  sessionBusy,
  sessionTitle,
  setSkipSwapProfileConfirm,
  swapSessionProfile,
  useHostStatus,
  useLiveSession,
  useSessions,
  useUi,
} from "../state";
import type { SwapProfileSource } from "../state";
import { Modal } from "./Modal";

function sameSession(source: LiveSession, current: LiveSession | undefined): current is LiveSession {
  return (
    !!current &&
    current.pid === source.pid &&
    current.ptyId === source.ptyId &&
    (current.bridge?.sessionId ?? current.sessionId) === (source.bridge?.sessionId ?? source.sessionId)
  );
}

export function SwapProfileDialog({ source }: { source: SwapProfileSource }) {
  const { session, targetProfile } = source;
  const current = useLiveSession(session.instanceId);
  const hostStatus = useHostStatus();
  const [dontShowAgain, setDontShowAgain] = useState(false);
  const [swapping, setSwapping] = useState(false);
  const swappingRef = useRef(false);

  const available = hostStatus.state === "connected" && sameSession(session, current);
  const busy = current ? sessionBusy(current) : sessionBusy(session);

  const ownsModal = () => {
    const ui = useUi.getState();
    return ui.modal === "swapProfile" && ui.swapProfileSource === source;
  };

  const close = () => {
    if (!swappingRef.current && ownsModal()) closeModal();
  };

  const confirm = async () => {
    if (swappingRef.current || !ownsModal()) return;
    const latest = useSessions.getState().live.find((row) => row.instanceId === session.instanceId);
    if (host.status.state !== "connected" || !sameSession(session, latest)) return;
    swappingRef.current = true;
    setSwapping(true);
    try {
      if (dontShowAgain) setSkipSwapProfileConfirm(true);
      await swapSessionProfile(latest, targetProfile);
      if (ownsModal()) closeModal();
    } catch (err) {
      notify("error", "Swap profile", describeError(err));
    } finally {
      swappingRef.current = false;
      if (ownsModal()) setSwapping(false);
    }
  };

  return (
    <Modal
      title="Swap profile"
      width={540}
      className="sp-modal"
      onClose={close}
      footer={
        <div className="sp-foot">
          <label className="sp-dont-show">
            <input
              type="checkbox"
              checked={dontShowAgain}
              disabled={swapping}
              onChange={(e) => setDontShowAgain(e.target.checked)}
            />
            <span>Don&apos;t show this again</span>
          </label>
          <div className="sp-foot-actions">
            <button type="button" className="btn" disabled={swapping} onClick={close}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={swapping || !available}
              onClick={() => void confirm()}
            >
              {swapping && <LoaderCircle size={14} className="spin" />}
              Yes, swap profile
            </button>
          </div>
        </div>
      }
    >
      <div className="sp-warn-banner" role="alert">
        <AlertTriangle size={18} className="sp-warn-icon" />
        <div>
          <p className="sp-warn-title">Current session context will be lost</p>
          <p className="sp-warn-detail">
            Swapping <strong>{sessionTitle(session)}</strong> from <code>{session.profile}</code> to{" "}
            <code>{targetProfile}</code> ends this session and starts a fresh session in the same folder under{" "}
            <code>{targetProfile}</code>.
          </p>
        </div>
      </div>
      <p className="sp-note">
        OMP profiles isolate auth, settings, and sessions, so live conversation context cannot be carried across
        profiles.{busy ? " The running turn will be interrupted." : ""} The previous conversation stays saved under{" "}
        <code>{session.profile}</code> in Previous sessions.
      </p>
      {!available && (
        <div className="ns-error" role="alert">
          This session is no longer available. Close this dialog and try again.
        </div>
      )}
    </Modal>
  );
}
