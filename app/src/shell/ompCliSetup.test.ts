import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { OmpCliPlatform } from "../host/ompCli.ts";
import {
  downloadButtonLabel,
  formatDownloadProgress,
  formatFailureOutput,
  formatPlatformLabel,
  isOmpCliPlatform,
  isSupportedOmpCliPlatform,
} from "./ompCliSetup.ts";

const WIN_X64: OmpCliPlatform = {
  os: "windows",
  arch: "x64",
  rawOs: "windows",
  rawArch: "x86_64",
  osLabel: "Windows",
  archLabel: "x64",
  supported: true,
  assetName: "omp-windows-x64.exe",
  installPath: "C:\\Users\\dev\\AppData\\Local\\omp\\omp.exe",
  unsupportedReason: null,
};

const MAC_ARM64: OmpCliPlatform = {
  os: "macos",
  arch: "arm64",
  rawOs: "macos",
  rawArch: "aarch64",
  osLabel: "macOS",
  archLabel: "ARM64",
  supported: true,
  assetName: "omp-darwin-arm64",
  installPath: "/Users/dev/.local/bin/omp",
  unsupportedReason: null,
};

const UNSUPPORTED: OmpCliPlatform = {
  os: "unsupported",
  arch: "unsupported",
  rawOs: "freebsd",
  rawArch: "riscv64",
  osLabel: "freebsd",
  archLabel: "riscv64",
  supported: false,
  assetName: null,
  installPath: null,
  unsupportedReason: "No prebuilt OMP CLI release is available for freebsd (riscv64).",
};

describe("ompCliSetup platform type checks", () => {
  it("validates well-formed platform payloads and rejects malformed ones", () => {
    assert.equal(isOmpCliPlatform(WIN_X64), true);
    assert.equal(isOmpCliPlatform(UNSUPPORTED), true);
    assert.equal(isOmpCliPlatform(null), false);
    assert.equal(isOmpCliPlatform({ ...WIN_X64, os: "solaris" }), false);
    assert.equal(isOmpCliPlatform({ ...WIN_X64, arch: "mips" }), false);
    assert.equal(isOmpCliPlatform({ ...WIN_X64, supported: "yes" }), false);
  });

  it("narrows supported platforms and rejects unsupported or incomplete ones", () => {
    assert.equal(isSupportedOmpCliPlatform(WIN_X64), true);
    assert.equal(isSupportedOmpCliPlatform(MAC_ARM64), true);
    assert.equal(isSupportedOmpCliPlatform(UNSUPPORTED), false);
    assert.equal(isSupportedOmpCliPlatform({ ...WIN_X64, assetName: null }), false);
    assert.equal(isSupportedOmpCliPlatform({ ...WIN_X64, installPath: "" }), false);
  });
});

describe("ompCliSetup presentation helpers", () => {
  it("formats OS-specific labels and download button text", () => {
    assert.equal(formatPlatformLabel(WIN_X64), "Windows (x64)");
    assert.equal(formatPlatformLabel(MAC_ARM64), "macOS (ARM64)");
    if (!isSupportedOmpCliPlatform(WIN_X64)) assert.fail("expected WIN_X64 to be supported");
    assert.equal(downloadButtonLabel(WIN_X64), "Download OMP CLI for Windows (x64)");
    assert.equal(downloadButtonLabel(WIN_X64, true), "Retry download for Windows (x64)");
  });

  it("formats download progress phases and byte fractions", () => {
    assert.deepEqual(formatDownloadProgress(null), {
      label: "Resolving supported OMP CLI release…",
      fraction: null,
    });
    const mid = formatDownloadProgress({
      phase: "download",
      received: 5 * 1024 * 1024,
      total: 20 * 1024 * 1024,
      version: "19.4.5",
      error: null,
    });
    assert.equal(mid.fraction, 0.25);
    assert.match(mid.label, /Downloading OMP CLI v19\.4\.5…/);
    assert.deepEqual(
      formatDownloadProgress({
        phase: "verify",
        received: 100,
        total: 100,
        version: "19.4.5",
        error: null,
      }),
      { label: "Verifying SHA-256 checksum v19.4.5…", fraction: 1 },
    );
  });

  it("combines failure summary and details without duplicating identical strings", () => {
    assert.equal(formatFailureOutput("Network timeout"), "Network timeout");
    assert.equal(formatFailureOutput("Network timeout", "Network timeout"), "Network timeout");
    assert.equal(
      formatFailureOutput("Communication check failed", "exit code 1: missing dll"),
      "Communication check failed\n\nexit code 1: missing dll",
    );
  });
});
