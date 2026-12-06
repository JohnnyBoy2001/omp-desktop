/**
 * Model hub (Alt+M, the composer model pill): a master–detail dialog over the session pane. The left pane lists the
 * session's models (host `models.catalog`: the bridge `model.list` minus the rows model visibility hides) — search,
 * All/Favorites, vendor filter, collapsible provider groups; the inspector shows the highlighted model with an effort
 * slider, the roles using it and the actions: use for this session (`model.set` + `thinking.set`, compacting first when
 * the conversation exceeds its window), assign to a role (the assign view, `ModelHubAssign.tsx`: `model.assignRole` /
 * `model.clearRole`) and Task subagent model (`model.setTask` / `model.clearTask`). The header switches the session role
 * (`model.set {role}`) and opens Settings → Models (visibility). Hidden models keep resolving for the current model,
 * roles and Task (full catalog); a hidden session model stays inspectable (effort, Clear task) but is never offered.
 */
import {
	Bot,
	Brain,
	Check,
	CheckCircle2,
	ChevronDown,
	ChevronRight,
	Copy,
	CornerDownLeft,
	EyeOff,
	Repeat,
	Search,
	Star,
	TriangleAlert,
	Users,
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
	updateSettings,
	useKeybindings,
	useModelCatalog,
	useModelVisibility,
	useSettings,
} from "../state";
import type {
	AssignRoleResult,
	BridgeModel,
	ClearRoleResult,
	ModelListResult,
	ModelSetResult,
	ModelSetTaskResult,
	RoleSource,
} from "./bridge";
import { describeError } from "./format";
import { type AssignEntry, ModelHubAssign } from "./ModelHubAssign";
import { useModal } from "./modal";
import { byGroup, fmtCtx, type HubRole, hubRoles, modelKey, providerLabel } from "./modelRoles";
import { VendorLogo, vendorLabel } from "./VendorLogo";
import "./model-hub.css";

export interface ModelHubProps {
	instanceId: string;
	bridge: BridgeState;
	onClose(): void;
	onError(message: string): void;
	/** Optional static catalog for the interactive guided walkthrough (skips host/bridge calls). */
	demoCatalog?: ModelListResult;
	/** When true with `demoCatalog`, opens directly into the Assign to role view (`ModelHubAssign`). */
	demoInitialPicker?: boolean;
}

type ModelRef = { provider: string; id: string };
type Filter = "all" | "fav";
type Flash = { id: number } & (
	| { kind: "assign"; role: string; model: BridgeModel; level: string; before: string; unchanged: boolean; switched: boolean }
	| { kind: "clear"; role: string; before: string; cleared: boolean; now: BridgeModel | null; level: string | null; source: RoleSource | null }
	| { kind: "task"; model: BridgeModel | null; now: string | null; before: string }
);

/** Effort ladder, low → high: picks the nearest level a model supports at or below the session's. */
const EFFORT_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * Hub-local shortcuts that a global keybinding may claim first (the key dispatcher runs in the capture phase, e.g.
 * Alt+A = Agents, Shift+Tab = thinking cycle): while focus is in the dialog the hub takes them over.
 */
const HUB_KEYS: Record<string, true> = {
	"Alt+A": true,
	"Alt+R": true,
	"Alt+F": true,
	"Alt+ArrowLeft": true,
	"Alt+ArrowRight": true,
	Tab: true,
	"Shift+Tab": true,
};

const FOCUSABLE = 'button:not([disabled]):not([tabindex="-1"]), input, [tabindex="0"]';

const sameModel = (a: ModelRef | null | undefined, b: ModelRef | null | undefined): boolean =>
	!!a && !!b && a.provider === b.provider && a.id === b.id;

const roleStyle = (color: string): CSSProperties => ({ "--sv-mh-role": color }) as CSSProperties;

/** Slider stops of a model: `off` plus its effort levels; none without a thinking step. */
function effortLevels(model: BridgeModel): string[] {
	return model.reasoning ? ["off", ...model.thinkingLevels] : [];
}

export function ModelHub({ instanceId, bridge, onClose, onError, demoCatalog, demoInitialPicker }: ModelHubProps): ReactNode {
	const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
	const keys = useKeybindings();
	const taskKey = keys["model.assignTask"] ? formatCombo(keys["model.assignTask"]) : null;
	const favoritesKey = keys["model.toggleFavorites"] ? formatCombo(keys["model.toggleFavorites"]) : null;
	const favoriteKeys = useSettings().modelFavorites;
	const favorites = useMemo(() => new Set(favoriteKeys ?? []), [favoriteKeys]);
	const currentKey = bridge.model ? modelKey(bridge.model) : null;

	const catalog = useModelCatalog(demoCatalog ? null : instanceId);
	const list = demoCatalog ?? catalog.result?.catalog ?? null;
	const loadError = demoCatalog ? null : catalog.error;
	const load = demoCatalog ? () => {} : catalog.reload;
	const isHidden = demoCatalog ? () => false : catalog.isHidden;
	const pendingProposals = useModelVisibility(s => s.proposals.length);
	const [query, setQuery] = useState("");
	const [filter, setFilter] = useState<Filter>("all");
	const [vendor, setVendor] = useState<string | null>(null);
	const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
	const [activeKey, setActiveKey] = useState(currentKey ?? "");
	const [efforts, setEfforts] = useState<Record<string, string>>({});
	const [roleMenu, setRoleMenu] = useState(false);
	const [roleMenuIndex, setRoleMenuIndex] = useState(0);
	const [picker, setPicker] = useState(Boolean(demoInitialPicker));
	useEffect(() => {
		if (demoCatalog) setPicker(Boolean(demoInitialPicker));
	}, [demoCatalog, demoInitialPicker]);
	const [flash, setFlash] = useState<Flash | null>(null);
	const [copied, setCopied] = useState(false);
	const [busy, setBusy] = useState(false);
	const [dock, setDock] = useState(0);

	const dialogRef = useRef<HTMLDivElement>(null);
	const searchRef = useRef<HTMLInputElement>(null);
	const sliderRef = useRef<HTMLDivElement>(null);
	const roleMenuRef = useRef<HTMLDivElement>(null);
	const roleGridRef = useRef<HTMLDivElement>(null);
	const assignButtonRef = useRef<HTMLButtonElement>(null);
	const roleButtonRef = useRef<HTMLButtonElement>(null);
	const firstScroll = useRef(true);

	function manageVisibility(): void {
		onClose();
		openModelVisibility(instanceId);
	}

	// Esc from a focused non-input (the key dispatcher's `session.interrupt`) peels one layer, like Esc in the dialog.
	useModal(true, () => {
		if (picker) closePicker();
		else if (roleMenu) closeRoleMenu();
		else onClose();
	});

	const models = list?.models ?? [];
	// Bridges older than `model.clearRole` (a session loaded before an upgrade) send no role metadata.
	const outdated = list !== null && list.roleInfo === undefined;
	const roles = useMemo(() => (list?.roleInfo ? hubRoles(list, list.roleInfo) : []), [list]);
	const cycleOrder = list?.cycleOrder ?? [];
	const contextTokens = list?.contextTokens ?? 0;
	const thinking = bridge.thinking;
	/** The session's concrete effort (`auto` resolved). */
	const sessionLevel = thinking.autoResolved ?? thinking.effective;
	const cycleKey = keys["model.cycleForward"] ? formatCombo(keys["model.cycleForward"]) : null;
	const findModel = (ref: ModelRef | null): BridgeModel | null => models.find(model => sameModel(model, ref)) ?? null;
	const currentModel = findModel(bridge.model);
	const taskSelector = list?.taskModel ?? null;
	// The selector may carry a `:level` suffix (or be a role alias, which matches no model).
	const taskTarget = selectorModel(models, taskSelector);

	const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	const searching = terms.length > 0;

	// Candidates: every catalog row the host did not hide. Hidden rows stay in `models` for current/role/Task metadata.
	const candidates = useMemo(() => models.filter(model => !isHidden(model)), [models, isHidden]);
	const hiddenCount = models.length - candidates.length;
	const currentHidden = !!currentModel && isHidden(currentModel);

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
	const matches = filter === "fav" ? searchMatches.filter(model => favorites.has(modelKey(model))) : searchMatches;

	const groups = useMemo(() => {
		const order: string[] = [];
		for (const model of candidates) if (!order.includes(model.provider)) order.push(model.provider);
		return order
			.map(provider => ({ provider, models: matches.filter(model => model.provider === provider) }))
			.filter(group => group.models.length > 0);
	}, [candidates, matches]);

	const visible = groups.flatMap(group => (searching || !collapsed.has(group.provider) ? group.models : []));
	// A hidden session model is never listed, but its inspector stays reachable (opening on it, the effort pill).
	const active =
		visible.find(model => modelKey(model) === activeKey) ??
		(currentHidden && activeKey === currentKey ? currentModel : null) ??
		visible[0] ??
		null;
	const activeId = active ? modelKey(active) : null;
	const activeHidden = !!active && isHidden(active);

	const vendors = useMemo(() => {
		const found: string[] = [];
		for (const model of candidates) if (!found.includes(model.vendor)) found.push(model.vendor);
		return found;
	}, [candidates]);

	const tooSmall = (model: BridgeModel): boolean => model.contextWindow !== null && model.contextWindow < contextTokens;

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
		if (!active) return;
		const levels = effortLevels(active);
		const value = effortFor(active);
		if (!value) return;
		const next = Math.max(0, Math.min(levels.length - 1, levels.indexOf(value) + delta));
		setEfforts(prev => ({ ...prev, [modelKey(active)]: levels[next] }));
	}

	function moveActive(delta: number): void {
		if (visible.length === 0) return;
		const index = active ? visible.indexOf(active) : -1;
		setActiveKey(modelKey(visible[(index + delta + visible.length) % visible.length]));
	}

	function toggleFavorite(model: BridgeModel): void {
		const key = modelKey(model);
		updateSettings(settings => {
			const current = settings.modelFavorites ?? [];
			return { ...settings, modelFavorites: current.includes(key) ? current.filter(entry => entry !== key) : [...current, key] };
		});
	}

	/** Runs one bridge mutation at a time; failures go to the pane's toasts. Resolves true on success. */
	async function mutate(failure: string, action: () => Promise<void>): Promise<boolean> {
		setBusy(true);
		try {
			await action();
			return true;
		} catch (err) {
			onError(`${failure}: ${describeError(err)}`);
			return false;
		} finally {
			setBusy(false);
		}
	}

	// ── actions that leave the dialog ─────────────────────────────────────────
	function chooseForSession(model: BridgeModel): void {
		if (busy || demoCatalog) return;
		const key = modelKey(model);
		if (key === currentKey) {
			const level = effortFor(model);
			if (!level || level === sessionLevel) return;
			void mutate("Effort change failed", () => bridgeCall(instanceId, "thinking.set", { level })).then(ok => ok && onClose());
			return;
		}
		// Only an effort the user picked on the slider is applied; otherwise omp keeps (and clamps) the session's.
		const explicit = efforts[key];
		const apply = async (): Promise<void> => {
			const result = await bridgeCall<ModelSetResult>(instanceId, "model.set", { provider: model.provider, id: model.id });
			const now = result.state.thinking.autoResolved ?? result.state.thinking.effective;
			if (explicit && explicit !== now) await bridgeCall(instanceId, "thinking.set", { level: explicit });
		};
		if (tooSmall(model)) {
			// As in the model switcher: close, compact, and switch only after a successful compaction.
			onClose();
			bridgeCall(instanceId, "compact", {})
				.then(apply)
				.catch((err: unknown) => onError(`Switch to ${key} failed: ${describeError(err)}`));
			return;
		}
		void mutate(`Switch to ${key} failed`, apply).then(ok => ok && onClose());
	}

	function switchRole(role: HubRole): void {
		if (busy || demoCatalog || !role.resolved.model || role.role === bridge.role) return;
		void mutate(`Switch to @${role.role} failed`, () => bridgeCall(instanceId, "model.set", { role: role.role })).then(
			ok => ok && onClose(),
		);
	}

	// ── actions that stay in the dialog (inline confirmation) ─────────────────
	function setTask(model: BridgeModel): void {
		if (busy || list === null) return;
		if (demoCatalog) {
			setFlash({ id: Date.now(), kind: "task", model, now: `${model.provider}/${model.id}`, before: taskTarget?.name ?? "session model" });
			return;
		}
		const isTask = sameModel(taskTarget, model);
		// A Task model from settings is not a session override; only an override can be cleared here.
		if (isTask && !list.taskOverridden) return;
		// A hidden model is never offered as a Task target; only clearing it (when it is the Task override) is.
		if (!isTask && isHidden(model)) return;
		const before = taskTarget?.name ?? taskSelector ?? "session model";
		void mutate(isTask ? "Clearing the Task model failed" : "Setting the Task model failed", async () => {
			const result = await bridgeCall<ModelSetTaskResult>(
				instanceId,
				isTask ? "model.clearTask" : "model.setTask",
				isTask ? {} : { provider: model.provider, id: model.id },
			);
			setFlash({ id: Date.now(), kind: "task", model: isTask ? null : model, now: result.taskModel, before });
		}).then(load);
	}

	function describeRole(role: HubRole | undefined): string {
		const model = findModel(role?.resolved.model ?? null);
		return model ? `${model.name} · ${role?.resolved.thinkingLevel ?? "inherit"}` : "not set";
	}

	function assignRole(roleName: string): void {
		if (!active || busy) return;
		const model = active;
		const level = activeAssignLevel;
		const previous = roles.find(entry => entry.role === roleName);
		const before = describeRole(previous);
		const unchanged =
			!!previous && sameModel(previous.resolved.model, model) && (previous.resolved.thinkingLevel ?? "inherit") === level;
		if (unchanged) {
			setFlash({ id: Date.now(), kind: "assign", role: roleName, model, level, before, unchanged, switched: false });
			closePicker();
			return;
		}
		if (demoCatalog) {
			setFlash({ id: Date.now(), kind: "assign", role: roleName, model, level, before, unchanged: false, switched: false });
			closePicker();
			return;
		}
		void mutate(`Assigning @${roleName} failed`, async () => {
			const result = await bridgeCall<AssignRoleResult>(instanceId, "model.assignRole", {
				role: roleName,
				provider: model.provider,
				id: model.id,
				thinkingLevel: level,
			});
			setFlash({ id: Date.now(), kind: "assign", role: roleName, model, level, before, unchanged, switched: result.switched });
		}).then(ok => {
			if (ok) closePicker();
			load();
		});
	}

	function clearRole(roleName: string): void {
		if (busy) return;
		const before = describeRole(roles.find(entry => entry.role === roleName));
		if (demoCatalog) {
			setFlash({ id: Date.now(), kind: "clear", role: roleName, before, cleared: true, now: null, level: null, source: null });
			closePicker();
			return;
		}
		void mutate(`Clearing @${roleName} failed`, async () => {
			const result = await bridgeCall<ClearRoleResult>(instanceId, "model.clearRole", { role: roleName });
			setFlash({
				id: Date.now(),
				kind: "clear",
				role: roleName,
				before,
				cleared: result.cleared,
				now: findModel(result.resolved.model),
				level: result.resolved.thinkingLevel,
				source: result.resolved.source ?? null,
			});
		}).then(ok => {
			if (ok) closePicker();
			load();
		});
	}

	function openPicker(): void {
		if (!active || outdated || list === null || activeHidden) return;
		setRoleMenu(false);
		setPicker(true);
	}

	function closePicker(): void {
		setPicker(false);
		requestAnimationFrame(() => assignButtonRef.current?.focus());
	}

	// ── header role menu (switch session role) ───────────────────────────────
	const roleMenuSections = byGroup(roles);
	const roleMenuOrdered = roleMenuSections.flatMap(section => section.items);

	function openRoleMenu(): void {
		if (roles.length === 0) return;
		setRoleMenuIndex(Math.max(0, roleMenuOrdered.findIndex(role => role.role === bridge.role)));
		setRoleMenu(true);
	}

	function closeRoleMenu(restoreFocus = true): void {
		setRoleMenu(false);
		if (restoreFocus) roleButtonRef.current?.focus();
	}

	function onRoleMenuKeyDown(event: KeyboardEvent): void {
		event.stopPropagation();
		const key = event.key;
		if (key === "Escape" || key === "Tab") {
			event.preventDefault();
			closeRoleMenu();
		} else if (key === "Enter" || key === " ") {
			event.preventDefault();
			const role = roleMenuOrdered[roleMenuIndex];
			if (role) switchRole(role);
		} else if (key.startsWith("Arrow") || key === "Home" || key === "End") {
			event.preventDefault();
			setRoleMenuIndex(index => moveInGrid(roleGridRef.current, index, key));
		}
	}

	// ── keyboard ──────────────────────────────────────────────────────────────
	/** Alt shortcuts of the dialog's own layer (the role menu and assign view handle their own keys). */
	function runAltShortcut(combo: string): boolean {
		if (roleMenu || picker) return false;
		if (combo === "Alt+ArrowLeft" || combo === "Alt+ArrowRight") stepEffort(combo === "Alt+ArrowLeft" ? -1 : 1);
		else if (combo === "Alt+A") openPicker();
		else if (combo === "Alt+R") openRoleMenu();
		else if (combo === "Alt+F") {
			if (active) toggleFavorite(active);
		} else return false;
		return true;
	}

	/** Moves focus to the next/previous focusable control of the dialog, wrapping (Tab trap). */
	function cycleFocus(backward: boolean): void {
		const focusables = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []).filter(
			element => !element.closest("[inert]"),
		);
		if (focusables.length === 0) return;
		const index = focusables.indexOf(document.activeElement as HTMLElement);
		focusables[(index + (backward ? -1 : 1) + focusables.length) % focusables.length].focus();
	}

	// Keys a global binding claims before the dialog sees them (capture-phase dispatcher): handled here while focus is
	// inside the dialog, passed through otherwise.
	const claimedRef = useRef<(combo: string) => void>(() => undefined);
	claimedRef.current = combo => {
		if (combo === "Tab" || combo === "Shift+Tab") {
			if (roleMenu) closeRoleMenu();
			else cycleFocus(combo === "Shift+Tab");
		} else runAltShortcut(combo);
	};
	const taskActionRef = useRef<() => void>(() => undefined);
	taskActionRef.current = () => {
		if (!roleMenu && !picker && active) setTask(active);
	};
	const favoritesActionRef = useRef<() => void>(() => undefined);
	favoritesActionRef.current = () => {
		if (!roleMenu && !picker) setFilter(value => value === "fav" ? "all" : "fav");
	};
	useEffect(() => {
		const offs = Object.entries(keys).flatMap(([id, combo]) =>
			combo !== null && Object.hasOwn(HUB_KEYS, combo)
				? [
						registerAction(id, event => {
							if (!event || !(event.target instanceof Node) || !dialogRef.current?.contains(event.target)) return false;
							claimedRef.current(combo);
							return true;
						}),
					]
				: [],
		);
		offs.push(registerAction("model.assignTask", event => {
			if (event && (!(event.target instanceof Node) || !dialogRef.current?.contains(event.target))) return false;
			taskActionRef.current();
			return true;
		}));
		offs.push(registerAction("model.toggleFavorites", event => {
			if (event && (!(event.target instanceof Node) || !dialogRef.current?.contains(event.target))) return false;
			favoritesActionRef.current();
			return true;
		}));
		return () => {
			for (const off of offs) off();
		};
	}, [keys]);

	function onDialogKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
		if (roleMenu || picker) return;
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
			if (combo && runAltShortcut(combo)) event.preventDefault();
			return;
		}
		if (event.target === sliderRef.current) return;
		if (key === "ArrowDown" || key === "ArrowUp") {
			event.preventDefault();
			moveActive(key === "ArrowDown" ? 1 : -1);
		} else if (key === "Enter" && event.target === searchRef.current && active) {
			event.preventDefault();
			chooseForSession(active);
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
		}
	}

	// ── effects ───────────────────────────────────────────────────────────────
	useEffect(() => {
		// Closing hands focus back to where it was on open (the composer for Alt+M, else the model pill).
		const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		searchRef.current?.focus();
		return () => {
			if (opener?.isConnected) opener.focus();
		};
	}, []);

	// The dialog centres in the pane above its dock (composer), like the composer-anchored mockup.
	useLayoutEffect(() => {
		const dockElement = dialogRef.current?.parentElement?.querySelector<HTMLElement>(":scope > .sv-dock");
		if (!dockElement) return;
		const observer = new ResizeObserver(() => setDock(dockElement.offsetHeight));
		observer.observe(dockElement);
		return () => observer.disconnect();
	}, []);

	useEffect(() => {
		if (roleMenu) roleMenuRef.current?.focus();
	}, [roleMenu]);

	useEffect(() => {
		if (!roleMenu) return;
		const onPointerDown = (event: PointerEvent): void => {
			const target = event.target as Node;
			if (roleMenuRef.current?.contains(target) || roleButtonRef.current?.contains(target)) return;
			setRoleMenu(false);
		};
		document.addEventListener("pointerdown", onPointerDown);
		return () => document.removeEventListener("pointerdown", onPointerDown);
	}, [roleMenu]);

	useEffect(() => {
		if (!activeId) return;
		// Opening centres the session model; later moves only scroll as far as needed.
		const block = firstScroll.current ? "center" : "nearest";
		firstScroll.current = false;
		document.getElementById(`${uid}-opt-${activeId.replace(/[^a-z0-9]/gi, "-")}`)?.scrollIntoView({ block });
	}, [activeId, uid]);

	useEffect(() => {
		if (!roleMenu) return;
		const role = roleMenuOrdered[roleMenuIndex];
		if (role) document.getElementById(`${uid}-switch-${role.role.replace(/[^a-z0-9]/gi, "-")}`)?.scrollIntoView({ block: "nearest" });
		// `roleMenuOrdered` is derived each render; the index identifies the cell.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [roleMenu, roleMenuIndex, uid]);

	useEffect(() => {
		if (!copied) return;
		const timer = window.setTimeout(() => setCopied(false), 1_400);
		return () => window.clearTimeout(timer);
	}, [copied]);

	useEffect(() => {
		if (!flash) return;
		const timer = window.setTimeout(() => setFlash(null), 5_000);
		return () => window.clearTimeout(timer);
	}, [flash]);

	// ── derived detail state ──────────────────────────────────────────────────
	const activeLevels = active ? effortLevels(active) : [];
	const activeEffort = active ? effortFor(active) : null;
	/** Effort a role assignment records: the slider value when the model accepts it, else `inherit`. */
	const activeAssignLevel =
		active?.reasoning && activeEffort && (active.assignableThinkingLevels ?? []).includes(activeEffort) ? activeEffort : "inherit";
	const activeIsCurrent = !!active && modelKey(active) === currentKey;
	const activeTooSmall = !!active && tooSmall(active);
	const activeIsTask = !!active && sameModel(taskTarget, active);
	const activeRoles = active ? roles.filter(role => sameModel(role.resolved.model, active)) : [];
	const effortChanged = activeIsCurrent && !!activeEffort && activeEffort !== sessionLevel;
	const sessionRole = roles.find(role => role.role === bridge.role) ?? null;
	const effortLabel = thinking.autoResolved ? `${thinking.effective} → ${thinking.autoResolved}` : (thinking.effective ?? "off");

	let primaryLabel = "Use for this session";
	if (activeIsCurrent) primaryLabel = effortChanged ? `Apply effort · ${activeEffort}` : "Current session model";
	else if (activeTooSmall) primaryLabel = "Compact & use";
	const primaryDisabled = !active || busy || (activeIsCurrent && !effortChanged);
	const taskLocked = activeIsTask && !list?.taskOverridden;
	/** A hidden (session) model: inspectable, never assigned or made the Task model from here. */
	const taskHidden = activeHidden && !activeIsTask;

	const assignEntries: AssignEntry[] = byGroup(roles.filter(role => role.role !== "task")).flatMap(section =>
		section.items.map(role => ({
			role: role.role,
			label: role.name,
			description: role.description,
			group: role.group,
			color: role.color,
			builtin: role.builtin,
			inCycle: cycleOrder.includes(role.role),
			configured: role.resolved.selector !== null,
			model: findModel(role.resolved.model),
			thinking: role.resolved.thinkingLevel,
		})),
	);

	const listId = `${uid}-list`;
	const titleId = `${uid}-title`;
	const roleMenuId = `${uid}-rolemenu`;
	const pickerId = `${uid}-picker`;
	const pickerOpen = picker && !!active && list !== null;
	const flashColor = flash && flash.kind !== "task" ? (roles.find(role => role.role === flash.role)?.color ?? "var(--text-muted)") : "var(--text-muted)";

	const flashNode = flash ? (
		<div key={flash.id} className="sv-mh-flash" role="status" style={roleStyle(flashColor)}>
			<CheckCircle2 size={14} aria-hidden="true" className="sv-mh-flash-icon" />
			<span className="sv-mh-flash-text">
				{flash.kind === "task" ? (
					<>
						<span className="sv-mh-flash-role">task</span>
						{flash.model ? (
							<>
								{" → "}
								<span className="sv-mh-logo sv-mh-logo-xs">
									<VendorLogo vendor={flash.model.vendor} size={14} />
								</span>
								<strong>{flash.model.name}</strong>
								<span className="sv-mh-flash-level"> · this session</span>
							</>
						) : (
							<>
								cleared → follows
								<strong>{findModel(parseSelector(flash.now))?.name ?? flash.now ?? "the session model"}</strong>
							</>
						)}
					</>
				) : (
					<>
						<span className="sv-mh-flash-role">@{flash.role}</span>
						{flash.kind === "clear" ? (
							!flash.cleared ? (
								<> had no assignment to clear</>
							) : flash.now ? (
								<>
									cleared → now
									<span className="sv-mh-logo sv-mh-logo-xs">
										<VendorLogo vendor={flash.now.vendor} size={14} />
									</span>
									<strong>{flash.now.name}</strong>
									<span className="sv-mh-flash-level">
										{" "}
										· {flash.level ?? "inherit"}
										{flash.source && flash.source !== "default" ? ` (${flash.source})` : ""}
									</span>
								</>
							) : (
								<>
									cleared → <strong>not set</strong>
								</>
							)
						) : (
							<>
								{flash.unchanged ? " already uses " : " → "}
								<span className="sv-mh-logo sv-mh-logo-xs">
									<VendorLogo vendor={flash.model.vendor} size={14} />
								</span>
								<strong>{flash.model.name}</strong>
								<span className="sv-mh-flash-level">
									{" "}
									· {flash.level}
									{flash.switched ? " · session switched" : ""}
								</span>
							</>
						)}
					</>
				)}
			</span>
			{!(flash.kind === "assign" && flash.unchanged) && !(flash.kind === "clear" && !flash.cleared) && (
				<span className="sv-mh-flash-was">was {flash.before}</span>
			)}
			<button type="button" className="sv-mh-icon-btn sv-mh-icon-btn-xs" aria-label="Dismiss" onClick={() => setFlash(null)}>
				<X size={12} aria-hidden="true" />
			</button>
		</div>
	) : null;

	let listNotice: ReactNode = null;
	if (loadError !== null) {
		listNotice = (
			<div className="sv-mh-empty">
				<p>Couldn't list models: {loadError}</p>
				<button type="button" className="sv-mh-link" onClick={load}>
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
	} else if (outdated) {
		listNotice = (
			<div className="sv-mh-empty">
				<p>This session runs an older bridge. Restart the session to use the model hub; Alt+P still switches models.</p>
			</div>
		);
	} else if (groups.length === 0) {
		const filtered = searching || filter !== "all" || vendor !== null;
		listNotice = (
			<div className="sv-mh-empty">
				{models.length === 0 ? (
					<p>This session's catalog has no models.</p>
				) : candidates.length === 0 ? (
					<p>
						All {models.length} models of this session are hidden by model visibility rules. Hidden models are not offered
						here; change the rules to show some again.
					</p>
				) : (
					<p>
						No visible models match{query ? <> “{query}”</> : null}
						{filter === "fav" ? " among favorites" : ""}.
						{hiddenMatches > 0 && (
							<>
								{" "}
								{hiddenMatches} hidden model{hiddenMatches === 1 ? " matches" : "s match"}; model visibility keeps
								{hiddenMatches === 1 ? " it" : " them"} out of this list.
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
				className="sv-mh-dialog"
				role="dialog"
				aria-modal="true"
				aria-labelledby={titleId}
				style={{ "--sv-mh-dock": `${dock}px` } as CSSProperties}
				onKeyDown={onDialogKeyDown}
			>
				{/* ── header: current session state ─────────────────────────────── */}
				<header className="sv-mh-head" inert={picker || undefined}>
					<div className="sv-mh-head-session">
						<span className="sv-mh-head-label" id={titleId}>
							Session model
						</span>
						<div className="sv-mh-head-model">
							<span className="sv-mh-logo sv-mh-logo-sm">
								<VendorLogo vendor={currentModel?.vendor ?? bridge.model?.vendor} size={18} />
							</span>
							<strong>{currentModel?.name ?? bridge.model?.name ?? bridge.model?.id ?? "No model"}</strong>
							{currentKey && <code className="sv-mh-head-id">{currentKey}</code>}
							{currentHidden && (
								<span className="sv-mh-badge" title="Hidden by model visibility: still in use, not offered in pickers">
									Hidden
								</span>
							)}
						</div>
					</div>
					<div className="sv-mh-head-controls">
						<div className="sv-mh-anchor">
							<button
								ref={roleButtonRef}
								type="button"
								className="sv-mh-pill sv-mh-pill-role"
								aria-haspopup="listbox"
								aria-expanded={roleMenu}
								aria-controls={roleMenu ? roleMenuId : undefined}
								title="Switch session to a role (Alt+R)"
								onClick={() => (roleMenu ? closeRoleMenu(false) : openRoleMenu())}
							>
								{sessionRole ? (
									<span className="sv-mh-dot sv-mh-dot-on sv-mh-dot-sm" style={roleStyle(sessionRole.color)} aria-hidden="true" />
								) : (
									<Users size={12} aria-hidden="true" />
								)}
								<span className="sv-mh-pill-key">role</span>
								<span>{bridge.role ?? "none"}</span>
								{sessionRole?.resolved.model && (
									<span className="sv-mh-pill-sub">{sessionRole.resolved.thinkingLevel ?? "inherit"}</span>
								)}
								<ChevronDown size={12} aria-hidden="true" />
							</button>
							{roleMenu && (
								<div
									ref={roleMenuRef}
									id={roleMenuId}
									className="sv-mh-rolemenu"
									role="listbox"
									tabIndex={-1}
									aria-label="Switch session to role"
									aria-activedescendant={
										roleMenuOrdered[roleMenuIndex]
											? `${uid}-switch-${roleMenuOrdered[roleMenuIndex].role.replace(/[^a-z0-9]/gi, "-")}`
											: undefined
									}
									onKeyDown={onRoleMenuKeyDown}
								>
									<div className="sv-mh-rolemenu-head">
										<span className="sv-mh-rolemenu-title">Switch session to role</span>
										<span className="sv-mh-rolemenu-hint">
											<span className="sv-mh-dot sv-mh-dot-on sv-mh-dot-sm sv-mh-dot-neutral" aria-hidden="true" /> active
											<Repeat size={10} aria-hidden="true" /> {cycleKey ? `${cycleKey} cycle` : "role cycle"}
										</span>
									</div>
									<div ref={roleGridRef} className="sv-mh-rolemenu-body">
										{roleMenuSections.map(section => (
											<div key={section.group.id} className="sv-mh-board-section">
												<div className="sv-mh-board-label">{section.group.menu}</div>
												<div className="sv-mh-board-grid">
													{section.items.map(role => {
														const index = roleMenuOrdered.indexOf(role);
														return (
															<RoleCell
																key={role.role}
																id={`${uid}-switch-${role.role.replace(/[^a-z0-9]/gi, "-")}`}
																role={role}
																model={findModel(role.resolved.model)}
																marked={role.role === bridge.role}
																cycleKey={cycleOrder.includes(role.role) ? (cycleKey ?? "") : null}
																highlighted={index === roleMenuIndex}
																onHover={() => setRoleMenuIndex(index)}
																onPick={() => switchRole(role)}
															/>
														);
													})}
												</div>
											</div>
										))}
									</div>
								</div>
							)}
						</div>
						<button
							type="button"
							className="sv-mh-pill"
							title="Thinking effort (inspect current model to change)"
							onClick={() => {
								setQuery("");
								setFilter("all");
								setVendor(null);
								setCollapsed(prev => {
									const next = new Set(prev);
									if (bridge.model) next.delete(bridge.model.provider);
									return next;
								});
								if (currentKey) setActiveKey(currentKey);
								requestAnimationFrame(() => sliderRef.current?.focus());
							}}
						>
							<Brain size={12} aria-hidden="true" />
							<span className="sv-mh-pill-key">effort</span>
							<span>{effortLabel}</span>
						</button>
						<span className="sv-mh-pill sv-mh-pill-static" title="Model used by Task subagents">
							<Bot size={12} aria-hidden="true" />
							<span className="sv-mh-pill-key">task</span>
							<span>{taskTarget ? taskTarget.name : (taskSelector ?? "follows session")}</span>
						</span>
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
						<button type="button" className="sv-mh-icon-btn" aria-label="Close model hub" title="Close (Esc)" onClick={onClose}>
							<X size={15} aria-hidden="true" />
						</button>
					</div>
				</header>

				<div className="sv-mh-body" inert={pickerOpen || undefined}>
					{/* ── master: search, filters, grouped list ───────────────────── */}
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
								aria-activedescendant={activeId && !activeHidden ? `${uid}-opt-${activeId.replace(/[^a-z0-9]/gi, "-")}` : undefined}
								aria-label="Search models by name, provider, or id"
								placeholder="Search name, provider, id…"
								value={query}
								spellCheck={false}
								onChange={event => {
									setQuery(event.target.value);
									setActiveKey("");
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
												? searchMatches.filter(model => favorites.has(modelKey(model))).length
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

						<div className="sv-mh-list" id={listId} role="listbox" aria-label="Models">
							{listNotice}
							{!outdated &&
								groups.map(group => {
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
												group.models.map(model => (
													<ModelRow
														key={modelKey(model)}
														id={`${uid}-opt-${modelKey(model).replace(/[^a-z0-9]/gi, "-")}`}
														model={model}
														active={modelKey(model) === activeId}
														current={modelKey(model) === currentKey}
														small={tooSmall(model)}
														contextTokens={contextTokens}
														favorite={favorites.has(modelKey(model))}
														roles={roles.filter(role => sameModel(role.resolved.model, model))}
														task={sameModel(taskTarget, model)}
														onSelect={() => {
															setActiveKey(modelKey(model));
															searchRef.current?.focus();
														}}
														onUse={() => chooseForSession(model)}
														onFavorite={() => toggleFavorite(model)}
													/>
												))}
										</div>
									);
								})}
						</div>
					</section>

					{/* ── detail: inspector for the highlighted model ─────────────── */}
					<section className="sv-mh-detail" aria-label="Model details">
						{!active || outdated ? (
							<div className="sv-mh-detail-empty">{list === null ? "" : "Select a model to inspect it."}</div>
						) : (
							<>
								<div className="sv-mh-detail-scroll">
									<div className="sv-mh-hero">
										<span className="sv-mh-logo sv-mh-logo-lg">
											<VendorLogo vendor={active.vendor} size={36} />
										</span>
										<div className="sv-mh-hero-text">
											<div className="sv-mh-hero-title">
												<h2>{active.name}</h2>
												{activeIsCurrent && <span className="sv-mh-badge sv-mh-badge-accent">In use</span>}
												{favorites.has(modelKey(active)) && <span className="sv-mh-badge">Favorite</span>}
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
															(err: unknown) => onError(`Copy failed: ${describeError(err)}`),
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
										<button
											type="button"
											className={`sv-mh-icon-btn sv-mh-hero-star${favorites.has(modelKey(active)) ? " sv-mh-star-on" : ""}`}
											aria-pressed={favorites.has(modelKey(active))}
											aria-label={favorites.has(modelKey(active)) ? "Remove from favorites" : "Add to favorites"}
											title="Favorite (Alt+F)"
											onClick={() => toggleFavorite(active)}
										>
											<Star size={15} aria-hidden="true" />
										</button>
									</div>

									{activeHidden && (
										<div className="sv-mh-section sv-mh-card sv-mh-hidden-note" role="note">
											<div className="sv-mh-section-head">
												<span className="sv-mh-section-label">
													<EyeOff size={12} aria-hidden="true" /> Hidden by model visibility
												</span>
												<button type="button" className="sv-mh-link sv-mh-section-action" onClick={manageVisibility}>
													Manage visibility…
												</button>
											</div>
											<p className="sv-mh-note">
												It stays this session's model and keeps its roles: effort still applies here
												{activeIsTask ? " and its Task override can be cleared" : ""}. Pickers don't offer it, so it can't be
												assigned or chosen again until the rules show it.
											</p>
										</div>
									)}

									<div className="sv-mh-section sv-mh-card">
										<div className="sv-mh-section-head">
											<span className="sv-mh-section-label">Thinking effort</span>
											<span className="sv-mh-section-hint">
												{active.reasoning ? (
													<>
														session runs <strong>{sessionLevel ?? "off"}</strong>
														{activeEffort !== sessionLevel && <> · applies on use or assign</>}
														<kbd>Alt</kbd>+<kbd>←</kbd>
														<kbd>→</kbd>
													</>
												) : null}
											</span>
										</div>
										{active.reasoning && activeEffort ? (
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
											<div className="sv-mh-note">
												No thinking step — effort doesn't apply; roles get <strong>inherit</strong>.
											</div>
										)}
									</div>

									<div className="sv-mh-section sv-mh-card">
										<div className="sv-mh-section-head">
											<span className="sv-mh-section-label">Used by</span>
											{!activeHidden && (
												<button type="button" className="sv-mh-link sv-mh-section-action" onClick={openPicker}>
													Assign to role… <kbd>Alt</kbd>+<kbd>A</kbd>
												</button>
											)}
										</div>
										<div className="sv-mh-roles">
											{activeRoles.map(role => (
												<span
													key={role.role}
													className={`sv-mh-role-chip${flash && flash.kind !== "task" && flash.role === role.role ? " sv-mh-role-chip-new" : ""}`}
													style={roleStyle(role.color)}
													title={`${role.name}${cycleOrder.includes(role.role) ? ` · in ${cycleKey ?? "the role"} cycle` : ""}${role.resolved.source ? ` · ${role.resolved.source}` : ""}`}
												>
													<span className="sv-mh-dot sv-mh-dot-on sv-mh-dot-sm" aria-hidden="true" />
													<span className="sv-mh-role-name">{role.role}</span>
													<span className="sv-mh-role-level">{role.resolved.thinkingLevel ?? "inherit"}</span>
													{role.role === bridge.role && <span className="sv-mh-role-flag">session</span>}
												</span>
											))}
											{activeIsTask && (
												<span className="sv-mh-role-chip">
													<Bot size={11} aria-hidden="true" />
													task subagents
												</span>
											)}
											{activeRoles.length === 0 && !activeIsTask && <span className="sv-mh-muted">Not assigned to any role.</span>}
										</div>
									</div>
								</div>

								<div className="sv-mh-actions">
									{flashNode}
									<div className="sv-mh-action-row">
										<button
											type="button"
											className={`sv-mh-btn sv-mh-btn-primary${activeTooSmall && !activeIsCurrent ? " sv-mh-btn-warn" : ""}`}
											disabled={primaryDisabled}
											title={
												activeTooSmall && !activeIsCurrent
													? `Session holds ${fmtCtx(contextTokens)} tokens; ${active.name} fits ${fmtCtx(active.contextWindow)} — the conversation is compacted first`
													: undefined
											}
											onClick={() => chooseForSession(active)}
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
										<button
											ref={assignButtonRef}
											type="button"
											className="sv-mh-btn"
											aria-haspopup="dialog"
											aria-expanded={picker}
											aria-controls={picker ? pickerId : undefined}
											disabled={activeHidden}
											title={
												activeHidden
													? "Hidden models are not offered for role assignment"
													: `Assign ${active.name} · ${activeAssignLevel} to a role (Alt+A)`
											}
											onClick={openPicker}
										>
											<Users size={13} aria-hidden="true" />
											Assign to role…
										</button>
										<button
											type="button"
											className="sv-mh-btn sv-mh-btn-ghost"
											disabled={busy || taskLocked || taskHidden}
											title={
												taskLocked
													? "Task model from settings (task.agentModelOverrides); only a session override can be cleared here"
													: taskHidden
														? "Hidden models are not offered as the Task model"
														: activeIsTask
															? `Clear task model${taskKey ? ` (${taskKey})` : ""}`
															: `Set as task model for this session${taskKey ? ` (${taskKey})` : ""}`
											}
											onClick={() => setTask(active)}
										>
											<Bot size={13} aria-hidden="true" />
											{activeIsTask ? "Clear task model" : "Set as task model"}
										</button>
									</div>
								</div>
							</>
						)}
					</section>
				</div>

				<footer className="sv-mh-foot" inert={picker || undefined}>
					<span>
						<kbd>↑</kbd>
						<kbd>↓</kbd> browse
					</span>
					<span>
						<kbd>↵</kbd> use
					</span>
					<span>
						<kbd>Alt</kbd>+<kbd>←</kbd>
						<kbd>→</kbd> effort
					</span>
					<span>
						<kbd>Alt</kbd>+<kbd>A</kbd> assign (uses slider effort)
					</span>
					{taskKey && <span><kbd>{taskKey}</kbd> task</span>}
					<span>
						<kbd>Alt</kbd>+<kbd>R</kbd> role
					</span>
					<span>
						<kbd>Alt</kbd>+<kbd>F</kbd> favorite
					</span>
					{favoritesKey && <span><kbd>{favoritesKey}</kbd> favorites only</span>}
					<span>
						<kbd>Esc</kbd> close
					</span>
					<span className="sv-mh-foot-count">
						{matches.length} of {candidates.length} models{hiddenCount > 0 ? ` · ${hiddenCount} hidden` : ""}
					</span>
				</footer>

				{/* ── assign view: the highlighted model + slider effort → a role ── */}
				{pickerOpen && active && (
					<>
						<div className="sv-mh-host-scrim" aria-hidden="true" onClick={closePicker} />
						<div id={pickerId} className="sv-mh-host sv-mh-host-dialog">
							<ModelHubAssign
								model={active}
								effort={activeAssignLevel}
								roles={assignEntries}
								sessionRole={bridge.role}
								cycleKey={cycleKey}
								cycleOrder={cycleOrder}
								busy={busy}
								onAssign={assignRole}
								onClear={clearRole}
								onClose={closePicker}
							/>
						</div>
					</>
				)}
			</div>
		</>
	);
}

/** `provider/id[:level]` → its model reference; null for null or a role alias. */
function parseSelector(selector: string | null): ModelRef | null {
	if (selector === null || selector.startsWith("@")) return null;
	const slash = selector.indexOf("/");
	if (slash <= 0) return null;
	const colon = selector.indexOf(":", slash);
	return { provider: selector.slice(0, slash), id: colon < 0 ? selector.slice(slash + 1) : selector.slice(slash + 1, colon) };
}

/**
 * 2D keyboard movement over `[data-cell]` children laid out in a sectioned grid: ←/→ walk reading order, ↑/↓ jump
 * to the geometrically nearest cell in the row above/below.
 */
function moveInGrid(container: HTMLElement | null, index: number, key: string): number {
	const cells = Array.from(container?.querySelectorAll<HTMLElement>("[data-cell]") ?? []);
	if (cells.length === 0) return 0;
	if (key === "ArrowRight") return Math.min(cells.length - 1, index + 1);
	if (key === "ArrowLeft") return Math.max(0, index - 1);
	if (key === "Home") return 0;
	if (key === "End") return cells.length - 1;
	const from = cells[index]?.getBoundingClientRect();
	if (!from) return 0;
	const down = key === "ArrowDown";
	const cx = from.left + from.width / 2;
	let best = index;
	let bestScore = Number.POSITIVE_INFINITY;
	cells.forEach((cell, i) => {
		if (i === index) return;
		const rect = cell.getBoundingClientRect();
		const dy = down ? rect.top - from.bottom : from.top - rect.bottom;
		if (dy < -1) return;
		const score = Math.round(dy) * 10_000 + Math.abs(rect.left + rect.width / 2 - cx);
		if (score < bestScore) {
			bestScore = score;
			best = i;
		}
	});
	return best;
}

interface ModelRowProps {
	id: string;
	model: BridgeModel;
	active: boolean;
	current: boolean;
	small: boolean;
	contextTokens: number;
	favorite: boolean;
	roles: HubRole[];
	task: boolean;
	onSelect(): void;
	onUse(): void;
	onFavorite(): void;
}

function ModelRow({ id, model, active, current, small, contextTokens, favorite, roles, task, onSelect, onUse, onFavorite }: ModelRowProps): ReactNode {
	const shown = roles.slice(0, 2);
	return (
		<div
			id={id}
			role="option"
			aria-selected={active}
			className={`sv-mh-row${active ? " sv-mh-row-on" : ""}${small ? " sv-mh-row-small" : ""}`}
			onMouseDown={event => event.preventDefault()}
			onClick={onSelect}
			onDoubleClick={onUse}
		>
			<span className="sv-mh-logo sv-mh-logo-sm">
				<VendorLogo vendor={model.vendor} size={18} />
			</span>
			<span className="sv-mh-row-name">{model.name}</span>
			{current && (
				<span className="sv-mh-row-current" title="Current session model">
					<Check size={11} aria-hidden="true" />
					<span className="sv-mh-sr">current</span>
				</span>
			)}
			{small && (
				<span
					className="sv-mh-row-small-icon"
					title={`Context window ${fmtCtx(model.contextWindow)} is smaller than this session (${fmtCtx(contextTokens)}); using it compacts first`}
				>
					<TriangleAlert size={11} aria-hidden="true" />
				</span>
			)}
			<span className="sv-mh-row-roles">
				{shown.map(role => (
					<span
						key={role.role}
						className="sv-mh-rtag"
						style={roleStyle(role.color)}
						title={`${role.name} · ${role.resolved.thinkingLevel ?? "inherit"}`}
					>
						<span className="sv-mh-dot sv-mh-dot-on sv-mh-dot-xs" aria-hidden="true" />
						{role.role}
					</span>
				))}
				{roles.length > shown.length && (
					<span
						className="sv-mh-rtag sv-mh-rtag-more"
						title={roles
							.slice(2)
							.map(role => role.role)
							.join(", ")}
					>
						+{roles.length - shown.length}
					</span>
				)}
				{task && (
					<span className="sv-mh-rtag">
						<Bot size={10} aria-hidden="true" />
						task
					</span>
				)}
			</span>
			<button
				type="button"
				tabIndex={-1}
				className={`sv-mh-star${favorite ? " sv-mh-star-on" : ""}`}
				aria-label={favorite ? `Unfavorite ${model.name}` : `Favorite ${model.name}`}
				aria-pressed={favorite}
				onMouseDown={event => event.preventDefault()}
				onClick={event => {
					event.stopPropagation();
					onFavorite();
				}}
			>
				<Star size={12} aria-hidden="true" />
			</button>
		</div>
	);
}

interface RoleCellProps {
	id: string;
	role: HubRole;
	model: BridgeModel | null;
	/** The active session role (filled dot). */
	marked: boolean;
	/** Display form of the role-cycle key when the role is in the cycle (`""` when the key is unbound); else null. */
	cycleKey: string | null;
	highlighted: boolean;
	onHover(): void;
	onPick(): void;
}

function RoleCell({ id, role, model, marked, cycleKey, highlighted, onHover, onPick }: RoleCellProps): ReactNode {
	const disabled = model === null;
	return (
		<div
			id={id}
			data-cell=""
			role="option"
			aria-selected={highlighted}
			aria-disabled={disabled || undefined}
			className={`sv-mh-cell${highlighted ? " sv-mh-cell-on" : ""}${marked ? " sv-mh-cell-marked" : ""}${disabled ? " sv-mh-cell-disabled" : ""}`}
			style={roleStyle(role.color)}
			// Real movement only: a layer opening under a resting cursor must not steal the keyboard highlight.
			onMouseMove={event => (event.movementX || event.movementY) && !highlighted && onHover()}
			onMouseDown={event => event.preventDefault()}
			onClick={() => !disabled && onPick()}
		>
			<span className="sv-mh-cell-top">
				<span className={`sv-mh-dot${marked ? " sv-mh-dot-on" : ""}`} aria-hidden="true">
					{marked && <Check size={8} strokeWidth={4} />}
				</span>
				<span className="sv-mh-cell-role">{role.role}</span>
				{role.name.toLowerCase() !== role.role.toLowerCase() && <span className="sv-mh-cell-alias">{role.name}</span>}
				<span className="sv-mh-cell-flags">
					{cycleKey !== null && (
						<span className="sv-mh-cell-cycle" title={cycleKey ? `In the ${cycleKey} role cycle` : "In the role cycle"}>
							<Repeat size={10} aria-hidden="true" />
							<span className="sv-mh-sr">in role cycle</span>
						</span>
					)}
				</span>
			</span>
			<span className="sv-mh-cell-model">
				{model ? (
					<>
						<span className="sv-mh-logo sv-mh-logo-xs">
							<VendorLogo vendor={model.vendor} size={12} />
						</span>
						<span className="sv-mh-cell-model-name">{model.name}</span>
						<span className="sv-mh-cell-level">· {role.resolved.thinkingLevel ?? "inherit"}</span>
					</>
				) : (
					<span className="sv-mh-cell-unset">not set{role.builtin ? " · auto" : ""}</span>
				)}
			</span>
			{marked && <span className="sv-mh-sr">active session role</span>}
		</div>
	);
}
