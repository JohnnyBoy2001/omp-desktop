/**
 * Usage-limit handoff progress of a live session (`LiveSession.handoff`, docs/gui.md#usage-limit-handoff): a banner
 * under the session header while a handoff runs, waits or after it ended, and the short label the session list badge
 * shows.
 */
import { FileText, X } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { selectableButtonProps } from "../collab-ui/lib/selection";
import type { HandoffPhase, HandoffStatus } from "../host";
import { openFileInFiles } from "../panes/files/actions";
import { relativeTo } from "../panes/paths";
import { panelKey } from "../panes/store";
import { setRightCollapsed } from "../state";
import { formatReset } from "./UsageMeter";

const PHASE_TEXT: Record<HandoffPhase, string> = {
	armed: "Usage-limit handoff armed",
	reserve: "All accounts over the soft limit — using reserve",
	triggered: "Usage limit reached — starting handoff",
	freezing: "Freezing work",
	writing: "Writing handoff docs",
	killing: "Stopping subagents and background jobs",
	switching: "Switching account",
	waiting: "Every account is over the hard limit — waiting for the 5-hour reset",
	switched: "Handoff done — continuing in a new session",
	cancelled: "Scheduled resume cancelled — you are driving",
	exhausted: "Usage limit reached on every account — work stopped",
	failed: "Usage-limit handoff failed",
};

type Tone = "running" | "warn" | "info" | "ok" | "error";

const TONE: Record<HandoffPhase, Tone> = {
	armed: "info",
	reserve: "warn",
	triggered: "running",
	freezing: "running",
	writing: "running",
	killing: "running",
	switching: "running",
	waiting: "warn",
	switched: "ok",
	cancelled: "info",
	exhausted: "error",
	failed: "error",
};

/** Phases whose banner the user can dismiss (a newer status with another `ts` shows again). */
const DISMISSABLE: Partial<Record<HandoffPhase, true>> = { reserve: true, switched: true, cancelled: true };

/** Countdown repaint cadence of the `waiting` banner (it counts minutes). */
const WAIT_TICK_MS = 15_000;

/** Session-list badge text, null when nothing worth flagging (none, `armed` or `cancelled`). */
export function handoffBadge(status: HandoffStatus | null | undefined): { label: string; tone: "warn" | "danger" | "success" } | null {
	if (!status || status.phase === "armed" || status.phase === "cancelled") return null;
	if (status.phase === "exhausted") return { label: "limit", tone: "danger" };
	if (status.phase === "failed") return { label: "handoff failed", tone: "danger" };
	if (status.phase === "switched") return { label: "handed off", tone: "success" };
	if (status.phase === "reserve") return { label: "reserve", tone: "warn" };
	if (status.phase === "waiting") return { label: "waiting", tone: "warn" };
	return { label: "handoff…", tone: "warn" };
}

const pct = (fraction: number | undefined): string | null => (fraction === undefined ? null : `${Math.round(fraction * 100)}%`);

/** Local clock time of `at`, with the weekday when it is not today. */
function clockTime(at: number): string {
	const date = new Date(at);
	const today = new Date().toDateString() === date.toDateString();
	return date.toLocaleString([], today ? { hour: "2-digit", minute: "2-digit" } : { weekday: "short", hour: "2-digit", minute: "2-digit" });
}

/** Current epoch ms, refreshed every `tickMs` while `tickMs` is not null. */
function useNow(tickMs: number | null): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (tickMs === null) return;
		setNow(Date.now());
		const timer = window.setInterval(() => setNow(Date.now()), tickMs);
		return () => window.clearInterval(timer);
	}, [tickMs]);
	return now;
}

/** Opens a handoff doc in the session's Files tab (relative to its worktree root when inside it). */
function openDoc(instanceId: string, root: string, doc: string): void {
	const rel = relativeTo(root, doc);
	const key = panelKey({ kind: "live", instanceId });
	if (rel !== null) openFileInFiles(key, root, rel);
	else {
		const cut = Math.max(doc.lastIndexOf("\\"), doc.lastIndexOf("/"));
		openFileInFiles(key, doc.slice(0, cut), doc.slice(cut + 1));
	}
	setRightCollapsed(false);
}

/** Phase headline; `reserve` names the soft limit and the account kept in use. */
function headline(status: HandoffStatus): string {
	if (status.phase !== "reserve") return PHASE_TEXT[status.phase];
	const soft = pct(status.soft);
	return `All accounts over ${soft ?? "the soft limit"} — using reserve${status.fromAccount ? ` on ${status.fromAccount}` : ""}`;
}

/** `window · used% ≥ limit%`, the limit being the hard one once `usedFraction` reached it, else the soft one. */
function triggerText(status: HandoffStatus): string {
	const used = status.usedFraction;
	const limit =
		used === undefined ? undefined : status.hard !== undefined && used >= status.hard ? status.hard : status.soft !== undefined && used >= status.soft ? status.soft : undefined;
	const usedText = pct(used);
	const limitText = pct(limit);
	return [status.window, usedText && limitText ? `${usedText} ≥ ${limitText}` : usedText].filter(Boolean).join(" · ");
}

export function HandoffBanner({ instanceId, status }: { instanceId: string; status: HandoffStatus | null | undefined }): ReactNode {
	const [dismissedTs, setDismissedTs] = useState<number | null>(null);
	const waitingUntil = status?.phase === "waiting" ? status.resumeAt : undefined;
	const now = useNow(waitingUntil === undefined ? null : WAIT_TICK_MS);
	if (!status || status.phase === "armed" || status.ts === dismissedTs) return null;
	const tone = TONE[status.phase];
	const trigger = status.phase === "reserve" || status.phase === "cancelled" ? "" : triggerText(status);
	const usage = [status.shortUsed === undefined ? null : `5h ${pct(status.shortUsed)}`, status.longUsed === undefined ? null : `7d ${pct(status.longUsed)}`]
		.filter(Boolean)
		.join(" · ");
	const showUsage = usage && (status.phase === "reserve" || status.phase === "waiting");
	const accounts =
		status.phase !== "reserve" && status.phase !== "cancelled" && status.phase !== "waiting" && (status.fromAccount || status.toAccount)
			? `${status.fromAccount ?? "current account"} → ${status.toAccount ?? "…"}`
			: null;
	let wait: string | null = null;
	if (status.phase === "waiting") {
		const on = status.toAccount ? ` on ${status.toAccount}` : "";
		const when =
			waitingUntil === undefined
				? " after the reset"
				: waitingUntil > now
					? ` in ${formatReset(waitingUntil - now, "m")} (${clockTime(waitingUntil)})`
					: ` now (${clockTime(waitingUntil)})`;
		wait = `Resumes${on}${when} · sending a message cancels the wait`;
	}
	const docs = status.worktrees ?? [];
	return (
		<div className={`sv-banner sv-handoff sv-handoff--${tone}`} role="status" aria-live="polite">
			<div className="sv-handoff-line">
				{tone === "running" && <span className="sv-spinner" aria-hidden />}
				<b>{headline(status)}</b>
				{trigger && <span className="faint">({trigger})</span>}
				{showUsage && <span className="faint">{usage}</span>}
				{accounts && <span className="sv-handoff-accounts">{accounts}</span>}
				{DISMISSABLE[status.phase] && (
					<button type="button" className="sv-handoff-dismiss" aria-label="Dismiss" title="Dismiss" onClick={() => setDismissedTs(status.ts)}>
						<X size={12} aria-hidden />
					</button>
				)}
			</div>
			{wait && <div className="sv-handoff-wait">{wait}</div>}
			{status.error && <div className="sv-handoff-error">{status.error}</div>}
			{docs.length > 0 && (
				<ul className="sv-handoff-docs" aria-label="Handoff docs">
					{docs.map(({ root, doc }) => (
						<li key={doc}>
							{/* Not a <button>: the worktree root stays selectable. */}
							<span className="sv-handoff-doc" title={doc} {...selectableButtonProps(() => openDoc(instanceId, root, doc))}>
								<FileText size={12} aria-hidden /> {root}
							</span>
						</li>
					))}
					{status.indexPath && (
						<li>
							<span className="faint" title={status.indexPath}>
								index: {status.indexPath}
							</span>
						</li>
					)}
				</ul>
			)}
		</div>
	);
}
