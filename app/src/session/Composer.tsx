/**
 * Session composer. Enter sends: bridge `prompt` (steer; starts a turn when idle), Alt+Enter while
 * busy queues a follow-up, `/command` text runs through bridge `command.run`, pasted/attached
 * images go through the Collab prompt (the bridge prompt is text-only). Without a bridge
 * everything falls back to the Collab prompt (literal text; slash commands are not expanded).
 * Selected snippets wrap the next prompt once (prompt-snippets semantics) and are then cleared.
 * Typing the leading `/command` token (bridge connected) opens the slash popup (`SlashPopup`).
 * Up in an empty, image-free composer recalls the last sent message (`recall.ts`).
 * The mic button (`DictationButton`) dictates into the draft: the provisional text of the segment being spoken shows
 * under the input, and each finalized segment is inserted at the caret (`dictationText.ts`).
 */
import { ArrowUp, Brain, ChevronDown, Eye, EyeOff, ImagePlus, ListPlus, Square, X } from "lucide-react";
import type { ClipboardEvent, KeyboardEvent, ReactNode, Ref } from "react";
import { memo, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { autosizeTextarea, shouldSubmitOnEnter, useCompositionGuard } from "../collab-ui/shell/AskPanel";
import type { UsageInfo } from "../host";
import { onFileDrop, readDroppedImage } from "../host/platform";
import {
	formatCombo,
	registerAction,
	registerDictationTarget,
	toggleTranscriptCondensed,
	useDictation,
	useKeybindings,
	useLiveSession,
	useTranscriptCondensed,
	useUi,
} from "../state";
import { useBridgeCommands, useSlashRecent } from "./commands";
import { DictationButton } from "./DictationButton";
import { insertDictation } from "./dictationText";
import type { ComposerDraft } from "./drafts";
import { IMAGE_TYPES, insertDroppedPaths, partitionDroppedPaths, readDropImages, readImageFiles } from "./fileDrop";
import { ImageAttachments } from "./ImageAttachments";
import { buildSkillSections, useSkillGroups } from "./skillGroups";
import { applySlashCompletion, rankSlashCommands, SKILL_NAMESPACE, slashContext } from "./slashCompletion";
import { SlashPopup } from "./SlashPopup";
import { UsageMeter } from "./UsageMeter";
import { VendorLogo } from "./VendorLogo";

export type SendMode = "default" | "followUp";

export interface ComposerHandle {
	focus(): void;
}

export interface ComposerProps {
	/** Session whose bridge `commands.list` feeds the slash popup. */
	instanceId: string;
	draft: ComposerDraft;
	onDraftChange(draft: ComposerDraft): void;
	/** Sending allowed (session live and writable through bridge or collab). */
	canSend: boolean;
	/** Images can be sent (collab live with write access). */
	canAttach: boolean;
	busy: boolean;
	hasBridge: boolean;
	/** Host-owned session whose bridge hasn't connected yet: images wait for it (Send disabled, draft kept). */
	bridgeExpected: boolean;
	placeholder: string;
	/** Current model label (and configured role) shown in the model picker button. */
	model: string | null;
	role: string | null;
	/** Vendor of the active model (bridge state `model.vendor`) for the pill's logo; null → generic icon. */
	vendor: string | null;
	/** Effective thinking effort (with the level `auto` resolved to), null when unknown. */
	effort: string | null;
	/** Subscription quota of the active model's account (bridge `usage` feed), null when unknown. */
	usage: UsageInfo | null;
	onSend(mode: SendMode): void;
	/** Text for Up in an empty composer: the last message sent in this session, null when there is none. */
	recallLast(): string | null;
	onAbort(): void;
	onOpenSnippets(): void;
	onOpenModels(): void;
	onCycleThinking(): void;
	handleRef?: Ref<ComposerHandle>;
}

/** PageUp/PageDown step in the slash popup: its visible-row budget. */
const SLASH_PAGE_ROWS = 10;

/** Memoized: the pane re-renders per streamed frame, the composer only when its inputs change. */
export const Composer = memo(function Composer(props: ComposerProps): ReactNode {
	const { draft, onDraftChange, canSend, canAttach, busy, hasBridge, bridgeExpected, placeholder, model, role, vendor, effort, usage } = props;
	const { onSend, recallLast, onAbort, onOpenSnippets, onOpenModels, onCycleThinking } = props;
	const taRef = useRef<HTMLTextAreaElement | null>(null);
	const fileRef = useRef<HTMLInputElement | null>(null);
	const { composingRef, onCompositionStart, onCompositionEnd } = useCompositionGuard();
	const condensed = useTranscriptCondensed();
	const keys = useKeybindings();
	const condensedKey = keys["transcript.toggleCondensed"];
	const condensedLabel = condensed ? "Show full output" : "Condensed view: show only prompts and final replies";
	const [rejected, setRejected] = useState<string | null>(null);
	// Slash popup: open while the caret is in the leading `/command` token of a focused, bridged draft.
	const popupId = useId();
	const [caret, setCaret] = useState(0);
	const [focused, setFocused] = useState(false);
	/** Esc closed the popup; any edit reopens it. */
	const [dismissed, setDismissed] = useState(false);
	/** Selected row (0 = best match) for the query it was chosen under; a new query starts at the best match. */
	const [selection, setSelection] = useState({ query: "", index: 0 });
	const pendingCaret = useRef<number | null>(null);
	const slash = hasBridge && focused && !dismissed ? slashContext(draft.text, caret) : null;
	const query = slash?.query ?? null;
	const catalog = useBridgeCommands(slash ? props.instanceId : null);
	const liveSession = useLiveSession(props.instanceId);
	const recent = useSlashRecent();
	const isSkillView = query !== null && query.toLowerCase().startsWith(SKILL_NAMESPACE);
	const skillGroups = useSkillGroups(
		catalog.commands,
		liveSession
			? {
					profile: liveSession.bridge?.profile ?? liveSession.profile,
					cwd: liveSession.bridge?.cwd ?? liveSession.cwd,
					model: liveSession.bridge?.model ?? null,
				}
			: null,
		isSkillView,
	);
	const rankedItems = useMemo(
		() => (query === null ? [] : rankSlashCommands(catalog.commands, query, recent)),
		[catalog.commands, query, recent],
	);
	const builtSkills = useMemo(
		() =>
			isSkillView
				? buildSkillSections(
						rankedItems,
						skillGroups.entries,
						skillGroups.categories,
						query.length > SKILL_NAMESPACE.length,
					)
				: null,
		[isSkillView, rankedItems, skillGroups.entries, skillGroups.categories, query],
	);
	const items = builtSkills ? builtSkills.flatItems : rankedItems;
	const selected = items.length === 0 ? -1 : selection.query === query ? Math.min(selection.index, items.length - 1) : 0;
	const popupOpen = slash !== null;

	useImperativeHandle(props.handleRef, () => ({ focus: () => taRef.current?.focus() }), []);

	// Dictation: finalized segments land at the caret (replacing the selection); typing goes on meanwhile.
	const latestDraft = useRef(draft);
	latestDraft.current = draft;
	const latestCanAttach = useRef(canAttach);
	latestCanAttach.current = canAttach;
	const imageEpoch = useRef(0);
	const instanceId = props.instanceId;
	useEffect(
		() =>
			registerDictationTarget(instanceId, {
				insert: segment => {
					const current = latestDraft.current;
					const ta = taRef.current;
					// A caret placed by an insert this render hasn't applied yet wins over the stale textarea selection.
					const pending = pendingCaret.current;
					const start = pending ?? ta?.selectionStart ?? current.text.length;
					const end = pending ?? ta?.selectionEnd ?? current.text.length;
					const next = insertDictation(current.text, start, end, segment);
					if (next.text === current.text) {
						// Same text (the selection already held these words): no render follows to apply a pending caret.
						if (pending !== null) pendingCaret.current = next.caret;
						else {
							ta?.setSelectionRange(next.caret, next.caret);
							setCaret(next.caret);
						}
						return;
					}
					pendingCaret.current = next.caret;
					latestDraft.current = { ...current, text: next.text };
					onDraftChange(latestDraft.current);
				},
				focus: () => taRef.current?.focus(),
			}),
		[instanceId, onDraftChange],
	);

	useEffect(() => {
		// Activity keeps hidden DOM but cleans effects. This token also invalidates reads after switching back.
		let disposed = false;
		const epoch = ++imageEpoch.current;
		const isActive = (): boolean => !disposed && (taRef.current?.getClientRects().length ?? 0) > 0;
		const stopListening = onFileDrop(drop => {
			const ta = taRef.current;
			if (!ta || !isActive()) return;
			const ui = useUi.getState();
			if (ui.modal !== null || ui.visibilityReview !== null || ui.overlays > 0) return;
			const target = document.elementFromPoint(drop.position.x / window.devicePixelRatio, drop.position.y / window.devicePixelRatio);
			// Use the hit element, not cached panes' rectangles. The header, dock cards and overlay UI are not chat.
			if (!target || target.closest(".sv-pane") !== ta.closest(".sv-pane") ||
				!target.closest(".sv-transcript, .sv-composer") || target.closest('[role="dialog"], .sv-slash')) return;
			const { files, images } = partitionDroppedPaths(drop.paths);
			setRejected(null);
			if (files.length > 0) {
				const current = latestDraft.current;
				const start = pendingCaret.current ?? ta.selectionStart;
				const end = pendingCaret.current ?? ta.selectionEnd;
				const next = insertDroppedPaths(current.text, start, end, files);
				setDismissed(false);
				if (next.text === current.text) {
					ta.setSelectionRange(next.caret, next.caret);
					setCaret(next.caret);
				} else {
					pendingCaret.current = next.caret;
					latestDraft.current = { ...current, text: next.text };
					onDraftChange(latestDraft.current);
				}
			}
			ta.focus();
			if (images.length === 0) return;
			if (!latestCanAttach.current) {
				setRejected("Images need a live, writable collab connection");
				return;
			}
			void readDropImages(images, index => readDroppedImage(drop.dropId, index), isActive).then(result => {
				if (!result || !isActive()) return;
				if (!latestCanAttach.current) {
					setRejected("Images need a live, writable collab connection");
					return;
				}
				if (result.images.length > 0) {
					const current = latestDraft.current;
					latestDraft.current = { ...current, images: [...current.images, ...result.images] };
					onDraftChange(latestDraft.current);
				}
				if (result.rejected.length > 0) setRejected(result.rejected.join("\n"));
			});
		});
		return () => {
			disposed = true;
			if (imageEpoch.current === epoch) imageEpoch.current++;
			stopListening();
		};
	}, [instanceId, onDraftChange]);
	// Separate primitive selectors: the store's ~20 Hz level updates must not re-render the composer.
	const dictationPhase = useDictation(s => (s.sessionId === instanceId ? s.phase : "idle"));
	const dictationMode = useDictation(s => (s.sessionId === instanceId ? s.mode : null));
	const partial = useDictation(s => (s.sessionId === instanceId ? s.partial : ""));
	const dictating = dictationPhase !== "idle";
	const finishing = useDictation(s => s.finishing === instanceId) || dictationPhase === "stopping";
	const dictationNote = useDictation(s => (s.note?.sessionId === instanceId ? s.note : null));
	const holdKey = keys["dictation.hold"];

	useLayoutEffect(() => {
		const ta = taRef.current;
		autosizeTextarea(ta, 10);
		if (!ta) return;
		const pending = pendingCaret.current;
		pendingCaret.current = null;
		if (pending !== null) ta.setSelectionRange(pending, pending);
		// Also covers text replaced from outside (send clears it, a failed send or an interrupt restores it).
		setCaret(ta.selectionStart);
	}, [draft.text]);

	// Esc closes the popup instead of interrupting the session (newest `session.interrupt` handler wins).
	useEffect(() => {
		if (!popupOpen) return;
		return registerAction("session.interrupt", () => {
			setDismissed(true);
			return true;
		});
	}, [popupOpen]);

	/** Replaces the command token with row `index` (Tab, click, Enter); false when there is no such row. */
	const complete = (index: number): boolean => {
		const item = items[index];
		if (!slash || !item) return false;
		const next = applySlashCompletion(draft.text, slash, item.value);
		setCaret(next.caret);
		setDismissed(false);
		if (next.text === draft.text) taRef.current?.setSelectionRange(next.caret, next.caret);
		else {
			pendingCaret.current = next.caret;
			onDraftChange({ ...draft, text: next.text });
		}
		taRef.current?.focus();
		return true;
	};

	useEffect(() => {
		if (rejected === null) return;
		const timer = window.setTimeout(() => setRejected(null), 4000);
		return () => window.clearTimeout(timer);
	}, [rejected]);

	const addFiles = async (files: Iterable<File>): Promise<void> => {
		const epoch = imageEpoch.current;
		const isActive = (): boolean => imageEpoch.current === epoch && (taRef.current?.getClientRects().length ?? 0) > 0;
		if (!isActive()) return;
		if (!latestCanAttach.current) {
			setRejected("Images need a live, writable collab connection");
			return;
		}
		const result = await readImageFiles(files, isActive);
		if (!result || !isActive()) return;
		if (!latestCanAttach.current) {
			setRejected("Images need a live, writable collab connection");
			return;
		}
		if (result.rejected.length > 0) setRejected(result.rejected.join("\n"));
		if (result.images.length > 0) {
			const current = latestDraft.current;
			latestDraft.current = { ...current, images: [...current.images, ...result.images] };
			onDraftChange(latestDraft.current);
		}
	};

	const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>): void => {
		const files = [...e.clipboardData.files].filter(file => file.type.startsWith("image/"));
		if (files.length === 0) return;
		e.preventDefault();
		if (!canAttach) {
			setRejected("Images need a live, writable collab connection");
			return;
		}
		void addFiles(files);
	};

	const trimmedStart = draft.text.trimStart();
	const isSkillWithImages = draft.images.length > 0 && /^\/skill:\S+(?=\s|$)/u.test(trimmedStart);
	const isCommand = trimmedStart.startsWith("/") && !isSkillWithImages;
	const hasContent = draft.text.trim().length > 0 || draft.images.length > 0;
	// While dictating, Send stops it first (`LiveSessionPane.send`), then sends only a non-empty draft.
	const imagesWaiting = bridgeExpected && draft.images.length > 0;
	const sendable = canSend && (hasContent || dictating) && (draft.images.length === 0 || (canAttach && !imagesWaiting));
	const hint =
		items.length > 0
			? "↑↓ select · Tab completes · Enter runs · Esc closes"
			: finishing
				? "Finishing dictation…"
				: isCommand
					? hasBridge
						? "Enter runs the command in the session"
						: "Commands need the OMP Desktop bridge — will be sent as plain text"
					: busy
						? "Enter steers · Alt+Enter queues a follow-up"
						: dictating
							? dictationMode === "hold" && holdKey
								? `Listening — release ${formatCombo(holdKey)} to stop`
								: "Listening — click the mic or press Send to stop"
							: null;

	const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
		const composing = composingRef.current || e.nativeEvent.isComposing;
		if (slash && items.length > 0 && !composing) {
			// Ordinary popup: rank 1 sits at the bottom (Up walks away from input). Skill view: top-down sticky sections.
			const n = items.length;
			const plain = !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
			let next: number | null = null;
			if (isSkillView) {
				if (plain && e.key === "ArrowDown") next = (selected + 1) % n;
				else if (plain && e.key === "ArrowUp") next = (selected - 1 + n) % n;
				else if (plain && e.key === "PageDown") next = Math.min(selected + SLASH_PAGE_ROWS, n - 1);
				else if (plain && e.key === "PageUp") next = Math.max(selected - SLASH_PAGE_ROWS, 0);
			} else {
				if (plain && e.key === "ArrowUp") next = (selected + 1) % n;
				else if (plain && e.key === "ArrowDown") next = (selected - 1 + n) % n;
				else if (plain && e.key === "PageUp") next = Math.min(selected + SLASH_PAGE_ROWS, n - 1);
				else if (plain && e.key === "PageDown") next = Math.max(selected - SLASH_PAGE_ROWS, 0);
			}
			if (next !== null) {
				e.preventDefault();
				setSelection({ query: slash.query, index: next });
				return;
			}
			if (plain && e.key === "Tab") {
				e.preventDefault();
				complete(selected);
				return;
			}
			if (shouldSubmitOnEnter(e, composingRef.current)) {
				// TUI parity: Enter completes the row and runs it; the `skill:` group only expands (like Tab).
				e.preventDefault();
				const isGroup = items[selected]?.command === null;
				if (complete(selected) && !isGroup && canSend) onSend(e.altKey ? "followUp" : "default");
				return;
			}
		}
		const plainUp = e.key === "ArrowUp" && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
		if (plainUp && !composing && draft.text.trim() === "" && draft.images.length === 0) {
			// CLI editor-history parity: Up in an empty composer brings back the last sent message, caret at its end.
			const last = recallLast();
			if (last !== null) {
				e.preventDefault();
				pendingCaret.current = last.length;
				onDraftChange({ ...draft, text: last });
			}
			return;
		}
		if (!shouldSubmitOnEnter(e, composingRef.current)) return;
		e.preventDefault();
		if (sendable) onSend(e.altKey ? "followUp" : "default");
	};

	return (
		<div className="sv-composer" data-keyscope="composer">
			{(draft.snippets.length > 0 || draft.images.length > 0) && (
				<div className="sv-composer-attachments">
					{draft.snippets.map(snippet => (
						<span key={snippet.id} className="sv-snippet-badge" title={snippet.description || snippet.name}>
							<span className="sv-snippet-badge-place">{snippet.placement === "prepend" ? "↑" : "↓"}</span>
							{snippet.name}
							<button
								type="button"
								aria-label={`Remove snippet ${snippet.name}`}
								onClick={() =>
									onDraftChange({ ...draft, snippets: draft.snippets.filter(s => s.id !== snippet.id) })
								}
							>
								<X size={11} aria-hidden />
							</button>
						</span>
					))}
					<ImageAttachments
						images={draft.images}
						onRemove={index => onDraftChange({ ...draft, images: draft.images.filter((_, i) => i !== index) })}
					/>
				</div>
			)}
			{slash && (
				<SlashPopup
					id={popupId}
					items={items}
					selected={selected}
					status={
						catalog.loading
							? "Loading commands…"
							: catalog.error
								? `Commands unavailable: ${catalog.error}`
								: isSkillView
									? "No matching skills"
									: "No matching commands"
					}
					skillView={
						builtSkills
							? {
									sections: builtSkills.sections,
									filtered: (query?.length ?? 0) > SKILL_NAMESPACE.length,
									pending: skillGroups.pending,
									llmAvailable: skillGroups.llmAvailable,
									regroupError: skillGroups.regroupError,
									onRegroup: skillGroups.regroup,
								}
							: null
					}
					onHover={index => setSelection({ query: slash.query, index })}
					onPick={complete}
				/>
			)}
			<textarea
				ref={taRef}
				className="sv-input sv-composer-input"
				value={draft.text}
				onChange={e => {
					setDismissed(false);
					setCaret(e.target.selectionStart);
					onDraftChange({ ...draft, text: e.target.value });
				}}
				onSelect={e => setCaret(e.currentTarget.selectionStart)}
				onFocus={() => setFocused(true)}
				onBlur={() => setFocused(false)}
				onKeyDown={onKeyDown}
				aria-autocomplete="list"
				aria-controls={items.length > 0 ? popupId : undefined}
				aria-activedescendant={items.length > 0 ? `${popupId}-${selected}` : undefined}
				onPaste={onPaste}
				onCompositionStart={onCompositionStart}
				onCompositionEnd={onCompositionEnd}
				placeholder={placeholder}
				rows={1}
				spellCheck={false}
			/>
			{dictating && (
				<div className="sv-dictation" aria-live="polite">
					{partial ? (
						<span className="sv-dictation-partial">{partial}</span>
					) : (
						<span className="sv-dictation-idle">{dictationPhase === "starting" ? "Starting the microphone…" : "Listening…"}</span>
					)}
				</div>
			)}
			{rejected && <div className="sv-composer-rejected" role="status">{rejected}</div>}
			<div className="sv-composer-bar">
				<DictationButton sessionId={instanceId} />
				<button
					type="button"
					className="sv-iconbtn"
					title="Prompt snippets (Alt+S)"
					aria-label="Prompt snippets"
					onClick={onOpenSnippets}
					disabled={!hasBridge}
				>
					<ListPlus size={15} aria-hidden />
				</button>
				<button
					type="button"
					className="sv-iconbtn"
					title="Attach image"
					aria-label="Attach image"
					onClick={() => fileRef.current?.click()}
					disabled={!canAttach}
				>
					<ImagePlus size={15} aria-hidden />
				</button>
				<input
					ref={fileRef}
					type="file"
					accept={IMAGE_TYPES.join(",")}
					multiple
					hidden
					onChange={e => {
						if (e.target.files) void addFiles([...e.target.files]);
						e.target.value = "";
					}}
				/>
				<button
					type="button"
					className={`sv-iconbtn${condensed ? " sv-iconbtn--on" : ""}`}
					title={`${condensedLabel}${condensedKey ? ` (${formatCombo(condensedKey)})` : ""}`}
					aria-label={condensedLabel}
					aria-pressed={condensed}
					onClick={toggleTranscriptCondensed}
				>
					{condensed ? <EyeOff size={15} aria-hidden /> : <Eye size={15} aria-hidden />}
				</button>
				<button
					type="button"
					className="sv-pill sv-pill--quiet"
					onClick={onOpenModels}
					disabled={!hasBridge}
					title={hasBridge ? "Models (Alt+M) · Alt+P switches · Ctrl+P cycles roles" : "Model switching needs the desktop bridge"}
				>
					<VendorLogo vendor={vendor} size={14} />
					<span className="sv-pill-text">{model ?? "no model"}</span>
					{role && <span className="sv-pill-role">{role}</span>}
					<ChevronDown size={12} className="sv-pill-chev" aria-hidden />
				</button>
				{effort !== null && (
					<button
						type="button"
						className="sv-pill sv-pill--quiet"
						onClick={onCycleThinking}
						disabled={!hasBridge}
						title={hasBridge ? "Effort — click or Shift+Tab to cycle" : "Effort control needs the desktop bridge"}
					>
						<Brain size={13} aria-hidden />
						<span className="sv-pill-text">{effort}</span>
					</button>
				)}
				{usage !== null && <UsageMeter usage={usage} />}
				<span className={`sv-composer-hint${dictationNote?.tone === "error" ? " sv-composer-hint--error" : ""}`}>
					{dictationNote?.text ?? (imagesWaiting ? "Session is still starting" : hint)}
				</span>
				{busy && (
					<button type="button" className="sv-btn sv-btn--danger sv-stop" onClick={onAbort} title="Stop (Esc)">
						<Square size={10} aria-hidden /> Stop
					</button>
				)}
				<button
					type="button"
					className="sv-send"
					onClick={() => onSend("default")}
					disabled={!sendable}
					title={isCommand ? "Run command (Enter)" : busy ? "Steer (Enter)" : "Send (Enter)"}
					aria-label={isCommand ? "Run command" : busy ? "Steer" : "Send"}
				>
					<ArrowUp size={16} aria-hidden />
				</button>
			</div>
		</div>
	);
});
