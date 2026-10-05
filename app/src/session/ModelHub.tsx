/**
 * Model hub (Alt+M): role shortcuts (applied like Ctrl+P landing on the role), the session's
 * available models (`model.list` → `model.set`), and the effort control (`thinking.set`/cycle).
 */
import { Brain, Cpu, RefreshCw } from "lucide-react";
import type { KeyboardEvent, ReactNode } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { type BridgeState, bridgeCall } from "../host";
import type { BridgeModel, ModelListResult, ModelSetResult, StateResult } from "./bridge";
import { describeError } from "./format";
import { useModal } from "./modal";

export interface ModelHubProps {
	instanceId: string;
	bridge: BridgeState;
	onClose(): void;
	onError(message: string): void;
}

function fmtContext(tokens: number | null): string | null {
	if (!tokens) return null;
	return tokens >= 1_000_000 ? `${(tokens / 1_000_000).toFixed(1)}M` : `${Math.round(tokens / 1000)}k`;
}

export function ModelHub({ instanceId, bridge, onClose, onError }: ModelHubProps): ReactNode {
	useModal(true, onClose);
	const [list, setList] = useState<ModelListResult | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [filter, setFilter] = useState("");
	const [focus, setFocus] = useState(0);
	const [busyKey, setBusyKey] = useState<string | null>(null);
	const listRef = useRef<HTMLDivElement | null>(null);

	const load = (): void => {
		setLoadError(null);
		bridgeCall<ModelListResult>(instanceId, "model.list").then(setList, (err: unknown) => setLoadError(describeError(err)));
	};
	useEffect(load, [instanceId]);

	const current = bridge.model;
	const isCurrent = (m: { provider: string; id: string }): boolean =>
		current !== null && current.provider === m.provider && current.id === m.id;

	const visible = useMemo(() => {
		const models = list?.models ?? [];
		const needle = filter.trim().toLowerCase();
		const filtered = needle
			? models.filter(m => `${m.provider}/${m.id} ${m.name}`.toLowerCase().includes(needle))
			: models;
		return [...filtered].sort((a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name));
	}, [list, filter]);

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
			e.preventDefault();
			const model = visible[Math.min(focus, count - 1)];
			if (model) pick(model);
		} else if (e.key === "Escape") {
			e.preventDefault();
			onClose();
		}
	};

	const thinking = bridge.thinking;
	let lastProvider = "";

	return (
		<div className="sv-modal-backdrop" onMouseDown={e => e.target === e.currentTarget && onClose()}>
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
					<div className="sv-hub-roles">
						{(list?.resolvedRoles ?? []).map(role => (
							<button
								key={role.role}
								type="button"
								className={`sv-role${bridge.role === role.role ? " sv-role--on" : ""}`}
								disabled={role.model === null || busyKey !== null}
								title={role.selector}
								onClick={() => void run(`r:${role.role}`, "model.set", { role: role.role }, true)}
							>
								<span className="sv-role-name">{role.role}</span>
								<span className="sv-role-model">
									{role.model ? role.model.id : "unavailable"}
									{role.thinkingLevel ? ` · ${role.thinkingLevel}` : ""}
								</span>
							</button>
						))}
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
						const ctx = fmtContext(model.contextWindow);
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
									<span className="sv-model-name">{model.name}</span>
									<span className="sv-model-id">{model.id}</span>
									{model.roles.map(role => (
										<span key={role} className="sv-chip sv-chip--accent">
											{role}
										</span>
									))}
									{model.reasoning && <span className="sv-chip sv-chip--faint">reasoning</span>}
									{ctx && <span className="sv-chip sv-chip--faint">{ctx}</span>}
									{busyKey === `m:${model.provider}/${model.id}` && <span className="sv-spinner" aria-hidden />}
								</div>
							</div>
						);
					})}
				</div>
			</div>
		</div>
	);
}
