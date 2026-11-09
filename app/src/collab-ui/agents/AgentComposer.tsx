import type { GuestClient, ImageContent } from "@omp-desktop/collab-client";
import { ImagePlus, SendHorizontal } from "lucide-react";
import type { ClipboardEvent, ReactNode, RefObject } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { onFileDrop, readDroppedImage } from "../../host/platform";
import { IMAGE_TYPES, insertDroppedPaths, partitionDroppedPaths, readDropImages, readImageFiles } from "../../session/fileDrop";
import { describeError } from "../../session/format";
import { ImageAttachments } from "../../session/ImageAttachments";
import { isSubagentDeliveryUnknown } from "../../session/subagentPrompt";
import { useUi } from "../../state";
import { autosizeTextarea, shouldSubmitOnEnter, useCompositionGuard } from "../shell/AskPanel";
import { type AgentComposerAction, createAgentComposerState, reduceAgentComposer } from "./agentComposerState";

export interface AgentAttachmentProps {
	canAttach: boolean;
	onSendImages(agentId: string, text: string, images: readonly ImageContent[]): Promise<void>;
}

/** Keyed by agent ID by AgentView: neither drafts nor asynchronous reads cross conversation owners. */
export function AgentComposer(props: AgentAttachmentProps & {
	agentId: string;
	client: GuestClient;
	readOnly: boolean;
	viewRef: RefObject<HTMLElement | null>;
}): ReactNode {
	const [state, setState] = useState(createAgentComposerState);
	const current = useRef(state);
	const latest = useRef(props);
	latest.current = props;
	const taRef = useRef<HTMLTextAreaElement | null>(null);
	const fileRef = useRef<HTMLInputElement | null>(null);
	const epoch = useRef(0);
	const pendingCaret = useRef<number | null>(null);
	const { composingRef, onCompositionStart, onCompositionEnd } = useCompositionGuard();
	// Synchronous state also guards two submit events in the same React batch and merges overlapping image reads.
	const update = useCallback((action: AgentComposerAction) => {
		const next = reduceAgentComposer(current.current, action);
		current.current = next;
		setState(next);
		return next;
	}, []);

	useLayoutEffect(() => {
		autosizeTextarea(taRef.current);
		if (pendingCaret.current !== null && taRef.current) {
			taRef.current.setSelectionRange(pendingCaret.current, pendingCaret.current);
			pendingCaret.current = null;
		}
	}, [state.draft.text, props.readOnly]);

	useEffect(() => {
		let disposed = false;
		const owner = ++epoch.current;
		// Activity can hide this component without discarding its state. A previous admission may still finish,
		// but its completion no longer owns this visible editor; never silently resend or clear that draft.
		const previous = current.current.submission;
		if (previous) update({ type: "settled", submission: previous,
			error: "Delivery status is unknown after leaving this conversation. Check the transcript before retrying." });
		const isActive = (): boolean => !disposed && epoch.current === owner && !latest.current.readOnly &&
			(taRef.current?.getClientRects().length ?? 0) > 0;
		const stopListening = onFileDrop(drop => {
			const ta = taRef.current;
			if (!ta || !isActive()) return;
			const ui = useUi.getState();
			if (ui.modal !== null || ui.visibilityReview !== null) return;
			const target = document.elementFromPoint(drop.position.x / window.devicePixelRatio, drop.position.y / window.devicePixelRatio);
			// AgentView owns an overlay itself. Hit testing (not the global overlay count) excludes other panes,
			// the hub roster/header and covering viewers/dialogs without rejecting this conversation's own layer.
			if (!target || target.closest(".ag-view") !== props.viewRef.current ||
				!target.closest(".ag-view-body, .ag-chat") || target.closest('[role="dialog"]')) return;
			update({ type: "error", error: null });
			const { files, images } = partitionDroppedPaths(drop.paths);
			if (files.length > 0) {
				const draft = current.current.draft;
				const start = pendingCaret.current ?? ta.selectionStart;
				const end = pendingCaret.current ?? ta.selectionEnd;
				const next = insertDroppedPaths(draft.text, start, end, files);
				if (next.text === draft.text) ta.setSelectionRange(next.caret, next.caret);
				else {
					pendingCaret.current = next.caret;
					update({ type: "text", text: next.text });
				}
			}
			ta.focus();
			if (images.length === 0) return;
			if (!latest.current.canAttach) {
				update({ type: "error", error: "Images need a live, writable OMP Desktop bridge connection." });
				return;
			}
			void readDropImages(images, index => readDroppedImage(drop.dropId, index), isActive).then(result => {
				if (!result || !isActive()) return;
				if (!latest.current.canAttach) {
					update({ type: "error", error: "Images need a live, writable OMP Desktop bridge connection." });
					return;
				}
				update({ type: "images", images: result.images });
				if (result.rejected.length > 0) update({ type: "error", error: result.rejected.join("\n") });
			});
		});
		return () => {
			disposed = true;
			if (epoch.current === owner) epoch.current++;
			stopListening();
		};
	}, [props.client, props.viewRef, update]);

	const addFiles = async (files: Iterable<File>): Promise<void> => {
		const owner = epoch.current;
		const isActive = (): boolean => epoch.current === owner && !latest.current.readOnly &&
			(taRef.current?.getClientRects().length ?? 0) > 0;
		if (!isActive()) return;
		if (!latest.current.canAttach) {
			update({ type: "error", error: "Images need a live, writable OMP Desktop bridge connection." });
			return;
		}
		update({ type: "error", error: null });
		const result = await readImageFiles(files, isActive);
		if (!result || !isActive()) return;
		if (!latest.current.canAttach) {
			update({ type: "error", error: "Images need a live, writable OMP Desktop bridge connection." });
			return;
		}
		update({ type: "images", images: result.images });
		if (result.rejected.length > 0) update({ type: "error", error: result.rejected.join("\n") });
	};

	const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
		const files = [...event.clipboardData.files].filter(file => file.type.startsWith("image/"));
		if (files.length === 0) return;
		event.preventDefault();
		void addFiles(files);
	};

	const send = async (): Promise<void> => {
		if (current.current.submission !== null) return;
		const owner = epoch.current;
		const submission = update({ type: "submit", canWrite: !latest.current.readOnly, canAttach: latest.current.canAttach }).submission;
		if (!submission) return;
		try {
			if (submission.images.length > 0) {
				await latest.current.onSendImages(props.agentId, submission.text, submission.images);
			} else props.client.agentCmd("chat", props.agentId, submission.text.trim());
			if (epoch.current === owner) update({ type: "settled", submission });
		} catch (error) {
			if (epoch.current === owner) update({ type: "settled", submission,
				error: submission.images.length > 0 && isSubagentDeliveryUnknown(error)
					? "Delivery status is unknown. Check the transcript before retrying."
					: describeError(error) || "The message could not be sent." });
		}
	};

	// Keep the owner/state while permission is temporarily absent, but preserve the existing read-only presentation.
	if (props.readOnly) return null;
	const { draft, submission, error } = state;
	const sendable = submission === null && (draft.text.trim().length > 0 || draft.images.length > 0) &&
		(draft.images.length === 0 || props.canAttach);
	return (
		<form className="ag-chat" aria-label={`Message ${props.agentId}`} onSubmit={event => {
			event.preventDefault();
			void send();
		}}>
			{draft.images.length > 0 && <div className="ag-chat-attachments">
				<ImageAttachments images={draft.images} onRemove={index => update({ type: "remove", index })} />
			</div>}
			{error && <div className="ag-chat-error" role="alert">{error}</div>}
			{submission !== null && <div className="ag-chat-status" role="status">Sending images…</div>}
			<div className="ag-chat-row">
				<button type="button" className="ag-iconbtn" title="Attach image" aria-label="Attach image"
					disabled={!props.canAttach} onClick={() => fileRef.current?.click()}>
					<ImagePlus size={15} aria-hidden />
				</button>
				<input ref={fileRef} type="file" accept={IMAGE_TYPES.join(",")} multiple hidden onChange={event => {
					const files = [...(event.currentTarget.files ?? [])];
					event.currentTarget.value = "";
					void addFiles(files);
				}} />
				<textarea ref={taRef} className="ag-chat-input" rows={1} value={draft.text}
					aria-label={`Message ${props.agentId}`} placeholder={`Message ${props.agentId}…`}
					onChange={event => update({ type: "text", text: event.target.value })} onPaste={onPaste}
					onCompositionStart={onCompositionStart} onCompositionEnd={onCompositionEnd}
					onKeyDown={event => {
						if (!shouldSubmitOnEnter(event, composingRef.current)) return;
						event.preventDefault();
						void send();
					}} />
				<button type="submit" className="ag-iconbtn" aria-label="send" disabled={!sendable}>
					<SendHorizontal size={15} aria-hidden />
				</button>
			</div>
		</form>
	);
}
