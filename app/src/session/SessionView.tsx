/**
 * Middle pane. Live sessions render in keep-alive panes (React <Activity>): the last
 * {@link KEEP_ALIVE} viewed sessions keep their DOM so switching back is instant, while hidden
 * panes run no effects and receive no updates. Previous sessions render read-only.
 */
import type { ReactNode } from "react";
import { Activity, useEffect, useRef, useState } from "react";
import type { SessionRef } from "../host";
import { useHostStatus, useLiveSessions, useSessions } from "../state";
import { LiveSessionPane } from "./LiveSessionPane";
import { sessionRuntimes } from "./runtime";
import { TranscriptView } from "./TranscriptView";
import { SessionFindBar, useSessionFind } from "./SessionFind";
import "../collab-ui/theme.css";
import "./session.css";

/** Live panes kept mounted (hidden) for instant switching; joins stay warm up to MAX_JOINED. */
const KEEP_ALIVE = 4;

export interface SessionViewProps {
	sessionRef: SessionRef | null;
	/** Resume a previous session (shell launches omp `--resume` and selects the new live row). */
	onResume?: (ref: Extract<SessionRef, { kind: "previous" }>) => void;
}

interface Panes {
	/** Mounted panes in first-shown order (never reordered, so kept DOM is never moved). */
	mounted: readonly string[];
	/** Same ids, least recently shown first (eviction order). */
	lru: readonly string[];
}

const NO_PANES: Panes = { mounted: [], lru: [] };

function showPane(panes: Panes, id: string): Panes {
	if (panes.lru[panes.lru.length - 1] === id) return panes;
	const lru = [...panes.lru.filter(other => other !== id), id];
	let mounted = panes.mounted.includes(id) ? panes.mounted : [...panes.mounted, id];
	while (lru.length > KEEP_ALIVE) {
		const evicted = lru.shift();
		mounted = mounted.filter(other => other !== evicted);
	}
	return { mounted, lru };
}

export function SessionView({ sessionRef, onResume }: SessionViewProps): ReactNode {
	const live = useLiveSessions();
	const hostStatus = useHostStatus();
	/** False until the first `sessions.list` after startup (an empty list before that is not "all exited"). */
	const listed = useSessions(s => s.loaded);
	const shownId = sessionRef?.kind === "live" ? sessionRef.instanceId : null;
	const [panes, setPanes] = useState<Panes>(NO_PANES);
	const rootRef = useRef<HTMLDivElement | null>(null);
	const selected = useSessions(s => s.selected);
	const selectedRow = selected?.kind === "live" ? live.find(row => row.instanceId === selected.instanceId) : undefined;
	const selectedKey = selected?.kind === "live"
		? hostStatus.state === "connected" && listed && !selectedRow ? null : `live:${selected.instanceId}:${selectedRow?.sessionId ?? ""}`
		: selected?.kind === "previous" ? `previous:${selected.path}` : null;
	const find = useSessionFind(rootRef, selectedKey);

	// Mount the shown pane in the same render that selects it (derived state; no empty frame).
	if (shownId !== null) {
		const next = showPane(panes, shownId);
		if (next !== panes) setPanes(next);
	}

	// Registry → runtimes (generation/session changes trigger rejoins). Skipped while the host
	// link is down or before the first list: an empty list then means "unknown", not "every
	// process exited" (which would drop warm joins and flash the restored session as ended).
	useEffect(() => {
		if (hostStatus.state !== "connected" || !listed) return;
		sessionRuntimes.applyLive(live, shownId);
		const present = new Set(live.map(row => row.instanceId));
		setPanes(prev => {
			const keep = (id: string): boolean => id === shownId || present.has(id);
			if (prev.mounted.every(keep)) return prev;
			return { mounted: prev.mounted.filter(keep), lru: prev.lru.filter(keep) };
		});
	}, [live, hostStatus.state, listed, shownId]);

	return (
		<div className="sv-root" ref={rootRef}>
			{panes.mounted.map(id => (
				<Activity key={id} mode={id === shownId ? "visible" : "hidden"}>
					<LiveSessionPane instanceId={id} findOpen={find.open && selected?.kind === "live" && selected.instanceId === id} findBar={<SessionFindBar find={find} />} />
				</Activity>
			))}
			{sessionRef?.kind === "previous" && (
				<TranscriptView
					key={sessionRef.path}
					path={sessionRef.path}
					profile={sessionRef.profile}
					onResume={onResume ? () => onResume(sessionRef) : undefined}
					findOpen={find.open && selectedKey === `previous:${sessionRef.path}`}
					findBar={<SessionFindBar find={find} />}
				/>
			)}
			{sessionRef === null && <div className="sv-empty">Select a session to start</div>}
		</div>
	);
}
