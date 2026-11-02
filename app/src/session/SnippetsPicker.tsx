/**
 * Prompt-snippets picker (Alt+S): lists the session's snippets via bridge `snippets.list`,
 * multi-select with a body preview, and hands the selection (in list order, which is the
 * extension's application order) back to the composer as a one-shot for the next send.
 */
import { Check, ListPlus } from "lucide-react";
import type { KeyboardEvent, ReactNode } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { bridgeCall } from "../host";
import type { SnippetsListResult } from "./bridge";
import type { PromptSnippet } from "./composerSubmission";
import { useModal } from "./modal";

export interface SnippetsPickerProps {
	instanceId: string;
	selected: readonly PromptSnippet[];
	onApply(snippets: readonly PromptSnippet[]): void;
	onClose(): void;
}

export function SnippetsPicker({ instanceId, selected, onApply, onClose }: SnippetsPickerProps): ReactNode {
	useModal(true, onClose);
	const [snippets, setSnippets] = useState<readonly PromptSnippet[] | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [enabled, setEnabled] = useState<ReadonlySet<string>>(() => new Set(selected.map(s => s.id)));
	const [focus, setFocus] = useState(0);
	const [filter, setFilter] = useState("");
	const listRef = useRef<HTMLDivElement | null>(null);

	useEffect(() => {
		let cancelled = false;
		bridgeCall<SnippetsListResult>(instanceId, "snippets.list").then(
			result => {
				if (cancelled) return;
				setSnippets(result.snippets);
				// Drop selections whose files disappeared since they were picked (extension `reload` semantics).
				const available = new Set(result.snippets.map(s => s.id));
				setEnabled(prev => new Set([...prev].filter(id => available.has(id))));
			},
			(err: unknown) => {
				if (!cancelled) setError(err instanceof Error ? err.message : String(err));
			},
		);
		return () => {
			cancelled = true;
		};
	}, [instanceId]);

	const visible = useMemo(() => {
		if (snippets === null) return [];
		const needle = filter.trim().toLowerCase();
		if (!needle) return snippets;
		return snippets.filter(
			s => s.name.toLowerCase().includes(needle) || s.description.toLowerCase().includes(needle),
		);
	}, [snippets, filter]);
	const focused = visible[Math.min(focus, visible.length - 1)];

	useEffect(() => {
		listRef.current?.querySelector<HTMLElement>(`[data-index="${focus}"]`)?.scrollIntoView({ block: "nearest" });
	}, [focus]);

	const toggle = (id: string): void =>
		setEnabled(prev => {
			const next = new Set(prev);
			if (!next.delete(id)) next.add(id);
			return next;
		});

	const apply = (): void => {
		onApply((snippets ?? []).filter(s => enabled.has(s.id)));
		onClose();
	};

	const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
		if (e.key === "ArrowDown" || e.key === "ArrowUp") {
			e.preventDefault();
			const count = visible.length;
			if (count > 0) setFocus(i => (Math.min(i, count - 1) + (e.key === "ArrowDown" ? 1 : count - 1)) % count);
		} else if (e.key === " " && focused && (filter === "" || (e.target as HTMLElement).tagName !== "INPUT")) {
			e.preventDefault();
			toggle(focused.id);
		} else if (e.key === "Enter") {
			e.preventDefault();
			if (e.ctrlKey || (e.target as HTMLElement).tagName !== "INPUT" || !focused) apply();
			else toggle(focused.id);
		} else if (e.key === "Escape") {
			e.preventDefault();
			onClose();
		}
	};

	const order = (snippets ?? []).filter(s => enabled.has(s.id));
	const prepends = order.filter(s => s.placement === "prepend");
	const appends = order.filter(s => s.placement === "append");

	return (
		<div className="sv-modal-backdrop" onMouseDown={e => e.target === e.currentTarget && onClose()}>
			<div className="sv-modal sv-snippets" role="dialog" aria-label="Prompt snippets" onKeyDown={onKeyDown}>
				<div className="sv-modal-head">
					<ListPlus size={15} aria-hidden />
					<span className="sv-modal-title">Prompt snippets</span>
					<span className="sv-modal-sub">applied once to your next message</span>
				</div>
				<input
					className="sv-modal-filter"
					autoFocus
					value={filter}
					placeholder="Filter snippets…  (↑↓ move · Space/Enter toggle · Ctrl+Enter apply)"
					onChange={e => {
						setFilter(e.target.value);
						setFocus(0);
					}}
				/>
				<div className="sv-snippets-body">
					<div className="sv-snippets-list" ref={listRef} role="listbox" aria-multiselectable>
						{error !== null && <div className="sv-modal-error">Couldn't load snippets: {error}</div>}
						{snippets === null && error === null && <div className="sv-modal-empty">Loading…</div>}
						{snippets !== null && visible.length === 0 && (
							<div className="sv-modal-empty">
								{snippets.length === 0 ? "No snippets in the user or project snippets folders" : "No matches"}
							</div>
						)}
						{visible.map((snippet, index) => {
							const on = enabled.has(snippet.id);
							return (
								<div
									key={snippet.id}
									data-index={index}
									role="option"
									aria-selected={on}
									className={`sv-snippet-row${index === focus ? " sv-snippet-row--focus" : ""}${on ? " sv-snippet-row--on" : ""}`}
									onMouseEnter={() => setFocus(index)}
									onClick={() => toggle(snippet.id)}
								>
									<span className="sv-check" aria-hidden>
										{on && <Check size={12} />}
									</span>
									<span className="sv-snippet-copy">
										<span className="sv-snippet-name">{snippet.name}</span>
										{snippet.description && <span className="sv-snippet-desc">{snippet.description}</span>}
									</span>
									<span className="sv-chip">{snippet.placement}</span>
									<span className="sv-chip sv-chip--faint">{snippet.source}</span>
								</div>
							);
						})}
					</div>
					<div className="sv-snippets-preview">
						{focused ? (
							<>
								<div className="sv-snippets-preview-head">
									{focused.name} <span className="sv-chip sv-chip--faint">order {focused.order}</span>
								</div>
								<pre className="sv-snippets-preview-body">{focused.body}</pre>
								<div className="sv-snippets-preview-path" title={focused.path}>
									{focused.path}
								</div>
							</>
						) : (
							<div className="sv-modal-empty">Nothing to preview</div>
						)}
					</div>
				</div>
				<div className="sv-modal-foot">
					<span className="sv-snippets-order">
						{order.length === 0
							? "No snippets selected"
							: [...prepends.map(s => s.name), "your message", ...appends.map(s => s.name)].join("  →  ")}
					</span>
					<button type="button" className="sv-btn" onClick={onClose}>
						Cancel
					</button>
					<button type="button" className="sv-btn sv-btn--primary" onClick={apply} disabled={snippets === null}>
						Apply{order.length > 0 ? ` (${order.length})` : ""}
					</button>
				</div>
			</div>
		</div>
	);
}
