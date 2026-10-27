/**
 * `/clear` in the live session pane. omp's context reset keeps the session and its journal and appends a
 * `reset_boundary` entry, which Collab never replicates; the bridge publishes the latest one as
 * `BridgeState.resetBoundary` (docs/protocol.md). The transcript shows only what follows it, like omp's terminal.
 */
import type { SessionEntry } from "@omp-desktop/collab-client";
import { useState } from "react";
import type { BridgeState } from "../host/types";

export type ResetBoundary = NonNullable<BridgeState["resetBoundary"]>;

/** The bridge's latest `/clear`, kept while the bridge reconnects so a null row bridge doesn't bring cleared history back. */
export function useResetBoundary(bridge: BridgeState | null): ResetBoundary | null {
	const [kept, setKept] = useState<ResetBoundary | null>(bridge?.resetBoundary ?? null);
	const current = bridge === null ? kept : (bridge.resetBoundary ?? null);
	if (current?.id !== kept?.id || current?.lastHiddenId !== kept?.lastHiddenId) setKept(current);
	return current;
}

/**
 * Entries after the boundary: Collab entries arrive in journal order, so everything through `lastHiddenId` predates
 * the `/clear`. When that entry isn't in `entries` (the previous session's snapshot during a rejoin), all show.
 */
export function entriesSinceClear(entries: readonly SessionEntry[], lastHiddenId: string | null): readonly SessionEntry[] {
	if (lastHiddenId === null) return entries;
	for (let i = entries.length - 1; i >= 0; i--) {
		if (entries[i].id === lastHiddenId) return entries.slice(i + 1);
	}
	return entries;
}
