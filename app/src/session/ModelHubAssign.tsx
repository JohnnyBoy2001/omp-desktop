/**
 * Model hub assign view ("List + preview"): the hub's Assign to role… layer. A filterable role list on the left, a
 * before → after preview of the highlighted role on the right; Enter or a click assigns the inspected model with the
 * slider's effort (`model.assignRole` in the hub), Clear role unsets a role that uses it (`model.clearRole`).
 */
import { ArrowDown, Brain, Check, CornerDownLeft, Repeat, Search, SlidersHorizontal, UserRound, X } from "lucide-react";
import type { CSSProperties, KeyboardEvent, ReactNode } from "react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { BridgeModel } from "./bridge";
import { ROLE_GROUPS, type RoleGroup } from "./modelRoles";
import { VendorLogo } from "./VendorLogo";

/** A role as the assign view shows it. */
export interface AssignEntry {
	role: string;
	/** omp display name; shown next to the id when it differs. */
	label: string;
	description: string | null;
	group: RoleGroup;
	color: string;
	builtin: boolean;
	inCycle: boolean;
	/** Configured in settings (`selector` non-null); only configured roles can be cleared. */
	configured: boolean;
	/** Model the role resolves to; null = unset. */
	model: BridgeModel | null;
	thinking: string | null;
}

export interface ModelHubAssignProps {
	model: BridgeModel;
	/** Effort the assignment records (`inherit` for a model without a thinking step). */
	effort: string;
	/** Every assignable role (no `task`), in display order. */
	roles: AssignEntry[];
	sessionRole: string | null;
	/** Display form of the role-cycle key (`model.cycleForward`), null when unbound. */
	cycleKey: string | null;
	/** `model.list` `cycleOrder`: the roles the cycle key steps through, in that order. */
	cycleOrder: string[];
	busy: boolean;
	onAssign(role: string): void;
	onClear(role: string): void;
	onClose(): void;
}

const sameModel = (a: BridgeModel | null, b: BridgeModel | null): boolean =>
	!!a && !!b && a.provider === b.provider && a.id === b.id;

export function ModelHubAssign({
	model,
	effort,
	roles,
	sessionRole,
	cycleKey,
	cycleOrder,
	busy,
	onAssign,
	onClear,
	onClose,
}: ModelHubAssignProps): ReactNode {
	const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
	const inputRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const [query, setQuery] = useState("");

	const ordered = useMemo(() => ROLE_GROUPS.flatMap(group => roles.filter(role => role.group === group.id)), [roles]);
	const [focused, setFocused] = useState<string | null>(
		() => (ordered.find(role => !sameModel(role.model, model)) ?? ordered[0])?.role ?? null,
	);

	const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	const visible = ordered.filter(role => {
		const haystack = `${role.role} ${role.label} ${role.description ?? ""} ${role.model?.name ?? "not set"}`.toLowerCase();
		return terms.every(term => haystack.includes(term));
	});
	const target = visible.find(role => role.role === focused) ?? visible[0] ?? null;
	const sections = ROLE_GROUPS.map(group => ({ group, items: visible.filter(role => role.group === group.id) })).filter(
		section => section.items.length > 0,
	);
	const listId = `${uid}-list`;

	useEffect(() => {
		inputRef.current?.focus();
	}, []);

	useEffect(() => {
		if (!target) return;
		listRef.current?.querySelector(`[data-role="${CSS.escape(target.role)}"]`)?.scrollIntoView({ block: "nearest" });
	}, [target]);

	function move(delta: number | "first" | "last"): void {
		if (visible.length === 0) return;
		const index = target ? visible.indexOf(target) : -1;
		let next: number;
		if (delta === "first") next = 0;
		else if (delta === "last") next = visible.length - 1;
		else next = (index + delta + visible.length) % visible.length;
		setFocused(visible[next].role);
	}

	function onKeyDown(event: KeyboardEvent): void {
		event.stopPropagation();
		const key = event.key;
		if (key === "Escape") {
			event.preventDefault();
			if (query) setQuery("");
			else onClose();
		} else if (key === "ArrowDown" || key === "ArrowUp") {
			event.preventDefault();
			move(key === "ArrowDown" ? 1 : -1);
		} else if ((key === "Home" || key === "End") && !query) {
			event.preventDefault();
			move(key === "Home" ? "first" : "last");
		} else if (key === "Enter") {
			event.preventDefault();
			if (target && !busy) onAssign(target.role);
		}
	}

	const titleId = `${uid}-title`;

	return (
		<div className="sv-mha" role="dialog" aria-modal="true" aria-labelledby={titleId} onKeyDown={onKeyDown}>
			<header className="sv-mha-head">
				<h3 id={titleId} className="sv-mha-title">
					Assign
					<span className="sv-mha-logo">
						<VendorLogo vendor={model.vendor} size={16} />
					</span>
					<strong>{model.name}</strong>
					<span className="sv-mha-sep" aria-hidden="true">
						·
					</span>
					<span className="sv-mha-effort">
						<Brain size={12} aria-hidden="true" />
						{effort}
					</span>
					to…
				</h3>
				<button type="button" className="sv-mha-icon-btn" aria-label="Back to inspector" title="Back (Esc)" onClick={onClose}>
					<X size={15} aria-hidden="true" />
				</button>
			</header>

			<div className="sv-mha-body">
				<aside className="sv-mha-side">
					<div className="sv-mha-search">
						<Search size={13} aria-hidden="true" />
						<input
							ref={inputRef}
							type="text"
							role="combobox"
							aria-expanded="true"
							aria-controls={listId}
							aria-autocomplete="list"
							aria-activedescendant={target ? `${listId}-${ordered.indexOf(target)}` : undefined}
							aria-label="Filter roles"
							placeholder="Filter roles…"
							value={query}
							spellCheck={false}
							onChange={event => {
								const next = event.target.value;
								const term = next.trim().toLowerCase();
								setQuery(next);
								// Typing a role name lands on that role, not on an earlier one whose description mentions it.
								const byName = term
									? (ordered.find(role => role.role.startsWith(term)) ?? ordered.find(role => role.role.includes(term)))
									: null;
								if (byName) setFocused(byName.role);
							}}
						/>
					</div>

					<div ref={listRef} id={listId} className="sv-mha-list" role="listbox" aria-label="Roles">
						{sections.length === 0 && <p className="sv-mha-none">No roles match “{query}”.</p>}
						{sections.map(({ group, items }) => (
							<div key={group.id} className="sv-mha-group" role="group" aria-label={`${group.label} roles`}>
								<div className="sv-mha-group-label" aria-hidden="true">
									{group.label}
								</div>
								{items.map(role => {
									const on = role === target;
									const mine = sameModel(role.model, model);
									return (
										<div
											key={role.role}
											id={`${listId}-${ordered.indexOf(role)}`}
											data-role={role.role}
											role="option"
											aria-selected={on}
											className={`sv-mha-item${on ? " sv-mha-item-on" : ""}${mine ? " sv-mha-item-mine" : ""}`}
											style={{ "--sv-mha-c": role.color } as CSSProperties}
											// Real movement only: the layer opening under a resting cursor must not steal the highlight.
											onMouseMove={event => (event.movementX || event.movementY) && !on && setFocused(role.role)}
											onMouseDown={event => event.preventDefault()}
											onClick={() => !busy && onAssign(role.role)}
										>
											<span className={`sv-mha-dot${role.model ? "" : " sv-mha-dot-unset"}`} aria-hidden="true" />
											<span className="sv-mha-item-name">{role.role}</span>
											{role.role === sessionRole && (
												<UserRound size={11} className="sv-mha-item-session" aria-label="session role" />
											)}
											<span className="sv-mha-item-flags">
												{mine && (
													<Check
														size={12}
														strokeWidth={2.5}
														className="sv-mha-item-mine-icon"
														aria-label={`already uses ${model.name}`}
													/>
												)}
												{role.inCycle && <Repeat size={11} className="sv-mha-item-cycle" aria-label="in the role cycle" />}
											</span>
										</div>
									);
								})}
							</div>
						))}
					</div>

					<div className="sv-mha-side-foot">
						<span>
							<Check size={11} strokeWidth={2.5} aria-hidden="true" /> this model
						</span>
						<span>
							<Repeat size={10} aria-hidden="true" /> {cycleKey ? `${cycleKey} cycle` : "role cycle"}
						</span>
						<span>
							<UserRound size={10} aria-hidden="true" /> session
						</span>
					</div>
				</aside>

				<section className="sv-mha-preview" aria-live="polite">
					{target ? (
						<Preview
							key={target.role}
							role={target}
							model={model}
							effort={effort}
							session={target.role === sessionRole}
							cycle={cycleOrder}
							cycleKey={cycleKey}
							busy={busy}
							onAssign={onAssign}
							onClear={onClear}
						/>
					) : (
						<div className="sv-mha-preview-empty">Nothing to preview — clear the filter to see all roles.</div>
					)}
					<footer className="sv-mha-keys">
						<span>
							<kbd>↑</kbd>
							<kbd>↓</kbd> move
						</span>
						<span>
							<kbd>↵</kbd> assign
						</span>
						<span>
							<kbd>Esc</kbd> back
						</span>
					</footer>
				</section>
			</div>
		</div>
	);
}

interface PreviewProps {
	role: AssignEntry;
	model: BridgeModel;
	effort: string;
	session: boolean;
	cycle: string[];
	cycleKey: string | null;
	busy: boolean;
	onAssign(role: string): void;
	onClear(role: string): void;
}

function Preview({ role, model, effort, session, cycle, cycleKey, busy, onAssign, onClear }: PreviewProps): ReactNode {
	const mine = sameModel(role.model, model);
	const before = role.thinking ?? "inherit";
	const unchanged = mine && before === effort;
	const effortOnly = mine && !unchanged;
	const group = ROLE_GROUPS.find(entry => entry.id === role.group);
	const showLabel = role.label.toLowerCase() !== role.role.toLowerCase();

	return (
		<div className="sv-mha-sheet" style={{ "--sv-mha-c": role.color } as CSSProperties}>
			<div className="sv-mha-eyebrow">
				<span className="sv-mha-dot sv-mha-dot-lg" aria-hidden="true" />
				{group?.long}
				{session && <span className="sv-mha-tag">session</span>}
			</div>
			<h2 className="sv-mha-name">
				<span className="sv-mha-at">@</span>
				{role.role}
				{showLabel && <span className="sv-mha-label">{role.label}</span>}
			</h2>
			{role.description && <p className="sv-mha-desc">{role.description}</p>}

			<div className="sv-mha-compare" role="group" aria-label="Before and after">
				<div className="sv-mha-cmp-row sv-mha-cmp-before">
					<span className="sv-mha-cmp-key">Now</span>
					{role.model ? (
						<>
							<span className="sv-mha-logo">
								<VendorLogo vendor={role.model.vendor} size={18} />
							</span>
							<span className="sv-mha-cmp-model">{role.model.name}</span>
							<span className="sv-mha-cmp-effort">{before}</span>
						</>
					) : (
						<>
							<span className="sv-mha-logo sv-mha-logo-empty" aria-hidden="true" />
							<span className="sv-mha-cmp-model sv-mha-cmp-unset">
								Not set
								{role.builtin && <span className="sv-mha-cmp-fallback"> — omp auto-selects a model when it is used</span>}
							</span>
							<span className="sv-mha-cmp-effort" />
						</>
					)}
				</div>
				<div className="sv-mha-cmp-arrow" aria-hidden="true">
					<ArrowDown size={13} />
				</div>
				<div className={`sv-mha-cmp-row sv-mha-cmp-after${unchanged ? " sv-mha-cmp-same" : ""}`}>
					<span className="sv-mha-cmp-key">After</span>
					<span className="sv-mha-logo">
						<VendorLogo vendor={model.vendor} size={18} />
					</span>
					<span className="sv-mha-cmp-model">{model.name}</span>
					<span className={`sv-mha-cmp-effort${effortOnly ? " sv-mha-cmp-changed" : ""}`}>
						<Brain size={12} aria-hidden="true" />
						{effort}
					</span>
				</div>
			</div>

			<ul className="sv-mha-notes">
				{unchanged && (
					<li>
						<Check size={13} aria-hidden="true" />
						Already uses {model.name} at {effort} — assigning changes nothing.
					</li>
				)}
				{effortOnly && (
					<li>
						<SlidersHorizontal size={13} aria-hidden="true" />
						Same model — only the effort changes, {before} → {effort}.
					</li>
				)}
				{role.role === "default" && !unchanged && (
					<li className="sv-mha-note-strong">
						<UserRound size={13} aria-hidden="true" />
						Assigning @default switches this session's model too.
					</li>
				)}
				{session && role.role !== "default" && !unchanged && (
					<li className="sv-mha-note-strong">
						<UserRound size={13} aria-hidden="true" />
						This is your session role — the session keeps its current model until the role is applied again.
					</li>
				)}
				{role.inCycle && (
					<li>
						<Repeat size={13} aria-hidden="true" />
						<span>
							Part of the{" "}
							{cycleKey
								? cycleKey.split("+").map((part, index) => (
										<span key={part}>
											{index > 0 && "+"}
											<kbd>{part}</kbd>
										</span>
									))
								: "role"}{" "}
							cycle
							<span className="sv-mha-cycle">
								{cycle.map((name, index) => (
									<span key={name}>
										{index > 0 && <span className="sv-mha-cycle-arrow"> → </span>}
										<span className={name === role.role ? "sv-mha-cycle-on" : undefined}>{name}</span>
									</span>
								))}
							</span>
						</span>
					</li>
				)}
			</ul>

			<div className="sv-mha-actions">
				<button
					type="button"
					className="sv-mha-btn sv-mha-btn-primary"
					disabled={busy}
					onMouseDown={event => event.preventDefault()}
					onClick={() => onAssign(role.role)}
				>
					Assign to @{role.role}
					<kbd className="sv-mha-btn-kbd">
						<CornerDownLeft size={10} aria-hidden="true" />
					</kbd>
				</button>
				{mine && role.configured && role.role !== "default" && (
					<button
						type="button"
						className="sv-mha-btn sv-mha-btn-ghost"
						disabled={busy}
						onMouseDown={event => event.preventDefault()}
						onClick={() => onClear(role.role)}
					>
						Clear role
					</button>
				)}
			</div>
		</div>
	);
}
