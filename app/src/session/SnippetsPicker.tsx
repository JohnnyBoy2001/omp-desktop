/**
 * Prompt-snippets picker (Alt+S): lists the session's snippets via bridge `snippets.list`,
 * multi-select with a body preview, inline create/edit/customize/delete via `snippets.save`
 * and `snippets.delete`, and hands the selection (in list order, which is the extension's
 * application order) back to the composer as a one-shot for the next send.
 */
import { Check, Copy, ListPlus, Pencil, Plus, Search, Trash2 } from "lucide-react";
import type { KeyboardEvent, ReactNode } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { bridgeCall } from "../host";
import { setDisableDefaultSnippets, useSettings } from "../state/settings";
import type { SnippetsDeleteResult, SnippetsListResult, SnippetsSaveResult } from "./bridge";
import type { PromptSnippet } from "./composerSubmission";
import { useModal } from "./modal";
import {
	canEditSnippetInPlace,
	createEmptySnippetDraft,
	draftFromSnippet,
	filterVisibleSnippets,
	reconcileSelectionAfterSave,
	type SnippetDraft,
	validateSnippetDraft,
} from "./snippetEditor";

export interface SnippetsPickerProps {
	instanceId: string;
	selected: readonly PromptSnippet[];
	onApply(snippets: readonly PromptSnippet[]): void;
	onClose(): void;
}

type InspectorTab = "preview" | "assembled";

function SourceBadge({ source }: { source: PromptSnippet["source"] }): ReactNode {
	if (source === "builtin") return <span className="sv-sp-source sv-sp-source--builtin">built-in</span>;
	if (source === "project") return <span className="sv-sp-source sv-sp-source--project">project</span>;
	if (source === "inherited") return <span className="sv-sp-source sv-sp-source--inherited">inherited</span>;
	return null;
}

export function SnippetsPicker({ instanceId, selected, onApply, onClose }: SnippetsPickerProps): ReactNode {
	const [snippets, setSnippets] = useState<readonly PromptSnippet[] | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [enabled, setEnabled] = useState<ReadonlySet<string>>(() => new Set(selected.map(s => s.id)));
	const [focus, setFocus] = useState(0);
	const [filter, setFilter] = useState("");
	const [inspectorTab, setInspectorTab] = useState<InspectorTab>("preview");
	const [draft, setDraft] = useState<SnippetDraft | null>(null);
	const [saving, setSaving] = useState(false);
	const [editorError, setEditorError] = useState<string | null>(null);
	const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
	const [deleting, setDeleting] = useState(false);
	const listRef = useRef<HTMLDivElement | null>(null);

	useModal(true, () => {
		if (draft !== null) {
			if (!saving) {
				setDraft(null);
				setEditorError(null);
			}
			return;
		}
		if (confirmDeleteId !== null) {
			if (!deleting) setConfirmDeleteId(null);
			return;
		}
		onClose();
	});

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

	const disableDefaults = useSettings().disableDefaultSnippets === true;
	const activeSnippets = useMemo(
		() => (snippets === null ? null : filterVisibleSnippets(snippets, disableDefaults)),
		[snippets, disableDefaults],
	);

	// Keep prepends first, then appends, so keyboard navigation matches the visual Before/After zones.
	const { visiblePrepends, visibleAppends, visible } = useMemo(() => {
		if (activeSnippets === null) return { visiblePrepends: [], visibleAppends: [], visible: [] };
		const needle = filter.trim().toLowerCase();
		const matched = needle
			? activeSnippets.filter(s => s.name.toLowerCase().includes(needle) || s.description.toLowerCase().includes(needle))
			: activeSnippets;
		const pre = matched.filter(s => s.placement === "prepend");
		const app = matched.filter(s => s.placement === "append");
		return { visiblePrepends: pre, visibleAppends: app, visible: [...pre, ...app] };
	}, [activeSnippets, filter]);

	const clampedFocus = visible.length > 0 ? Math.min(focus, visible.length - 1) : 0;
	const focused = visible[clampedFocus];

	useEffect(() => {
		listRef.current?.querySelector<HTMLElement>(`[data-index="${clampedFocus}"]`)?.scrollIntoView({ block: "nearest" });
	}, [clampedFocus]);

	useEffect(() => {
		setConfirmDeleteId(null);
	}, [focused?.id]);

	const toggle = (id: string): void =>
		setEnabled(prev => {
			const next = new Set(prev);
			if (!next.delete(id)) next.add(id);
			return next;
		});

	const toggleDisableDefaults = (next: boolean): void => {
		setDisableDefaultSnippets(next);
		if (next && snippets) {
			const visibleIds = new Set(filterVisibleSnippets(snippets, true).map(s => s.id));
			setEnabled(prev => new Set([...prev].filter(id => visibleIds.has(id))));
		}
	};

	const apply = (): void => {
		onApply((activeSnippets ?? []).filter(s => enabled.has(s.id)));
		onClose();
	};

	const openCreate = (): void => {
		setConfirmDeleteId(null);
		setEditorError(null);
		setDraft(createEmptySnippetDraft(focused?.placement ?? "prepend"));
	};

	const openEdit = (snippet: PromptSnippet): void => {
		setConfirmDeleteId(null);
		setEditorError(null);
		setDraft(draftFromSnippet(snippet));
	};

	const closeEditor = (): void => {
		if (saving) return;
		setDraft(null);
		setEditorError(null);
	};

	const saveDraft = async (): Promise<void> => {
		if (!draft || saving) return;
		const validated = validateSnippetDraft(draft);
		if (!validated.ok) {
			setEditorError(validated.error);
			return;
		}
		setSaving(true);
		setEditorError(null);
		try {
			const result = await bridgeCall<SnippetsSaveResult>(instanceId, "snippets.save", validated.params);
			const visibleAfterSave = filterVisibleSnippets(result.snippets, disableDefaults);
			setSnippets(result.snippets);
			setEnabled(prev => reconcileSelectionAfterSave(prev, draft.sourceId, result.snippet, visibleAfterSave));
			setFilter("");
			const pre = visibleAfterSave.filter(s => s.placement === "prepend");
			const app = visibleAfterSave.filter(s => s.placement === "append");
			const ordered = [...pre, ...app];
			const savedIdx = ordered.findIndex(s => s.id === result.snippet.id);
			if (savedIdx !== -1) setFocus(savedIdx);
			setDraft(null);
			setInspectorTab("preview");
		} catch (err: unknown) {
			setEditorError(err instanceof Error ? err.message : String(err));
		} finally {
			setSaving(false);
		}
	};

	const deleteSnippet = async (snippet: PromptSnippet): Promise<void> => {
		if (deleting) return;
		setDeleting(true);
		setError(null);
		try {
			const result = await bridgeCall<SnippetsDeleteResult>(instanceId, "snippets.delete", { path: snippet.path });
			setSnippets(result.snippets);
			const available = new Set(result.snippets.map(s => s.id));
			setEnabled(prev => new Set([...prev].filter(id => id !== snippet.id && available.has(id))));
			setConfirmDeleteId(null);
		} catch (err: unknown) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setDeleting(false);
		}
	};

	const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
		if (draft !== null) {
			if (e.key === "Escape") {
				e.preventDefault();
				closeEditor();
			} else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
				e.preventDefault();
				void saveDraft();
			}
			return;
		}
		if (e.key === "ArrowDown" || e.key === "ArrowUp") {
			e.preventDefault();
			const count = visible.length;
			if (count > 0) setFocus(i => (Math.min(i, count - 1) + (e.key === "ArrowDown" ? 1 : count - 1)) % count);
		} else if (
			e.key === " " &&
			focused &&
			!((e.target as HTMLElement).tagName === "INPUT" && ((e.target as HTMLInputElement).type === "checkbox" || filter !== ""))
		) {
			e.preventDefault();
			toggle(focused.id);
		} else if (e.key === "Enter") {
			e.preventDefault();
			if (e.ctrlKey || (e.target as HTMLElement).tagName !== "INPUT" || !focused) apply();
			else toggle(focused.id);
		} else if (e.key === "Escape") {
			e.preventDefault();
			if (confirmDeleteId !== null) setConfirmDeleteId(null);
			else onClose();
		}
	};

	const order = (activeSnippets ?? []).filter(s => enabled.has(s.id));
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
				onClick={() => {
					setFocus(index);
					toggle(snippet.id);
				}}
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

	const editorHeading =
		draft?.mode === "edit"
			? "Edit snippet"
			: draft?.mode === "customize"
				? `Customize ${draft.sourceKind === "inherited" ? "inherited" : "built-in"} snippet`
				: "New snippet";

	return (
		<div className="sv-modal-backdrop" onMouseDown={e => e.target === e.currentTarget && !saving && onClose()}>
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
							autoFocus={draft === null}
							value={filter}
							placeholder="Search snippets…"
							aria-label="Filter snippets"
							onChange={e => {
								setFilter(e.target.value);
								setFocus(0);
							}}
						/>
					</div>
					<button
						type="button"
						className="sv-btn sv-sp-new-btn"
						onClick={openCreate}
						disabled={snippets === null || saving}
						title="Create a new prompt snippet"
					>
						<Plus size={14} aria-hidden />
						New
					</button>
				</div>
				<div className="sv-sp-body">
					<div className="sv-sp-zones" ref={listRef} role="listbox" aria-multiselectable>
						{error !== null && <div className="sv-modal-error">Couldn't load snippets: {error}</div>}
						{snippets === null && error === null && <div className="sv-modal-empty">Loading…</div>}
						{activeSnippets !== null && activeSnippets.length === 0 && (
							<div className="sv-modal-empty sv-sp-empty-cta">
								<span>{disableDefaults ? "Default snippets are disabled." : "No snippets found yet."}</span>
								<button type="button" className="sv-btn sv-btn--primary" onClick={openCreate}>
									Create your first snippet
								</button>
							</div>
						)}
						{activeSnippets !== null && activeSnippets.length > 0 && visible.length === 0 && (
							<div className="sv-modal-empty">No matching snippets</div>
						)}
						{activeSnippets !== null && visible.length > 0 && (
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
						{draft !== null ? (
							<div className="sv-sp-editor">
								<div className="sv-sp-editor-head">
									<span className="sv-sp-editor-title">{editorHeading}</span>
									{draft.mode === "customize" && (
										<span className="sv-sp-editor-hint">
											Saves a copy to your user or project snippets folder. Same name overrides the original.
										</span>
									)}
								</div>
								<div className="sv-sp-editor-form">
									<label className="sv-sp-field">
										<span className="sv-sp-label">Name</span>
										<input
											type="text"
											className="sv-sp-input"
											autoFocus
											maxLength={120}
											placeholder="e.g. Plan First"
											value={draft.name}
											onChange={e => setDraft(prev => (prev ? { ...prev, name: e.target.value } : prev))}
											disabled={saving}
										/>
									</label>
									<label className="sv-sp-field">
										<span className="sv-sp-label">Description (optional)</span>
										<input
											type="text"
											className="sv-sp-input"
											maxLength={300}
											placeholder="Short summary shown in the picker"
											value={draft.description}
											onChange={e => setDraft(prev => (prev ? { ...prev, description: e.target.value } : prev))}
											disabled={saving}
										/>
									</label>
									<div className="sv-sp-field-row">
										<div className="sv-sp-field">
											<span className="sv-sp-label">Placement</span>
											<div className="sv-sp-seg" role="group" aria-label="Placement">
												<button
													type="button"
													className={`sv-sp-seg-btn${draft.placement === "prepend" ? " sv-sp-seg-btn--active-pre" : ""}`}
													onClick={() => setDraft(prev => (prev ? { ...prev, placement: "prepend" } : prev))}
													disabled={saving}
												>
													↑ Before
												</button>
												<button
													type="button"
													className={`sv-sp-seg-btn${draft.placement === "append" ? " sv-sp-seg-btn--active-app" : ""}`}
													onClick={() => setDraft(prev => (prev ? { ...prev, placement: "append" } : prev))}
													disabled={saving}
												>
													↓ After
												</button>
											</div>
										</div>
										<div className="sv-sp-field">
											<span className="sv-sp-label">Save in</span>
											<div className="sv-sp-seg" role="group" aria-label="Snippet scope">
												<button
													type="button"
													className={`sv-sp-seg-btn${draft.scope === "user" ? " sv-sp-seg-btn--active" : ""}`}
													onClick={() => setDraft(prev => (prev ? { ...prev, scope: "user" } : prev))}
													disabled={saving}
												>
													User
												</button>
												<button
													type="button"
													className={`sv-sp-seg-btn${draft.scope === "project" ? " sv-sp-seg-btn--active" : ""}`}
													onClick={() => setDraft(prev => (prev ? { ...prev, scope: "project" } : prev))}
													disabled={saving}
												>
													Project
												</button>
											</div>
										</div>
										<label className="sv-sp-field sv-sp-field--order">
											<span className="sv-sp-label">Order</span>
											<input
												type="text"
												inputMode="numeric"
												className="sv-sp-input sv-sp-input--order"
												placeholder="auto"
												value={draft.orderText}
												onChange={e => setDraft(prev => (prev ? { ...prev, orderText: e.target.value } : prev))}
												disabled={saving}
											/>
										</label>
									</div>
									<label className="sv-sp-field sv-sp-field--body">
										<span className="sv-sp-label">Snippet text</span>
										<textarea
											className="sv-sp-textarea"
											placeholder="Instructions added before or after your prompt…"
											value={draft.body}
											onChange={e => setDraft(prev => (prev ? { ...prev, body: e.target.value } : prev))}
											disabled={saving}
										/>
									</label>
									{editorError !== null && <div className="sv-sp-editor-error">{editorError}</div>}
								</div>
								<div className="sv-sp-editor-foot">
									<button type="button" className="sv-btn" onClick={closeEditor} disabled={saving}>
										Cancel
									</button>
									<button
										type="button"
										className="sv-btn sv-btn--primary"
										onClick={() => void saveDraft()}
										disabled={saving}
									>
										{saving ? "Saving…" : "Save snippet"}
									</button>
								</div>
							</div>
						) : (
							<>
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
												<div className="sv-sp-preview-actions">
													{canEditSnippetInPlace(focused) ? (
														confirmDeleteId === focused.id ? (
															<>
																<span className="sv-sp-confirm-copy">Delete this snippet file?</span>
																<button
																	type="button"
																	className="sv-btn sv-sp-action-btn sv-sp-action-btn--danger"
																	onClick={() => void deleteSnippet(focused)}
																	disabled={deleting}
																>
																	{deleting ? "Deleting…" : "Confirm delete"}
																</button>
																<button
																	type="button"
																	className="sv-btn sv-sp-action-btn"
																	onClick={() => setConfirmDeleteId(null)}
																	disabled={deleting}
																>
																	Cancel
																</button>
															</>
														) : (
															<>
																<button
																	type="button"
																	className="sv-btn sv-sp-action-btn"
																	onClick={() => openEdit(focused)}
																>
																	<Pencil size={12} aria-hidden />
																	Edit
																</button>
																<button
																	type="button"
																	className="sv-btn sv-sp-action-btn sv-sp-action-btn--danger-ghost"
																	onClick={() => setConfirmDeleteId(focused.id)}
																>
																	<Trash2 size={12} aria-hidden />
																	Delete
																</button>
															</>
														)
													) : (
														<button
															type="button"
															className="sv-btn sv-sp-action-btn"
															onClick={() => openEdit(focused)}
															title="Create an editable copy in your user or project snippets folder"
														>
															<Copy size={12} aria-hidden />
															Customize
														</button>
													)}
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
							</>
						)}
					</div>
				</div>
				<div className="sv-modal-foot sv-sp-foot">
					<label
						className="sv-sp-disable-defaults"
						title="Hide the bundled built-in starter snippets (your user and project snippets stay visible)"
					>
						<input
							type="checkbox"
							checked={disableDefaults}
							onChange={e => toggleDisableDefaults(e.target.checked)}
						/>
						<span>Disable defaults</span>
					</label>
					{order.length > 0 && (
						<button type="button" className="sv-btn sv-sp-clear" onClick={() => setEnabled(new Set())}>
							Clear all
						</button>
					)}
					<button type="button" className="sv-btn" onClick={onClose} disabled={saving}>
						Cancel
					</button>
					<button type="button" className="sv-btn sv-btn--primary" onClick={apply} disabled={snippets === null || saving}>
						Apply{order.length > 0 ? ` (${order.length})` : ""}
					</button>
				</div>
			</div>
		</div>
	);
}
