/**
 * Settings → Speech: the on/off switch for speech-to-text, the local model (status, size, location, delete,
 * (re-)download) and the microphone.
 */
import { FolderOpen, RotateCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { revealPath } from "../host/platform";
import { stt } from "../host/stt";
import type { SttMic, SttStatus } from "../host/stt";
import {
  describeError,
  formatCombo,
  speechEnabled,
  updateSettings,
  useDictation,
  useKeybindings,
  useSettings,
} from "../state";
import { formatBytes } from "./format";
import { SpeechSetupActions, SpeechSetupBody, useSpeechSetup } from "./SpeechSetup";

function InlineSetup({ onClose, onInstalled }: { onClose: () => void; onInstalled: () => void }): ReactNode {
  const setup = useSpeechSetup(onInstalled);
  return (
    <div className="sp-setup">
      <SpeechSetupBody setup={setup} />
      <div className="sp-actions">
        <SpeechSetupActions setup={setup} onClose={onClose} />
      </div>
    </div>
  );
}

export function SpeechTab(): ReactNode {
  const settings = useSettings();
  const keys = useKeybindings();
  const [status, setStatus] = useState<SttStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [mics, setMics] = useState<SttMic[] | null>(null);
  const [micError, setMicError] = useState<string | null>(null);
  const [setupOpen, setSetupOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const download = useDictation((s) => s.download);

  const refreshStatus = useCallback(() => {
    stt.status().then(
      (next) => {
        setStatus(next);
        setStatusError(null);
      },
      (err: unknown) => setStatusError(describeError(err)),
    );
  }, []);
  const refreshMics = useCallback(() => {
    stt.listMics().then(
      (next) => {
        setMics(next);
        setMicError(null);
      },
      (err: unknown) => setMicError(describeError(err)),
    );
  }, []);
  useEffect(() => {
    refreshStatus();
    refreshMics();
  }, [refreshStatus, refreshMics]);
  // A download that ends (here or in the setup dialog) changes the model state.
  const downloadPhase = download?.phase;
  useEffect(() => {
    if (downloadPhase === "done" || downloadPhase === "error" || downloadPhase === "cancelled") refreshStatus();
  }, [downloadPhase, refreshStatus]);

  const deleteModel = () => {
    setDeleting(true);
    stt
      .deleteModel()
      .catch((err: unknown) => setStatusError(describeError(err)))
      .finally(() => {
        setDeleting(false);
        setConfirmDelete(false);
        refreshStatus();
      });
  };

  const state = status?.state ?? null;
  const percent = download && download.total > 0 ? Math.round((download.received / download.total) * 100) : null;
  const stateLabel =
    state === "ready"
      ? "Ready"
      : state === "downloading"
        ? `Downloading…${percent === null ? "" : ` ${percent}%`}`
        : state === "missing"
          ? "Not downloaded"
          : "—";
  const micId = settings.speech?.micId ?? null;
  const defaultMic = mics?.find((m) => m.isDefault);
  const hold = keys["dictation.hold"];
  const toggle = keys["dictation.toggle"];
  const enabled = speechEnabled(settings);

  return (
    <div className="st-view sp-tab">
      <div className="st-page-head">
        <div>
          <h1 className="st-page-title">Speech &amp; voice</h1>
          <p className="st-page-desc">Local on-device dictation powered by NVIDIA Parakeet TDT 0.6B v2 and Silero VAD.</p>
        </div>
      </div>

      <div className="st-card">
        <label className="st-card-row st-check">
          <div className="st-row-info">
            <div className="st-label">Enable speech-to-text</div>
            <div className="st-hint">
              Off hides the mic button and disables the dictation shortcuts. The downloaded model is kept.
            </div>
          </div>
          <span className="st-switch">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) =>
                updateSettings((s) => ({ ...s, speech: { ...s.speech, enabled: e.target.checked ? undefined : false } }))
              }
            />
            <span className="st-switch-track" aria-hidden />
          </span>
        </label>
        <div className="st-card-row">
          <div className="st-row-info">
            <div className="st-label">Input device</div>
            <div className="st-hint">Used for dictation. Audio is never saved or sent anywhere.</div>
            {micError && <div className="st-hint st-invalid">{micError}</div>}
          </div>
          <div className="sp-mic">
            <select
              className="field"
              aria-label="Microphone"
              disabled={!enabled}
              value={micId ?? ""}
              onChange={(e) => {
                const value = e.target.value || null;
                updateSettings((s) => ({ ...s, speech: { ...s.speech, micId: value } }));
              }}
            >
              <option value="">Windows default{defaultMic ? ` (${defaultMic.name})` : ""}</option>
              {mics?.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
              {micId !== null && mics !== null && !mics.some((m) => m.id === micId) && (
                <option value={micId}>Not connected ({micId})</option>
              )}
            </select>
            <button
              type="button"
              className="icon-btn"
              title="Refresh the device list"
              aria-label="Refresh microphones"
              onClick={refreshMics}
            >
              <RotateCw size={13} />
            </button>
          </div>
        </div>
      </div>

      <div className="st-block">
        <div className="st-block-head">
          <div className="st-block-title">Local model</div>
          {!setupOpen && !confirmDelete && (
            <div className="sp-actions">
              {state === "ready" && (
                <button type="button" className="btn btn-ghost" onClick={() => status && void revealPath(status.modelDir)}>
                  <FolderOpen size={14} /> Show in folder
                </button>
              )}
              <button type="button" className="btn" disabled={state !== "ready"} onClick={() => setConfirmDelete(true)}>
                Delete model
              </button>
              <button type="button" className="btn" disabled={status === null} onClick={() => setSetupOpen(true)}>
                {state === "ready" ? "Re-download" : state === "downloading" ? "Show download" : "Download…"}
              </button>
            </div>
          )}
        </div>
        <div className="st-card">
          <dl className="st-kv-grid">
            <div className="st-kv-cell">
              <dt>Model</dt>
              <dd>NVIDIA Parakeet TDT 0.6B v2 (English, int8), CPU via sherpa-onnx, Silero VAD</dd>
            </div>
            <div className="st-kv-cell">
              <dt>Status</dt>
              <dd className={state === "ready" ? "st-state is-connected" : undefined}>{stateLabel}</dd>
            </div>
            <div className="st-kv-cell">
              <dt>Size</dt>
              <dd>{status?.sizeBytes != null ? formatBytes(status.sizeBytes) : "—"}</dd>
            </div>
            <div className="st-kv-cell">
              <dt>Location</dt>
              <dd>{status ? <code>{status.modelDir}</code> : "—"}</dd>
            </div>
          </dl>
        </div>
        {statusError && <div className="ns-error">{statusError}</div>}
        {setupOpen && <InlineSetup onClose={() => setSetupOpen(false)} onInstalled={refreshStatus} />}
        {confirmDelete && (
          <div className="rp-banner rp-banner-warn">
            <span>Delete the speech model? Dictation needs it downloaded again.</span>
            <button type="button" className="btn btn-danger" disabled={deleting} onClick={deleteModel}>
              Delete
            </button>
            <button type="button" className="btn btn-ghost" autoFocus disabled={deleting} onClick={() => setConfirmDelete(false)}>
              Cancel
            </button>
          </div>
        )}
      </div>

      <div className="st-block">
        <div className="st-block-head">
          <div className="st-block-title">Dictation shortcuts</div>
        </div>
        <div className="st-card">
          <div className="st-card-row">
            <div className="st-hint">
              {enabled ? (
                <>
                  {hold ? `Hold ${formatCombo(hold)} to dictate while OMP Desktop has focus` : "Hold to dictate is unbound"}
                  {toggle ? `; ${formatCombo(toggle)} toggles dictation` : ""}. Or click the mic button at the left of the
                  composer. Change the keys under Keyboard shortcuts. Click-started dictation stops after 60 s without
                  speech.
                </>
              ) : (
                "Speech-to-text is off: the composer has no mic button and the dictation shortcuts do nothing."
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
