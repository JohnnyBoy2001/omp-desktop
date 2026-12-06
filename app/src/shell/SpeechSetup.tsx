/**
 * Speech-to-text setup: consent (size, source, license) → model download with progress (`stt://download`) and Cancel →
 * validation (`stt_validate`: a bundled sample clip is transcribed and checked, and a microphone must be present) →
 * "You're set up", or an error with Retry. Shown as a dialog on first use (mic button or hold shortcut) and inline in
 * Settings → Speech (Download / Re-download).
 */
import { CircleAlert, CircleCheck, LoaderCircle } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { stt } from "../host/stt";
import type { SttStatus, SttValidation } from "../host/stt";
import { closeModal, describeError, formatCombo, useDictation, useKeybindings } from "../state";
import { formatBytes } from "./format";
import { Modal } from "./Modal";

type Step =
  | { kind: "loading" }
  | { kind: "consent"; status: SttStatus }
  | { kind: "downloading" }
  | { kind: "validating" }
  | { kind: "done" }
  | { kind: "failed"; stage: "status" | "download" | "validate"; message: string };

function validationError(v: SttValidation): string {
  if (v.error) return v.error;
  if (!v.micAvailable) return "No microphone was found. Connect one, then retry.";
  return `The test clip was transcribed as "${v.transcript}" instead of "${v.expected}".`;
}

export type SpeechSetup = {
  step: Step;
  download(): void;
  cancelDownload(): void;
  retry(): void;
};

/** Drives the setup steps; `onInstalled` runs after a download finished (also when validation then fails). */
export function useSpeechSetup(onInstalled?: () => void): SpeechSetup {
  const [step, setStep] = useState<Step>({ kind: "loading" });
  const mounted = useRef(true);
  const cancelled = useRef(false);
  const installedRef = useRef(onInstalled);
  installedRef.current = onInstalled;
  const progress = useDictation((s) => s.download?.phase ?? null);

  const loadStatus = useCallback(() => {
    setStep({ kind: "loading" });
    stt.status().then(
      (status) => {
        if (!mounted.current) return;
        setStep(status.state === "downloading" ? { kind: "downloading" } : { kind: "consent", status });
      },
      (err: unknown) => mounted.current && setStep({ kind: "failed", stage: "status", message: describeError(err) }),
    );
  }, []);

  const validate = useCallback(() => {
    setStep({ kind: "validating" });
    stt.validate().then(
      (v) => mounted.current && setStep(v.ok ? { kind: "done" } : { kind: "failed", stage: "validate", message: validationError(v) }),
      (err: unknown) => mounted.current && setStep({ kind: "failed", stage: "validate", message: describeError(err) }),
    );
  }, []);

  useEffect(() => {
    mounted.current = true;
    loadStatus();
    return () => {
      mounted.current = false;
    };
  }, [loadStatus]);

  /** This hook's own `stt_download` is running (its promise settles the step; otherwise the events do). */
  const ownDownload = useRef(false);
  // A download joined from `stt_status` "downloading" (started before this dialog opened) ends through its events.
  useEffect(() => {
    if (step.kind !== "downloading" || ownDownload.current) return;
    if (progress === "done") {
      installedRef.current?.();
      validate();
    } else if (progress === "cancelled") loadStatus();
    else if (progress === "error") {
      const message = useDictation.getState().download?.error ?? "The download failed.";
      setStep({ kind: "failed", stage: "download", message });
    }
  }, [step.kind, progress, validate, loadStatus]);

  const download = useCallback(() => {
    cancelled.current = false;
    ownDownload.current = true;
    useDictation.setState({ download: null });
    setStep({ kind: "downloading" });
    stt.download().then(
      () => {
        ownDownload.current = false;
        installedRef.current?.();
        if (mounted.current) validate();
      },
      (err: unknown) => {
        ownDownload.current = false;
        if (!mounted.current) return;
        if (cancelled.current) loadStatus();
        else setStep({ kind: "failed", stage: "download", message: describeError(err) });
      },
    );
  }, [validate, loadStatus]);

  const cancelDownload = useCallback(() => {
    cancelled.current = true;
    stt.cancelDownload().catch((err: unknown) => {
      if (mounted.current) setStep({ kind: "failed", stage: "download", message: describeError(err) });
    });
  }, []);

  const retry = useCallback(() => {
    if (step.kind !== "failed") return;
    if (step.stage === "validate") validate();
    else if (step.stage === "download") download();
    else loadStatus();
  }, [step, validate, download, loadStatus]);

  return { step, download, cancelDownload, retry };
}

function DownloadProgress(): ReactNode {
  const event = useDictation((s) => s.download);
  const phase = event?.phase ?? "download";
  const fraction = event && event.total > 0 ? Math.min(1, event.received / event.total) : 0;
  const label =
    phase === "extract"
      ? "Extracting…"
      : phase === "verify"
        ? "Verifying…"
        : phase === "done"
          ? "Installing…"
          : event && event.total > 0
            ? `Downloading… ${formatBytes(event.received)} of ${formatBytes(event.total)}`
            : "Downloading…";
  return (
    <div className="sp-progress" role="status">
      <div className="sp-progress-label">
        <LoaderCircle size={13} className="spin" />
        {label}
      </div>
      <div
        className="sp-progress-bar"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(fraction * 100)}
      >
        <div className="sp-progress-fill" style={{ width: `${fraction * 100}%` }} />
      </div>
    </div>
  );
}

export function SpeechSetupBody({ setup }: { setup: SpeechSetup }): ReactNode {
  const hold = useKeybindings()["dictation.hold"];
  const { step } = setup;
  switch (step.kind) {
    case "loading":
      return (
        <div className="sp-status faint" role="status">
          <LoaderCircle size={13} className="spin" /> Checking the speech model…
        </div>
      );
    case "consent":
      return (
        <div className="sp-consent">
          <p>To use speech-to-text you need to download a local model.</p>
          <dl className="st-dl">
            <div className="st-dl-row">
              <dt>Model</dt>
              <dd>NVIDIA Parakeet TDT 0.6B v2 (English, int8), run on this computer's CPU by sherpa-onnx, with Silero VAD to find pauses</dd>
            </div>
            <div className="st-dl-row">
              <dt>Download size</dt>
              <dd>{formatBytes(step.status.downloadBytes)}</dd>
            </div>
            <div className="st-dl-row">
              <dt>Source</dt>
              <dd>sherpa-onnx releases on GitHub (github.com/k2-fsa/sherpa-onnx)</dd>
            </div>
            <div className="st-dl-row">
              <dt>License</dt>
              <dd>CC-BY-4.0</dd>
            </div>
            <div className="st-dl-row">
              <dt>Location</dt>
              <dd>
                <code>{step.status.modelDir}</code>
              </dd>
            </div>
          </dl>
          <p className="faint">Audio stays on this computer: it is never saved or sent anywhere.</p>
        </div>
      );
    case "downloading":
      return <DownloadProgress />;
    case "validating":
      return (
        <div className="sp-status" role="status">
          <LoaderCircle size={13} className="spin" /> Checking the model with a sample clip and looking for a microphone…
        </div>
      );
    case "done":
      return (
        <div className="sp-status sp-ok" role="status">
          <CircleCheck size={16} />
          <div>
            <div className="st-label">You're set up</div>
            <div className="st-hint">
              {hold ? `Hold ${formatCombo(hold)} or click the mic button` : "Click the mic button"} in the composer to
              dictate.
            </div>
          </div>
        </div>
      );
    case "failed":
      return (
        <div className="ns-error sp-error" role="alert">
          <CircleAlert size={14} />
          <span>
            {step.stage === "download"
              ? "The download failed: "
              : step.stage === "validate"
                ? "The check failed: "
                : "Speech-to-text is unavailable: "}
            {step.message}
          </span>
        </div>
      );
  }
}

/** The step's buttons; `onClose` dismisses the flow (Cancel / Not now / Done). */
export function SpeechSetupActions({ setup, onClose }: { setup: SpeechSetup; onClose: () => void }): ReactNode {
  const { step } = setup;
  switch (step.kind) {
    case "loading":
    case "validating":
      return (
        <button type="button" className="btn" onClick={onClose}>
          Close
        </button>
      );
    case "consent":
      return (
        <>
          <button type="button" className="btn" onClick={onClose}>
            Not now
          </button>
          <button type="button" className="btn btn-primary" autoFocus onClick={setup.download}>
            Download
          </button>
        </>
      );
    case "downloading":
      return (
        <button type="button" className="btn" onClick={setup.cancelDownload}>
          Cancel download
        </button>
      );
    case "done":
      return (
        <button type="button" className="btn btn-primary" autoFocus onClick={onClose}>
          Done
        </button>
      );
    case "failed":
      return (
        <>
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
          <button type="button" className="btn btn-primary" autoFocus onClick={setup.retry}>
            Retry
          </button>
        </>
      );
  }
}

/** First-use dialog (GuiShell modal `speechSetup`). Closing it during a download keeps the download running. */
export function SpeechSetupDialog(): ReactNode {
  const setup = useSpeechSetup();
  return (
    <Modal title="Set up speech-to-text" onClose={closeModal} width={560} footer={<SpeechSetupActions setup={setup} onClose={closeModal} />}>
      <SpeechSetupBody setup={setup} />
    </Modal>
  );
}
