/**
 * First-run OMP CLI onboarding Tauri commands and progress events (`omp-cli://download`).
 * Outside the desktop app every command rejects and no event fires.
 */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { inTauri } from "./platform";

export type SupportedOmpCliOs = "windows" | "macos" | "linux";
export type OmpCliOs = SupportedOmpCliOs | "unsupported";

export type SupportedOmpCliArch = "x64" | "arm64";
export type OmpCliArch = SupportedOmpCliArch | "unsupported";

export type OmpCliPlatform = {
  os: OmpCliOs;
  arch: OmpCliArch;
  rawOs: string;
  rawArch: string;
  osLabel: string;
  archLabel: string;
  supported: boolean;
  assetName: string | null;
  installPath: string | null;
  unsupportedReason: string | null;
};

export type SupportedOmpCliPlatform = OmpCliPlatform & {
  os: SupportedOmpCliOs;
  arch: SupportedOmpCliArch;
  supported: true;
  assetName: string;
  installPath: string;
  unsupportedReason: null;
};

export type OmpCliInstallResult = {
  version: string;
  installPath: string;
  assetName: string;
  sha256: string;
};

export type OmpCliVerifyResult = {
  ok: boolean;
  path: string;
  version: string | null;
  output: string;
  error: string | null;
};

export type OmpCliDownloadPhase = "resolving" | "download" | "verify" | "install" | "done" | "error";

export type OmpCliDownloadEvent = {
  phase: OmpCliDownloadPhase;
  received: number;
  total: number;
  version: string | null;
  error: string | null;
};

const NEEDS_APP = "Downloading the OMP CLI requires the desktop app.";

function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  return inTauri ? invoke<T>(command, args) : Promise.reject(new Error(NEEDS_APP));
}

export const ompCli = {
  /** Detects OS, architecture, release asset name, and default install path. */
  platform: () => call<OmpCliPlatform>("omp_cli_platform"),
  /** Downloads, SHA-256-verifies, and installs the supported OMP CLI pinned in `omp-cli-compat.json` for this OS/arch. */
  download: () => call<OmpCliInstallResult>("omp_cli_download"),
  /** Runs `<omp> --version` to verify the installed binary executes and communicates. */
  verify: (path?: string) => call<OmpCliVerifyResult>("omp_cli_verify", path ? { path } : {}),
};

/** Subscribes to `omp-cli://download` progress events; returns an unsubscribe function. No-op outside Tauri. */
export function onOmpCliDownload(handler: (event: OmpCliDownloadEvent) => void): () => void {
  if (!inTauri) return () => {};
  const unlisten = listen<OmpCliDownloadEvent>("omp-cli://download", (e) => handler(e.payload));
  return () => {
    void unlisten.then((fn) => fn());
  };
}
