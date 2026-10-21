/**
 * Usage-limit handoff progress of a live session (`LiveSession.handoff`, docs/gui.md#usage-limit-handoff): a banner
 * under the session header while a handoff runs or after it ended, and the short label the session list badge shows.
 */
import { FileText, X } from "lucide-react";
import { type ReactNode, useState } from "react";
import type { HandoffPhase, HandoffStatus } from "../host";
import { openFileInFiles } from "../panes/files/actions";
import { relativeTo } from "../panes/paths";
import { panelKey } from "../panes/store";
import { setRightCollapsed } from "../state";

const PHASE_TEXT: Record<HandoffPhase, string> = {
	armed: "Usage-limit handoff armed",
	triggered: "Usage limit reached — starting handoff",
	freezing: "Freezing work",
	writing: "Writing handoff docs",
	killing: "Stopping subagents and background jobs",
	switching: "Switching account",
	switched: "Handoff done — continuing in a new session",
	exhausted: "Usage limit reached on every account — work stopped",
	failed: "Usage-limit handoff failed",
};

/** Session-list badge text, null when nothing worth flagging (none, or only armed). */
export function handoffBadge(status: HandoffStatus | null | undefined): { label: string; tone: "warn" | "danger" | "success" } | null {
	if (!status || status.phase === "armed") return null;
	if (status.phase === "exhausted") return { label: "limit", tone: "danger" };
	if (status.phase === "failed") return { label: "handoff failed", tone: "danger" };
	if (status.phase === "switched") return { label: "handed off", tone: "success" };
	return { label: "handoff…", tone: "warn" };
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

export function HandoffBanner({ instanceId, status }: { instanceId: string; status: HandoffStatus | null | undefined }): ReactNode {
	// A finished switch can be dismissed; a newer status (different `ts`) shows again.
	const [dismissedTs, setDismissedTs] = useState<number | null>(null);
	if (!status || status.phase === "armed" || status.ts === dismissedTs) return null;
	const tone = status.phase === "exhausted" || status.phase === "failed" ? "error" : status.phase === "switched" ? "ok" : "running";
	const running = tone === "running";
	const used = status.usedFraction === undefined ? null : `${Math.round(status.usedFraction * 100)}%`;
	const limit = status.threshold === undefined ? null : `${Math.round(status.threshold * 100)}%`;
	const trigger = [status.window, used && limit ? `${used} ≥ ${limit}` : used].filter(Boolean).join(" · ");
	const target = status.toAccount || status.toModel ? [status.toAccount, status.toModel].filter(Boolean).join(" · ") : null;
	const docs = status.worktrees ?? [];
	return (
		<div className={`sv-banner sv-handoff sv-handoff--${tone}`} role="status" aria-live="polite">
			<div className="sv-handoff-line">
				{running && <span className="sv-spinner" aria-hidden />}
				<b>{PHASE_TEXT[status.phase]}</b>
				{trigger && <span className="faint">({trigger})</span>}
				{(status.fromAccount || target) && (
					<span className="sv-handoff-accounts">
						{status.fromAccount ?? "current account"} → {target ?? "…"}
					</span>
				)}
				{tone === "ok" && (
					<button type="button" className="sv-handoff-dismiss" aria-label="Dismiss" title="Dismiss" onClick={() => setDismissedTs(status.ts)}>
						<X size={12} aria-hidden />
					</button>
				)}
			</div>
			{status.error && <div className="sv-handoff-error">{status.error}</div>}
			{docs.length > 0 && (
				<ul className="sv-handoff-docs" aria-label="Handoff docs">
					{docs.map(({ root, doc }) => (
						<li key={doc}>
							<button type="button" className="sv-handoff-doc" title={doc} onClick={() => openDoc(instanceId, root, doc)}>
								<FileText size={12} aria-hidden /> {root}
							</button>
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
