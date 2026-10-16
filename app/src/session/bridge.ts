/**
 * Bridge (omp-desktop-bridge extension) result shapes used by the session view, snippet
 * application, and the per-session cost feed (`cost` events, seeded by `cost.get`).
 * Shapes mirror the bridge implementation (BridgeBuilder); calls go through `bridgeCall`.
 */
import type { ImageContent } from "@omp-desktop/collab-client";
import { useEffect, useSyncExternalStore } from "react";
import { bridgeCall, type BridgeState, type CostInfo, host } from "../host";

export interface BridgeModel {
	provider: string;
	id: string;
	name: string;
	reasoning: boolean;
	/** Concrete effort levels the model accepts. */
	thinkingLevels: string[];
	contextWindow: number | null;
	/** Roles currently resolving to this model. */
	roles: string[];
}

export interface ResolvedRole {
	role: string;
	selector: string;
	model: { provider: string; id: string } | null;
	thinkingLevel: string | null;
}

export interface ModelListResult {
	models: BridgeModel[];
	current: { provider: string; id: string } | null;
	role: string | null;
	/** Configured selector strings by role (settings `modelRoles`). */
	roles: Record<string, string>;
	resolvedRoles: ResolvedRole[];
	cycleOrder: string[];
	/** Current context size (tokens); models with a smaller window need a compaction before a session switch. */
	contextTokens: number | null;
	/** Task subagent model selector (`task.agentModelOverrides.task`); null = unset (Task uses the session model). */
	taskModel: string | null;
}

export interface ModelSetTaskResult {
	taskModel: string | null;
}

export interface StateResult {
	state: BridgeState;
}

export interface ModelSetResult extends StateResult {
	changed: boolean;
	role?: string;
}

export interface PromptSnippet {
	id: string;
	name: string;
	description: string;
	placement: "prepend" | "append";
	order: number;
	body: string;
	scope: "user" | "project";
	source: "inherited" | "user" | "project";
	path: string;
}

export interface SnippetsListResult {
	/** Sorted like the prompt-snippets extension: prepends first, then order, name, path. */
	snippets: PromptSnippet[];
}

export interface PromptResult {
	delivery: "turn" | "steer" | "followUp";
	/** False when the session refused the message (see `error`). */
	admitted: boolean;
	error?: string;
}

export interface QueuedMessage {
	text: string;
	images?: ImageContent[];
}

export interface AbortResult {
	wasBusy: boolean;
	/** Queued messages withdrawn by the interrupt (TUI Esc semantics), for the composer to restore. */
	restored?: { steering: QueuedMessage[]; followUp: QueuedMessage[] };
}

/**
 * Apply selected snippets around a message exactly like the prompt-snippets extension:
 * enabled prepends (list order) → text → enabled appends, joined by a blank line.
 */
export function applyPromptSnippets(
	text: string,
	snippets: readonly PromptSnippet[],
	enabledIds: ReadonlySet<string>,
): string {
	const active = snippets.filter(snippet => enabledIds.has(snippet.id));
	if (active.length === 0) return text;
	const prepends = active.filter(snippet => snippet.placement === "prepend").map(snippet => snippet.body);
	const appends = active.filter(snippet => snippet.placement === "append").map(snippet => snippet.body);
	return [...prepends, text, ...appends].join("\n\n");
}

const costs = new Map<string, CostInfo>();
const costListeners = new Set<() => void>();
const seeded = new Set<string>();
let costFeed: (() => void) | null = null;

function setCost(instanceId: string, cost: CostInfo): void {
	costs.set(instanceId, {
		main: cost.main,
		agents: cost.agents,
		total: cost.total,
		premiumRequests: cost.premiumRequests,
		incomplete: cost.incomplete,
		unknownCount: cost.unknownCount,
		sinceClear: cost.sinceClear,
		source: cost.source,
	});
	for (const listener of costListeners) listener();
}

/** One host subscription for the `cost` events of every session. */
function ensureCostFeed(): void {
	if (costFeed !== null) return;
	costFeed = host.on("bridge.event", ({ instanceId, event }) => {
		if (event.name === "cost") setCost(instanceId, event);
	});
}

function subscribeCost(listener: () => void): () => void {
	ensureCostFeed();
	costListeners.add(listener);
	return () => {
		costListeners.delete(listener);
	};
}

/** Session cost (USD) from the bridge; seeded once per session with `cost.get`, then pushed. */
export function useBridgeCost(instanceId: string, bridgeConnected: boolean): CostInfo | null {
	const cost = useSyncExternalStore(subscribeCost, () => costs.get(instanceId) ?? null);
	useEffect(() => {
		if (!bridgeConnected || seeded.has(instanceId)) return;
		seeded.add(instanceId);
		bridgeCall<CostInfo>(instanceId, "cost.get").then(
			result => setCost(instanceId, result),
			() => seeded.delete(instanceId),
		);
	}, [instanceId, bridgeConnected]);
	return cost;
}
