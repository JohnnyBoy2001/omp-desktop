/*
 * Ported from oh-my-pi `packages/collab-web/src/components/transcript/Transcript.tsx`
 * (https://github.com/can1357/oh-my-pi @ 2a2c6dcbbb558c0f8145f67f28b3370984f2bf60).
 * Copyright (c) 2025 Mario Zechner, (c) 2025-2026 Can Bölük, (c) 2026 Stencil Labs, Inc.
 * MIT License — see ../LICENSE-oh-my-pi.
 * Changes: message images open the in-app viewer; streaming text bypasses the Markdown HTML
 * cache; scroll offset survives the pane being hidden/re-shown (React <Activity>); entries not
 * loaded yet (paged previous-session transcripts) are fetched through `earlier`; the thinking toggle is a
 * `role="button"` element (text stays selectable) and clicks that end a text selection don't toggle/open;
 * `condensed` shows only prompts and each turn's final reply (`condensed.ts`), windowed over those rows;
 * session find temporarily renders all rows and forces disclosures open without changing their saved state.
 */
import type {
	ActiveTool,
	AssistantMessage,
	ConnectionPhase,
	ImageContent,
	SessionEntry,
	TextContent,
	ToolResultMessage,
} from "@omp-desktop/collab-client";
import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { fmtTokens } from "../lib/format";
import { openImageViewer } from "../lib/image-viewer";
import { selectableButtonProps, unlessSelecting } from "../lib/selection";
import type { ToolRenderHost } from "../tool-render";
import { type CondensedReply as CondensedReplyRow, type CondensedStop, condenseEntries, condenseLive } from "./condensed";
import { DIAGRAM_RESIZED } from "./diagrams";
import { Markdown } from "./Markdown";
import { ToolCard } from "./ToolCard";
import { TranscriptSearchContext, useTranscriptSearch } from "./searchContext";
import "./transcript.css";
import "./palettes.css";

export interface TranscriptProps {
	entries: readonly SessionEntry[];
	stream: AssistantMessage | null;
	streamDone: boolean;
	activeTools: ReadonlyMap<string, ActiveTool>;
	working: boolean;
	/** Sub-session drill-down capabilities forwarded to tool renderers. */
	host?: ToolRenderHost;
	/** Main connection phase; absent for the agent view's transcript. */
	phase?: ConnectionPhase;
	/** Entries before `entries[0]` that exist but aren't loaded; `load` prepends a page of them. */
	earlier?: TranscriptEarlier;
	/** Show only prompts and each turn's final reply text (live session pane toggle). Default false. */
	condensed?: boolean;
	/** Temporarily expose the full transcript, suspending tail-follow and preserving normal window/scroll state. */
	searchOpen?: boolean;
}

export interface TranscriptEarlier {
	/** Entries not loaded yet. */
	remaining: number;
	loading: boolean;
	load(): void;
}

interface ScrollGeometry {
	scrollTop: number;
	readonly scrollHeight: number;
	readonly clientHeight: number;
}

interface TailLock {
	current: boolean;
}

/** Scroll to the tail while locked; `force` re-arms the lock for a `live` transition. */
export function followTranscriptTail(element: ScrollGeometry, lock: TailLock, force = false): void {
	if (force) lock.current = true;
	if (lock.current) element.scrollTop = element.scrollHeight;
}

/** Re-derive the lock from current scroll geometry (locked within 40px of the bottom). */
export function updateTranscriptTailLock(element: ScrollGeometry, lock: TailLock): void {
	lock.current = element.scrollHeight - element.scrollTop - element.clientHeight <= 40;
}

function Row({
	kind,
	gutter,
	title,
	children,
	id,
}: {
	kind: "user" | "assistant" | "custom" | "marker";
	gutter: ReactNode;
	title?: string;
	id?: string;
	children: ReactNode;
}): ReactNode {
	return (
		<div className={`tr-row tr-row--${kind}`} data-find-row={id}>
			<div className="tr-gutter" title={title}>
				{gutter}
			</div>
			<div className="tr-body">{children}</div>
		</div>
	);
}

function ThinkingBlock({ text, redacted }: { text: string; redacted?: boolean }): ReactNode {
	const [open, setOpen] = useState(false);
	const searching = useTranscriptSearch();
	const expanded = searching || open;
	return (
		<div className="tr-think">
			<div className="tr-think-head" aria-expanded={expanded} {...selectableButtonProps(() => { if (!searching) setOpen(v => !v); })}>
				<ChevronRight size={11} className={`tr-chev${expanded ? " tr-chev--open" : ""}`} />
				thinking{redacted ? " · redacted" : ""}
			</div>
			{expanded && <div className="tr-think-body">{redacted ? "(redacted by provider)" : text}</div>}
		</div>
	);
}

/** Markdown + image thumbnails for user / custom message content. */
function MsgContent({ content }: { content: string | readonly (TextContent | ImageContent)[] }): ReactNode {
	if (typeof content === "string") return <Markdown text={content} />;
	return (
		<>
			{content.map((block, i) => {
				switch (block.type) {
					case "text":
						return <Markdown key={i} text={block.text} />;
					case "image": {
						// Previous-session transcripts carry `data: ""` for blobs the host couldn't resolve.
						if (!block.data) return <span key={i} className="tr-chip">image unavailable</span>;
						const src = `data:${block.mimeType};base64,${block.data}`;
						return (
							<img
								key={i}
								className="tr-msg-img"
								src={src}
								alt="attachment"
								onClick={unlessSelecting(() => openImageViewer(src, "attachment"))}
							/>
						);
					}
					default:
						return null;
				}
			})}
		</>
	);
}

function AssistantBody({
	message,
	results,
	active,
	pending,
	host,
}: {
	message: AssistantMessage;
	results: ReadonlyMap<string, ToolResultMessage>;
	active: ReadonlyMap<string, ActiveTool>;
	/** Still streaming — suppress stop-reason chips on the partial message. */
	pending: boolean;
	host?: ToolRenderHost;
}): ReactNode {
	const blocks = message.content.map((block, i) => {
		switch (block.type) {
			case "thinking":
				return <ThinkingBlock key={i} text={block.thinking} />;
			case "redactedThinking":
				return <ThinkingBlock key={i} text="" redacted />;
			case "text":
				return <Markdown key={i} text={block.text} cache={!pending} />;
			case "toolCall": {
				const act = active.get(block.id);
				const result = results.get(block.id);
				const args = act?.args ?? block.arguments;
				return (
					<ToolCard
						key={block.id}
						toolCallId={block.id}
						name={block.name}
						intent={block.intent ?? act?.intent}
						args={args}
						result={result}
						host={host}
						running={!result && (act !== undefined || pending)}
						partialResult={act?.partialResult}
					/>
				);
			}
			default:
				return null;
		}
	});
	const stop = message.stopReason;
	return (
		<>
			{blocks}
			{!pending && (stop === "error" || stop === "aborted") && (
				<StopChip reason={stop} errorMessage={message.errorMessage} />
			)}
		</>
	);
}

function StopChip({ reason, errorMessage }: CondensedStop): ReactNode {
	return (
		<div className="tr-stop">
			<span className={`tr-chip ${reason === "error" ? "tr-chip--err" : "tr-chip--warn"}`}>{reason}</span>
			{errorMessage !== undefined && errorMessage.length > 0 && <span className="tr-stop-msg">{errorMessage}</span>}
		</div>
	);
}

/** A condensed turn's reply: its final text and, once settled, its stop chip. */
const CondensedReply = memo(function CondensedReply({ row }: { row: CondensedReplyRow }): ReactNode {
	return (
		<Row kind="assistant" gutter="agent" title={row.timestamp}>
			{row.text.map((block, i) => (
				<Markdown key={i} text={block.text} cache={!row.pending} />
			))}
			{row.stop !== null && <StopChip reason={row.stop.reason} errorMessage={row.stop.errorMessage} />}
		</Row>
	);
});

interface EntryRowProps {
	entry: SessionEntry;
	results: ReadonlyMap<string, ToolResultMessage>;
	active: ReadonlyMap<string, ActiveTool>;
	host?: ToolRenderHost;
}

/** Re-render only when the entry itself or one of its tool pairings changed. */
function entryRowEqual(prev: EntryRowProps, next: EntryRowProps): boolean {
	if (prev.entry !== next.entry || prev.host !== next.host) return false;
	const e = next.entry;
	if (e.type !== "message" || e.message.role !== "assistant") return true;
	for (const block of e.message.content) {
		if (block.type !== "toolCall") continue;
		if (prev.results.get(block.id) !== next.results.get(block.id)) return false;
		if (prev.active.get(block.id) !== next.active.get(block.id)) return false;
	}
	return true;
}

const EntryRow = memo(function EntryRow({ entry, results, active, host }: EntryRowProps): ReactNode {
	const searching = useTranscriptSearch();
	switch (entry.type) {
		case "message": {
			const msg = entry.message;
			switch (msg.role) {
				case "user":
					return (
						<Row kind="user" gutter="host" title={entry.timestamp} id={entry.id}>
							<MsgContent content={msg.content} />
						</Row>
					);
				case "assistant":
					return (
						<Row kind="assistant" gutter="agent" title={entry.timestamp} id={entry.id}>
							<AssistantBody message={msg} results={results} active={active} pending={false} host={host} />
						</Row>
					);
				default:
					// toolResult entries are consumed via pairing; developer & unknown roles skipped
					return null;
			}
		}
		case "custom_message": {
			if (entry.customType === "collab-prompt") {
				const details = entry.details;
				const from =
					details !== null &&
					typeof details === "object" &&
					typeof (details as Record<string, unknown>).from === "string"
						? ((details as Record<string, unknown>).from as string)
						: "guest";
				return (
					<Row kind="user" gutter={<span className="tr-badge">{from}</span>} title={entry.timestamp} id={entry.id}>
						<MsgContent content={entry.content} />
					</Row>
				);
			}
			if (!entry.display) return null;
			return (
				<Row kind="custom" gutter="" title={entry.timestamp} id={entry.id}>
					<div className="tr-custom">
						<span className="tr-chip">{entry.customType}</span>
						<MsgContent content={entry.content} />
					</div>
				</Row>
			);
		}
		case "compaction":
			return (
				<div className="tr-divider" title={entry.shortSummary ?? entry.summary} data-find-row={entry.id}>
					<span>context compacted · {fmtTokens(entry.tokensBefore)} tokens</span>
					{searching && <div>{entry.summary}</div>}
				</div>
			);
		case "branch_summary":
			return (
				<div className="tr-divider" title={entry.summary} data-find-row={entry.id}>
					<span>branch summary</span>
					{searching && <div>{entry.summary}</div>}
				</div>
			);
		case "model_change":
			return (
				<Row kind="marker" gutter="" title={entry.timestamp} id={entry.id}>
					<span className="tr-marker">model → {entry.model}</span>
				</Row>
			);
		case "thinking_level_change":
			return (
				<Row kind="marker" gutter="" title={entry.timestamp} id={entry.id}>
					<span className="tr-marker">thinking → {entry.thinkingLevel ?? "off"}</span>
				</Row>
			);
		default:
			// unknown entry types from newer hosts — skip tolerantly
			return null;
	}
}, entryRowEqual);

/**
 * Rows mounted at the tail. Large sessions carry thousands of entries; mounting
 * all of them makes every streamed token re-reconcile and re-lay-out the whole
 * transcript. Older rows mount a window at a time from the top.
 */
const WINDOW = 100;
/** Distance from the top (px) at which scrolling up mounts the previous window. */
const EARLIER_TRIGGER_PX = 200;
const NO_ENTRIES: readonly SessionEntry[] = [];

export function Transcript(props: TranscriptProps): ReactNode {
	const { entries, stream, streamDone, activeTools, working, host, phase, earlier, condensed = false, searchOpen = false } = props;

	// Condensed rows are derived from all entries (so a window never comes up empty) and windowed in their place.
	const settledRows = useMemo(() => (condensed && !searchOpen ? condenseEntries(entries) : null), [condensed, entries, searchOpen]);
	const rows = useMemo(
		() => !searchOpen && settledRows ? condenseLive(settledRows, stream, streamDone, working) : null,
		[settledRows, stream, streamDone, working, searchOpen],
	);
	const items: readonly { readonly id: string }[] = rows ?? entries;

	// null follows the tail. A number pins the first mounted entry while the
	// reader is scrolled away from the bottom, so appended entries never
	// unmount rows above the reader and shift the page under them.
	const [pinnedStart, setPinnedStart] = useState<number | null>(null);
	// Entries prepended (an `earlier` page landed): keep the pin on the same entry, then reveal
	// one window of the new ones (derived state, adjusted during render).
	const [firstId, setFirstId] = useState(items[0]?.id);
	const [shownCondensed, setShownCondensed] = useState(condensed);
	if (!searchOpen && condensed !== shownCondensed) {
		// Another row list: the old pin and first row mean nothing in it (the tail is re-followed below).
		setShownCondensed(condensed);
		setFirstId(items[0]?.id);
		setPinnedStart(null);
	} else if (!searchOpen && items[0]?.id !== firstId) {
		setFirstId(items[0]?.id);
		const shift = firstId === undefined ? -1 : items.findIndex(item => item.id === firstId);
		if (shift > 0) {
			const pinned = pinnedStart ?? Math.max(0, items.length - shift - WINDOW);
			setPinnedStart(Math.max(0, pinned + shift - WINDOW));
		}
	}
	const tailStart = Math.max(0, items.length - WINDOW);
	const start = pinnedStart === null ? tailStart : Math.min(pinnedStart, tailStart);
	const visible = useMemo(() => (rows === null ? searchOpen ? entries : entries.slice(start) : NO_ENTRIES), [rows, entries, start, searchOpen]);
	const visibleRows = useMemo(() => searchOpen ? null : rows?.slice(start) ?? null, [rows, start, searchOpen]);

	// A tool result always follows its call, so visible rows only pair with visible results.
	const results = useMemo(() => {
		const map = new Map<string, ToolResultMessage>();
		for (const entry of visible) {
			if (entry.type === "message" && entry.message.role === "toolResult") {
				map.set(entry.message.toolCallId, entry.message);
			}
		}
		return map;
	}, [visible]);

	const rootRef = useRef<HTMLDivElement | null>(null);
	const lockRef = useRef(true);
	/** scrollTop while unlocked, kept across a hide (effects torn down) → show cycle. */
	const savedScrollRef = useRef<number | null>(null);
	const searchRef = useRef(searchOpen);
	const searchScrollRef = useRef<{ top: number; locked: boolean; anchor: Element | null; offset: number } | null>(null);
	if (searchRef.current !== searchOpen && rootRef.current !== null) {
		const el = rootRef.current;
		if (searchOpen) {
			const top = el.getBoundingClientRect().top;
			const anchor = Array.from(el.children).find(child => child.getBoundingClientRect().bottom > top) ?? null;
			searchScrollRef.current = { top: el.scrollTop, locked: lockRef.current, anchor, offset: anchor ? anchor.getBoundingClientRect().top - top : 0 };
		}
		searchRef.current = searchOpen;
	}
	// Expand native disclosures before measuring scroll; restore them before the close layout effect.
	// Markdown hydration introduces more details asynchronously, with their original preference saved too.
	useLayoutEffect(() => {
		const el = rootRef.current;
		if (!searchOpen || !el) return;
		const saved = new Map<HTMLDetailsElement, boolean>();
		const expand = (): void => {
			for (const details of el.querySelectorAll("details")) {
				if (!saved.has(details)) saved.set(details, details.open);
				if (!details.open) details.open = true;
			}
		};
		const keepOpen = (event: MouseEvent): void => { if (event.target instanceof Element && event.target.closest("summary")) event.preventDefault(); };
		expand();
		el.addEventListener("click", keepOpen);
		const observer = new MutationObserver(expand);
		observer.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ["open"] });
		return () => {
			observer.disconnect();
			el.removeEventListener("click", keepOpen);
			for (const [details, open] of saved) details.open = open;
		};
	}, [searchOpen]);
	useLayoutEffect(() => {
		const el = rootRef.current;
		if (!el) return;
		if (searchOpen && searchScrollRef.current === null) {
			searchScrollRef.current = { top: el.scrollTop, locked: lockRef.current, anchor: null, offset: 0 };
		}
		const saved = searchScrollRef.current;
		searchRef.current = searchOpen;
		if (searchOpen) lockRef.current = false;
		if (!saved) return;
		if (searchOpen) {
			if (saved.anchor?.isConnected) el.scrollTop += saved.anchor.getBoundingClientRect().top - el.getBoundingClientRect().top - saved.offset;
		} else {
			if (saved.locked) followTranscriptTail(el, lockRef, true);
			else {
				lockRef.current = false;
				el.scrollTop = saved.top;
			}
			searchScrollRef.current = null;
		}
	}, [searchOpen]);
	useLayoutEffect(() => {
		const el = rootRef.current;
		if (el !== null && savedScrollRef.current !== null && !lockRef.current) el.scrollTop = savedScrollRef.current;
		return () => {
			savedScrollRef.current = searchScrollRef.current?.top ?? el?.scrollTop ?? null;
		};
	}, []);
	// Toggling condensed swaps the row list: jump to its tail (after the restore above, which runs on re-show).
	const condensedRef = useRef(condensed);
	useLayoutEffect(() => {
		const el = rootRef.current;
		if (condensedRef.current === condensed || el === null || searchOpen) return;
		condensedRef.current = condensed;
		followTranscriptTail(el, lockRef, true);
	}, [condensed, searchOpen]);
	/**
	 * First visible row and its offset from the viewport top, captured before
	 * mounting earlier rows. Restoring against the row, not the total height
	 * delta, stays exact when the same commit also appends live entries.
	 */
	const prependRef = useRef<{ anchor: Element; offset: number } | null>(null);

	// Follow the tail while bottom-locked; releasing/re-arming happens in onScroll.
	useEffect(() => {
		const el = rootRef.current;
		if (el !== null && !searchOpen) followTranscriptTail(el, lockRef);
	}, [entries, stream, activeTools, working]);

	// Diagram figures hydrate after the last state change (settled text only) and change the row height.
	useEffect(() => {
		const el = rootRef.current;
		if (el === null) return;
		const follow = (): void => { if (!searchRef.current) followTranscriptTail(el, lockRef); };
		el.addEventListener(DIAGRAM_RESIZED, follow);
		return () => el.removeEventListener(DIAGRAM_RESIZED, follow);
	}, []);

	// A `live` transition (initial connect or reconnect) jumps to the latest message
	// regardless of the prior scroll position. Absent for the agent view's transcript.
	useEffect(() => {
		const el = rootRef.current;
		if (phase !== "live" || el === null || searchOpen) return;
		setPinnedStart(null);
		followTranscriptTail(el, lockRef, true);
	}, [phase]);

	// Keep the reader's content in place when earlier rows mount above it (a local window or a
	// fetched page; the latter may leave `start` unchanged, hence the visible rows). The scroll event this
	// adjustment fires must not re-derive the pin: at the bottom it would trim the rows just shown.
	const restoringRef = useRef(false);
	useLayoutEffect(() => {
		const el = rootRef.current;
		const before = prependRef.current;
		if (el === null || before === null) return;
		prependRef.current = null;
		if (!before.anchor.isConnected) return;
		const delta = before.anchor.getBoundingClientRect().top - el.getBoundingClientRect().top - before.offset;
		if (delta === 0) return;
		restoringRef.current = true;
		el.scrollTop += delta;
	}, [visible, visibleRows]);

	// A fetch that ended without new entries (failure) must not leave its anchor armed.
	const earlierLoading = earlier?.loading ?? false;
	useEffect(() => {
		if (!earlierLoading) prependRef.current = null;
	}, [earlierLoading]);

	const canFetchEarlier = earlier !== undefined && earlier.remaining > 0;
	const showEarlier = (): void => {
		const el = rootRef.current;
		if (searchOpen || el === null || prependRef.current !== null) return;
		if (start === 0 && (!canFetchEarlier || earlier.loading)) return;
		const top = el.getBoundingClientRect().top;
		for (const row of el.children) {
			if (row.classList.contains("tr-earlier")) continue;
			const rect = row.getBoundingClientRect();
			if (rect.bottom <= top) continue;
			prependRef.current = { anchor: row, offset: rect.top - top };
			break;
		}
		if (start > 0) setPinnedStart(Math.max(0, start - WINDOW));
		else {
			// Pin the current first entry; the landing page reveals a window above it.
			if (pinnedStart === null) setPinnedStart(0);
			earlier?.load();
		}
	};
	const earlierCount = start + (earlier?.remaining ?? 0);

	// Tool calls committed anywhere in the session: rescanned when entries change,
	// not per streaming token or tool output update.
	const committedToolIds = useMemo(() => {
		const ids = new Set<string>();
		for (const entry of entries) {
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			for (const block of entry.message.content) {
				if (block.type === "toolCall") ids.add(block.id);
			}
		}
		return ids;
	}, [entries]);

	// Active tools not already represented as toolCall blocks in committed rows or the stream ghost.
	const tailTools = useMemo(() => {
		const tail: ActiveTool[] = [];
		for (const tool of activeTools.values()) {
			if (committedToolIds.has(tool.toolCallId)) continue;
			if (stream?.content.some(block => block.type === "toolCall" && block.id === tool.toolCallId)) continue;
			tail.push(tool);
		}
		return tail;
	}, [committedToolIds, stream, activeTools]);

	// While the snapshot downloads the banner reports progress; an empty transcript isn't "no activity".
	const settled = phase === undefined || phase === "live";
	// Condensed: text streaming into the last reply is the activity indicator; otherwise the shimmer shows while working.
	const tailRow = rows?.at(-1);
	const condensedStreaming = tailRow?.kind === "reply" && tailRow.pending;

	return (
		<TranscriptSearchContext value={searchOpen}>
		<div
			ref={rootRef}
			className="tr-root"
			data-session-find={searchOpen}
			tabIndex={-1}
			onScroll={() => {
				const el = rootRef.current;
				if (el === null || searchOpen) return;
				updateTranscriptTailLock(el, lockRef);
				if (restoringRef.current) {
					restoringRef.current = false;
					return;
				}
				// Back at the bottom: drop the pin so the window trims to the tail again.
				if (lockRef.current) {
					if (pinnedStart !== null) setPinnedStart(null);
				} else if (pinnedStart === null) {
					setPinnedStart(start);
				}
				if (el.scrollTop <= EARLIER_TRIGGER_PX) showEarlier();
			}}
		>
			{settled && items.length === 0 && stream === null && !working && (
				<div className="tr-empty">no activity yet</div>
			)}
			{!searchOpen && earlierCount > 0 && (
				<button
					type="button"
					className="tr-earlier"
					onClick={unlessSelecting(showEarlier)}
					disabled={start === 0 && earlier?.loading}
				>
					{start === 0 && earlier?.loading ? "loading earlier…" : `show ${earlierCount.toLocaleString("en-US")} earlier`}
				</button>
			)}
			{visible.map(entry => (
				<EntryRow key={entry.id} entry={entry} results={results} active={activeTools} host={host} />
			))}
			{visibleRows?.map(row =>
				row.kind === "prompt" ? (
					<EntryRow key={row.id} entry={row.entry} results={results} active={activeTools} host={host} />
				) : (
					<CondensedReply key={row.id} row={row} />
				),
			)}
			{rows === null && stream !== null && (
				<Row kind="assistant" gutter="agent" id="$stream">
					<AssistantBody
						message={stream}
						results={results}
						active={activeTools}
						pending={!streamDone}
						host={host}
					/>
				</Row>
			)}
			{rows === null && tailTools.length > 0 && (
				<Row kind="assistant" gutter={stream === null ? "agent" : ""} id="$tools">
					{tailTools.map(tool => (
						<ToolCard
							key={tool.toolCallId}
							toolCallId={tool.toolCallId}
							name={tool.toolName}
							intent={tool.intent}
							args={tool.args}
							running
							partialResult={tool.partialResult}
							host={host}
						/>
					))}
				</Row>
			)}
			{working && (rows === null ? stream === null && activeTools.size === 0 : !condensedStreaming) && (
				<Row kind="assistant" gutter="agent">
					<div className="tr-shimmer">thinking…</div>
				</Row>
			)}
		</div>
		</TranscriptSearchContext>
	);
}
