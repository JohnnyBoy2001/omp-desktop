/*
 * Ported from oh-my-pi `packages/collab-web/src/components/shell/Composer.tsx` (ask UI part)
 * (https://github.com/can1357/oh-my-pi @ 2a2c6dcbbb558c0f8145f67f28b3370984f2bf60).
 * Copyright (c) 2025 Mario Zechner, (c) 2025-2026 Can Bölük, (c) 2026 Stencil Labs, Inc.
 * MIT License — see ../LICENSE-oh-my-pi.
 * Changes: extracted as a standalone panel answering through `answerUiRequest`; keyboard
 * navigation for select options; shows the number of further pending requests; marks the
 * recommended option with a "(Recommended)" badge.
 */
import type { CollabUiRequest, CollabUiResponseValue } from "@omp-desktop/collab-client";
import { SendHorizontal, Square } from "lucide-react";
import type { KeyboardEvent, ReactNode, RefObject } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { type AskRecommendation, optionLabelParts } from "./ask-recommendation";

/** Textarea metrics: line-height 20px + 8px vertical padding × 2 (kept in sync with session.css). */
const LINE_PX = 20;
const PAD_Y = 16;
const MAX_ROWS = 8;

export function autosizeTextarea(el: HTMLTextAreaElement | null, maxRows = MAX_ROWS): void {
	if (!el) return;
	// Measuring collapses the textarea; hold its parent's height meanwhile so the layout around it never
	// shrinks, which would clamp a scroller above (the transcript loses its bottom on every keystroke).
	const parent = el.parentElement;
	const held = parent?.style.height ?? "";
	if (parent) parent.style.height = `${parent.getBoundingClientRect().height}px`;
	el.style.height = "0px";
	const max = maxRows * LINE_PX + PAD_Y;
	el.style.height = `${Math.max(LINE_PX + PAD_Y, Math.min(el.scrollHeight, max))}px`;
	el.style.overflowY = el.scrollHeight > max ? "auto" : "hidden";
	if (parent) parent.style.height = held;
}

/**
 * Decides whether an Enter keydown should commit. Returns `false` while an IME composition is
 * active so the keystroke confirms the composition instead of submitting. `nativeEvent.isComposing`
 * covers most engines; `composing` bridges WebKit, which fires the confirming Enter keydown
 * *after* `compositionend`.
 */
export function shouldSubmitOnEnter(e: KeyboardEvent<HTMLTextAreaElement>, composing: boolean): boolean {
	if (e.key !== "Enter" || e.shiftKey) return false;
	return !(e.nativeEvent.isComposing || composing);
}

/**
 * Tracks IME composition state via a ref the keydown handler reads synchronously. The
 * `compositionend` reset is deferred a tick because WebKit dispatches the confirming Enter
 * keydown after `compositionend`, when `nativeEvent.isComposing` is already `false`.
 */
export function useCompositionGuard(): {
	composingRef: RefObject<boolean>;
	onCompositionStart(): void;
	onCompositionEnd(): void;
} {
	const composingRef = useRef(false);
	const onCompositionStart = useCallback((): void => {
		composingRef.current = true;
	}, []);
	const onCompositionEnd = useCallback((): void => {
		setTimeout(() => {
			composingRef.current = false;
		}, 0);
	}, []);
	return { composingRef, onCompositionStart, onCompositionEnd };
}

/**
 * Editor ask input. Rendered with `key={reqId}` so a new request remounts it with a fresh draft
 * seeded from `prefill`, while re-sends of the same request never clobber a half-typed draft.
 * Submits verbatim — whitespace-only responses are intentional.
 */
function AskEditor({ prefill, onSubmit }: { prefill: string | undefined; onSubmit(value: string): void }): ReactNode {
	const [draft, setDraft] = useState(prefill ?? "");
	const taRef = useRef<HTMLTextAreaElement | null>(null);
	const { composingRef, onCompositionStart, onCompositionEnd } = useCompositionGuard();

	useLayoutEffect(() => {
		autosizeTextarea(taRef.current);
	}, [draft]);
	useEffect(() => {
		taRef.current?.focus();
	}, []);

	return (
		<div className="sv-ask-editor">
			<textarea
				ref={taRef}
				className="sv-input"
				value={draft}
				onChange={e => setDraft(e.target.value)}
				onKeyDown={e => {
					if (shouldSubmitOnEnter(e, composingRef.current)) {
						e.preventDefault();
						onSubmit(draft);
					}
				}}
				onCompositionStart={onCompositionStart}
				onCompositionEnd={onCompositionEnd}
				placeholder="Type your response…"
				rows={1}
				spellCheck={false}
			/>
			<button type="button" className="sv-btn sv-btn--primary" onClick={() => onSubmit(draft)} title="Submit (Enter)">
				<SendHorizontal size={13} aria-hidden /> Submit
			</button>
		</div>
	);
}

export interface AskPanelProps {
	request: CollabUiRequest;
	/** Requests queued behind this one. */
	queued: number;
	busy: boolean;
	/** Where the recommended select row comes from (pending `ask` call or the label suffix). */
	recommendation: AskRecommendation;
	onAnswer(reqId: number, value?: CollabUiResponseValue): void;
	onAbort(): void;
}

/**
 * Host `ask` request (select/editor). Select answers with the exact option label omp sent (a
 * " (Recommended)" suffix included); Cancel sends no value.
 */
export function AskPanel({ request, queued, busy, recommendation, onAnswer, onAbort }: AskPanelProps): ReactNode {
	const [focusIndex, setFocusIndex] = useState(request.kind === "select" ? (request.initialIndex ?? 0) : 0);
	const listRef = useRef<HTMLDivElement | null>(null);

	useEffect(() => {
		if (request.kind !== "select") return;
		const button = listRef.current?.querySelectorAll<HTMLButtonElement>(".sv-ask-option")[focusIndex];
		button?.focus();
	}, [request, focusIndex]);

	const onListKey = (e: KeyboardEvent<HTMLDivElement>): void => {
		if (request.kind !== "select") return;
		const count = request.options.length;
		if (e.key === "ArrowDown" || e.key === "ArrowUp") {
			e.preventDefault();
			setFocusIndex(i => (i + (e.key === "ArrowDown" ? 1 : count - 1)) % count);
		}
	};

	return (
		<div className="sv-ask" role="dialog" aria-label={request.title}>
			<div className="sv-ask-head">
				<span className="sv-ask-title">{request.title}</span>
				{queued > 0 && <span className="sv-chip">+{queued} more</span>}
			</div>
			{request.kind === "select" && request.helpText && <div className="sv-ask-help">{request.helpText}</div>}
			{request.kind === "select" ? (
				<div className="sv-ask-options" ref={listRef} onKeyDown={onListKey}>
					{request.options.map((option, index) => {
						const label = typeof option === "string" ? option : option.label;
						const display = optionLabelParts(label, index, recommendation);
						const checked = request.checkedIndices?.includes(index) ?? false;
						return (
							<button
								key={`${request.reqId}-${index}-${label}`}
								type="button"
								className={`sv-ask-option${checked ? " sv-ask-option--checked" : ""}`}
								onClick={() => onAnswer(request.reqId, label)}
								onFocus={() => setFocusIndex(index)}
							>
								<span className="sv-ask-marker" aria-hidden>
									{request.selectionMarker === "checkbox" ? (checked ? "☑" : "☐") : checked ? "◉" : "○"}
								</span>
								<span className="sv-ask-copy">
									<span className="sv-ask-label">
										{display.text}
										{display.recommended && <span className="sv-ask-recommended"> (Recommended)</span>}
									</span>
									{typeof option !== "string" && option.description && (
										<span className="sv-ask-desc">{option.description}</span>
									)}
								</span>
							</button>
						);
					})}
				</div>
			) : (
				<AskEditor key={request.reqId} prefill={request.prefill} onSubmit={value => onAnswer(request.reqId, value)} />
			)}
			<div className="sv-ask-actions">
				<button type="button" className="sv-btn" onClick={() => onAnswer(request.reqId)}>
					Cancel
				</button>
				{busy && (
					<button type="button" className="sv-btn sv-btn--danger" onClick={onAbort} title="Stop the current turn (Esc)">
						<Square size={11} aria-hidden /> Stop
					</button>
				)}
			</div>
		</div>
	);
}
