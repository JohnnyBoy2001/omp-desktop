/**
 * Dialogs open in the session's omp terminal that the middle pane cannot answer through Collab (bridge state
 * `input`): the plan review, which omp never mirrors to Collab guests and the bridge answers instead, and a notice for
 * an ask or approval omp kept to its terminal (its Collab room was recreated, e.g. after a relay reconnect).
 */
import { MessageSquareWarning, SquareTerminal } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { autosizeTextarea, shouldSubmitOnEnter, useCompositionGuard } from "../collab-ui/shell/AskPanel";
import { Markdown } from "../collab-ui/transcript/Markdown";
import type { PlanReviewChoice, TerminalInput } from "../host";

export type PlanReviewInput = Extract<TerminalInput, { kind: "planReview" }>;
export type PlanReviewAnswer = { choice: PlanReviewChoice; feedback?: string; role?: string };

/**
 * Collab delivers an ask/approval `ui-request` a moment after the bridge reports the dialog (seen live: 1.4–3.4 s),
 * and a rejoin replays it; only a dialog still unmirrored after this long gets the terminal notice.
 */
export const TERMINAL_NOTICE_GRACE_MS = 6_000;

/** True once `key` has stayed the same non-null value for `ms`; any change, or null, restarts the wait. */
export function useSettled(key: string | null, ms: number): boolean {
	const [settled, setSettled] = useState<string | null>(null);
	useEffect(() => {
		setSettled(null);
		if (key === null) return;
		const timer = window.setTimeout(() => setSettled(key), ms);
		return () => window.clearTimeout(timer);
	}, [key, ms]);
	return key !== null && settled === key;
}

/** Points at the omp terminal holding asks/approvals the middle pane cannot show. */
export function TerminalInputNotice({
	waiting,
	onShowTerminal,
}: {
	waiting: readonly TerminalInput[];
	onShowTerminal: (() => void) | null;
}): ReactNode {
	const first = waiting[0];
	if (first === undefined) return null;
	const what = first.kind === "approval" ? `Approval for ${first.title}` : `Question: ${first.title}`;
	const more = waiting.length > 1 ? ` (+${waiting.length - 1} more)` : "";
	return (
		<div className="sv-terminal-input" role="status">
			<MessageSquareWarning size={14} aria-hidden className="sv-terminal-input-icon" />
			<span className="sv-terminal-input-text">
				<b>omp is waiting for you in its terminal.</b> {what}
				{more} — it isn't available here; answer it in the terminal.
			</span>
			{onShowTerminal && (
				<button type="button" className="sv-btn" onClick={onShowTerminal}>
					<SquareTerminal size={12} aria-hidden /> Show terminal
				</button>
			)}
		</div>
	);
}

/** The plan review omp shows in its terminal; a pick is sent through the bridge (`planReview.resolve`). */
export function PlanReviewPanel({
	review,
	onAnswer,
}: {
	review: PlanReviewInput;
	onAnswer(answer: PlanReviewAnswer): Promise<void>;
}): ReactNode {
	const [refining, setRefining] = useState(false);
	const [feedback, setFeedback] = useState("");
	// omp starts its tier slider on `default` when that role resolves.
	const [role, setRole] = useState<string | null>(() => (review.tiers.some(tier => tier.role === "default") ? "default" : null));
	const [pending, setPending] = useState(false);
	const taRef = useRef<HTMLTextAreaElement | null>(null);
	const { composingRef, onCompositionStart, onCompositionEnd } = useCompositionGuard();

	useLayoutEffect(() => {
		autosizeTextarea(taRef.current);
	}, [feedback, refining]);
	useEffect(() => {
		if (refining) taRef.current?.focus();
	}, [refining]);

	const send = (answer: PlanReviewAnswer): void => {
		if (pending) return;
		setPending(true);
		void onAnswer(answer).finally(() => setPending(false));
	};
	// Approvals carry the execution tier; omp refuses a role on any other choice.
	const approval = (choice: PlanReviewChoice): PlanReviewAnswer =>
		role !== null && (choice === "execute" || choice === "compact" || choice === "keep") ? { choice, role } : { choice };
	const refine = (): void => {
		if (feedback.trim()) send({ choice: "refine", feedback });
	};

	return (
		<div className="sv-ask sv-plan-review" role="dialog" aria-label={`Plan review: ${review.title}`}>
			<div className="sv-ask-head">
				<span className="sv-ask-title">Plan review — {review.title}</span>
			</div>
			<details className="sv-plan-review-plan">
				<summary>{review.planFilePath}</summary>
				<div className="sv-plan-review-body">
					<Markdown text={review.planContent} cache={false} />
				</div>
			</details>
			{refining ? (
				<div className="sv-ask-editor">
					<textarea
						ref={taRef}
						className="sv-input"
						value={feedback}
						onChange={e => setFeedback(e.target.value)}
						onKeyDown={e => {
							if (shouldSubmitOnEnter(e, composingRef.current)) {
								e.preventDefault();
								refine();
							}
							if (e.key === "Escape") setRefining(false);
						}}
						onCompositionStart={onCompositionStart}
						onCompositionEnd={onCompositionEnd}
						placeholder="What should change in the plan?"
						rows={1}
						spellCheck={false}
					/>
					<button type="button" className="sv-btn sv-btn--primary" disabled={pending || !feedback.trim()} onClick={refine}>
						Refine
					</button>
				</div>
			) : (
				<div className="sv-ask-options">
					{review.options.map(option => (
						<button
							key={option.id}
							type="button"
							className="sv-ask-option"
							disabled={option.disabled || pending}
							onClick={() => (option.id === "refine" ? setRefining(true) : send(approval(option.id)))}
						>
							<span className="sv-ask-marker" aria-hidden>
								○
							</span>
							<span className="sv-ask-copy">
								<span className="sv-ask-label">{option.label}</span>
							</span>
						</button>
					))}
				</div>
			)}
			<div className="sv-ask-actions">
				{review.tiers.length > 1 && !refining && (
					<label className="sv-plan-review-tier">
						Continue with
						<select value={role ?? ""} onChange={e => setRole(e.target.value || null)}>
							{!review.tiers.some(tier => tier.role === "default") && <option value="">as in the terminal</option>}
							{review.tiers.map(tier => (
								<option key={tier.role} value={tier.role}>
									{tier.role} · {tier.model}
								</option>
							))}
						</select>
					</label>
				)}
				{refining && (
					<button type="button" className="sv-btn" onClick={() => setRefining(false)}>
						Back
					</button>
				)}
			</div>
		</div>
	);
}
