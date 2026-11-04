/**
 * Model switcher (Alt+P), the native picker of the same key: Enter switches the session model only (`model.set
 * {provider,id}`, compacting first when the conversation exceeds the target's window); `@` lists the Ctrl+P quick
 * roles (default/smol/slow…, `model.set {role}`); Alt+P inside toggles Task mode (`model.setTask`, session-only).
 * Alt+T assigns the highlighted model directly to Task subagents without changing the session model.
 * Rows come from host `models.catalog`: models that model visibility hides are not offered (quick roles still resolve
 * to them); the header opens Settings → Models.
 */
import { Cpu, EyeOff, Star } from "lucide-react";
import type { KeyboardEvent, ReactNode } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { type BridgeState, bridgeCall } from "../host";
import { formatCombo, openModelVisibility, registerAction, useKeybindings, useModelCatalog, useModelVisibility, useSettings } from "../state";
import type { BridgeModel, ModelSetTaskResult, ResolvedRole } from "./bridge";
import { describeError } from "./format";
import { useModal } from "./modal";
import { VendorLogo } from "./VendorLogo";

type Mode = "session" | "role" | "task";
type Level = "info" | "warning" | "error";

export interface ModelSwitcherProps {
	instanceId: string;
	bridge: BridgeState;
	onClose(): void;
	onNotify(level: Level, message: string): void;
}

const NOTE: Record<Mode, string> = {
	session: "Session-only switch — role models stay unchanged",
	role: "Quick role switch — applies its model and thinking for this session",
	task: "Task subagent switch — spawned task agents use this model (session-only)",
};

const ENTER: Record<Mode, string> = {
	session: "use for this session",
	role: "apply role model",
	task: "use for Task subagents",
};

const keyOf = (m: { provider: string; id: string }): string => `${m.provider}/${m.id}`;

function fmtContext(tokens: number | null): string | null {
	if (!tokens) return null;
	return tokens >= 1_000_000 ? `${(tokens / 1_000_000).toFixed(1)}M` : `${Math.round(tokens / 1000)}k`;
}

export function ModelSwitcher({ instanceId, bridge, onClose, onNotify }: ModelSwitcherProps): ReactNode {
	useModal(true, onClose);
	const keys = useKeybindings();
	const favoriteKeys = useSettings().modelFavorites;
	const favorites = useMemo(() => new Set(favoriteKeys ?? []), [favoriteKeys]);
	const catalog = useModelCatalog(instanceId);
	const list = catalog.result?.catalog ?? null;
	const { isHidden } = catalog;
	const pendingProposals = useModelVisibility(s => s.proposals.length);
	const [query, setQuery] = useState("");
	const [task, setTask] = useState(false);
	const [favoritesOnly, setFavoritesOnly] = useState(false);
	const [focus, setFocus] = useState(0);
	const [busyKey, setBusyKey] = useState<string | null>(null);
	const listRef = useRef<HTMLDivElement | null>(null);

	const manageVisibility = (): void => {
		onClose();
		openModelVisibility(instanceId);
	};

	const mode: Mode = task ? "task" : query.startsWith("@") ? "role" : "session";
	const modeRef = useRef(mode);
	modeRef.current = mode;

	// The picker's own key toggles Task mode while it is open (ignored in the quick-role list, as natively).
	useEffect(
		() =>
			registerAction("model.switch", () => {
				if (modeRef.current !== "role") setTask(t => !t);
				return true;
			}),
		[],
	);

	// Offered rows: the catalog minus hidden models (a hidden model is never resurrected by a search).
	const { models, hiddenCount, hiddenMatches } = useMemo(() => {
		const needle = query.trim().toLowerCase();
		const all = list?.models ?? [];
		const candidates = favoritesOnly ? all.filter(m => favorites.has(keyOf(m))) : all;
		const matching = needle ? candidates.filter(m => `${keyOf(m)} ${m.name}`.toLowerCase().includes(needle)) : candidates;
		const offered = matching.filter(m => !isHidden(m));
		return {
			models: [...offered].sort((a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name)),
			hiddenCount: all.filter(isHidden).length,
			hiddenMatches: matching.length - offered.length,
		};
	}, [list, query, isHidden, favoritesOnly, favorites]);

	// Quick roles = the Ctrl+P cycle (`cycleOrder`) roles that resolve to a model, in cycle order.
	const roles = useMemo(() => {
		if (!list) return [];
		const needle = query.slice(1).trim().toLowerCase();
		return list.cycleOrder
			.map(role => list.resolvedRoles.find(r => r.role === role && r.model !== null))
			.filter((r): r is ResolvedRole & { model: { provider: string; id: string } } => r !== undefined && r.model !== null)
			.filter(r => !needle || `@${r.role} ${keyOf(r.model)}`.toLowerCase().includes(needle));
	}, [list, query]);

	const count = mode === "role" ? roles.length : models.length;
	const sessionCurrent = bridge.model ? keyOf(bridge.model) : null;
	const currentHidden = !!bridge.model && isHidden(bridge.model);
	const current = mode === "role" ? bridge.role : mode === "task" ? (list?.taskModel ?? sessionCurrent) : sessionCurrent;

	// Entering a mode (or the first load) lands on its current item, like the native picker; filter keystrokes
	// within a mode reset to the top instead (input onChange).
	useEffect(() => {
		const index = mode === "role" ? roles.findIndex(r => r.role === current) : models.findIndex(m => keyOf(m) === current);
		setFocus(Math.max(0, index));
	}, [mode, list]);

	useEffect(() => {
		listRef.current?.querySelector<HTMLElement>(`[data-index="${focus}"]`)?.scrollIntoView({ block: "nearest" });
	}, [focus]);

	const overContext = (model: BridgeModel): boolean =>
		model.contextWindow !== null && (list?.contextTokens ?? 0) > model.contextWindow;

	const run = async (key: string, action: () => Promise<unknown>): Promise<void> => {
		setBusyKey(key);
		try {
			await action();
			onClose();
		} catch (err) {
			onNotify("error", `Model switch failed: ${describeError(err)}`);
		} finally {
			setBusyKey(null);
		}
	};

	const switchSession = (model: BridgeModel): void => {
		const target = keyOf(model);
		if (!overContext(model)) {
			void run(`m:${target}`, () => bridgeCall(instanceId, "model.set", { provider: model.provider, id: model.id }));
			return;
		}
		// Natively the picker closes, `/compact` runs, and the switch follows only a successful compaction.
		onClose();
		onNotify("info", `Compacting before switching to ${target} (the conversation exceeds its context window)…`);
		bridgeCall(instanceId, "compact", {})
			.then(() => bridgeCall(instanceId, "model.set", { provider: model.provider, id: model.id }))
			.catch((err: unknown) => onNotify("error", `Switch to ${target} failed: ${describeError(err)}`));
	};

	const assignTask = (model: BridgeModel): void => {
		void run(`m:${keyOf(model)}`, async () => {
			const result = await bridgeCall<ModelSetTaskResult>(instanceId, "model.setTask", { provider: model.provider, id: model.id });
			onNotify("info", `Task subagent model (session-only): ${result.taskModel ?? keyOf(model)}. Use /agents to persist.`);
		});
	};

	const activate = (index: number): void => {
		if (busyKey !== null) return;
		if (mode === "role") {
			const role = roles[index];
			if (role) void run(`r:${role.role}`, () => bridgeCall(instanceId, "model.set", { role: role.role }));
			return;
		}
		const model = models[index];
		if (!model) return;
		if (mode === "session") {
			switchSession(model);
			return;
		}
		assignTask(model);
	};

	const assignTaskRef = useRef<() => boolean>(() => false);
	assignTaskRef.current = () => {
		if (mode === "role") return false;
		const model = models[Math.min(focus, models.length - 1)];
		if (busyKey === null && model) assignTask(model);
		return true;
	};
	useEffect(() => registerAction("model.assignTask", () => assignTaskRef.current()), []);

	const toggleFavorites = (): void => {
		setFavoritesOnly(value => !value);
		setFocus(0);
	};
	const favoritesActionRef = useRef<() => boolean>(() => false);
	favoritesActionRef.current = () => {
		if (mode === "role") return false;
		toggleFavorites();
		return true;
	};
	useEffect(() => registerAction("model.toggleFavorites", () => favoritesActionRef.current()), []);

	const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
		if (e.key === "ArrowDown" || e.key === "ArrowUp") {
			e.preventDefault();
			if (count > 0) setFocus(i => (Math.min(i, count - 1) + (e.key === "ArrowDown" ? 1 : count - 1)) % count);
		} else if (e.key === "Enter" && !(e.target instanceof HTMLButtonElement)) {
			e.preventDefault();
			activate(Math.min(focus, count - 1));
		} else if (e.key === "Escape") {
			e.preventDefault();
			onClose();
		}
	};

	const toggleKey = keys["model.switch"] ? formatCombo(keys["model.switch"]) : null;
	const taskKey = keys["model.assignTask"] ? formatCombo(keys["model.assignTask"]) : null;
	const favoritesKey = keys["model.toggleFavorites"] ? formatCombo(keys["model.toggleFavorites"]) : null;
	const hint = [
		`↑↓ ${mode === "role" ? "roles" : "models"}`,
		`Enter ${ENTER[mode]}`,
		...(taskKey && mode !== "role" ? [`${taskKey} assign task model`] : []),
		...(favoritesKey && mode !== "role" ? [`${favoritesKey} ${favoritesOnly ? "all models" : "favorites only"}`] : []),
		"type to search",
		...(mode === "session" ? ["@ quick roles"] : []),
		"Esc close",
		...(toggleKey && mode !== "role" ? [`${toggleKey} ${mode === "task" ? "session model" : "task model"}`] : []),
	].join(" · ");
	let lastProvider = "";

	return (
		<div className="sv-modal-backdrop" onMouseDown={e => e.target === e.currentTarget && onClose()}>
			<div
				className={`sv-modal sv-modelhub${mode === "task" ? " sv-switcher--task" : ""}`}
				role="dialog"
				aria-label={mode === "task" ? "Switch task model" : "Switch model"}
				onKeyDown={onKeyDown}
			>
				<div className="sv-modal-head">
					<Cpu size={15} aria-hidden />
					<span className="sv-modal-title">{mode === "task" ? "Switch task model" : "Switch model"}</span>
					<span className="sv-modal-sub">
						{sessionCurrent ?? "no model"}
						{currentHidden ? " (hidden)" : ""}
						{bridge.role ? ` · role ${bridge.role}` : ""}
						{list?.taskModel ? ` · task ${list.taskModel}` : ""}
					</span>
					<button
						type="button"
						className={`sv-linkbtn sv-switcher-visibility${pendingProposals > 0 ? " sv-switcher-visibility--pending" : ""}`}
						title={
							pendingProposals > 0
								? `${pendingProposals} model visibility change${pendingProposals === 1 ? "" : "s"} awaiting approval`
								: "Choose which models pickers offer (Settings → Models)"
						}
						onClick={manageVisibility}
					>
						<EyeOff size={12} aria-hidden />
						{hiddenCount > 0 ? `${hiddenCount} hidden` : "Visibility"}
						{pendingProposals > 0 ? ` · ${pendingProposals} pending` : ""}
					</button>
				</div>
				<div className="sv-switcher-note">{NOTE[mode]}</div>
				<input
					className="sv-modal-filter"
					autoFocus
					value={query}
					placeholder={mode === "task" ? "Search models…" : "Search models, @ for quick roles…"}
					onChange={e => {
						setQuery(e.target.value);
						setFocus(0);
					}}
				/>
				{mode !== "role" && (
					<button
						type="button"
						className="sv-chip sv-switcher-favorites"
						aria-pressed={favoritesOnly}
						title={favoritesKey ? `Toggle favorites only (${favoritesKey})` : undefined}
						onClick={toggleFavorites}
					>
						<Star size={12} aria-hidden />
						Favorites only
					</button>
				)}
				<div className="sv-hub-models" ref={listRef} role="listbox">
					{catalog.error !== null && (
						<div className="sv-modal-error">
							Couldn't list models: {catalog.error}{" "}
							<button type="button" className="sv-linkbtn" onClick={catalog.reload}>
								retry
							</button>
						</div>
					)}
					{list === null && catalog.error === null && <div className="sv-modal-empty">Loading…</div>}
					{list !== null && count === 0 && (
						<div className="sv-modal-empty">
							{mode === "role" ? (
								`No quick roles in the ${keys["model.cycleForward"] ? formatCombo(keys["model.cycleForward"]) : "Ctrl+P"} cycle`
							) : list.models.length === 0 ? (
								"This session's catalog has no models"
							) : hiddenCount === list.models.length ? (
								<>
									All {hiddenCount} models are hidden by model visibility rules; hidden models are not offered.{" "}
									<button type="button" className="sv-linkbtn" onClick={manageVisibility}>
										Manage model visibility
									</button>
								</>
							) : hiddenMatches > 0 ? (
								<>
									No visible models match; {hiddenMatches} hidden model{hiddenMatches === 1 ? " matches" : "s match"} (model
									visibility keeps {hiddenMatches === 1 ? "it" : "them"} out).{" "}
									<button type="button" className="sv-linkbtn" onClick={manageVisibility}>
										Manage model visibility
									</button>
								</>
							) : (
								favoritesOnly ? "No matching favorite models. Star models in the Model hub." : "No matching models"
							)}
						</div>
					)}
					{mode === "role"
						? roles.map((role, index) => (
								<div
									key={role.role}
									data-index={index}
									role="option"
									aria-selected={role.role === current}
									className={`sv-model-row${index === focus ? " sv-model-row--focus" : ""}${role.role === current ? " sv-model-row--current" : ""}`}
									onMouseEnter={() => setFocus(index)}
									onClick={() => activate(index)}
								>
									<VendorLogo
										vendor={list?.models.find(m => m.provider === role.model.provider && m.id === role.model.id)?.vendor}
									/>
									<span className="sv-model-name">@{role.role}</span>
									<span className="sv-model-id">{keyOf(role.model)}</span>
									{role.thinkingLevel && <span className="sv-chip sv-chip--faint">{role.thinkingLevel}</span>}
									{busyKey === `r:${role.role}` && <span className="sv-spinner" aria-hidden />}
								</div>
							))
						: models.map((model, index) => {
								const header = model.provider !== lastProvider ? model.provider : null;
								lastProvider = model.provider;
								const ctx = fmtContext(model.contextWindow);
								const isCurrent = keyOf(model) === current;
								return (
									<div key={keyOf(model)}>
										{header && <div className="sv-hub-provider">{header}</div>}
										<div
											data-index={index}
											role="option"
											aria-selected={isCurrent}
											className={`sv-model-row${index === focus ? " sv-model-row--focus" : ""}${isCurrent ? " sv-model-row--current" : ""}`}
											onMouseEnter={() => setFocus(index)}
											onClick={() => activate(index)}
										>
											<VendorLogo vendor={model.vendor} />
											<span className="sv-model-name">{model.name}</span>
											<span className="sv-model-id">{model.id}</span>
											{model.roles.map(role => (
												<span key={role} className="sv-chip sv-chip--accent">
													{role}
												</span>
											))}
											{model.reasoning && <span className="sv-chip sv-chip--faint">reasoning</span>}
											{ctx && <span className="sv-chip sv-chip--faint">{ctx}</span>}
											{mode === "session" && overContext(model) && (
												<span className="sv-chip sv-chip--warn" title="The conversation exceeds this model's context window; it compacts first">
													over context
												</span>
											)}
											{busyKey === `m:${keyOf(model)}` && <span className="sv-spinner" aria-hidden />}
										</div>
									</div>
								);
							})}
				</div>
				<div className="sv-switcher-hint">{hint}</div>
			</div>
		</div>
	);
}
