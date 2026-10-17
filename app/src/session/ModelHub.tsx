/**
 * Model hub (Alt+M): role shortcuts (applied like Ctrl+P landing on the role), the session's
 * available models (`model.list` → `model.set`), and the effort control (`thinking.set`/cycle).
 * A role row's context menu (right-click, context-menu key, Shift+F10) opens "Change model…": a
 * sub-view that reassigns the role's model and effort (`model.assignRole`).
 */
import { ArrowLeft, Brain, Cpu, Pencil, RefreshCw } from "lucide-react";
import type { KeyboardEvent, ReactNode } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { type BridgeState, bridgeCall } from "../host";
import { ContextMenu, type MenuPoint } from "../shell/ContextMenu";
import type { AssignRoleResult, BridgeModel, ModelListResult, ModelSetResult, ResolvedRole, StateResult } from "./bridge";
import { describeError } from "./format";
import { useModal } from "./modal";
import { VendorLogo } from "./VendorLogo";

export interface ModelHubProps {
	instanceId: string;
	bridge: BridgeState;
	onClose(): void;
	onError(message: string): void;
}

/** `model.assignRole` effort that writes the selector without a `:<level>` suffix. */
const INHERIT = "inherit";

function fmtContext(tokens: number | null): string | null {
	if (!tokens) return null;
	return tokens >= 1_000_000 ? `${(tokens / 1_000_000).toFixed(1)}M` : `${Math.round(tokens / 1000)}k`;
}

/** Models matching `filter` (provider/id or name, case-insensitive), sorted by provider then name. */
function filterModels(models: readonly BridgeModel[], filter: string): BridgeModel[] {
	const needle = filter.trim().toLowerCase();
	const filtered = needle ? models.filter(m => `${m.provider}/${m.id} ${m.name}`.toLowerCase().includes(needle)) : models;
	return [...filtered].sort((a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name));
}

/** Model row body shared by the hub list and the change-model view. */
function ModelRowBody({ model, busy }: { model: BridgeModel; busy: boolean }): ReactNode {
	const ctx = fmtContext(model.contextWindow);
	return (
		<>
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
			{busy && <span className="sv-spinner" aria-hidden />}
		</>
	);
}

export function ModelHub({ instanceId, bridge, onClose, onError }: ModelHubProps): ReactNode {
	useModal(true, onClose);
	const [list, setList] = useState<ModelListResult | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [filter, setFilter] = useState("");
	const [focus, setFocus] = useState(0);
	const [busyKey, setBusyKey] = useState<string | null>(null);
	const [menu, setMenu] = useState<{ role: ResolvedRole; at: MenuPoint } | null>(null);
	// One object per opened change-model view: a stale assignment's completion leaves a newer view open.
	const [assigning, setAssigningState] = useState<{ role: ResolvedRole } | null>(null);
	const assigningRef = useRef(assigning);
	const setAssigning = (next: { role: ResolvedRole } | null): void => {
		assigningRef.current = next;
		setAssigningState(next);
	};
	const listRef = useRef<HTMLDivElement | null>(null);
	const rolesRef = useRef<HTMLDivElement | null>(null);

	const load = (): void => {
		setLoadError(null);
		bridgeCall<ModelListResult>(instanceId, "model.list").then(setList, (err: unknown) => setLoadError(describeError(err)));
	};
	useEffect(load, [instanceId]);

	const current = bridge.model;
	const isCurrent = (m: { provider: string; id: string }): boolean =>
		current !== null && current.provider === m.provider && current.id === m.id;

	const visible = useMemo(() => filterModels(list?.models ?? [], filter), [list, filter]);
	// Bridges older than `model.assignRole` (a session loaded before the upgrade) omit `assignableThinkingLevels`.
	const canAssign = list !== null && list.models.every(m => m.assignableThinkingLevels !== undefined);

	useEffect(() => {
		listRef.current?.querySelector<HTMLElement>(`[data-index="${focus}"]`)?.scrollIntoView({ block: "nearest" });
	}, [focus]);

	const run = async (key: string, method: string, params: object, close: boolean): Promise<void> => {
		setBusyKey(key);
		try {
			await bridgeCall<ModelSetResult | StateResult>(instanceId, method, params);
			if (close) onClose();
		} catch (err) {
			onError(`${method} failed: ${describeError(err)}`);
		} finally {
			setBusyKey(null);
		}
	};

	const pick = (model: BridgeModel): void => {
		void run(`m:${model.provider}/${model.id}`, "model.set", { provider: model.provider, id: model.id }, true);
	};

	const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
		const count = visible.length;
		if (e.key === "ArrowDown" || e.key === "ArrowUp") {
			e.preventDefault();
			if (count > 0) setFocus(i => (Math.min(i, count - 1) + (e.key === "ArrowDown" ? 1 : count - 1)) % count);
		} else if (e.key === "Enter") {
			// A focused button (role row, effort level) activates itself.
			if (e.target instanceof HTMLButtonElement) return;
			e.preventDefault();
			const model = visible[Math.min(focus, count - 1)];
			if (model) pick(model);
		} else if (e.key === "Escape") {
			e.preventDefault();
			onClose();
		}
	};

	const closeMenu = (restoreFocus: boolean): void => {
		if (restoreFocus && menu) {
			rolesRef.current?.querySelector<HTMLElement>(`[data-role="${CSS.escape(menu.role.role)}"]`)?.focus();
		}
		setMenu(null);
	};

	const thinking = bridge.thinking;
	let lastProvider = "";

	return (
		<div className="sv-modal-backdrop" onMouseDown={e => e.target === e.currentTarget && onClose()}>
			{assigning !== null && list !== null ? (
				<ChangeModelView
					instanceId={instanceId}
					role={assigning.role}
					models={list.models}
					onBack={() => setAssigning(null)}
					onDone={() => {
						if (assigningRef.current === assigning) setAssigning(null);
						load();
					}}
					onError={onError}
				/>
			) : (
				<div className="sv-modal sv-modelhub" role="dialog" aria-label="Models" onKeyDown={onKeyDown}>
					<div className="sv-modal-head">
						<Cpu size={15} aria-hidden />
						<span className="sv-modal-title">Models</span>
						<span className="sv-modal-sub">
							{current ? `${current.provider}/${current.id}` : "no model"}
							{bridge.role ? ` · role ${bridge.role}` : ""}
						</span>
					</div>

					<section className="sv-hub-section">
						<div className="sv-hub-label">Roles</div>
						<div className="sv-hub-roles" ref={rolesRef}>
							{(list?.resolvedRoles ?? []).map(role => {
								const roleModel = role.model;
								const vendor = roleModel
									? list?.models.find(m => m.provider === roleModel.provider && m.id === roleModel.id)?.vendor
									: null;
								return (
									<button
										key={role.role}
										type="button"
										data-role={role.role}
										className={`sv-role${bridge.role === role.role ? " sv-role--on" : ""}`}
										// Unavailable roles stay focusable so their context menu can assign a model.
										aria-disabled={roleModel === null}
										disabled={busyKey !== null}
										title={`${role.selector ?? "not configured"} · right-click or Shift+F10 to change model`}
										onClick={() => roleModel !== null && void run(`r:${role.role}`, "model.set", { role: role.role }, true)}
										onContextMenu={e => {
											e.preventDefault();
											setMenu({ role, at: { x: e.clientX, y: e.clientY } });
										}}
										onKeyDown={e => {
											if (e.key !== "ContextMenu" && !(e.key === "F10" && e.shiftKey)) return;
											e.preventDefault();
											e.stopPropagation();
											const rect = e.currentTarget.getBoundingClientRect();
											setMenu({ role, at: { x: rect.left + 24, y: rect.bottom } });
										}}
									>
										<span className="sv-role-name">{role.role}</span>
										<span className="sv-role-model">
											<VendorLogo vendor={vendor} size={14} />
											{roleModel ? roleModel.id : "unavailable"}
											{role.thinkingLevel ? ` · ${role.thinkingLevel}` : ""}
										</span>
									</button>
								);
							})}
							{list !== null && list.resolvedRoles.length === 0 && <span className="sv-modal-empty">No roles configured</span>}
						</div>
					</section>

					<section className="sv-hub-section">
						<div className="sv-hub-label">
							<Brain size={12} aria-hidden /> Effort
							<span className="sv-modal-sub">
								{thinking.effective}
								{thinking.autoResolved ? ` (auto → ${thinking.autoResolved})` : ""}
							</span>
						</div>
						<div className="sv-hub-effort">
							{thinking.available.map(level => (
								<button
									key={level}
									type="button"
									className={`sv-seg${thinking.configured === level ? " sv-seg--on" : ""}`}
									disabled={busyKey !== null}
									onClick={() => void run(`t:${level}`, "thinking.set", { level }, false)}
								>
									{level}
								</button>
							))}
							<button
								type="button"
								className="sv-iconbtn"
								title="Cycle effort (Shift+Tab)"
								aria-label="Cycle effort"
								disabled={busyKey !== null}
								onClick={() => void run("t:cycle", "thinking.cycle", {}, false)}
							>
								<RefreshCw size={13} aria-hidden />
							</button>
						</div>
					</section>

					<input
						className="sv-modal-filter"
						autoFocus
						value={filter}
						placeholder="Filter models…  (↑↓ move · Enter switch)"
						onChange={e => {
							setFilter(e.target.value);
							setFocus(0);
						}}
					/>
					<div className="sv-hub-models" ref={listRef} role="listbox">
						{loadError !== null && (
							<div className="sv-modal-error">
								Couldn't list models: {loadError}{" "}
								<button type="button" className="sv-linkbtn" onClick={load}>
									retry
								</button>
							</div>
						)}
						{list === null && loadError === null && <div className="sv-modal-empty">Loading…</div>}
						{list !== null && visible.length === 0 && <div className="sv-modal-empty">No matching models</div>}
						{visible.map((model, index) => {
							const header = model.provider !== lastProvider ? model.provider : null;
							lastProvider = model.provider;
							return (
								<div key={`${model.provider}/${model.id}`}>
									{header && <div className="sv-hub-provider">{header}</div>}
									<div
										data-index={index}
										role="option"
										aria-selected={isCurrent(model)}
										className={`sv-model-row${index === focus ? " sv-model-row--focus" : ""}${isCurrent(model) ? " sv-model-row--current" : ""}`}
										onMouseEnter={() => setFocus(index)}
										onClick={() => pick(model)}
									>
										<ModelRowBody model={model} busy={busyKey === `m:${model.provider}/${model.id}`} />
									</div>
								</div>
							);
						})}
					</div>
				</div>
			)}
			{/* Outside the dialog: its key handling must not see the menu's keys. */}
			{menu && (
				<ContextMenu label={`Role ${menu.role.role}`} at={menu.at} onClose={closeMenu}>
					<button
						type="button"
						role="menuitem"
						tabIndex={-1}
						className="ctx-item"
						aria-disabled={!canAssign}
						title={canAssign ? undefined : "Restart this session to load the newer bridge"}
						onClick={() => {
							if (!canAssign) {
								closeMenu(true);
								onError("Changing a role's model needs a newer bridge: restart this session to load it.");
								return;
							}
							setMenu(null);
							setAssigning({ role: menu.role });
						}}
					>
						<Pencil size={14} />
						<span>Change model…</span>
					</button>
				</ContextMenu>
			)}
		</div>
	);
}

interface ChangeModelViewProps {
	instanceId: string;
	role: ResolvedRole;
	models: readonly BridgeModel[];
	onBack(): void;
	onDone(): void;
	onError(message: string): void;
}

/**
 * "Change model for <role>": pick a model (↑↓, click) and an effort (Inherit or a level the highlighted model
 * supports), Enter assigns it through `model.assignRole`. Esc returns to the hub list.
 */
function ChangeModelView({ instanceId, role, models, onBack, onDone, onError }: ChangeModelViewProps): ReactNode {
	// Registered after the hub's handler, so Esc from a focused button (keymap `session.interrupt`) goes back only.
	useModal(true, onBack);
	const [query, setQuery] = useState("");
	const visible = useMemo(() => filterModels(models, query), [models, query]);
	const assigned = role.model;
	const [focus, setFocus] = useState(() =>
		Math.max(0, assigned ? visible.findIndex(m => m.provider === assigned.provider && m.id === assigned.id) : 0),
	);
	const highlighted: BridgeModel | undefined = visible[Math.min(focus, visible.length - 1)];
	const [effort, setEffort] = useState(() =>
		role.thinkingLevel !== null && highlighted?.assignableThinkingLevels?.includes(role.thinkingLevel) ? role.thinkingLevel : INHERIT,
	);
	const [pending, setPending] = useState(false);
	const listRef = useRef<HTMLDivElement | null>(null);

	// A highlighted model without the chosen level falls back to Inherit.
	const highlightedKey = highlighted ? `${highlighted.provider}/${highlighted.id}` : null;
	useEffect(() => {
		setEffort(level => (highlighted?.assignableThinkingLevels?.includes(level) ? level : INHERIT));
	}, [highlightedKey]);

	useEffect(() => {
		listRef.current?.querySelector<HTMLElement>(`[data-index="${focus}"]`)?.scrollIntoView({ block: "nearest" });
	}, [focus]);

	const apply = async (): Promise<void> => {
		if (pending || !highlighted) return;
		setPending(true);
		try {
			await bridgeCall<AssignRoleResult>(instanceId, "model.assignRole", {
				role: role.role,
				provider: highlighted.provider,
				id: highlighted.id,
				thinkingLevel: effort,
			});
			onDone();
		} catch (err) {
			onError(`model.assignRole failed: ${describeError(err)}`);
			setPending(false);
		}
	};

	const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
		const count = visible.length;
		if (e.key === "ArrowDown" || e.key === "ArrowUp") {
			e.preventDefault();
			if (count > 0) setFocus(i => (Math.min(i, count - 1) + (e.key === "ArrowDown" ? 1 : count - 1)) % count);
		} else if (e.key === "Enter") {
			// A focused button (back, effort level, Assign) activates itself.
			if (e.target instanceof HTMLButtonElement) return;
			e.preventDefault();
			void apply();
		} else if (e.key === "Escape") {
			e.preventDefault();
			onBack();
		}
	};

	let lastProvider = "";

	return (
		<div className="sv-modal sv-modelhub" role="dialog" aria-label={`Change model for ${role.role}`} onKeyDown={onKeyDown}>
			<div className="sv-modal-head">
				<button type="button" className="sv-iconbtn" title="Back (Esc)" aria-label="Back to models" onClick={onBack}>
					<ArrowLeft size={15} aria-hidden />
				</button>
				<span className="sv-modal-title">Change model for {role.role}</span>
				<span className="sv-modal-sub">{role.selector ?? "not configured"}</span>
			</div>

			<section className="sv-hub-section">
				<div className="sv-hub-label">
					<Brain size={12} aria-hidden /> Effort
					{highlighted && <span className="sv-modal-sub">{highlighted.name}</span>}
				</div>
				<div className="sv-hub-effort" role="radiogroup" aria-label="Effort">
					{(highlighted?.assignableThinkingLevels ?? [INHERIT]).map(level => (
						<button
							key={level}
							type="button"
							role="radio"
							aria-checked={effort === level}
							className={`sv-seg${effort === level ? " sv-seg--on" : ""}`}
							title={level === INHERIT ? "Assign without an effort suffix (provider/id)" : undefined}
							disabled={pending}
							// Keep focus in the search box so ↑↓/Enter keep working after a click.
							onMouseDown={e => e.preventDefault()}
							onClick={() => setEffort(level)}
						>
							{level === INHERIT ? "Inherit" : level}
						</button>
					))}
				</div>
			</section>

			<input
				className="sv-modal-filter"
				autoFocus
				value={query}
				placeholder="Search models…"
				aria-label="Search models"
				onChange={e => {
					setQuery(e.target.value);
					setFocus(0);
				}}
			/>
			<div className="sv-hub-models" ref={listRef} role="listbox" aria-label="Models">
				{visible.length === 0 && <div className="sv-modal-empty">No matching models</div>}
				{visible.map((model, index) => {
					const header = model.provider !== lastProvider ? model.provider : null;
					lastProvider = model.provider;
					const isAssigned = assigned !== null && assigned.provider === model.provider && assigned.id === model.id;
					return (
						<div key={`${model.provider}/${model.id}`}>
							{header && <div className="sv-hub-provider">{header}</div>}
							<div
								data-index={index}
								role="option"
								aria-selected={index === focus}
								className={`sv-model-row${index === focus ? " sv-model-row--focus" : ""}${isAssigned ? " sv-model-row--current" : ""}`}
								// Keep focus in the search box so Enter/↑↓/typing keep working after a click.
								onMouseDown={e => e.preventDefault()}
								onClick={() => setFocus(index)}
							>
								<ModelRowBody model={model} busy={pending && index === focus} />
							</div>
						</div>
					);
				})}
			</div>
			<div className="sv-hub-foot">
				<span className="sv-hub-foot-hint">↑↓ models · Enter assign · type to search · Esc back</span>
				<button type="button" className="sv-btn sv-btn--primary" disabled={pending || !highlighted} onClick={() => void apply()}>
					Assign
				</button>
			</div>
		</div>
	);
}
