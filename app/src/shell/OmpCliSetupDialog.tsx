/**
 * First-run OMP CLI onboarding popup: appears when the host reports `ompPath === null` (OMP CLI not installed).
 * Detects the operating system and CPU architecture, presents one OS-tailored download button, streams verified
 * download progress (`omp-cli://download`), runs a post-install communication check (`omp_cli_verify` + `host.info`),
 * shows raw failure output on any error, and dismisses into the normal UX once communication succeeds.
 */
import { CircleAlert, CircleCheck, Download, LoaderCircle } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { inTauri } from "../host/platform";
import { ompCli, onOmpCliDownload } from "../host/ompCli";
import type {
  OmpCliDownloadEvent,
  OmpCliInstallResult,
  OmpCliPlatform,
  SupportedOmpCliPlatform,
} from "../host/ompCli";
import { describeError, refreshHostInfo, useHostInfo, useOverlay } from "../state";
import {
  downloadButtonLabel,
  formatDownloadProgress,
  formatFailureOutput,
  formatPlatformLabel,
  isOmpCliPlatform,
  isSupportedOmpCliPlatform,
} from "./ompCliSetup";

type Step =
  | { kind: "detecting" }
  | { kind: "ready"; platform: SupportedOmpCliPlatform }
  | { kind: "unsupported"; platform: OmpCliPlatform }
  | { kind: "downloading"; platform: SupportedOmpCliPlatform; progress: OmpCliDownloadEvent | null }
  | { kind: "verifying"; platform: SupportedOmpCliPlatform; installed: OmpCliInstallResult }
  | { kind: "done"; version: string; path: string }
  | {
      kind: "failed";
      stage: "platform" | "download" | "verify";
      message: string;
      output: string;
      platform: SupportedOmpCliPlatform | null;
      installed: OmpCliInstallResult | null;
    };

/** Gates the shell when the desktop host reports no OMP CLI installed (`hostInfo.ompPath === null`). */
export function OmpCliSetup(): ReactNode {
  const { info: hostInfo } = useHostInfo();
  const [active, setActive] = useState(false);

  useEffect(() => {
    if (inTauri && hostInfo !== null && hostInfo.ompPath === null) {
      setActive(true);
    }
  }, [hostInfo]);

  if (!active) return null;
  return <OmpCliSetupDialog hostOmpPath={hostInfo?.ompPath ?? null} onComplete={() => setActive(false)} />;
}

function OmpCliSetupDialog({
  hostOmpPath,
  onComplete,
}: {
  hostOmpPath: string | null;
  onComplete: () => void;
}): ReactNode {
  useOverlay(true);
  const [step, setStep] = useState<Step>({ kind: "detecting" });
  const mounted = useRef(true);
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Dismiss automatically if OMP CLI was detected externally while sitting on the initial prompt.
  useEffect(() => {
    if (hostOmpPath && (step.kind === "detecting" || step.kind === "ready")) {
      onComplete();
    }
  }, [hostOmpPath, step.kind, onComplete]);

  // Detect OS/architecture and run runtime type checks on mount.
  const detect = useCallback(() => {
    setStep({ kind: "detecting" });
    ompCli
      .platform()
      .then((raw) => {
        if (!mounted.current) return;
        if (!isOmpCliPlatform(raw)) {
          setStep({
            kind: "failed",
            stage: "platform",
            message: "Received an invalid operating system payload from OMP Desktop.",
            output: JSON.stringify(raw, null, 2),
            platform: null,
            installed: null,
          });
          return;
        }
        if (!isSupportedOmpCliPlatform(raw)) {
          setStep({ kind: "unsupported", platform: raw });
          return;
        }
        setStep({ kind: "ready", platform: raw });
      })
      .catch((err) => {
        if (!mounted.current) return;
        const msg = describeError(err);
        setStep({
          kind: "failed",
          stage: "platform",
          message: "Could not detect your operating system.",
          output: msg,
          platform: null,
          installed: null,
        });
      });
  }, []);

  useEffect(() => {
    detect();
  }, [detect]);

  // Subscribe to download progress events while downloading.
  useEffect(() => {
    if (step.kind !== "downloading") return;
    return onOmpCliDownload((event) => {
      if (!mounted.current) return;
      setStep((cur) => (cur.kind === "downloading" ? { ...cur, progress: event } : cur));
    });
  }, [step.kind]);

  // Auto-enter the normal UX shortly after communication succeeds.
  useEffect(() => {
    if (step.kind !== "done") return;
    const timer = window.setTimeout(onComplete, 900);
    return () => clearTimeout(timer);
  }, [step.kind, onComplete]);

  const runVerification = useCallback(
    async (platform: SupportedOmpCliPlatform, installed: OmpCliInstallResult) => {
      setStep({ kind: "verifying", platform, installed });
      try {
        const verify = await ompCli.verify(installed.installPath);
        if (!mounted.current) return;
        if (!verify.ok) {
          setStep({
            kind: "failed",
            stage: "verify",
            message: verify.error ?? "OMP CLI failed its post-install communication check.",
            output: formatFailureOutput(verify.error ?? "Communication check failed.", verify.output),
            platform,
            installed,
          });
          return;
        }
        const updatedHost = await refreshHostInfo();
        if (!mounted.current) return;
        if (!updatedHost || !updatedHost.ompPath) {
          setStep({
            kind: "failed",
            stage: "verify",
            message: "OMP CLI responded, but the OMP Desktop host did not detect it.",
            output: formatFailureOutput(
              "Host `host.info` still returned ompPath = null after installation.",
              verify.output || `Installed at: ${installed.installPath}`,
            ),
            platform,
            installed,
          });
          return;
        }
        setStep({
          kind: "done",
          version: verify.version ?? installed.version,
          path: updatedHost.ompPath,
        });
      } catch (err) {
        if (!mounted.current) return;
        const msg = describeError(err);
        setStep({
          kind: "failed",
          stage: "verify",
          message: "Communication check failed.",
          output: msg,
          platform,
          installed,
        });
      }
    },
    [],
  );

  const startDownload = useCallback(
    async (platform: SupportedOmpCliPlatform) => {
      setStep({ kind: "downloading", platform, progress: null });
      try {
        const installed = await ompCli.download();
        if (!mounted.current) return;
        await runVerification(platform, installed);
      } catch (err) {
        if (!mounted.current) return;
        const msg = describeError(err);
        setStep({
          kind: "failed",
          stage: "download",
          message: "Failed to download and install OMP CLI.",
          output: msg,
          platform,
          installed: null,
        });
      }
    },
    [runVerification],
  );

  // Move focus into the dialog when it opens.
  useEffect(() => {
    const first = dialogRef.current?.querySelector<HTMLElement>("[autofocus], button:not(:disabled)");
    (first ?? dialogRef.current)?.focus();
  }, [step.kind]);

  return (
    <div className="modal-backdrop">
      <div
        ref={dialogRef}
        className="modal"
        style={{ width: 540 }}
        role="dialog"
        aria-modal="true"
        aria-label="OMP CLI Required"
        tabIndex={-1}
      >
        <header className="modal-head">
          <h2>OMP CLI Required</h2>
        </header>
        <div className="modal-body">
          <OmpCliSetupBody step={step} />
        </div>
        <footer className="modal-foot">
          <OmpCliSetupFooter
            step={step}
            onDownload={startDownload}
            onRetryVerify={runVerification}
            onRetryDetect={detect}
            onContinue={onComplete}
          />
        </footer>
      </div>
    </div>
  );
}

function OmpCliSetupBody({ step }: { step: Step }): ReactNode {
  switch (step.kind) {
    case "detecting":
      return (
        <div className="sp-status faint" role="status">
          <LoaderCircle size={14} className="spin" /> Detecting your operating system…
        </div>
      );
    case "ready":
      return (
        <div className="sp-consent">
          <p className="omp-cli-copy">
            OMP Desktop needs the OMP CLI installed on this computer before you can start sessions. Click below to
            download and verify it automatically.
          </p>
          <dl className="st-dl">
            <div className="st-dl-row">
              <dt>Operating system</dt>
              <dd>{formatPlatformLabel(step.platform)}</dd>
            </div>
            <div className="st-dl-row">
              <dt>Release asset</dt>
              <dd>
                <code>{step.platform.assetName}</code>
              </dd>
            </div>
            <div className="st-dl-row">
              <dt>Install location</dt>
              <dd>
                <code>{step.platform.installPath}</code>
              </dd>
            </div>
          </dl>
        </div>
      );
    case "unsupported":
      return (
        <div className="omp-cli-error-wrap">
          <div className="ns-error sp-error" role="alert">
            <CircleAlert size={14} />
            <span>Unsupported operating system: {formatPlatformLabel(step.platform)}</span>
          </div>
          <pre className="omp-cli-error-out">
            {step.platform.unsupportedReason ??
              `Automatic OMP CLI download is not available for ${formatPlatformLabel(step.platform)}.`}
          </pre>
        </div>
      );
    case "downloading": {
      const { label, fraction } = formatDownloadProgress(step.progress);
      return (
        <div className="sp-progress" role="status">
          <div className="sp-progress-label">
            <LoaderCircle size={14} className="spin" />
            {label}
          </div>
          {fraction !== null ? (
            <div
              className="sp-progress-bar"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(fraction * 100)}
            >
              <div className="sp-progress-fill" style={{ width: `${fraction * 100}%` }} />
            </div>
          ) : (
            <div className="sp-progress-bar omp-cli-progress-bar-indeterminate" role="progressbar" aria-label={label}>
              <div className="sp-progress-fill" />
            </div>
          )}
        </div>
      );
    }
    case "verifying":
      return (
        <div className="sp-status" role="status">
          <LoaderCircle size={14} className="spin" />
          <span>Verifying communication with OMP CLI v{step.installed.version}…</span>
        </div>
      );
    case "done":
      return (
        <div className="sp-status sp-ok" role="status">
          <CircleCheck size={16} />
          <div>
            <div className="st-label">OMP CLI v{step.version} connected</div>
            <div className="st-hint">Opening OMP Desktop…</div>
          </div>
        </div>
      );
    case "failed":
      return (
        <div className="omp-cli-error-wrap">
          <div className="ns-error sp-error" role="alert">
            <CircleAlert size={14} />
            <span>{step.message}</span>
          </div>
          {step.output && <pre className="omp-cli-error-out">{step.output}</pre>}
        </div>
      );
  }
}

function OmpCliSetupFooter({
  step,
  onDownload,
  onRetryVerify,
  onRetryDetect,
  onContinue,
}: {
  step: Step;
  onDownload: (platform: SupportedOmpCliPlatform) => void;
  onRetryVerify: (platform: SupportedOmpCliPlatform, installed: OmpCliInstallResult) => void;
  onRetryDetect: () => void;
  onContinue: () => void;
}): ReactNode {
  switch (step.kind) {
    case "detecting":
    case "downloading":
    case "verifying":
      return (
        <button type="button" className="btn btn-primary" disabled>
          <LoaderCircle size={13} className="spin" />{" "}
          {step.kind === "detecting"
            ? "Detecting…"
            : step.kind === "downloading"
              ? "Downloading…"
              : "Checking communication…"}
        </button>
      );
    case "ready":
      return (
        <button type="button" className="btn btn-primary" autoFocus onClick={() => onDownload(step.platform)}>
          <Download size={13} /> {downloadButtonLabel(step.platform)}
        </button>
      );
    case "unsupported":
      return (
        <button type="button" className="btn btn-primary" disabled>
          Download unavailable
        </button>
      );
    case "done":
      return (
        <button type="button" className="btn btn-primary" autoFocus onClick={onContinue}>
          Continue
        </button>
      );
    case "failed":
      if (step.stage === "verify" && step.platform && step.installed) {
        const { platform, installed } = step;
        return (
          <button type="button" className="btn btn-primary" autoFocus onClick={() => onRetryVerify(platform, installed)}>
            Retry communication check
          </button>
        );
      }
      if (step.platform) {
        const { platform } = step;
        return (
          <button type="button" className="btn btn-primary" autoFocus onClick={() => onDownload(platform)}>
            <Download size={13} /> {downloadButtonLabel(platform, true)}
          </button>
        );
      }
      return (
        <button type="button" className="btn btn-primary" autoFocus onClick={onRetryDetect}>
          Retry detection
        </button>
      );
  }
}
