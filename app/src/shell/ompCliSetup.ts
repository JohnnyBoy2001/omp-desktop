/**
 * Pure type checks and presentation helpers for first-run OMP CLI onboarding.
 * Kept DOM/Tauri-free so `node --test` can exercise OS/arch narrowing, labels, and failure formatting.
 */
import type {
  OmpCliArch,
  OmpCliDownloadEvent,
  OmpCliOs,
  OmpCliPlatform,
  SupportedOmpCliArch,
  SupportedOmpCliOs,
  SupportedOmpCliPlatform,
} from "../host/ompCli.ts";
import { formatBytes } from "./format.ts";

const SUPPORTED_OS: Record<SupportedOmpCliOs, true> = { windows: true, macos: true, linux: true };
const SUPPORTED_ARCH: Record<SupportedOmpCliArch, true> = { x64: true, arm64: true };
const KNOWN_OS: Record<OmpCliOs, true> = { windows: true, macos: true, linux: true, unsupported: true };
const KNOWN_ARCH: Record<OmpCliArch, true> = { x64: true, arm64: true, unsupported: true };

/** Runtime type check for an IPC `omp_cli_platform` payload. */
export function isOmpCliPlatform(value: unknown): value is OmpCliPlatform {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.os === "string" &&
    v.os in KNOWN_OS &&
    typeof v.arch === "string" &&
    v.arch in KNOWN_ARCH &&
    typeof v.rawOs === "string" &&
    typeof v.rawArch === "string" &&
    typeof v.osLabel === "string" &&
    typeof v.archLabel === "string" &&
    typeof v.supported === "boolean" &&
    (v.assetName === null || typeof v.assetName === "string") &&
    (v.installPath === null || typeof v.installPath === "string") &&
    (v.unsupportedReason === null || typeof v.unsupportedReason === "string")
  );
}

/** Narrows an `OmpCliPlatform` to a verified supported OS + architecture with non-empty asset and install path. */
export function isSupportedOmpCliPlatform(platform: OmpCliPlatform): platform is SupportedOmpCliPlatform {
  return (
    platform.supported &&
    platform.os in SUPPORTED_OS &&
    platform.arch in SUPPORTED_ARCH &&
    typeof platform.assetName === "string" &&
    platform.assetName.length > 0 &&
    typeof platform.installPath === "string" &&
    platform.installPath.length > 0
  );
}

/** Human-readable OS + architecture display string, e.g. `Windows (x64)` or `macOS (ARM64)`. */
export function formatPlatformLabel(platform: Pick<OmpCliPlatform, "osLabel" | "archLabel">): string {
  return `${platform.osLabel} (${platform.archLabel})`;
}

/** Single primary button label tailored to the detected operating system and architecture. */
export function downloadButtonLabel(platform: SupportedOmpCliPlatform, retry = false): string {
  const prefix = retry ? "Retry download for" : "Download OMP CLI for";
  return `${prefix} ${formatPlatformLabel(platform)}`;
}

/** Progress status text for `omp-cli://download` events. */
export function formatDownloadProgress(event: OmpCliDownloadEvent | null): { label: string; fraction: number | null } {
  if (!event || event.phase === "resolving") {
    return { label: "Resolving supported OMP CLI release…", fraction: null };
  }
  const versionSuffix = event.version ? ` v${event.version}` : "";
  switch (event.phase) {
    case "download":
      if (event.total > 0) {
        const fraction = Math.max(0, Math.min(1, event.received / event.total));
        return {
          label: `Downloading OMP CLI${versionSuffix}… ${formatBytes(event.received)} of ${formatBytes(event.total)}`,
          fraction,
        };
      }
      return {
        label:
          event.received > 0
            ? `Downloading OMP CLI${versionSuffix}… ${formatBytes(event.received)}`
            : `Downloading OMP CLI${versionSuffix}…`,
        fraction: null,
      };
    case "verify":
      return { label: `Verifying SHA-256 checksum${versionSuffix}…`, fraction: 1 };
    case "install":
      return { label: `Installing OMP CLI${versionSuffix}…`, fraction: 1 };
    case "done":
      return { label: `Installed OMP CLI${versionSuffix}`, fraction: 1 };
    case "error":
      return { label: event.error ?? "Download failed", fraction: null };
  }
}

/** Formats a failure summary + optional command output for display in the popup. */
export function formatFailureOutput(summary: string, details?: string | null): string {
  const cleanSummary = summary.trim();
  const cleanDetails = details?.trim() ?? "";
  if (!cleanDetails || cleanDetails === cleanSummary) return cleanSummary;
  return `${cleanSummary}\n\n${cleanDetails}`;
}
