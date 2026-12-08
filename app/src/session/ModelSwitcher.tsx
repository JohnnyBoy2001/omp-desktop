/**
 * Model switcher (Alt+P): streamlined master–detail temporary model picker matching the Model hub aesthetic without
 * role-assignment or favorite-editing clutter. Left pane: search (`@` lists Ctrl+P quick roles), read-only All/Favorites
 * and vendor filters, collapsible provider groups. Right pane: model details, Thinking effort slider (`Alt+←`/`Alt+→` or
 * click), and a single primary action (`model.set` + `thinking.set`, compacting first when over context; or `model.setTask`
 * in Task mode toggled by Alt+P). Alt+T directly assigns the highlighted model as the session-only Task model.
 */
import {
	Bot,
	Brain,
	Check,
	ChevronDown,
	ChevronRight,
	Copy,
	CornerDownLeft,
	EyeOff,
	Search,
	Star,
	TriangleAlert,
	X,
} from "lucide-react";
import type { CSSProperties, KeyboardEvent, ReactNode } from "react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type BridgeState, bridgeCall } from "../host";
import {
	comboFromEvent,
	formatCombo,
	openModelVisibility,
	registerAction,
	selectorModel,
	useKeybindings,
	useModelCatalog,
	useModelVisibility,
	useSettings,
} from "../state";
import type { BridgeModel, ModelSetResult, ModelSetTaskResult, ResolvedRole } from "./bridge";
import { describeError } from "./format";
import { useModal } from "./modal";
import { fmtCtx, modelKey, providerLabel } from "./modelRoles";
import { VendorLogo, vendorLabel } from "./VendorLogo";
import "./model-hub.css";

type Mode = "session" | "role" | "task";
type Filter = "all" | "fav";
type Level = "info" | "warning" | "error";

export interface ModelSwitcherProps {
	instanceId: string;
	bridge: BridgeState;
	onClose(): void;
	onNotify(level: Level, message: string): void;
}

/** Effort ladder, low → high: picks the nearest level a model supports at or below the session's. */
const EFFORT_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Switcher-local keys that a global keybinding may claim first in the capture phase. */
const SWITCHER_KEYS: Record<string, true> = {
	"Alt+ArrowLeft": true,
	"Alt+ArrowRight": true,
	Tab: true,
	"Shift+Tab": true,
};

const FOCUSABLE = 'button:not([disabled]):not([tabindex="-1"]), input, [tabindex="0"]';

function effortLevels(model: BridgeModel): string[] {
	return model.reasoning ? ["off", ...model.thinkingLevels] : [];
}

export function ModelSwitcher({ instanceId, bridge, onClose, onNotify }: ModelSwitcherProps): ReactNode {
	const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
	useModal(true, onClose);
	const keys = useKeybindings();
	const toggleKey = keys["model.switch"] ? formatCombo(keys["model.switch"]) : null;
	const taskKey = keys["model.assignTask"] ? formatCombo(keys["model.assignTask"]) : null;
	const favoritesKey = keys["model.toggleFavorites"] ? formatCombo(keys["model.toggleFavorites"]) : null;
	const cycleKey = keys["model.cycleForward"] ? formatCombo(keys["model.cycleForward"]) : null;

	const favoriteKeys = useSettings().modelFavorites;
	const favorites = useMemo(() => new Set(favoriteKeys ?? []), [favoriteKeys]);
	const catalog = useModelCatalog(instanceId);
	const list = catalog.result?.catalog ?? null;
	const { isHidden } = catalog;
	const pendingProposals = useModelVisibility(s => s.proposals.length);

	const [query, setQuery] = useState("");
	const [task, setTask] = useState(false);
	const [filter, setFilter] = useState<Filter>("all");
	const [vendor, setVendor] = useState<string | null>(null);
	const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
	const [activeKey, setActiveKey] = useState(() => (bridge.model ? modelKey(bridge.model) : ""));
	const [activeRole, setActiveRole] = useState(() => bridge.role ?? "");
	const [efforts, setEfforts] = useState<Record<string, string>>({});
	const [copied, setCopied] = useState(false);
	const [busy, setBusy] = useState(false);
	const [dock, setDock] = useState(0);

	const dialogRef = useRef<HTMLDivElement>(null);
	const searchRef = useRef<HTMLInputElement>(null);
	const sliderRef = useRef<HTMLDivElement>(null);
	const firstScroll = useRef(true);

	const mode: Mode = task ? "task" : query.startsWith("@") ? "role" : "session";
	const modeRef = useRef(mode);
	modeRef.current = mode;

	const manageVisibility = (): void => {
		onClose();
		openModelVisibility(instanceId);
	};

	const models = list?.models ?? [];
	const contextTokens = list?.contextTokens ?? 0;
	const thinking = bridge.thinking;
	const sessionLevel = thinking.autoResolved ?? thinking.effective;
	const effortLabel = thinking.autoResolved ? `${thinking.effective} → ${thinking.autoResolved}` : (thinking.effective ?? "off");
	const sessionCurrent = bridge.model ? modelKey(bridge.model) : null;
	const currentModel = models.find(m => modelKey(m) === sessionCurrent) ?? null;
	const currentHidden = !!bridge.model && isHidden(bridge.model);
	const taskSelector = list?.taskModel ?? null;
	const taskTarget = selectorModel(models, taskSelector);
	const taskCurrent = taskTarget ? modelKey(taskTarget) : sessionCurrent;

	const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	const searching = terms.length > 0;

	const candidates = useMemo(() => models.filter(m => !isHidden(m)), [models, isHidden]);
	const hiddenCount = models.length - candidates.length;

	const { searchMatches, hiddenMatches } = useMemo(() => {
		const found = models.filter(model => {
			if (vendor && model.vendor !== vendor) return false;
			const haystack = `${model.name} ${model.provider} ${providerLabel(model.provider)} ${model.id}`.toLowerCase();
			return terms.every(term => haystack.includes(term));
		});
		const shown = found.filter(model => !isHidden(model));
		return { searchMatches: shown, hiddenMatches: found.length - shown.length };
		// `terms` derives from `query`.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [models, isHidden, vendor, query]);

	const matches = filter === "fav" ? searchMatches.filter(m => favorites.has(modelKey(m))) : searchMatches;

	const groups = useMemo(() => {
		const order: string[] = [];
		for (const m of candidates) if (!order.includes(m.provider)) order.push(m.provider);
		return order
			.map(provider => ({
				provider,
				models: matches
					.filter(m => m.provider === provider)
					.sort((a, b) => a.name.localeCompare(b.name)),
			}))
			.filter(group => group.models.length > 0);
	}, [candidates, matches]);

	const visible = groups.flatMap(group => (searching || !collapsed.has(group.provider) ? group.models : []));

	// Quick roles = the Ctrl+P cycle (`cycleOrder`) roles that resolve to a model, in cycle order.
	const roles = useMemo(() => {
		if (!list) return [];
		const needle = query.slice(1).trim().toLowerCase();
		return list.cycleOrder
			.map(role => list.resolvedRoles.find(r => r.role === role && r.model !== null))
			.filter((r): r is ResolvedRole & { model: { provider: string; id: string } } => r !== undefined && r.model !== null)
			.filter(r => !needle || `@${r.role} ${modelKey(r.model)}`.toLowerCase().includes(needle));
	}, [list, query]);

	const vendors = useMemo(() => {
		const found: string[] = [];
		for (const m of candidates) if (!found.includes(m.vendor)) found.push(m.vendor);
		return found;
	}, [candidates]);

	// A hidden session model stays inspectable (for effort changes), though never listed.
	const active =
		mode === "role"
			? null
			: (visible.find(m => modelKey(m) === activeKey) ??
				(mode === "session" && currentHidden && activeKey === sessionCurrent ? currentModel : null) ??
				visible[0] ??
				null);
	const activeId = active ? modelKey(active) : null;
	const activeHidden = !!active && isHidden(active);
	const selectedRole = mode === "role" ? (roles.find(r => r.role === activeRole) ?? roles[0] ?? null) : null;

	const tooSmall = (model: BridgeModel): boolean =>
		model.contextWindow !== null && contextTokens > model.contextWindow;

	function effortFor(model: BridgeModel): string | null {
		const explicit = efforts[modelKey(model)];
		if (explicit) return explicit;
		const levels = effortLevels(model);
		if (levels.length === 0) return null;
		if (sessionLevel !== null && levels.includes(sessionLevel)) return sessionLevel;
		const ceiling = sessionLevel === null ? -1 : EFFORT_ORDER.indexOf(sessionLevel);
		return levels.filter(level => EFFORT_ORDER.indexOf(level) <= ceiling).at(-1) ?? levels[0];
	}

	function stepEffort(delta: number): void {
		if (mode !== "session" || !active) return;
		const levels = effortLevels(active);
		const value = effortFor(active);
		if (!value) return;
		const next = Math.max(0, Math.min(levels.length - 1, levels.indexOf(value) + delta));
		setEfforts(prev => ({ ...prev, [modelKey(active)]: levels[next] }));
	}

	function moveActive(delta: number): void {
		if (mode === "role") {
			if (roles.length === 0) return;
			const index = selectedRole ? roles.indexOf(selectedRole) : -1;
			setActiveRole(roles[(index + delta + roles.length) % roles.length].role);
			return;
		}
		if (visible.length === 0) return;
		const index = active ? visible.indexOf(active) : -1;
		setActiveKey(modelKey(visible[(index + delta + visible.length) % visible.length]));
	}

	// Land on the current item when switching modes or on initial catalog load.
	useEffect(() => {
		if (mode === "role") {
			if (bridge.role && roles.some(r => r.role === bridge.role)) setActiveRole(bridge.role);
			else if (roles[0]) setActiveRole(roles[0].role);
		} else {
			const target = mode === "task" ? taskCurrent : sessionCurrent;
			if (target) setActiveKey(target);
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [mode, list]);

	// Scroll active row into view.
	useEffect(() => {
		if (mode === "role") {
			if (!selectedRole) return;
			document.getElementById(`${uid}-role-${selectedRole.role.replace(/[^a-z0-9]/gi, "-")}`)?.scrollIntoView({ block: "nearest" });
			return;
		}
		if (!activeId) return;
		const block = firstScroll.current ? "center" : "nearest";
		firstScroll.current = false;
		document.getElementById(`${uid}-opt-${activeId.replace(/[^a-z0-9]/gi, "-")}`)?.scrollIntoView({ block });
	}, [mode, activeId, selectedRole, uid]);

	// Focus search on mount and restore focus on close.
	useEffect(() => {
		const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		searchRef.current?.focus();
		return () => {
			if (opener?.isConnected) opener.focus();
		};
	}, []);

	// Centre above the composer dock, matching ModelHub.
	useLayoutEffect(() => {
		const dockElement = dialogRef.current?.parentElement?.querySelector<HTMLElement>(":scope > .sv-dock");
		if (!dockElement) return;
		const observer = new ResizeObserver(() => setDock(dockElement.offsetHeight));
		observer.observe(dockElement);
		return () => observer.disconnect();
	}, []);

	useEffect(() => {
		if (!copied) return;
		const timer = window.setTimeout(() => setCopied(false), 1_400);
		return () => window.clearTimeout(timer);
	}, [copied]);

	// ── bridge actions ───────────────────────────────────────────────────────
	const run = async (action: () => Promise<unknown>): Promise<void> => {
		setBusy(true);
		try {
			await action();
			onClose();
		} catch (err) {
			onNotify("error", `Model switch failed: ${describeError(err)}`);
		} finally {
			setBusy(false);
		}
	};

	const switchSession = (model: BridgeModel): void => {
		if (busy) return;
		const key = modelKey(model);
		if (key === sessionCurrent) {
			const level = effortFor(model);
			if (!level || level === sessionLevel) return;
			void run(() => bridgeCall(instanceId, "thinking.set", { level }));
			return;
		}
		// Apply effort only when the user moved the slider and it differs from what omp resolved.
		const explicit = efforts[key];
		const apply = async (): Promise<void> => {
			const result = await bridgeCall<ModelSetResult>(instanceId, "model.set", { provider: model.provider, id: model.id });
			const now = result.state.thinking.autoResolved ?? result.state.thinking.effective;
			if (explicit && explicit !== now) await bridgeCall(instanceId, "thinking.set", { level: explicit });
		};
		if (!tooSmall(model)) {
			void run(apply);
			return;
		}
		onClose();
		onNotify("info", `Compacting before switching to ${key} (the conversation exceeds its context window)…`);
		bridgeCall(instanceId, "compact", {})
			.then(apply)
			.catch((err: unknown) => onNotify("error", `Switch to ${key} failed: ${describeError(err)}`));
	};

	const assignTask = (model: BridgeModel): void => {
		if (busy || isHidden(model)) return;
		const key = modelKey(model);
		void run(async () => {
			const result = await bridgeCall<ModelSetTaskResult>(instanceId, "model.setTask", { provider: model.provider, id: model.id });
			onNotify("info", `Task subagent model (session-only): ${result.taskModel ?? key}. Use /agents to persist.`);
		});
	};

	const applyRole = (role: ResolvedRole): void => {
		if (busy) return;
		void run(() => bridgeCall(instanceId, "model.set", { role: role.role }));
	};

	const activateCurrent = (): void => {
		if (busy) return;
		if (mode === "role") {
			if (selectedRole) applyRole(selectedRole);
			return;
		}
		if (!active) return;
		if (mode === "session") switchSession(active);
		else assignTask(active);
	};

	// ── keyboard & registered actions ────────────────────────────────────────
	function cycleFocus(backward: boolean): void {
		const focusables = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []);
		if (focusables.length === 0) return;
		const index = focusables.indexOf(document.activeElement as HTMLElement);
		focusables[(index + (backward ? -1 : 1) + focusables.length) % focusables.length].focus();
	}

	const claimedRef = useRef<(combo: string) => void>(() => undefined);
	claimedRef.current = combo => {
		if (combo === "Tab" || combo === "Shift+Tab") cycleFocus(combo === "Shift+Tab");
		else if (combo === "Alt+ArrowLeft" || combo === "Alt+ArrowRight") stepEffort(combo === "Alt+ArrowLeft" ? -1 : 1);
	};

	const assignTaskRef = useRef<() => boolean>(() => false);
	assignTaskRef.current = () => {
		if (modeRef.current === "role") return false;
		if (!busy && active && !activeHidden) assignTask(active);
		return true;
	};

	const favoritesActionRef = useRef<() => boolean>(() => false);
	favoritesActionRef.current = () => {
		if (modeRef.current === "role") return false;
		setFilter(prev => (prev === "fav" ? "all" : "fav"));
		return true;
	};

	useEffect(() => {
		const offs = Object.entries(keys).flatMap(([id, combo]) =>
			combo !== null && Object.hasOwn(SWITCHER_KEYS, combo)
				? [
						registerAction(id, event => {
							if (!event || !(event.target instanceof Node) || !dialogRef.current?.contains(event.target)) return false;
							claimedRef.current(combo);
							return true;
						}),
					]
				: [],
		);
		offs.push(
			registerAction("model.switch", () => {
				if (modeRef.current !== "role") setTask(t => !t);
				return true;
			}),
		);
		offs.push(registerAction("model.assignTask", () => assignTaskRef.current()));
		offs.push(registerAction("model.toggleFavorites", () => favoritesActionRef.current()));
		return () => {
			for (const off of offs) off();
		};
	}, [keys]);

	function onDialogKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
		const key = event.key;
		if (key === "Escape") {
			event.preventDefault();
			onClose();
			return;
		}
		if (key === "Tab") {
			const focusables = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []);
			if (focusables.length === 0) return;
			const first = focusables[0];
			const last = focusables[focusables.length - 1];
			if (event.shiftKey && document.activeElement === first) {
				event.preventDefault();
				last.focus();
			} else if (!event.shiftKey && document.activeElement === last) {
				event.preventDefault();
				first.focus();
			}
			return;
		}
		if (event.altKey && !event.ctrlKey && !event.metaKey) {
			const combo = comboFromEvent(event.nativeEvent);
			if (combo === "Alt+ArrowLeft" || combo === "Alt+ArrowRight") {
				event.preventDefault();
				stepEffort(combo === "Alt+ArrowLeft" ? -1 : 1);
				return;
			}
		}
		if (event.target === sliderRef.current) return;
		if (key === "ArrowDown" || key === "ArrowUp") {
			event.preventDefault();
			moveActive(key === "ArrowDown" ? 1 : -1);
		} else if (key === "Enter" && !(event.target instanceof HTMLButtonElement)) {
			event.preventDefault();
			activateCurrent();
		}
	}

	function onSliderKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
		if (event.altKey) return;
		if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
			event.preventDefault();
			event.stopPropagation();
			stepEffort(-1);
		} else if (event.key === "ArrowRight" || event.key === "ArrowUp") {
			event.preventDefault();
			event.stopPropagation();
			stepEffort(1);
		} else if ((event.key === "Home" || event.key === "End") && active) {
			event.preventDefault();
			const levels = effortLevels(active);
			if (levels.length) {
				const level = event.key === "Home" ? levels[0] : levels[levels.length - 1];
				setEfforts(prev => ({ ...prev, [modelKey(active)]: level }));
			}
		} else if (event.key === "Enter") {
			event.preventDefault();
			activateCurrent();
		}
	}

	// ── derived display values ───────────────────────────────────────────────
	const activeLevels = active ? effortLevels(active) : [];
	const activeEffort = active ? effortFor(active) : null;
	const activeIsCurrent = mode === "session" && !!active && modelKey(active) === sessionCurrent;
	const activeTooSmall = mode === "session" && !!active && tooSmall(active);
	const effortChanged = activeIsCurrent && !!activeEffort && activeEffort !== sessionLevel;

	let primaryLabel = mode === "task" ? "Use for Task subagents" : "Use for this session";
	if (mode === "role" && selectedRole) primaryLabel = `Apply @${selectedRole.role}`;
	else if (activeIsCurrent) primaryLabel = effortChanged ? `Apply effort · ${activeEffort}` : "Current session model";
	else if (activeTooSmall) primaryLabel = "Compact & use";

	const primaryDisabled =
		busy ||
		(mode === "role" ? !selectedRole : !active || (mode === "task" && activeHidden) || (activeIsCurrent && !effortChanged));

	const listId = `${uid}-list`;
	const titleId = `${uid}-title`;
	const selectedRoleModel = selectedRole ? (models.find(m => modelKey(m) === modelKey(selectedRole.model)) ?? null) : null;

	let listNotice: ReactNode = null;
	if (catalog.error !== null) {
		listNotice = (
			<div className="sv-mh-empty">
				<p>Couldn't list models: {catalog.error}</p>
				<button type="button" className="sv-mh-link" onClick={catalog.reload}>
					Retry
				</button>
			</div>
		);
	} else if (list === null) {
		listNotice = (
			<div className="sv-mh-empty">
				<p>Loading models…</p>
			</div>
		);
	} else if (mode === "role" && roles.length === 0) {
		listNotice = (
			<div className="sv-mh-empty">
				<p>No quick roles in the {cycleKey ?? "Ctrl+P"} cycle match.</p>
			</div>
		);
	} else if (mode !== "role" && groups.length === 0) {
		const filtered = searching || filter !== "all" || vendor !== null;
		listNotice = (
			<div className="sv-mh-empty">
				{models.length === 0 ? (
					<p>This session's catalog has no models.</p>
				) : candidates.length === 0 ? (
					<p>All {models.length} models of this session are hidden by model visibility rules.</p>
				) : (
					<p>
						No visible models match{query ? <> “{query}”</> : null}
						{filter === "fav" ? " among favorites" : ""}.
						{hiddenMatches > 0 && (
							<>
								{" "}
								{hiddenMatches} hidden model{hiddenMatches === 1 ? " matches" : "s match"} (model visibility keeps{" "}
								{hiddenMatches === 1 ? "it" : "them"} out).
							</>
						)}
					</p>
				)}
				{filtered && candidates.length > 0 && (
					<button
						type="button"
						className="sv-mh-link"
						onClick={() => {
							setQuery("");
							setFilter("all");
							setVendor(null);
							searchRef.current?.focus();
						}}
					>
						Clear search and filters
					</button>
				)}
				{hiddenCount > 0 && (candidates.length === 0 || hiddenMatches > 0) && (
					<button type="button" className="sv-mh-link" onClick={manageVisibility}>
						Manage model visibility…
					</button>
				)}
			</div>
		);
	}

	return (
		<>
			<div className="sv-mh-backdrop" aria-hidden="true" onClick={onClose} />
			<div
				ref={dialogRef}
				className={`sv-mh-dialog sv-mh-dialog--switcher${mode === "task" ? " sv-mh-dialog--task" : ""}`}
				role="dialog"
				aria-modal="true"
				aria-labelledby={titleId}
				style={{ "--sv-mh-dock": `${dock}px` } as CSSProperties}
				onKeyDown={onDialogKeyDown}
			>
				{/* ── header ────────────────────────────────────────────────────── */}
				<header className="sv-mh-head">
					<div className="sv-mh-head-session">
						<span className="sv-mh-head-label" id={titleId}>
							{mode === "task" ? "Switch task subagent model · session-only" : "Switch model · session-only (roles unchanged)"}
						</span>
						<div className="sv-mh-head-model">
							<span className="sv-mh-logo sv-mh-logo-sm">
								<VendorLogo vendor={currentModel?.vendor ?? bridge.model?.vendor} size={18} />
							</span>
							<strong>{currentModel?.name ?? bridge.model?.name ?? bridge.model?.id ?? "No model"}</strong>
							{sessionCurrent && <code className="sv-mh-head-id">{sessionCurrent}</code>}
							{currentHidden && (
								<span className="sv-mh-badge" title="Hidden by model visibility: still in use, not offered in pickers">
									Hidden
								</span>
							)}
						</div>
					</div>
					<div className="sv-mh-head-controls">
						<span className="sv-mh-pill sv-mh-pill-static" title="Current session thinking effort">
							<Brain size={12} aria-hidden="true" />
							<span className="sv-mh-pill-key">effort</span>
							<span>{effortLabel}</span>
						</span>
						{mode !== "role" && (
							<button
								type="button"
								className={`sv-mh-pill${mode === "task" ? " sv-mh-pill-task-on" : ""}`}
								aria-pressed={mode === "task"}
								title={
									toggleKey
										? `Switch target between session model and Task subagents (${toggleKey})`
										: "Switch target between session model and Task subagents"
								}
								onClick={() => setTask(t => !t)}
							>
								<Bot size={12} aria-hidden="true" />
								<span className="sv-mh-pill-key">target</span>
								<span>{mode === "task" ? "task subagents" : "session"}</span>
							</button>
						)}
						<button
							type="button"
							className={`sv-mh-icon-btn${pendingProposals > 0 ? " sv-mh-icon-btn-flag" : ""}`}
							aria-label={
								pendingProposals > 0
									? `Model visibility (${pendingProposals} change${pendingProposals === 1 ? "" : "s"} awaiting approval)`
									: "Model visibility"
							}
							title={
								pendingProposals > 0
									? `Model visibility: ${pendingProposals} change${pendingProposals === 1 ? "" : "s"} awaiting approval`
									: `Model visibility${hiddenCount > 0 ? ` (${hiddenCount} hidden)` : ""}: choose which models pickers offer`
							}
							onClick={manageVisibility}
						>
							<EyeOff size={15} aria-hidden="true" />
						</button>
						<button type="button" className="sv-mh-icon-btn" aria-label="Close model switcher" title="Close (Esc)" onClick={onClose}>
							<X size={15} aria-hidden="true" />
						</button>
					</div>
				</header>

				{/* ── body split ────────────────────────────────────────────────── */}
				<div className="sv-mh-body">
					{/* ── left master: search, filters, grouped list ──────────────── */}
					<section className="sv-mh-master" aria-label="Model catalog">
						<div className="sv-mh-search">
							<Search size={14} aria-hidden="true" />
							<input
								ref={searchRef}
								type="text"
								role="combobox"
								aria-expanded="true"
								aria-controls={listId}
								aria-autocomplete="list"
								aria-activedescendant={
									mode === "role"
										? selectedRole
											? `${uid}-role-${selectedRole.role.replace(/[^a-z0-9]/gi, "-")}`
											: undefined
										: activeId && !activeHidden
											? `${uid}-opt-${activeId.replace(/[^a-z0-9]/gi, "-")}`
											: undefined
								}
								aria-label="Search models by name, provider, or id"
								placeholder={mode === "task" ? "Search models…" : "Search models, or @ for quick roles…"}
								value={query}
								spellCheck={false}
								onChange={event => {
									setQuery(event.target.value);
									if (!event.target.value.startsWith("@")) setActiveKey("");
								}}
							/>
							{query && (
								<button
									type="button"
									className="sv-mh-search-clear"
									aria-label="Clear search"
									onClick={() => {
										setQuery("");
										searchRef.current?.focus();
									}}
								>
									<X size={12} aria-hidden="true" />
								</button>
							)}
						</div>

						{mode !== "role" && (
							<div className="sv-mh-filters">
								<div className="sv-mh-chips" role="toolbar" aria-label="Filters">
									{(["all", "fav"] as const).map(chip => (
										<button
											key={chip}
											type="button"
											className={`sv-mh-chip${filter === chip ? " sv-mh-chip-on" : ""}`}
											aria-pressed={filter === chip}
											title={favoritesKey ? `Toggle favorites only (${favoritesKey})` : undefined}
											onClick={() => setFilter(chip)}
										>
											{chip === "fav" && <Star size={11} aria-hidden="true" />}
											{chip === "fav" ? "Favorites" : "All"}
											<span className="sv-mh-chip-count">
												{chip === "fav"
													? searchMatches.filter(m => favorites.has(modelKey(m))).length
													: searchMatches.length}
											</span>
										</button>
									))}
								</div>
								<div className="sv-mh-vendors" role="toolbar" aria-label="Filter by vendor">
									{vendors.map(entry => (
										<button
											key={entry}
											type="button"
											className={`sv-mh-vendor${vendor === entry ? " sv-mh-vendor-on" : ""}`}
											aria-pressed={vendor === entry}
											aria-label={`Only ${vendorLabel(entry)} models`}
											title={`${vendorLabel(entry)} models`}
											onClick={() => setVendor(prev => (prev === entry ? null : entry))}
										>
											<VendorLogo vendor={entry} size={16} />
										</button>
									))}
								</div>
								{vendor && (
									<button type="button" className="sv-mh-vendor-clear" onClick={() => setVendor(null)}>
										Only {vendorLabel(vendor)}
										<X size={11} aria-hidden="true" />
									</button>
								)}
								{hiddenCount > 0 && (
									<button
										type="button"
										className="sv-mh-chip sv-mh-chip-hidden"
										title="Hidden by model visibility rules (not offered here). Manage in Settings → Models."
										onClick={manageVisibility}
									>
										<EyeOff size={11} aria-hidden="true" />
										{hiddenCount} hidden
									</button>
								)}
							</div>
						)}

						<div className="sv-mh-list" id={listId} role="listbox" aria-label={mode === "role" ? "Quick roles" : "Models"}>
							{listNotice}
							{mode === "role"
								? roles.map(role => {
										const roleModel = models.find(m => modelKey(m) === modelKey(role.model));
										const on = selectedRole?.role === role.role;
										const isCurrentRole = role.role === bridge.role;
										return (
											<div
												key={role.role}
												id={`${uid}-role-${role.role.replace(/[^a-z0-9]/gi, "-")}`}
												role="option"
												aria-selected={on}
												className={`sv-mh-row${on ? " sv-mh-row-on" : ""}`}
												onClick={() => {
													setActiveRole(role.role);
													searchRef.current?.focus();
												}}
												onDoubleClick={() => applyRole(role)}
											>
												<span className="sv-mh-logo">
													<VendorLogo vendor={roleModel?.vendor} size={18} />
												</span>
												<span className="sv-mh-row-name">
													<strong>@{role.role}</strong> · {roleModel?.name ?? role.model.id}
												</span>
												<span className="sv-ms-row-meta">
													{role.thinkingLevel && <span>{role.thinkingLevel}</span>}
												</span>
												{isCurrentRole && (
													<span className="sv-mh-row-current" title="Current role">
														<Check size={10} strokeWidth={3} aria-hidden="true" />
													</span>
												)}
											</div>
										);
									})
								: groups.map(group => {
										const open = searching || !collapsed.has(group.provider);
										const headId = `${uid}-grp-${group.provider.replace(/[^a-z0-9]/gi, "-")}`;
										return (
											<div key={group.provider} role="group" aria-labelledby={headId} className="sv-mh-group">
												<button
													type="button"
													id={headId}
													className="sv-mh-group-head"
													aria-expanded={open}
													disabled={searching}
													tabIndex={-1}
													onMouseDown={event => event.preventDefault()}
													onClick={() =>
														setCollapsed(prev => {
															const next = new Set(prev);
															if (next.has(group.provider)) next.delete(group.provider);
															else next.add(group.provider);
															return next;
														})
													}
												>
													{searching ? null : open ? (
														<ChevronDown size={12} aria-hidden="true" />
													) : (
														<ChevronRight size={12} aria-hidden="true" />
													)}
													<span className="sv-mh-group-name">{providerLabel(group.provider)}</span>
													<span className="sv-mh-group-count">{group.models.length}</span>
												</button>
												{open &&
													group.models.map(model => {
														const key = modelKey(model);
														const on = key === activeId;
														const isCurrent = mode === "task" ? key === taskCurrent : key === sessionCurrent;
														const small = mode === "session" && tooSmall(model);
														const ctx = fmtCtx(model.contextWindow);
														return (
															<div
																key={key}
																id={`${uid}-opt-${key.replace(/[^a-z0-9]/gi, "-")}`}
																role="option"
																aria-selected={on}
																className={`sv-mh-row${on ? " sv-mh-row-on" : ""}${small ? " sv-mh-row-small" : ""}`}
																onClick={() => {
																	setActiveKey(key);
																	searchRef.current?.focus();
																}}
																onDoubleClick={() => (mode === "task" ? assignTask(model) : switchSession(model))}
															>
																<span className="sv-mh-logo">
																	<VendorLogo vendor={model.vendor} size={18} />
																</span>
																<span className="sv-mh-row-name">{model.name}</span>
																<span className="sv-ms-row-meta">
																	{small && (
																		<span
																			className="sv-mh-row-small-icon"
																			title={`Conversation (${fmtCtx(contextTokens)}) exceeds ${ctx} — compacts first`}
																		>
																			<TriangleAlert size={12} aria-hidden="true" />
																		</span>
																	)}
																	{ctx && <span>{ctx}</span>}
																</span>
																{isCurrent && (
																	<span className="sv-mh-row-current" title={mode === "task" ? "Current Task model" : "Current session model"}>
																		<Check size={10} strokeWidth={3} aria-hidden="true" />
																	</span>
																)}
															</div>
														);
													})}
											</div>
										);
									})}
						</div>
					</section>

					{/* ── right detail: focused inspector + effort slider ─────────── */}
					<section className="sv-mh-detail" aria-label={mode === "role" ? "Role details" : "Model details"}>
						{mode === "role" ? (
							!selectedRole ? (
								<div className="sv-mh-detail-empty">{list === null ? "" : "Select a quick role."}</div>
							) : (
								<>
									<div className="sv-mh-detail-scroll">
										<div className="sv-mh-hero">
											<span className="sv-mh-logo sv-mh-logo-lg">
												<VendorLogo vendor={selectedRoleModel?.vendor} size={34} />
											</span>
											<div className="sv-mh-hero-text">
												<div className="sv-mh-hero-title">
													<h2>@{selectedRole.role}</h2>
													<span className="sv-mh-badge sv-mh-badge-accent">Quick role</span>
												</div>
												<div className="sv-mh-hero-id">
													<span className="sv-mh-hero-provider">
														{selectedRoleModel?.name ?? selectedRole.model.id}
													</span>
													<code>{modelKey(selectedRole.model)}</code>
												</div>
											</div>
										</div>
										<div className="sv-ms-scope-note">
											Applies <strong>{selectedRoleModel?.name ?? modelKey(selectedRole.model)}</strong>
											{selectedRole.thinkingLevel ? (
												<>
													{" "}
													with thinking effort <strong>{selectedRole.thinkingLevel}</strong>
												</>
											) : null}{" "}
											for this session.
										</div>
									</div>
									<div className="sv-mh-actions">
										<div className="sv-mh-action-row">
											<button
												type="button"
												className="sv-mh-btn sv-mh-btn-primary"
												disabled={primaryDisabled}
												onClick={activateCurrent}
											>
												{primaryLabel}
												{!primaryDisabled && (
													<kbd className="sv-mh-btn-kbd" aria-hidden="true">
														<CornerDownLeft size={11} />
													</kbd>
												)}
											</button>
										</div>
									</div>
								</>
							)
						) : !active ? (
							<div className="sv-mh-detail-empty">{list === null ? "" : "Select a model to switch to."}</div>
						) : (
							<>
								<div className="sv-mh-detail-scroll">
									<div className="sv-mh-hero">
										<span className="sv-mh-logo sv-mh-logo-lg">
											<VendorLogo vendor={active.vendor} size={34} />
										</span>
										<div className="sv-mh-hero-text">
											<div className="sv-mh-hero-title">
												<h2>{active.name}</h2>
												{activeIsCurrent && <span className="sv-mh-badge sv-mh-badge-accent">In use</span>}
												{active.contextWindow && <span className="sv-mh-badge">{fmtCtx(active.contextWindow)} ctx</span>}
												{activeHidden && <span className="sv-mh-badge">Hidden</span>}
											</div>
											<div className="sv-mh-hero-id">
												<span className="sv-mh-hero-provider">{providerLabel(active.provider)}</span>
												<code>{modelKey(active)}</code>
												<button
													type="button"
													className="sv-mh-icon-btn sv-mh-icon-btn-xs"
													aria-label={`Copy ${modelKey(active)}`}
													title="Copy provider/id"
													onClick={() => {
														navigator.clipboard.writeText(modelKey(active)).then(
															() => setCopied(true),
															(err: unknown) => onNotify("error", `Copy failed: ${describeError(err)}`),
														);
													}}
												>
													{copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
												</button>
												{copied && (
													<span className="sv-mh-copied" role="status">
														Copied
													</span>
												)}
											</div>
											{active.description && <p className="sv-mh-blurb">{active.description}</p>}
										</div>
									</div>

									<div className="sv-mh-section sv-mh-card">
										<div className="sv-mh-section-head">
											<span className="sv-mh-section-label">Thinking effort</span>
											<span className="sv-mh-section-hint">
												{mode === "session" && active.reasoning ? (
													<>
														session runs <strong>{sessionLevel ?? "off"}</strong>
														{activeEffort !== sessionLevel && <> · applies on switch</>}
														<kbd>Alt</kbd>+<kbd>←</kbd>
														<kbd>→</kbd>
													</>
												) : null}
											</span>
										</div>
										{mode === "task" ? (
											<div className="sv-mh-note">
												Task subagent overrides set the model only — thinking effort follows each task agent.
											</div>
										) : active.reasoning && activeEffort ? (
											<div
												ref={sliderRef}
												className="sv-mh-slider"
												role="slider"
												tabIndex={0}
												aria-label={`Thinking effort for ${active.name}`}
												aria-valuemin={0}
												aria-valuemax={activeLevels.length - 1}
												aria-valuenow={activeLevels.indexOf(activeEffort)}
												aria-valuetext={activeEffort}
												onKeyDown={onSliderKeyDown}
												style={{ "--sv-mh-steps": activeLevels.length - 1 } as CSSProperties}
											>
												<div className="sv-mh-slider-track" aria-hidden="true">
													<div
														className="sv-mh-slider-fill"
														style={{ width: `${(activeLevels.indexOf(activeEffort) / (activeLevels.length - 1)) * 100}%` }}
													/>
												</div>
												<div className="sv-mh-slider-stops">
													{activeLevels.map((level, index) => (
														<button
															key={level}
															type="button"
															tabIndex={-1}
															className={`sv-mh-stop${level === activeEffort ? " sv-mh-stop-on" : ""}${index <= activeLevels.indexOf(activeEffort) ? " sv-mh-stop-reached" : ""}`}
															onClick={() => {
																setEfforts(prev => ({ ...prev, [modelKey(active)]: level }));
																sliderRef.current?.focus();
															}}
														>
															<span className="sv-mh-stop-dot" aria-hidden="true" />
															<span className="sv-mh-stop-label">{level}</span>
															{level === sessionLevel && (
																<span className="sv-mh-stop-session" aria-hidden="true">
																	session
																</span>
															)}
														</button>
													))}
												</div>
											</div>
										) : (
											<div className="sv-mh-note">No thinking step — reasoning effort doesn't apply to this model.</div>
										)}
									</div>

									{activeTooSmall ? (
										<div className="sv-ms-scope-note sv-ms-scope-note--warn">
											<TriangleAlert size={14} aria-hidden="true" />
											<span>
												Session holds <strong>{fmtCtx(contextTokens)}</strong> tokens; {active.name} fits{" "}
												<strong>{fmtCtx(active.contextWindow)}</strong>. Conversation compacts before switching.
											</span>
										</div>
									) : (
										<div className="sv-ms-scope-note">
											{mode === "task"
												? "Session-only Task subagent override — spawned task agents use this model."
												: "Temporary session switch — your saved roles and favorites stay unchanged."}
										</div>
									)}
								</div>

								<div className="sv-mh-actions">
									<div className="sv-mh-action-row">
										<button
											type="button"
											className={`sv-mh-btn sv-mh-btn-primary${activeTooSmall && !activeIsCurrent ? " sv-mh-btn-warn" : ""}`}
											disabled={primaryDisabled}
											onClick={activateCurrent}
										>
											{activeIsCurrent && !effortChanged ? <Check size={14} aria-hidden="true" /> : null}
											{activeTooSmall && !activeIsCurrent ? <TriangleAlert size={13} aria-hidden="true" /> : null}
											{primaryLabel}
											{!primaryDisabled && (
												<kbd className="sv-mh-btn-kbd" aria-hidden="true">
													<CornerDownLeft size={11} />
												</kbd>
											)}
										</button>
									</div>
								</div>
							</>
						)}
					</section>
				</div>

				{/* ── footer ────────────────────────────────────────────────────── */}
				<footer className="sv-mh-foot">
					<span>
						<kbd>↑</kbd>
						<kbd>↓</kbd> browse
					</span>
					{mode === "session" && (
						<span>
							<kbd>Alt</kbd>+<kbd>←</kbd>
							<kbd>→</kbd> effort
						</span>
					)}
					<span>
						<kbd>↵</kbd> {mode === "role" ? "apply role" : mode === "task" ? "set task model" : "use for session"}
					</span>
					{mode === "session" && (
						<span>
							<kbd>@</kbd> quick roles
						</span>
					)}
					{taskKey && mode !== "role" && (
						<span>
							<kbd>{taskKey}</kbd> task
						</span>
					)}
					{favoritesKey && mode !== "role" && (
						<span>
							<kbd>{favoritesKey}</kbd> {filter === "fav" ? "all" : "favorites"}
						</span>
					)}
					{toggleKey && mode !== "role" && (
						<span>
							<kbd>{toggleKey}</kbd> {mode === "task" ? "session mode" : "task mode"}
						</span>
					)}
					<span>
						<kbd>Esc</kbd> close
					</span>
					<span className="sv-mh-foot-count">
						{mode === "role"
							? `${roles.length} quick role${roles.length === 1 ? "" : "s"}`
							: `${visible.length} of ${candidates.length} models`}
						{mode !== "role" && hiddenCount > 0 ? ` · ${hiddenCount} hidden` : ""}
					</span>
				</footer>
			</div>
		</>
	);
}
