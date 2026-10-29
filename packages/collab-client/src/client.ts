/**
 * Guest-side session replica for a Collab v3 room.
 *
 * Ported from oh-my-pi `packages/collab-web/src/lib/client.ts`
 * (https://github.com/can1357/oh-my-pi @ 2a2c6dcbbb558c0f8145f67f28b3370984f2bf60).
 * Copyright (c) 2025 Mario Zechner, (c) 2025-2026 Can Bölük, (c) 2026 Stencil Labs, Inc.
 * MIT License — see ../LICENSE-oh-my-pi.
 * Changes: framework-free API names (`onChange`, `prompt`, `abort`,
 * `answerUiRequest`, `agentCmd`), prompt images, all pending UI requests exposed
 * as `uiRequests`, derived `messages`, `whenLive()`, portable timer types,
 * `welcomeCount` + `seedSubagents()` (out-of-band subagent progress seed).
 *
 * Owns the relay socket, applies host frames in strict arrival order, and
 * exposes an immutable {@link GuestSnapshot} through a
 * `useSyncExternalStore`-compatible `onChange`/`getSnapshot` pair (both bound).
 * The snapshot object (and every replaced collection inside it) gets a new
 * reference per applied frame, so React change detection is reference equality
 * all the way. No DOM dependency: runs in Node >= 22 and in a WebView2 page.
 */

import { importRoomKey } from "./codec.ts";
import { encodeBase64Url, parseCollabLink } from "./link.ts";
import { CollabSocket, type ConnectionEvent, type TimerHandle } from "./socket.ts";
import {
	type AgentSnapshot,
	type AssistantMessage,
	COLLAB_PROTO,
	type CollabUiRequest,
	type CollabUiResponseValue,
	type HostFrame,
	type ImageContent,
	type SessionEntry,
	type SessionHeader,
	type SessionState,
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	type WireMessage,
} from "./wire.ts";

export type ConnectionPhase = "connecting" | "waiting" | "live" | "reconnecting" | "ended";

export interface ActiveTool {
	toolCallId: string;
	toolName: string;
	args: unknown;
	intent?: string;
	partialResult?: unknown;
	startedAt: number;
}

export interface Notice {
	id: number;
	level: "info" | "warning" | "error";
	message: string;
	at: number;
}

export interface GuestSnapshot {
	phase: ConnectionPhase;
	endedReason: string | null;
	header: SessionHeader | null;
	/**
	 * Committed transcript. Guest prompts land as `custom_message` entries with
	 * `customType === "collab-prompt"`, not as user messages.
	 */
	entries: readonly SessionEntry[];
	/** `message` entries' payloads, derived from {@link entries} (same reference until entries change). */
	messages: readonly WireMessage[];
	/**
	 * Host footer: model, thinkingLevel, isStreaming, isAborting, queuedMessageCount,
	 * contextUsage, participants, sessionName, cwd. Null until welcome.
	 */
	state: SessionState | null;
	agents: readonly AgentSnapshot[];
	/** Keyed by `payload.progress.id`. */
	progress: ReadonlyMap<string, SubagentProgressPayload>;
	/** Keyed by `payload.id`. */
	lifecycle: ReadonlyMap<string, SubagentLifecyclePayload>;
	/** Streaming assistant ghost (full accumulated partial); held until the matching entry lands. */
	stream: AssistantMessage | null;
	streamDone: boolean;
	activeTools: ReadonlyMap<string, ActiveTool>;
	/** agent_start..agent_end, reconciled by state.isStreaming. */
	working: boolean;
	/** True when this guest joined through a read-only (view) link. */
	readOnly: boolean;
	/** Pending host-side UI requests (`ask` select/editor), oldest first; present `uiRequests[0]`. */
	uiRequests: readonly CollabUiRequest[];
	/** Capped at 50, newest last. */
	notices: readonly Notice[];
	/** Snapshot download progress between `welcome` and its final chunk, else null. */
	loading: { received: number; total: number } | null;
}

export interface GuestClientOptions {
	/** Name shown to the host and other guests (host trims to 64 chars). */
	displayName: string;
	/** Diagnostics: every relay socket open/close of this guest (never carries the link, room id or key). */
	onConnection?: (event: ConnectionEvent) => void;
}

export type AgentCommand = "chat" | "kill" | "revive";

const MAX_NOTICES = 50;
const TRANSCRIPT_TIMEOUT_MS = 10_000;
/** Mirrors the TUI guest's WELCOME_TIMEOUT_MS: a host that never answers hello ends the join. */
const WELCOME_TIMEOUT_MS = 30_000;
/** Mirrors the TUI guest's SNAPSHOT_PROGRESS_TIMEOUT_MS: every snapshot chunk must make progress. */
const SNAPSHOT_PROGRESS_TIMEOUT_MS = 30_000;

/**
 * One fetch-transcript round trip.
 * - `rows`: decoded JSONL from `fromByte`; `newSize` is the next offset base.
 * - `error`: terminal read failure reported by the host (unchanged cursor);
 *   callers must surface it and stop polling instead of hot retrying.
 * Transient failures (timeout, session end) resolve `null` and are retryable.
 */
export type TranscriptResult = { kind: "rows"; text: string; newSize: number } | { kind: "error"; message: string };

interface PendingTranscript {
	resolve: (result: TranscriptResult | null) => void;
	timer: TimerHandle;
}

/** Parse `link`, open the relay socket, and send hello. Throws when the link does not parse. */
export function connect(link: string, options: GuestClientOptions): GuestClient {
	const client = new GuestClient(link, options);
	client.connect();
	return client;
}

export class GuestClient {
	readonly #socket: CollabSocket;
	readonly #name: string;
	/** base64url write token from a full link; absent when joined via a view link. */
	readonly #writeToken: string | undefined;
	readonly #listeners = new Set<() => void>();
	readonly #pendingTranscripts = new Map<number, PendingTranscript>();
	#reqSeq = 0;
	#noticeSeq = 0;
	#everConnected = false;
	#welcomed = false;
	/** Welcome frames applied (first join plus each reconnect); see {@link welcomeCount}. */
	#welcomes = 0;
	#welcomeTimer: TimerHandle | null = null;
	#snapshotProgressTimer: TimerHandle | null = null;

	#phase: ConnectionPhase = "connecting";
	#endedReason: string | null = null;
	#header: SessionHeader | null = null;
	#entries: SessionEntry[] = [];
	/**
	 * Snapshot in flight since `welcome`: chunk entries, plus live `entry`
	 * frames that arrived meanwhile (published after the snapshot, at the tail).
	 */
	#pendingSnapshot: { entries: SessionEntry[]; live: SessionEntry[]; total: number } | null = null;
	#state: SessionState | null = null;
	#agents: readonly AgentSnapshot[] = [];
	#progress: ReadonlyMap<string, SubagentProgressPayload> = new Map();
	#lifecycle: ReadonlyMap<string, SubagentLifecyclePayload> = new Map();
	#stream: AssistantMessage | null = null;
	#streamDone = false;
	#activeTools: ReadonlyMap<string, ActiveTool> = new Map();
	#working = false;
	#readOnly = false;
	#uiRequests: readonly CollabUiRequest[] = [];
	#notices: readonly Notice[] = [];
	#snapshot: GuestSnapshot;
	/**
	 * Published entries array, cached across commits: rebuilt only when
	 * `#entries` is mutated (welcome/snapshot-chunk/entry frames). Every
	 * other frame (streaming message_update, state, bus, agents) reuses the
	 * same reference, so entry-identity consumers skip their O(n) scans per token.
	 */
	#publishedEntries: readonly SessionEntry[] = [];
	/** `messages` derived from `#publishedEntries`; recomputed only when that reference changes. */
	#publishedMessages: readonly WireMessage[] = [];
	#messagesSource: readonly SessionEntry[] = this.#publishedEntries;

	/** @throws Error when the link does not parse (message never contains the link). */
	constructor(link: string, options: GuestClientOptions) {
		const parsed = parseCollabLink(link);
		if ("error" in parsed) throw new Error(parsed.error);
		this.#name = options.displayName;
		this.#writeToken = parsed.writeToken ? encodeBase64Url(parsed.writeToken) : undefined;
		this.#socket = new CollabSocket({ wsUrl: parsed.wsUrl, key: importRoomKey(parsed.key) });
		this.#socket.onOpen = () => this.#handleOpen();
		this.#socket.onFrame = frame => this.#applyFrameSafe(frame);
		this.#socket.onClose = (reason, willReconnect) => this.#handleClose(reason, willReconnect);
		this.#socket.onConnection = options.onConnection;
		this.#snapshot = this.#buildSnapshot();
	}

	/** Open the relay socket; after the session ended, starts a fresh join. */
	connect(): void {
		if (this.#phase === "ended") {
			this.#phase = "connecting";
			this.#endedReason = null;
			this.#commit();
		}
		this.#socket.connect();
		if (!this.#welcomed && this.#welcomeTimer === null) {
			this.#welcomeTimer = setTimeout(() => {
				this.#welcomeTimer = null;
				if (!this.#welcomed) this.#end("timed out waiting for the host's welcome");
			}, WELCOME_TIMEOUT_MS);
		}
	}

	/** Leave the room (guests leave by closing the socket; there is no leave frame). */
	close(): void {
		this.#clearWelcomeTimer();
		this.#clearSnapshotProgressTimer();
		this.#socket.close();
	}

	/** Subscribe to snapshot changes; returns the unsubscribe function. Bound, so it can be passed directly. */
	readonly onChange = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	};

	/** Cached stable reference; replaced (with fresh collection refs) per applied frame. Bound. */
	readonly getSnapshot = (): GuestSnapshot => this.#snapshot;

	/**
	 * Resolves once the welcome snapshot is fully applied (phase `live`);
	 * rejects with the end reason if the join ends first.
	 */
	whenLive(): Promise<GuestSnapshot> {
		const { promise, resolve, reject } = Promise.withResolvers<GuestSnapshot>();
		const check = (): boolean => {
			const snap = this.#snapshot;
			if (snap.phase === "live") resolve(snap);
			else if (snap.phase === "ended") reject(new Error(snap.endedReason ?? "session ended"));
			else return false;
			return true;
		};
		if (!check()) {
			const off = this.onChange(() => {
				if (check()) off();
			});
		}
		return promise;
	}

	/**
	 * Send a prompt. The host injects it as a `collab-prompt` custom message
	 * (steered when busy); slash commands/templates are NOT expanded. No ack:
	 * observe the resulting `entry`/`event` frames. Read-only peers get an `error` notice.
	 */
	prompt(text: string, images?: ImageContent[]): void {
		this.#socket.send({ t: "prompt", text, images: images?.length ? images : undefined });
	}

	/** Interrupt the host's current turn. */
	abort(): void {
		this.#socket.send({ t: "abort" });
	}

	/**
	 * Answer a pending `ask` request: select → chosen option label; editor →
	 * text; `undefined` cancels. Removes the request locally.
	 */
	answerUiRequest(reqId: number, value?: CollabUiResponseValue): void {
		this.#socket.send({ t: "ui-response", reqId, value });
		if (this.#uiRequests.some(request => request.reqId === reqId)) {
			this.#uiRequests = this.#uiRequests.filter(request => request.reqId !== reqId);
			this.#commit();
		}
	}

	/** Subagent control: `chat` sends `text` to the agent, `kill` stops it, `revive` restarts a parked one. */
	agentCmd(cmd: AgentCommand, agentId: string, text?: string): void {
		this.#socket.send({ t: "agent-cmd", cmd, agentId, text });
	}

	/**
	 * Incremental subagent-transcript read. Resolves a {@link TranscriptResult}
	 * (`rows` or terminal `error`), or `null` on transient failure (10s timeout,
	 * session end) where re-polling from the same cursor is correct.
	 */
	fetchTranscript(agentId: string, fromByte: number): Promise<TranscriptResult | null> {
		const reqId = ++this.#reqSeq;
		const { promise, resolve } = Promise.withResolvers<TranscriptResult | null>();
		const timer = setTimeout(() => {
			this.#pendingTranscripts.delete(reqId);
			resolve(null);
		}, TRANSCRIPT_TIMEOUT_MS);
		this.#pendingTranscripts.set(reqId, { resolve, timer });
		this.#socket.send({ t: "fetch-transcript", reqId, agentId, fromByte });
		return promise;
	}

	/** Welcomes applied so far: the first join and each reconnect. Every welcome clears `progress` and `lifecycle`. */
	get welcomeCount(): number {
		return this.#welcomes;
	}

	/**
	 * Seed `progress`/`lifecycle` with payloads fetched out of band (the OMP Desktop bridge's `subagents.get`): the host
	 * forwards bus frames live but never replays them, so agents that ran before this guest joined have none. Only ids
	 * without an entry are filled, so live data always wins, and any later live frame replaces a seeded entry.
	 * `welcome` is the {@link welcomeCount} the seed was requested under; a seed overtaken by a newer welcome is dropped
	 * (that welcome cleared the maps, and the seed must be fetched again).
	 */
	seedSubagents(
		welcome: number,
		progress: readonly SubagentProgressPayload[],
		lifecycle: readonly SubagentLifecyclePayload[],
	): void {
		if (welcome !== this.#welcomes) return;
		let nextProgress: Map<string, SubagentProgressPayload> | null = null;
		for (const payload of progress) {
			const id = payload.progress?.id;
			if (typeof id !== "string" || this.#progress.has(id)) continue;
			nextProgress ??= new Map(this.#progress);
			nextProgress.set(id, payload);
		}
		let nextLifecycle: Map<string, SubagentLifecyclePayload> | null = null;
		for (const payload of lifecycle) {
			if (typeof payload.id !== "string" || this.#lifecycle.has(payload.id)) continue;
			nextLifecycle ??= new Map(this.#lifecycle);
			nextLifecycle.set(payload.id, payload);
		}
		if (nextProgress === null && nextLifecycle === null) return;
		if (nextProgress !== null) this.#progress = nextProgress;
		if (nextLifecycle !== null) this.#lifecycle = nextLifecycle;
		this.#commit();
	}

	#handleOpen(): void {
		this.#socket.send({ t: "hello", proto: COLLAB_PROTO, name: this.#name, writeToken: this.#writeToken });
		this.#phase = this.#everConnected ? "reconnecting" : "waiting";
		this.#everConnected = true;
		this.#commit();
	}

	#handleClose(reason: string, willReconnect: boolean): void {
		this.#clearSnapshotProgressTimer();
		if (this.#phase === "ended") return;
		if (willReconnect) {
			this.#phase = "reconnecting";
			// The next welcome restarts the snapshot; drop the partial one.
			this.#pendingSnapshot = null;
			this.#commit();
			return;
		}
		this.#end(reason);
	}

	#end(reason: string): void {
		if (this.#phase === "ended") return;
		this.#clearWelcomeTimer();
		this.#clearSnapshotProgressTimer();
		this.#phase = "ended";
		this.#endedReason = reason;
		this.#pendingSnapshot = null;
		for (const [, pending] of this.#pendingTranscripts) {
			clearTimeout(pending.timer);
			pending.resolve(null);
		}
		this.#pendingTranscripts.clear();
		this.#uiRequests = [];
		this.#commit();
		this.#socket.close();
	}

	#clearWelcomeTimer(): void {
		if (this.#welcomeTimer !== null) {
			clearTimeout(this.#welcomeTimer);
			this.#welcomeTimer = null;
		}
	}

	#armSnapshotProgressTimer(): void {
		this.#clearSnapshotProgressTimer();
		this.#snapshotProgressTimer = setTimeout(() => {
			this.#snapshotProgressTimer = null;
			this.#end("timed out waiting for the host's session snapshot");
		}, SNAPSHOT_PROGRESS_TIMEOUT_MS);
	}

	#clearSnapshotProgressTimer(): void {
		if (this.#snapshotProgressTimer !== null) {
			clearTimeout(this.#snapshotProgressTimer);
			this.#snapshotProgressTimer = null;
		}
	}

	/** Surfaces apply failures instead of letting the socket's recv chain swallow them. */
	#applyFrameSafe(frame: HostFrame): void {
		try {
			this.#applyFrame(frame);
		} catch (err) {
			console.warn("collab: failed to apply frame", frame.t, err);
			if (frame.t === "welcome" && !this.#welcomed) {
				this.#end(`failed to apply session snapshot: ${err instanceof Error ? err.message : String(err)}`);
				return;
			}
			this.#pushNotice("error", `failed to apply ${frame.t} frame`);
			this.#commit();
		}
	}

	#applyFrame(frame: HostFrame): void {
		switch (frame.t) {
			case "welcome":
				// A fresh welcome (first join or reconnect) restarts the snapshot.
				// Entries already on screen stay until the new snapshot replaces
				// them once complete, so a resync never blanks the transcript.
				this.#header = frame.header;
				if (frame.entryCount === 0) {
					this.#entries = [];
					this.#publishedEntries = [];
					this.#pendingSnapshot = null;
				} else {
					this.#pendingSnapshot = { entries: [], live: [], total: frame.entryCount };
				}
				this.#state = frame.state;
				this.#agents = [...frame.agents];
				this.#stream = null;
				this.#streamDone = false;
				this.#activeTools = new Map();
				this.#progress = new Map();
				this.#lifecycle = new Map();
				this.#working = frame.state.isStreaming;
				this.#readOnly = frame.readOnly === true;
				// The host replays still-pending requests to writers right after the snapshot.
				this.#uiRequests = [];
				this.#welcomed = true;
				this.#welcomes++;
				this.#clearWelcomeTimer();
				if (frame.entryCount === 0) {
					this.#clearSnapshotProgressTimer();
					this.#phase = "live";
				} else {
					this.#armSnapshotProgressTimer();
				}
				this.#endedReason = null;
				break;
			case "snapshot-chunk": {
				// Buffer fragments and publish the transcript once, when the
				// snapshot completes (as the TUI guest does). Intermediate chunks
				// only advance `loading`.
				const pending = this.#pendingSnapshot;
				if (pending === null) return;
				pending.entries.push(...frame.entries);
				// Complete on `final` or once every promised entry arrived, so a
				// lost final chunk doesn't strand a fully received transcript.
				if (!frame.final && pending.entries.length < pending.total) {
					this.#armSnapshotProgressTimer();
					break;
				}
				this.#entries = pending.entries;
				this.#entries.push(...pending.live);
				this.#publishedEntries = [...this.#entries];
				this.#pendingSnapshot = null;
				this.#clearSnapshotProgressTimer();
				this.#phase = "live";
				break;
			}
			case "entry":
				// The committed row supersedes the finished stream ghost, even when
				// the row is buffered behind an in-flight snapshot.
				if (this.#streamDone && frame.entry.type === "message" && frame.entry.message.role === "assistant") {
					this.#stream = null;
					this.#streamDone = false;
				}
				if (this.#pendingSnapshot !== null) {
					this.#pendingSnapshot.live.push(frame.entry);
					break;
				}
				this.#entries.push(frame.entry);
				this.#publishedEntries = [...this.#entries];
				break;
			case "event":
				this.#applyEvent(frame.event);
				break;
			case "state":
				this.#state = frame.state;
				// Host state is authoritative for liveness in both directions: the
				// payload is built at fire time, so `isStreaming` is never stale.
				this.#working = frame.state.isStreaming;
				if (!frame.state.isStreaming) {
					// Host idle implies no tool can be running, so clear any card
					// pinned by a dropped `tool_execution_end` off this signal.
					this.#activeTools = new Map();
					if (this.#streamDone) {
						this.#stream = null;
						this.#streamDone = false;
					}
				}
				break;
			case "agents":
				this.#agents = [...frame.agents];
				break;
			case "bus":
				if (frame.channel === "task:subagent:progress") {
					const payload = frame.data as SubagentProgressPayload;
					this.#progress = new Map(this.#progress).set(payload.progress.id, payload);
				} else if (frame.channel === "task:subagent:lifecycle") {
					const payload = frame.data as SubagentLifecyclePayload;
					this.#lifecycle = new Map(this.#lifecycle).set(payload.id, payload);
				}
				break;
			case "ui-request":
				if (this.#uiRequests.some(request => request.reqId === frame.request.reqId)) return;
				this.#uiRequests = [...this.#uiRequests, frame.request];
				break;
			case "ui-request-end":
				if (!this.#uiRequests.some(request => request.reqId === frame.reqId)) return;
				this.#uiRequests = this.#uiRequests.filter(request => request.reqId !== frame.reqId);
				break;
			case "transcript": {
				const pending = this.#pendingTranscripts.get(frame.reqId);
				if (pending) {
					this.#pendingTranscripts.delete(frame.reqId);
					clearTimeout(pending.timer);
					pending.resolve(
						frame.error !== undefined
							? { kind: "error", message: frame.error }
							: { kind: "rows", text: frame.text, newSize: frame.newSize },
					);
				}
				break;
			}
			case "bye":
				this.#end(frame.reason);
				return; // #end already committed
			case "error":
				if (!this.#welcomed) {
					// Pre-welcome errors are the host's targeted reply to our
					// hello (e.g. protocol mismatch): no welcome will follow.
					this.#end(frame.message);
					return; // #end already committed
				}
				this.#pushNotice("error", frame.message);
				break;
			default:
				// unknown frame type from a newer host — ignore
				break;
		}
		this.#commit();
	}

	#applyEvent(event: Extract<HostFrame, { t: "event" }>["event"]): void {
		switch (event.type) {
			case "message_start":
			case "message_update":
				if (event.message.role === "assistant") {
					this.#stream = event.message;
					this.#streamDone = false;
				}
				break;
			case "message_end":
				if (event.message.role === "assistant") {
					this.#stream = event.message;
					this.#streamDone = true;
				}
				break;
			case "tool_execution_start": {
				const tool: ActiveTool = {
					toolCallId: event.toolCallId,
					toolName: event.toolName,
					args: event.args,
					intent: event.intent,
					startedAt: Date.now(),
				};
				this.#activeTools = new Map(this.#activeTools).set(event.toolCallId, tool);
				break;
			}
			case "tool_execution_update": {
				const existing = this.#activeTools.get(event.toolCallId);
				const tool: ActiveTool = existing
					? { ...existing, partialResult: event.partialResult }
					: {
							toolCallId: event.toolCallId,
							toolName: event.toolName,
							args: event.args,
							partialResult: event.partialResult,
							startedAt: Date.now(),
						};
				this.#activeTools = new Map(this.#activeTools).set(event.toolCallId, tool);
				break;
			}
			case "tool_execution_end": {
				const next = new Map(this.#activeTools);
				next.delete(event.toolCallId);
				this.#activeTools = next;
				break;
			}
			case "agent_start":
				this.#working = true;
				break;
			case "agent_end":
				this.#working = false;
				break;
			case "notice":
				this.#pushNotice(event.level, event.message);
				break;
			case "auto_retry_start":
				this.#pushNotice("info", `retry ${event.attempt}/${event.maxAttempts}: ${event.errorMessage}`);
				break;
			case "auto_retry_end":
				if (!event.success) this.#pushNotice("error", event.finalError ?? "retry failed");
				break;
			case "auto_compaction_start":
				this.#pushNotice("info", `compacting context (${event.reason})`);
				break;
			case "auto_compaction_end":
				if (!event.skipped) {
					this.#pushNotice(
						"info",
						event.aborted
							? "compaction aborted"
							: event.errorMessage
								? `compaction failed: ${event.errorMessage}`
								: "context compacted",
					);
				}
				break;
			default:
				// turn_start/turn_end/thinking_level_changed/unknown — ignore
				break;
		}
	}

	#pushNotice(level: Notice["level"], message: string): void {
		const notice: Notice = { id: ++this.#noticeSeq, level, message, at: Date.now() };
		const next = [...this.#notices, notice];
		if (next.length > MAX_NOTICES) next.splice(0, next.length - MAX_NOTICES);
		this.#notices = next;
	}

	#buildSnapshot(): GuestSnapshot {
		if (this.#messagesSource !== this.#publishedEntries) {
			this.#messagesSource = this.#publishedEntries;
			const messages: WireMessage[] = [];
			for (const entry of this.#publishedEntries) if (entry.type === "message") messages.push(entry.message);
			this.#publishedMessages = messages;
		}
		return {
			phase: this.#phase,
			endedReason: this.#endedReason,
			header: this.#header,
			// Publish the cached array: identical reference until an
			// entry-mutating frame replaces it, so non-entry frames
			// (streaming updates, state, bus) don't invalidate entry-identity
			// consumers per token.
			entries: this.#publishedEntries,
			messages: this.#publishedMessages,
			state: this.#state,
			agents: this.#agents,
			progress: this.#progress,
			lifecycle: this.#lifecycle,
			stream: this.#stream,
			streamDone: this.#streamDone,
			activeTools: this.#activeTools,
			working: this.#working,
			readOnly: this.#readOnly,
			uiRequests: this.#uiRequests,
			notices: this.#notices,
			loading: this.#pendingSnapshot && {
				received: this.#pendingSnapshot.entries.length,
				total: this.#pendingSnapshot.total,
			},
		};
	}

	#commit(): void {
		this.#snapshot = this.#buildSnapshot();
		for (const listener of this.#listeners) listener();
	}
}
