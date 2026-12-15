/**
 * Read-only transcript of a previous (non-live) session, loaded from its JSONL through the host
 * (`history.transcript`, active branch) tail-first in pages and rendered with the same
 * transcript/tool renderers; scrolling to the top fetches earlier pages.
 */
import type { SessionEntry, SessionHeader as JournalHeader } from "@omp-desktop/collab-client";
import { FileX, FolderOpen, History, Play } from "lucide-react";
import type { ReactNode } from "react";
import { useCallback, useEffect, useId, useState } from "react";
import { ChatWorkspace } from "../collab-ui/transcript/chatImages";
import { interceptDiagramClick } from "../collab-ui/transcript/diagram-viewer";
import { Transcript, type TranscriptEarlier } from "../collab-ui/transcript/Transcript";
import { host, HostError } from "../host";
import { baseName, forgetPrevious, useHistory } from "../state";
import { describeError } from "./format";
import { DiagramOverlay } from "./DiagramOverlay";
import { ImageOverlay } from "./ImageOverlay";
import { interceptLinkClick } from "./links";
import { isCompleteFindTranscript } from "./findCore";

export interface TranscriptViewProps {
	path: string;
	profile: string;
	/** Resume this session (handled by the shell: launches omp with `--resume` in a host PTY). */
	onResume?: () => void;
	findOpen?: boolean;
	findBar?: ReactNode;
}

/** One `history.transcript` page: a branch-position window; unparseable lines may be omitted from entries. */
interface TranscriptPage {
	header: JournalHeader | null;
	entries: SessionEntry[];
	start: number;
	total: number;
}

interface Loaded extends TranscriptPage {
	loadingEarlier: boolean;
}

type LoadState =
	| { kind: "loading" }
	| { kind: "error"; message: string }
	/** The journal is gone (deleted) or never existed (omp exited before writing its first entry). */
	| { kind: "missing" }
	| { kind: "ready"; data: Loaded };

/** Entries per request: the tail page covers the first windows the transcript mounts. */
const PAGE = 300;
const NO_TOOLS = new Map();

function fmtDate(iso: string | undefined): string | null {
	if (!iso) return null;
	const date = new Date(iso);
	return Number.isNaN(date.getTime()) ? null : date.toLocaleString();
}

export function TranscriptView({ path, profile, onResume, findOpen = false, findBar }: TranscriptViewProps): ReactNode {
	const [state, setState] = useState<LoadState>({ kind: "loading" });
	const [fullState, setFullState] = useState<LoadState>({ kind: "loading" });
	const listedTitle = useHistory(s => s.known[path]?.title ?? null);
	const listedCwd = useHistory(s => s.known[path]?.cwd ?? null);
	/** This pane's diagram-viewer owner: only it renders a diagram opened from it. */
	const diagramOwner = useId();

	useEffect(() => {
		let cancelled = false;
		setState({ kind: "loading" });
		host.call<TranscriptPage>("history.transcript", { path, limit: PAGE }).then(
			page => {
				if (!cancelled) setState({ kind: "ready", data: { ...page, loadingEarlier: false } });
			},
			(err: unknown) => {
				if (cancelled) return;
				if (err instanceof HostError && err.code === "not_found") {
					setState({ kind: "missing" });
					forgetPrevious(path);
				} else setState({ kind: "error", message: describeError(err) });
			},
		);
		return () => {
			cancelled = true;
		};
	}, [path]);

	// Search reads the complete active branch separately; normal tail pages and their scroll state remain intact.
	useEffect(() => {
		if (!findOpen) return;
		let cancelled = false;
		setFullState({ kind: "loading" });
		host.call<TranscriptPage>("history.transcript", { path }).then(page => {
			if (cancelled) return;
			if (!isCompleteFindTranscript(page)) {
				setFullState({ kind: "error", message: "The host returned an incomplete transcript. Close and reopen find to retry." });
				return;
			}
			setFullState({ kind: "ready", data: { ...page, loadingEarlier: false } });
		}, (err: unknown) => {
			if (!cancelled) setFullState({ kind: "error", message: `Couldn't load the full transcript: ${describeError(err)}. Close and reopen find to retry.` });
		});
		return () => {
			cancelled = true;
			// Release image-rich history on close, so the next open cannot render a stale ready snapshot.
			setFullState({ kind: "loading" });
		};
	}, [findOpen, path]);

	const loaded = state.kind === "ready" ? state.data : null;
	const loadEarlier = useCallback(() => {
		if (loaded === null || loaded.loadingEarlier || loaded.start === 0) return;
		const before = loaded.start;
		setState({ kind: "ready", data: { ...loaded, loadingEarlier: true } });
		const settle = (update: (data: Loaded) => Loaded): void =>
			setState(prev => (prev.kind === "ready" && prev.data.start === before ? { kind: "ready", data: update(prev.data) } : prev));
		host.call<TranscriptPage>("history.transcript", { path, before, limit: PAGE }).then(
			page =>
				settle(data => ({
					...data,
					entries: [...page.entries, ...data.entries],
					start: page.start,
					loadingEarlier: false,
				})),
			() => settle(data => ({ ...data, loadingEarlier: false })),
		);
	}, [loaded, path]);
	const earlier: TranscriptEarlier | undefined = loaded
		? { remaining: loaded.start, loading: loaded.loadingEarlier, load: loadEarlier }
		: undefined;

	const header = loaded?.header ?? null;
	const title = header?.title ?? listedTitle ?? "Untitled session";
	const started = fmtDate(header?.timestamp);
	const cwd = header?.cwd ?? listedCwd;

	const pane = (
		<div
			className="sv-pane cu-root"
			onClick={e => {
				interceptLinkClick(e);
				interceptDiagramClick(e, diagramOwner);
			}}
		>
			<header className="sv-header">
				<div className="sv-header-main" title={path}>
					<History size={14} className="sv-header-icon" aria-hidden />
					<h1 className="sv-header-title" title={title}>
						{state.kind === "loading" ? "Loading…" : title}
					</h1>
					{cwd && (
						<span className="sv-header-cwd" title={cwd}>
							<FolderOpen size={12} aria-hidden />
							{baseName(cwd)}
						</span>
					)}
					{profile !== "default" && <span className="sv-chip">{profile}</span>}
					<span className="sv-chip sv-chip--faint">read-only</span>
				</div>
				<div className="sv-header-actions">
					{started && <span className="sv-meta">{started}</span>}
					{onResume && state.kind !== "missing" && (
						<button type="button" className="sv-btn sv-btn--primary" onClick={onResume} title="Resume this session in omp">
							<Play size={13} aria-hidden /> Resume
						</button>
					)}
				</div>
			</header>
			{findOpen && findBar}
			<div className="sv-transcript" data-find-active={findOpen}
				data-find-state={findOpen ? fullState.kind : state.kind}
				data-find-error={findOpen && fullState.kind === "error" ? fullState.message : undefined}>
				{state.kind === "loading" && (
					<div className="sv-joining">
						<span className="sv-spinner" aria-hidden /> Loading transcript…
					</div>
				)}
				{state.kind === "missing" && (
					<div className="sv-gone">
						<FileX size={22} aria-hidden />
						<div className="sv-gone-title">No transcript saved</div>
						<div className="sv-gone-text">
							This session ended before omp wrote anything to disk, or its file was deleted. There is nothing to show
							or resume.
						</div>
					</div>
				)}
				{state.kind === "error" && <div className="sv-joining sv-joining--error">Couldn't load transcript: {state.message}</div>}
				{loaded !== null && (
					<Transcript
						entries={findOpen && fullState.kind === "ready" ? fullState.data.entries : loaded.entries}
						stream={null}
						streamDone={false}
						activeTools={NO_TOOLS}
						working={false}
						phase="live"
						earlier={findOpen ? undefined : earlier}
						searchOpen={findOpen}
					/>
				)}
				{/* Inside the transcript region so the dialog resolves the chat palette (it is position: fixed). */}
				<DiagramOverlay owner={diagramOwner} />
			</div>
			<ImageOverlay />
		</div>
	);
	return <ChatWorkspace value={cwd}>{pane}</ChatWorkspace>;
}
