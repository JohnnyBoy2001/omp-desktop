/**
 * Session composer. Enter sends: bridge `prompt` (steer; starts a turn when idle), Alt+Enter while
 * busy queues a follow-up, `/command` text runs through bridge `command.run`, pasted/attached
 * images go through the Collab prompt (the bridge prompt is text-only). Without a bridge
 * everything falls back to the Collab prompt (literal text; slash commands are not expanded).
 * Selected snippets wrap the next prompt once (prompt-snippets semantics) and are then cleared.
 */
import type { ImageContent } from "@omp-desktop/collab-client";
import { ImagePlus, ListPlus, SendHorizontal, Square, X } from "lucide-react";
import type { ClipboardEvent, ReactNode, Ref } from "react";
import { memo, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { autosizeTextarea, shouldSubmitOnEnter, useCompositionGuard } from "../collab-ui/shell/AskPanel";
import type { ComposerDraft } from "./drafts";

export type SendMode = "default" | "followUp";

export interface ComposerHandle {
	focus(): void;
}

export interface ComposerProps {
	draft: ComposerDraft;
	onDraftChange(draft: ComposerDraft): void;
	/** Sending allowed (session live and writable through bridge or collab). */
	canSend: boolean;
	/** Images can be sent (collab live with write access). */
	canAttach: boolean;
	busy: boolean;
	hasBridge: boolean;
	placeholder: string;
	onSend(mode: SendMode): void;
	onAbort(): void;
	onOpenSnippets(): void;
	handleRef?: Ref<ComposerHandle>;
}

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

async function readImage(file: File): Promise<ImageContent | null> {
	if (!IMAGE_TYPES.includes(file.type) || file.size > MAX_IMAGE_BYTES) return null;
	const buffer = new Uint8Array(await file.arrayBuffer());
	let binary = "";
	for (let i = 0; i < buffer.length; i += 0x8000) binary += String.fromCharCode(...buffer.subarray(i, i + 0x8000));
	return { type: "image", data: btoa(binary), mimeType: file.type };
}

/** Memoized: the pane re-renders per streamed frame, the composer only when its inputs change. */
export const Composer = memo(function Composer(props: ComposerProps): ReactNode {
	const { draft, onDraftChange, canSend, canAttach, busy, hasBridge, placeholder, onSend, onAbort, onOpenSnippets } =
		props;
	const taRef = useRef<HTMLTextAreaElement | null>(null);
	const fileRef = useRef<HTMLInputElement | null>(null);
	const { composingRef, onCompositionStart, onCompositionEnd } = useCompositionGuard();
	const [rejected, setRejected] = useState<string | null>(null);

	useImperativeHandle(props.handleRef, () => ({ focus: () => taRef.current?.focus() }), []);

	useLayoutEffect(() => {
		autosizeTextarea(taRef.current, 10);
	}, [draft.text]);

	useEffect(() => {
		if (rejected === null) return;
		const timer = window.setTimeout(() => setRejected(null), 4000);
		return () => window.clearTimeout(timer);
	}, [rejected]);

	const addFiles = async (files: Iterable<File>): Promise<void> => {
		const added: ImageContent[] = [];
		let skipped = 0;
		for (const file of files) {
			const image = await readImage(file);
			if (image) added.push(image);
			else skipped++;
		}
		if (skipped > 0) setRejected(`${skipped} file(s) skipped — PNG/JPEG/GIF/WebP up to 5 MB`);
		if (added.length > 0) onDraftChange({ ...draft, images: [...draft.images, ...added] });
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

	const isCommand = draft.text.trimStart().startsWith("/") && draft.images.length === 0;
	const hasContent = draft.text.trim().length > 0 || draft.images.length > 0;
	const sendable = canSend && hasContent && (draft.images.length === 0 || canAttach);
	const hint = isCommand
		? hasBridge
			? "Enter runs the command in the session"
			: "Commands need the OMP Desktop bridge — will be sent as plain text"
		: busy
			? "Enter steers · Alt+Enter queues a follow-up"
			: null;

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
					{draft.images.map((image, index) => (
						<span key={index} className="sv-image-thumb">
							<img src={`data:${image.mimeType};base64,${image.data}`} alt={`attachment ${index + 1}`} />
							<button
								type="button"
								aria-label="Remove image"
								onClick={() => onDraftChange({ ...draft, images: draft.images.filter((_, i) => i !== index) })}
							>
								<X size={11} aria-hidden />
							</button>
						</span>
					))}
				</div>
			)}
			<textarea
				ref={taRef}
				className="sv-input sv-composer-input"
				value={draft.text}
				onChange={e => onDraftChange({ ...draft, text: e.target.value })}
				onKeyDown={e => {
					if (!shouldSubmitOnEnter(e, composingRef.current)) return;
					e.preventDefault();
					if (sendable) onSend(e.altKey ? "followUp" : "default");
				}}
				onPaste={onPaste}
				onCompositionStart={onCompositionStart}
				onCompositionEnd={onCompositionEnd}
				placeholder={placeholder}
				rows={1}
				spellCheck={false}
			/>
			<div className="sv-composer-bar">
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
				<span className="sv-composer-hint">{rejected ?? hint}</span>
				{busy && (
					<button type="button" className="sv-btn sv-btn--danger" onClick={onAbort} title="Stop (Esc)">
						<Square size={11} aria-hidden /> Stop
					</button>
				)}
				<button
					type="button"
					className="sv-btn sv-btn--primary"
					onClick={() => onSend("default")}
					disabled={!sendable}
					title={busy ? "Steer (Enter)" : "Send (Enter)"}
				>
					<SendHorizontal size={13} aria-hidden /> {isCommand ? "Run" : busy ? "Steer" : "Send"}
				</button>
			</div>
		</div>
	);
});
