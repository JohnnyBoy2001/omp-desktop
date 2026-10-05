/**
 * Bridge (omp-desktop-bridge extension) result shapes used by the session view, snippet
 * application, and the per-session cost feed (`cost` events, seeded by `cost.get`).
 * Shapes mirror the bridge implementation (BridgeBuilder); calls go through `bridgeCall`.
 */
import type { ImageContent } from "@omp-desktop/collab-client";
import { useEffect, useSyncExternalStore } from "react";
import { type BridgeState, bridgeCall, type HostEvents, host } from "../host";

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

export interface CostInfo {
	/** Recorded-dollar estimates (USD). */
	main: number;
	agents: number;
	total: number;
	premiumRequests?: number | null;
	incomplete: boolean;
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

type BridgeEventPayload = HostEvents["bridge.event"];

const costs = new Map<string, CostInfo>();
const costListeners = new Set<() => void>();
const seeded = new Set<string>();
let costFeed: (() => void) | null = null;
const bridgeEventListeners = new Set<(payload: BridgeEventPayload) => void>();

function setCost(instanceId: string, value: unknown): void {
	if (typeof value !== "object" || value === null || typeof (value as CostInfo).total !== "number") return;
	const cost = value as CostInfo;
	costs.set(instanceId, {
		main: cost.main,
		agents: cost.agents,
		total: cost.total,
		premiumRequests: cost.premiumRequests ?? null,
		incomplete: cost.incomplete === true,
	});
	for (const listener of costListeners) listener();
}

/** One host subscription for all bridge events; cost is cached, everything else fans out. */
function ensureBridgeFeed(): void {
	if (costFeed !== null) return;
	costFeed = host.on("bridge.event", payload => {
		if (payload.event.name === "cost") setCost(payload.instanceId, payload.event);
		for (const listener of bridgeEventListeners) listener(payload);
	});
}

/** Subscribe to bridge events of every session (filter by `instanceId`). */
export function onBridgeEvent(listener: (payload: BridgeEventPayload) => void): () => void {
	ensureBridgeFeed();
	bridgeEventListeners.add(listener);
	return () => {
		bridgeEventListeners.delete(listener);
	};
}

function subscribeCost(listener: () => void): () => void {
	ensureBridgeFeed();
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
