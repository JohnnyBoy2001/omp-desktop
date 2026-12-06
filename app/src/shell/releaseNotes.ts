/** Pure view-model helpers for consumer-facing versioned release notes in the Updates tab. */
import type { ReleaseNote, ReleaseNoteItem, UpdateStatus } from "../host";

export type LayeredItem = { version: string; item: ReleaseNoteItem };

export type LayeredNotes = {
  features: LayeredItem[];
  changes: LayeredItem[];
  fixes: LayeredItem[];
  /** Number of distinct versions merged into these layers. */
  versionCount: number;
};

export type ReleaseNotesView = {
  /** Releases newer than `installedVersion` when an update is available. */
  pending: ReleaseNote[];
  /** Merged New Features -> Changes -> Bug Fixes across `pending`. */
  pendingLayers: LayeredNotes;
  /** The release currently installed (or newest release when up to date). */
  current: ReleaseNote | null;
  /** Earlier releases not shown in `pending` or `current`. */
  older: ReleaseNote[];
};

export function formatVersion(version: string | null | undefined): string {
  if (!version) return "unknown";
  return version.startsWith("v") ? version : `v${version}`;
}

export function mergeReleaseLayers(releases: ReleaseNote[]): LayeredNotes {
  const features: LayeredItem[] = [];
  const changes: LayeredItem[] = [];
  const fixes: LayeredItem[] = [];
  for (const r of releases) {
    for (const item of r.features) features.push({ version: r.version, item });
    for (const item of r.changes) changes.push({ version: r.version, item });
    for (const item of r.fixes) fixes.push({ version: r.version, item });
  }
  return { features, changes, fixes, versionCount: releases.length };
}

export function hasAnyLayeredItems(layers: LayeredNotes): boolean {
  return layers.features.length > 0 || layers.changes.length > 0 || layers.fixes.length > 0;
}

export function buildReleaseNotesView(status: UpdateStatus | null): ReleaseNotesView {
  if (!status || status.releases.length === 0) {
    return {
      pending: [],
      pendingLayers: { features: [], changes: [], fixes: [], versionCount: 0 },
      current: null,
      older: [],
    };
  }
  const { releases, installedVersion, state } = status;
  if (state === "available") {
    const installedIdx = installedVersion ? releases.findIndex((r) => r.version === installedVersion) : -1;
    const pending = installedIdx === -1 ? releases : releases.slice(0, installedIdx);
    const current = installedIdx !== -1 ? releases[installedIdx]! : null;
    const older = installedIdx !== -1 ? releases.slice(installedIdx + 1) : [];
    return {
      pending,
      pendingLayers: mergeReleaseLayers(pending),
      current,
      older,
    };
  }
  const currentIdx = installedVersion ? releases.findIndex((r) => r.version === installedVersion) : 0;
  const idx = currentIdx >= 0 ? currentIdx : 0;
  return {
    pending: [],
    pendingLayers: { features: [], changes: [], fixes: [], versionCount: 0 },
    current: releases[idx] ?? null,
    older: releases.slice(idx + 1),
  };
}
