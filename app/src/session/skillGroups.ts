/**
 * React hook for host-backed skill grouping (`skills.classify` + `skills.groups.changed`).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type BridgeCommand, host, type SkillClassifyResponse, type SkillGroupEntry } from "../host";
import { classifySkillsLocal } from "./skillGroupsCore";
import { SKILL_NAMESPACE } from "./slashCompletion";

export {
	bareSkillName,
	type BuiltSkillSections,
	buildSkillSections,
	classifySkillsLocal,
	type SkillSection,
	trimQuickFact,
} from "./skillGroupsCore";

export interface SkillGroupSessionContext {
	profile?: string | null;
	cwd?: string | null;
	model?: { provider: string; id: string } | null;
}

export interface UseSkillGroupsResult {
	entries: Readonly<Record<string, SkillGroupEntry>>;
	categories: readonly string[];
	pending: boolean;
	llmAvailable: boolean;
	regroupError: string | null;
	regroup(): void;
}

export function useSkillGroups(
	commands: readonly BridgeCommand[],
	session: SkillGroupSessionContext | null,
	enabled = true,
): UseSkillGroupsResult {
	const skillCommands = useMemo(
		() => commands.filter(c => c.source === "skill" || c.name.startsWith(SKILL_NAMESPACE)),
		[commands],
	);
	const localEntries = useMemo(() => classifySkillsLocal(skillCommands), [skillCommands]);
	const [hostState, setHostState] = useState<{
		entries: Record<string, SkillGroupEntry>;
		categories: string[];
		pending: boolean;
		llmAvailable: boolean;
		regroupError: string | null;
	}>({
		entries: {},
		categories: [],
		pending: false,
		llmAvailable: true,
		regroupError: null,
	});
	const [refreshNonce, setRefreshNonce] = useState(0);
	const scopeRef = useRef<string | null>(null);

	const signature = useMemo(
		() =>
			skillCommands
				.map(s => `${s.name}|${s.path ?? ""}|${s.description ?? ""}`)
				.sort()
				.join("\n"),
		[skillCommands],
	);

	const profile = session?.profile ?? undefined;
	const cwd = session?.cwd ?? undefined;
	const model = session?.model ? `${session.model.provider}/${session.model.id}` : undefined;

	const fetchClassify = useCallback(
		(force: boolean) => {
			if (!enabled || skillCommands.length === 0) return;
			if (force) {
				setHostState(prev => ({ ...prev, pending: true, regroupError: null }));
			}
			host
				.call<SkillClassifyResponse>("skills.classify", {
					profile,
					cwd,
					model,
					force,
					skills: skillCommands.map(s => ({
						name: s.name,
						description: s.description,
						path: s.path ?? null,
					})),
				})
				.then(res => {
					scopeRef.current = res.scope;
					setHostState({
						entries: res.entries,
						categories: res.categories,
						pending: res.pending,
						llmAvailable: res.llmAvailable,
						regroupError: null,
					});
				})
				.catch(() => {
					setHostState(prev => ({ ...prev, pending: false }));
				});
		},
		[enabled, skillCommands, profile, cwd, model],
	);

	useEffect(() => {
		if (!enabled || skillCommands.length === 0) return;
		fetchClassify(false);
	}, [enabled, signature, cwd, profile, refreshNonce, fetchClassify, skillCommands.length]);

	useEffect(() => {
		if (!enabled) return;
		return host.on("skills.groups.changed", payload => {
			const data = payload as { scope?: string; llmAvailable?: boolean; error?: string | null } | null;
			if (data?.scope && scopeRef.current && data.scope !== scopeRef.current) return;
			if (data?.error) {
				setHostState(prev => ({
					...prev,
					pending: false,
					llmAvailable: data.llmAvailable ?? false,
					regroupError: data.error ?? null,
				}));
				return;
			}
			setRefreshNonce(n => n + 1);
		});
	}, [enabled]);

	const entries = useMemo(() => ({ ...localEntries, ...hostState.entries }), [localEntries, hostState.entries]);

	const regroup = useCallback(() => {
		fetchClassify(true);
	}, [fetchClassify]);

	return {
		entries,
		categories: hostState.categories,
		pending: hostState.pending,
		llmAvailable: hostState.llmAvailable,
		regroupError: hostState.regroupError,
		regroup,
	};
}
