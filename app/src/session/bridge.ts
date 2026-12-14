/**
 * Bridge (omp-desktop-bridge extension) result shapes used by the session view, snippet
 * application, and the per-session bridge feeds: cost (`cost` events, seeded by `cost.get`) and
 * subscription usage (`usage` events, seeded by `usage.get`).
 * Shapes mirror the bridge implementation (BridgeBuilder); calls go through `bridgeCall`.
 */
import type { ImageContent, SubagentLifecyclePayload, SubagentProgressPayload } from "@omp-desktop/collab-client";
import { useEffect, useSyncExternalStore } from "react";
import { bridgeCall, type BridgeEvent, type BridgeState, type CostInfo, host, type UsageInfo } from "../host";
import type { PromptSnippet } from "./composerSubmission";
import { prepareSubagentPrompt, requireSubagentAdmission } from "./subagentPrompt";

export interface BridgeModel {
	provider: string;
	id: string;
	name: string;
	/** Vendor lineage (omp `model.identity.class`, e.g. `anthropic`, `qwen`; `unknown` when unclassified). */
	vendor: string;
	reasoning: boolean;
	/** Concrete effort levels the model accepts. */
	thinkingLevels: string[];
	/**
	 * Exact `thinkingLevel` values `model.assignRole` accepts for this model (`inherit` first; non-reasoning: only it).
	 * Absent from bridges older than `model.assignRole` (a session loaded before the upgrade).
	 */
	assignableThinkingLevels?: string[];
	contextWindow: number | null;
	/** Roles currently resolving to this model. */
	roles: string[];
	/**
	 * Upstream one-line blurb (omp `Model.description`); null when the catalog has none.
	 * Absent from bridges older than `model.clearRole`.
	 */
	description?: string | null;
}

/** Where a role's assignment comes from (omp `getModelRoleProvenance`); null = unset. */
export type RoleSource = "runtime" | "overlay" | "project" | "global" | "default";

/** Display metadata of a known role (omp `getRoleInfo`), in omp order. */
export interface RoleInfo {
	role: string;
	/** Display name (`Fast` for `smol`; a custom role's `modelTags` name or its id). */
	name: string;
	tag: string | null;
	/** omp TUI theme colour token (`success`, `warning`, `accent`, …), unmapped; see `modelRoles.ts` `roleColor`. */
	color: string | null;
	/** `kind`: model-kind roles (image, web, speech, dictation, judge). */
	section: "chat" | "kind";
	hidden: boolean;
	/** Built-in omp role (`MODEL_ROLE_IDS`); false for custom roles from `cycleOrder`/`modelRoles`/`modelTags`. */
	builtin: boolean;
}

export interface ResolvedRole {
	role: string;
	/** Configured selector (`provider/id[:level]`); null for a role with no `modelRoles` entry. */
	selector: string | null;
	/** null = unset or unresolvable. */
	model: { provider: string; id: string } | null;
	thinkingLevel: string | null;
	/** Provenance of the assignment; null when unset. Absent from bridges older than `model.clearRole`. */
	source?: RoleSource | null;
}

export interface ModelListResult {
	models: BridgeModel[];
	current: { provider: string; id: string } | null;
	role: string | null;
	/** Configured selector strings by role (settings `modelRoles`). */
	roles: Record<string, string>;
	/** Every role of `roleInfo` (unset roles have a null `model`). */
	resolvedRoles: ResolvedRole[];
	/** Every known role (built-ins first, then custom roles); absent from bridges older than `model.clearRole`. */
	roleInfo?: RoleInfo[];
	/** Where role assignments are written (omp `modelRoleStorage`). */
	modelRoleStorage?: "global" | "project";
	/** The session overrides the Task subagent model (`model.setTask`); `model.clearTask` removes that override. */
	taskOverridden?: boolean;
	cycleOrder: string[];
	/** Current context size (tokens); models with a smaller window need a compaction before a session switch. */
	contextTokens: number | null;
	/** Task subagent model selector (`task.agentModelOverrides.task`); null = unset (Task uses the session model). */
	taskModel: string | null;
}

/** `model.setTask` / `model.clearTask` result: the effective Task subagent selector afterwards (null = session model). */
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

/** `model.assignRole` result: the role selector written (`provider/id[:level]`); `switched` = active model changed. */
export interface AssignRoleResult {
	role: string;
	value: string;
	switched: boolean;
}

/**
 * `model.clearRole` result: `cleared` = an assignment was removed; `switched` = the active model changed;
 * `resolved` = the role's resolution afterwards (a null `model` when it is now unset).
 */
export interface ClearRoleResult extends StateResult {
	role: string;
	cleared: boolean;
	switched: boolean;
	resolved: ResolvedRole;
}

export interface SnippetsDirs {
	builtin: string;
	inheritedUser?: string;
	user: string;
	project: string;
}

export interface SnippetsListResult {
	/** Sorted like the prompt-snippets extension: prepends first, then order, name, path. */
	snippets: PromptSnippet[];
	dirs?: SnippetsDirs;
}

export interface SnippetsSaveParams {
	path?: string;
	scope: "user" | "project";
	name: string;
	description?: string;
	placement: "prepend" | "append";
	order?: number;
	body: string;
}

export interface SnippetsSaveResult extends SnippetsListResult {
	snippet: PromptSnippet;
}

export interface SnippetsDeleteResult extends SnippetsListResult {
	deleted: string;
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
 * `subagents.get` result: the bridge's latest `task:subagent:progress`/`task:subagent:lifecycle` payload per agent,
 * oldest update first. `omitted` progress payloads (the oldest) did not fit the bridge's result size budget.
 */
export interface SubagentsGetResult {
	progress: SubagentProgressPayload[];
	lifecycle: SubagentLifecyclePayload[];
	omitted: number;
}

/** Image-bearing subagent chat resolves only once the selected agent actually admits the prompt. */
export async function promptSubagentImages(
	instanceId: string,
	agentId: string,
	text: string,
	images: readonly ImageContent[],
): Promise<void> {
	const params = prepareSubagentPrompt(agentId, text, images);
	const result = await bridgeCall(instanceId, "subagents.prompt", params);
	requireSubagentAdmission(result, agentId);
}

type FeedName = "cost" | "usage";
type FeedValue = { cost: CostInfo; usage: UsageInfo };

/**
 * A per-session bridge value: seeded once per session with `method`, then replaced by every `name`
 * bridge event through one shared `host.on("bridge.event")` subscription. `pick` drops the event's
 * `name` (and anything else the bridge may add) so only the declared fields are cached.
 */
function bridgeFeed<N extends FeedName>(
	name: N,
	method: string,
	pick: (value: FeedValue[N]) => FeedValue[N],
): (instanceId: string, bridgeConnected: boolean) => FeedValue[N] | null {
	const values = new Map<string, FeedValue[N]>();
	const listeners = new Set<() => void>();
	const seeded = new Set<string>();
	let feed: (() => void) | null = null;
	const set = (instanceId: string, value: FeedValue[N]): void => {
		values.set(instanceId, pick(value));
		for (const listener of listeners) listener();
	};
	const subscribe = (listener: () => void): (() => void) => {
		feed ??= host.on("bridge.event", ({ instanceId, event }: { instanceId: string; event: BridgeEvent }) => {
			// `event.name === name` cannot narrow through the generic `N`; the union member for `N` carries `FeedValue[N]`.
			if (event.name === name) set(instanceId, event as unknown as FeedValue[N]);
		});
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
		};
	};
	return function useBridgeFeed(instanceId: string, bridgeConnected: boolean): FeedValue[N] | null {
		const value = useSyncExternalStore(subscribe, () => values.get(instanceId) ?? null);
		useEffect(() => {
			if (!bridgeConnected || seeded.has(instanceId)) return;
			seeded.add(instanceId);
			bridgeCall<FeedValue[N]>(instanceId, method).then(
				result => set(instanceId, result),
				() => seeded.delete(instanceId),
			);
		}, [instanceId, bridgeConnected]);
		return value;
	};
}

/** Session cost (USD) from the bridge; seeded once per session with `cost.get`, then pushed. */
export const useBridgeCost = bridgeFeed("cost", "cost.get", cost => ({
	main: cost.main,
	agents: cost.agents,
	total: cost.total,
	premiumRequests: cost.premiumRequests,
	incomplete: cost.incomplete,
	unknownCount: cost.unknownCount,
	sinceClear: cost.sinceClear,
	source: cost.source,
}));

/**
 * Subscription quota of the session's active model and account (omp's status-line usage segment);
 * seeded once per session with `usage.get`, then pushed. Bridges older than `usage.get` leave it null.
 */
export const useBridgeUsage = bridgeFeed("usage", "usage.get", usage => ({
	provider: usage.provider,
	tier: usage.tier,
	fiveHour: usage.fiveHour,
	daily: usage.daily,
	sevenDay: usage.sevenDay,
	monthly: usage.monthly,
	fetchedAt: usage.fetchedAt,
}));
