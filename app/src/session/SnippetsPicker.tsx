/**
 * Prompt-snippets picker (Alt+S): lists the session's snippets via bridge `snippets.list`,
 * multi-select with a body preview, and hands the selection (in list order, which is the
 * extension's application order) back to the composer as a one-shot for the next send.
 */
import { Check, ListPlus, Pencil, Search } from "lucide-react";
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

type InspectorTab = "preview" | "assembled";

function SourceBadge({ source }: { source: PromptSnippet["source"] }): ReactNode {
	if (source === "project") return <span className="sv-sp-source sv-sp-source--project">project</span>;
	if (source === "inherited") return <span className="sv-sp-source sv-sp-source--inherited">inherited</span>;
	return null;
}

export function SnippetsPicker({ instanceId, selected, onApply, onClose }: SnippetsPickerProps): ReactNode {
	useModal(true, onClose);
	const [snippets, setSnippets] = useState<readonly PromptSnippet[] | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [enabled, setEnabled] = useState<ReadonlySet<string>>(() => new Set(selected.map(s => s.id)));
	const [focus, setFocus] = useState(0);
	const [filter, setFilter] = useState("");
	const [inspectorTab, setInspectorTab] = useState<InspectorTab>("preview");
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

	// Keep prepends first, then appends, so keyboard navigation matches the visual Before/After zones.
	const { visiblePrepends, visibleAppends, visible } = useMemo(() => {
		if (snippets === null) return { visiblePrepends: [], visibleAppends: [], visible: [] };
		const needle = filter.trim().toLowerCase();
		const matched = needle
			? snippets.filter(s => s.name.toLowerCase().includes(needle) || s.description.toLowerCase().includes(needle))
			: snippets;
		const pre = matched.filter(s => s.placement === "prepend");
		const app = matched.filter(s => s.placement === "append");
		return { visiblePrepends: pre, visibleAppends: app, visible: [...pre, ...app] };
	}, [snippets, filter]);

	const clampedFocus = visible.length > 0 ? Math.min(focus, visible.length - 1) : 0;
	const focused = visible[clampedFocus];

	useEffect(() => {
		listRef.current?.querySelector<HTMLElement>(`[data-index="${clampedFocus}"]`)?.scrollIntoView({ block: "nearest" });
	}, [clampedFocus]);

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
	const selectedPrepends = order.filter(s => s.placement === "prepend");
	const selectedAppends = order.filter(s => s.placement === "append");

	const renderItem = (snippet: PromptSnippet, index: number): ReactNode => {
		const on = enabled.has(snippet.id);
		const isPre = snippet.placement === "prepend";
		return (
			<div
				key={snippet.id}
				data-index={index}
				role="option"
				aria-selected={on}
				className={`sv-sp-item${index === clampedFocus ? " sv-sp-item--focus" : ""}${on ? (isPre ? " sv-sp-item--on-pre" : " sv-sp-item--on-app") : ""}`}
				onMouseEnter={() => setFocus(index)}
				onClick={() => toggle(snippet.id)}
			>
				<span className={`sv-sp-check${on ? (isPre ? " sv-sp-check--pre" : " sv-sp-check--app") : ""}`} aria-hidden>
					{on && <Check size={11} strokeWidth={3} />}
				</span>
				<span className="sv-sp-copy">
					<span className="sv-sp-top">
						<span className="sv-sp-name">{snippet.name}</span>
						<SourceBadge source={snippet.source} />
					</span>
					{snippet.description && <span className="sv-sp-desc">{snippet.description}</span>}
				</span>
			</div>
		);
	};

	return (
		<div className="sv-modal-backdrop" onMouseDown={e => e.target === e.currentTarget && onClose()}>
			<div className="sv-modal sv-snippets" role="dialog" aria-label="Prompt snippets" onKeyDown={onKeyDown}>
				<div className="sv-sp-head">
					<ListPlus size={16} className="sv-sp-head-icon" aria-hidden />
					<div className="sv-sp-head-copy">
						<span className="sv-modal-title">Prompt snippets</span>
						<span className="sv-modal-sub">Wraps your next message once, then clears</span>
					</div>
					<div className="sv-sp-search-wrap">
						<Search size={14} className="sv-sp-search-icon" aria-hidden />
						<input
							className="sv-sp-search"
							autoFocus
							value={filter}
							placeholder="Search snippets…"
							aria-label="Filter snippets"
							onChange={e => {
								setFilter(e.target.value);
								setFocus(0);
							}}
						/>
					</div>
				</div>
				<div className="sv-sp-body">
					<div className="sv-sp-zones" ref={listRef} role="listbox" aria-multiselectable>
						{error !== null && <div className="sv-modal-error">Couldn't load snippets: {error}</div>}
						{snippets === null && error === null && <div className="sv-modal-empty">Loading…</div>}
						{snippets !== null && snippets.length === 0 && (
							<div className="sv-modal-empty">No snippets in the user or project snippets folders</div>
						)}
						{snippets !== null && snippets.length > 0 && visible.length === 0 && (
							<div className="sv-modal-empty">No matching snippets</div>
						)}
						{snippets !== null && visible.length > 0 && (
							<>
								<div className="sv-sp-zone">
									<div className="sv-sp-zone-hdr sv-sp-zone-hdr--pre">
										<span>↑ Before your message</span>
										<span className="sv-sp-zone-count">({visiblePrepends.length})</span>
									</div>
									{visiblePrepends.length > 0 ? (
										visiblePrepends.map((snippet, index) => renderItem(snippet, index))
									) : (
										<div className="sv-sp-zone-empty">No matching prepend snippets</div>
									)}
								</div>

								<div className="sv-sp-divider" aria-hidden>
									<span className="sv-sp-divider-pill">
										<Pencil size={11} />
										Your message goes here
									</span>
								</div>

								<div className="sv-sp-zone">
									<div className="sv-sp-zone-hdr sv-sp-zone-hdr--app">
										<span>↓ After your message</span>
										<span className="sv-sp-zone-count">({visibleAppends.length})</span>
									</div>
									{visibleAppends.length > 0 ? (
										visibleAppends.map((snippet, index) => renderItem(snippet, visiblePrepends.length + index))
									) : (
										<div className="sv-sp-zone-empty">No matching append snippets</div>
									)}
								</div>
							</>
						)}
					</div>

					<div className="sv-sp-inspector">
						<div className="sv-sp-tabs" role="tablist">
							<button
								type="button"
								role="tab"
								aria-selected={inspectorTab === "preview"}
								className={`sv-sp-tab${inspectorTab === "preview" ? " sv-sp-tab--active" : ""}`}
								onClick={() => setInspectorTab("preview")}
							>
								Snippet Preview
							</button>
							<button
								type="button"
								role="tab"
								aria-selected={inspectorTab === "assembled"}
								className={`sv-sp-tab${inspectorTab === "assembled" ? " sv-sp-tab--active" : ""}`}
								onClick={() => setInspectorTab("assembled")}
							>
								Assembled Order ({order.length})
							</button>
						</div>
						<div className="sv-sp-ins-body">
							{inspectorTab === "preview" ? (
								focused ? (
									<>
										<div className="sv-sp-preview-head">
											<span className="sv-sp-preview-title">{focused.name}</span>
											<span
												className={`sv-sp-place ${focused.placement === "prepend" ? "sv-sp-place--pre" : "sv-sp-place--app"}`}
											>
												{focused.placement === "prepend" ? "↑ Before" : "↓ After"}
											</span>
											<SourceBadge source={focused.source} />
											<span className="sv-sp-preview-order">#{focused.order}</span>
										</div>
										<div className="sv-sp-preview-prose">{focused.body}</div>
										<div className="sv-sp-preview-path" title={focused.path}>
											{focused.path}
										</div>
									</>
								) : (
									<div className="sv-modal-empty">Nothing to preview</div>
								)
							) : (
								<div className="sv-sp-assembled">
									{selectedPrepends.map(snippet => (
										<div key={snippet.id} className="sv-sp-stack sv-sp-stack--pre">
											<div className="sv-sp-stack-title">↑ {snippet.name}</div>
											{snippet.description && <div className="sv-sp-stack-desc">{snippet.description}</div>}
										</div>
									))}
									<div className="sv-sp-stack sv-sp-stack--msg">Your composer message</div>
									{selectedAppends.map(snippet => (
										<div key={snippet.id} className="sv-sp-stack sv-sp-stack--app">
											<div className="sv-sp-stack-title">↓ {snippet.name}</div>
											{snippet.description && <div className="sv-sp-stack-desc">{snippet.description}</div>}
										</div>
									))}
									{order.length === 0 && (
										<div className="sv-sp-zone-empty">Select snippets on the left to preview how they wrap your message.</div>
									)}
								</div>
							)}
						</div>
					</div>
				</div>
				<div className="sv-modal-foot sv-sp-foot">
					{order.length > 0 && (
						<button type="button" className="sv-btn sv-sp-clear" onClick={() => setEnabled(new Set())}>
							Clear all
						</button>
					)}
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
