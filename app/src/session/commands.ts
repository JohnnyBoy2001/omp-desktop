/**
 * Bridge `commands.list` catalog shared by the command palette and the composer's slash popup (one fetch per
 * instance, cached 30 s; a stale catalog stays visible while it refreshes), plus the composer's recently used slash
 * commands (host settings `slashCommandRecent`).
 */
import { useEffect, useMemo, useState } from "react";
import { type BridgeCommand, bridgeCall } from "../host";
import { describeError, updateSettings, useSettingsStore } from "../state";
import { canonicalSlashCommand, pushRecent } from "./slashCompletion";

const COMMANDS_TTL_MS = 30_000;
const cache = new Map<string, { at: number; commands: BridgeCommand[] }>();
const inflight = new Map<string, Promise<BridgeCommand[]>>();

export interface BridgeCommandsState {
	commands: BridgeCommand[];
	loading: boolean;
	error: string | null;
}

const NO_COMMANDS: BridgeCommandsState = { commands: [], loading: false, error: null };

/** The instance's catalog: the cached one while fresh, else one shared `commands.list` call. */
export function loadBridgeCommands(instanceId: string): Promise<BridgeCommand[]> {
	const cached = cache.get(instanceId);
	if (cached && Date.now() - cached.at < COMMANDS_TTL_MS) return Promise.resolve(cached.commands);
	let pending = inflight.get(instanceId);
	if (!pending) {
		pending = bridgeCall<{ commands: BridgeCommand[] }>(instanceId, "commands.list")
			.then(({ commands }) => {
				cache.set(instanceId, { at: Date.now(), commands });
				return commands;
			})
			.finally(() => inflight.delete(instanceId));
		inflight.set(instanceId, pending);
	}
	return pending;
}

/** `commands.list` of a bridged session; `instanceId` null = none (no fetch). */
export function useBridgeCommands(instanceId: string | null): BridgeCommandsState {
	const [state, setState] = useState<BridgeCommandsState>(NO_COMMANDS);
	useEffect(() => {
		if (!instanceId) {
			setState(NO_COMMANDS);
			return;
		}
		const cached = cache.get(instanceId);
		if (cached && Date.now() - cached.at < COMMANDS_TTL_MS) {
			setState({ commands: cached.commands, loading: false, error: null });
			return;
		}
		let cancelled = false;
		setState({ commands: cached?.commands ?? [], loading: true, error: null });
		loadBridgeCommands(instanceId).then(
			commands => !cancelled && setState({ commands, loading: false, error: null }),
			(err: unknown) => !cancelled && setState({ commands: cached?.commands ?? [], loading: false, error: describeError(err) }),
		);
		return () => {
			cancelled = true;
		};
	}, [instanceId]);
	return state;
}

/** Recently sent slash commands (canonical names, most recent first). */
export function useSlashRecent(): readonly string[] {
	const stored = useSettingsStore(s => s.settings.slashCommandRecent);
	return useMemo(() => (Array.isArray(stored) ? stored.filter(name => typeof name === "string") : []), [stored]);
}

/**
 * Records a sent `/command …` text in `slashCommandRecent` when its name or alias is in the instance's catalog
 * (stored under the canonical name). Never rejects; a catalog that cannot be loaded records nothing.
 */
export function recordSlashCommand(instanceId: string, text: string): void {
	const token = text.trimStart().slice(1).split(/\s/, 1)[0] ?? "";
	if (!token) return;
	loadBridgeCommands(instanceId).then(
		commands => {
			const name = canonicalSlashCommand(commands, token);
			if (name === null) return;
			updateSettings(settings => {
				const stored = settings.slashCommandRecent;
				return { ...settings, slashCommandRecent: pushRecent(Array.isArray(stored) ? stored : [], name) };
			});
		},
		() => {},
	);
}
