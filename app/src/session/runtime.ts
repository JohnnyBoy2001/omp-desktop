/**
 * Live-session runtime: one Collab guest per opened live session (keyed by registry
 * `instanceId`), joined lazily through the host's `session.link`, kept in an LRU of at most
 * {@link MAX_JOINED} sessions.
 *
 * Recovery: a registry generation/sessionId change, a guest that ends, or a guest stuck
 * reconnecting longer than {@link RECONNECT_GRACE_MS} triggers a fresh link + join. The old
 * guest's snapshot stays on screen until the replacement's snapshot is complete, then the two
 * swap atomically. Failed link fetches/joins back off ({@link RETRY_DELAYS_MS}).
 *
 * Rendering: guests publish a new snapshot per frame (every streamed token). The runtime
 * coalesces those into at most one view publication per animation frame, so React sees ≤60
 * updates/s regardless of the token rate, and none while the window is hidden.
 */
import { connect, type GuestClient, type GuestSnapshot, type Notice } from "@omp-desktop/collab-client";
import { bridgeCall, host, HostError, type LiveSession } from "../host";
import type { SubagentsGetResult } from "./bridge";

const DISPLAY_NAME = "OMP Desktop";
/** Joined sessions kept warm (LRU). */
export const MAX_JOINED = 8;
/** A guest still `reconnecting` after this long is presumed to be in a dead room. */
const RECONNECT_GRACE_MS = 4_000;
const RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
const MAX_LOCAL_NOTICES = 20;

export type ConnectionStatus = "idle" | "joining" | "live" | "reconnecting" | "error" | "gone";

export interface SessionRuntimeView {
	status: ConnectionStatus;
	/** Snapshot on screen: the displayed guest's, kept through a rejoin until the fresh one is live. */
	snapshot: GuestSnapshot | null;
	/** Guest whose snapshot is displayed (ask answers, agent commands, subagent transcripts). */
	client: GuestClient | null;
	/** Collab mutations allowed: displayed guest live, control access, process still registered. */
	canMutate: boolean;
	/** Last join failure, shown while retrying. */
	error: string | null;
	/** Collab notices of the displayed guest merged with runtime-local notices, oldest first. */
	notices: readonly Notice[];
}

interface Attached {
	client: GuestClient;
	/** Registry generation the link was minted for. */
	generation: number;
	/** Distinguishes notice ids of successive guests. */
	seq: number;
	/** `client.welcomeCount` the bridge subagent seed was requested for (0 = none yet); see {@link SessionRuntime#seedSubagents}. */
	seededWelcome: number;
	unsubscribe: () => void;
}

interface SessionLink {
	url: string;
	access: "view" | "control";
	generation: number;
}

const EMPTY_NOTICES: readonly Notice[] = [];

export class SessionRuntime {
	readonly instanceId: string;
	readonly #listeners = new Set<() => void>();
	#view: SessionRuntimeView = {
		status: "idle",
		snapshot: null,
		client: null,
		canMutate: false,
		error: null,
		notices: EMPTY_NOTICES,
	};
	#current: Attached | null = null;
	#pending: Attached | null = null;
	#attachSeq = 0;
	/** Incremented per join attempt; stale link fetches compare against it. */
	#joinSeq = 0;
	#linking = false;
	#attempt = 0;
	#retryTimer: number | null = null;
	#graceTimer: number | null = null;
	#frame: number | null = null;
	#error: string | null = null;
	#gone = false;
	#disposed = false;
	#wanted = false;
	#row: LiveSession | null = null;
	#localNotices: readonly Notice[] = EMPTY_NOTICES;
	#localNoticeSeq = 0;
	#mergedNotices: { client: readonly Notice[]; local: readonly Notice[]; merged: readonly Notice[] } = {
		client: EMPTY_NOTICES,
		local: EMPTY_NOTICES,
		merged: EMPTY_NOTICES,
	};

	constructor(instanceId: string) {
		this.instanceId = instanceId;
	}

	/** `useSyncExternalStore` subscribe (bound). */
	readonly subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	};

	/** `useSyncExternalStore` snapshot (bound); changes at most once per animation frame. */
	readonly getView = (): SessionRuntimeView => this.#view;

	/** The view wants this session: join if nothing is joined or joining. */
	open(): void {
		this.#wanted = true;
		if (this.#current === null && this.#pending === null) this.#join();
	}

	/** Registry row for this instance (`undefined` once the process is gone). */
	updateRegistry(row: LiveSession | undefined): void {
		if (this.#disposed) return;
		if (row === undefined) {
			if (!this.#gone) {
				this.#gone = true;
				this.#cancelJoin();
				this.#closePending();
				this.#schedulePublish();
			}
			return;
		}
		const previous = this.#row;
		this.#row = row;
		// A bridge that (re)connected may hold subagent data the guests could not get yet: seed again (fills gaps only).
		if (row.bridge !== null && previous?.bridge == null) {
			for (const attached of [this.#current, this.#pending]) {
				if (attached === null) continue;
				attached.seededWelcome = 0;
				this.#seedSubagents(attached);
			}
		}
		if (this.#gone) {
			this.#gone = false;
			this.#schedulePublish();
		}
		if (!this.#wanted || row.status !== "live" || !row.relayConnected) return;
		const joined = this.#pending ?? this.#current;
		// Generations only grow; a lagging registry row must not bounce a fresh join.
		const rotated =
			joined !== null &&
			(row.generation > joined.generation || (previous !== null && previous.sessionId !== row.sessionId));
		// A displayed guest whose room ended while the row was missing (its rejoin was skipped as `gone`).
		const stale =
			joined !== null && joined === this.#current && !this.#linking && joined.client.getSnapshot().phase === "ended";
		if (rotated || stale) this.#rejoin();
		// Wanted but nothing joined or joining (first row after a reload, row back after a gap,
		// relay reconnected, waiting out a retry): join now.
		else if (joined === null && !this.#linking) this.#join();
	}

	/** Runtime-local notice (bridge failures, fallbacks), shown alongside collab notices. */
	notify(level: Notice["level"], message: string): void {
		const notice: Notice = { id: -++this.#localNoticeSeq, level, message, at: Date.now() };
		const next = [...this.#localNotices, notice];
		if (next.length > MAX_LOCAL_NOTICES) next.splice(0, next.length - MAX_LOCAL_NOTICES);
		this.#localNotices = next;
		this.#schedulePublish();
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#cancelJoin();
		this.#clearGrace();
		if (this.#frame !== null) cancelAnimationFrame(this.#frame);
		this.#frame = null;
		this.#closePending();
		if (this.#current !== null) {
			this.#current.unsubscribe();
			this.#current.client.close();
			this.#current = null;
		}
		this.#listeners.clear();
	}

	#join(): void {
		if (this.#linking || this.#disposed || this.#gone) return;
		// A host-started omp that hasn't registered yet has no room to link; its live row
		// (`updateRegistry`) starts the join.
		if (this.#row?.status === "starting") return;
		this.#clearRetry();
		this.#linking = true;
		const seq = ++this.#joinSeq;
		this.#schedulePublish();
		void host
			.call<SessionLink>("session.link", { instanceId: this.instanceId })
			.then(link => {
				if (seq !== this.#joinSeq || this.#disposed || this.#gone) return;
				// The link carries the room key: it is never stored beyond this call or logged.
				const client = connect(link.url, { displayName: DISPLAY_NAME });
				this.#attach(client, link.generation);
			})
			.catch((err: unknown) => {
				if (seq !== this.#joinSeq || this.#disposed) return;
				this.#error = err instanceof Error ? err.message : String(err);
				this.#scheduleRetry();
			})
			.finally(() => {
				if (seq !== this.#joinSeq) return;
				this.#linking = false;
				this.#schedulePublish();
			});
	}

	/** Fresh link + join while the current guest stays displayed. */
	#rejoin(): void {
		if (this.#disposed || this.#gone) return;
		this.#closePending();
		this.#cancelJoin();
		this.#join();
	}

	#cancelJoin(): void {
		this.#joinSeq++;
		this.#linking = false;
		this.#clearRetry();
	}

	#attach(client: GuestClient, generation: number): void {
		const attached: Attached = { client, generation, seq: ++this.#attachSeq, seededWelcome: 0, unsubscribe: () => {} };
		attached.unsubscribe = client.onChange(() => this.#onClientChange(attached));
		if (this.#current === null) this.#current = attached;
		else {
			this.#closePending();
			this.#pending = attached;
		}
		this.#onClientChange(attached);
	}

	#onClientChange(attached: Attached): void {
		const phase = attached.client.getSnapshot().phase;
		this.#seedSubagents(attached);
		if (attached === this.#pending) {
			if (phase === "live") {
				const old = this.#current;
				this.#current = attached;
				this.#pending = null;
				if (old !== null) {
					old.unsubscribe();
					old.client.close();
				}
				this.#joined();
			} else if (phase === "ended") {
				this.#closePending();
				this.#error = attached.client.getSnapshot().endedReason ?? "join failed";
				this.#scheduleRetry();
			}
		} else if (attached === this.#current) {
			if (phase === "live") this.#joined();
			else if (phase === "reconnecting") {
				if (this.#graceTimer === null) {
					this.#graceTimer = window.setTimeout(() => {
						this.#graceTimer = null;
						if (this.#current === attached && attached.client.getSnapshot().phase === "reconnecting") this.#rejoin();
					}, RECONNECT_GRACE_MS);
				}
			} else if (phase === "ended") {
				this.#clearGrace();
				if (this.#pending === null && !this.#linking) {
					this.#error = attached.client.getSnapshot().endedReason;
					// Room ended (rotation, host restart): a fresh link is the only way back in.
					if (this.#retryTimer === null) this.#rejoin();
				}
			}
		}
		this.#schedulePublish();
	}

	#joined(): void {
		this.#attempt = 0;
		this.#error = null;
		this.#clearGrace();
		this.#clearRetry();
	}

	/**
	 * Once per welcome (which clears the guest's subagent maps), seed `progress`/`lifecycle` from the bridge's
	 * `subagents.get` cache: the Collab host never replays bus frames, so agents that ran before this guest joined
	 * would have no metrics. The guest fills only ids it has no live data for. A bridge without the method (older than
	 * `subagents.get`) or a failed call seeds nothing; a later welcome or bridge reconnect tries again.
	 */
	#seedSubagents(attached: Attached): void {
		const welcome = attached.client.welcomeCount;
		if (welcome === 0 || welcome === attached.seededWelcome || !this.#row?.bridge || this.#disposed) return;
		attached.seededWelcome = welcome;
		bridgeCall<SubagentsGetResult>(this.instanceId, "subagents.get").then(
			result => attached.client.seedSubagents(welcome, result.progress, result.lifecycle),
			(err: unknown) => {
				if (!(err instanceof HostError && err.code === "unknown_method")) {
					console.warn("subagents.get failed", err instanceof Error ? err.message : String(err));
				}
			},
		);
	}

	#closePending(): void {
		if (this.#pending === null) return;
		this.#pending.unsubscribe();
		this.#pending.client.close();
		this.#pending = null;
	}

	#scheduleRetry(): void {
		if (this.#disposed || this.#gone || this.#retryTimer !== null) return;
		const delay = RETRY_DELAYS_MS[Math.min(this.#attempt, RETRY_DELAYS_MS.length - 1)];
		this.#attempt++;
		this.#retryTimer = window.setTimeout(() => {
			this.#retryTimer = null;
			this.#join();
		}, delay);
		this.#schedulePublish();
	}

	#clearRetry(): void {
		if (this.#retryTimer !== null) {
			window.clearTimeout(this.#retryTimer);
			this.#retryTimer = null;
		}
	}

	#clearGrace(): void {
		if (this.#graceTimer !== null) {
			window.clearTimeout(this.#graceTimer);
			this.#graceTimer = null;
		}
	}

	#schedulePublish(): void {
		if (this.#frame !== null || this.#disposed) return;
		this.#frame = requestAnimationFrame(() => {
			this.#frame = null;
			this.#view = this.#buildView();
			for (const listener of this.#listeners) listener();
		});
	}

	#buildView(): SessionRuntimeView {
		const current = this.#current;
		const snapshot = current?.client.getSnapshot() ?? null;
		let status: ConnectionStatus;
		if (this.#gone) status = "gone";
		else if (snapshot === null) status = this.#linking || this.#pending !== null ? "joining" : this.#error ? "error" : "idle";
		else if (this.#pending !== null || this.#linking || this.#retryTimer !== null) {
			status = snapshot.entries.length > 0 || snapshot.phase === "live" ? "reconnecting" : "joining";
		} else if (snapshot.phase === "live") status = "live";
		else if (snapshot.phase === "reconnecting" || snapshot.phase === "ended") status = "reconnecting";
		else status = "joining";
		const clientNotices = snapshot?.notices ?? EMPTY_NOTICES;
		return {
			status,
			snapshot,
			client: current?.client ?? null,
			canMutate: status === "live" && snapshot !== null && !snapshot.readOnly,
			error: this.#error,
			notices: this.#mergeNotices(clientNotices, current?.seq ?? 0),
		};
	}

	#mergeNotices(client: readonly Notice[], seq: number): readonly Notice[] {
		const cache = this.#mergedNotices;
		if (cache.client === client && cache.local === this.#localNotices) return cache.merged;
		const merged = [
			// Guest notice ids restart per guest; namespace them by attach sequence.
			...client.map(notice => ({ ...notice, id: seq * 1_000_000 + notice.id })),
			...this.#localNotices,
		].sort((a, b) => a.at - b.at);
		this.#mergedNotices = { client, local: this.#localNotices, merged };
		return merged;
	}
}

/** All joined sessions, most recently opened last. */
class SessionRuntimeRegistry {
	readonly #runtimes = new Map<string, SessionRuntime>();
	readonly #rows = new Map<string, LiveSession>();

	/** Runtime for an instance, created idle on first use (no join until {@link acquire}). */
	runtimeFor(instanceId: string): SessionRuntime {
		let runtime = this.#runtimes.get(instanceId);
		if (runtime === undefined) {
			runtime = new SessionRuntime(instanceId);
			this.#runtimes.set(instanceId, runtime);
			const row = this.#rows.get(instanceId);
			if (row !== undefined) runtime.updateRegistry(row);
		}
		return runtime;
	}

	/** The view shows this session: mark most recently used, evict beyond {@link MAX_JOINED}, join lazily. */
	acquire(instanceId: string): void {
		const runtime = this.runtimeFor(instanceId);
		this.#runtimes.delete(instanceId);
		this.#runtimes.set(instanceId, runtime);
		for (const [id, stale] of this.#runtimes) {
			if (this.#runtimes.size <= MAX_JOINED) break;
			if (id === instanceId) continue;
			stale.dispose();
			this.#runtimes.delete(id);
		}
		runtime.open();
	}

	/** Registry update (from the host's `sessions.changed`); departed sessions not on screen are dropped. */
	applyLive(live: readonly LiveSession[], shownInstanceId: string | null): void {
		this.#rows.clear();
		for (const row of live) this.#rows.set(row.instanceId, row);
		for (const [id, runtime] of this.#runtimes) {
			const row = this.#rows.get(id);
			if (row === undefined && id !== shownInstanceId) {
				runtime.dispose();
				this.#runtimes.delete(id);
			} else runtime.updateRegistry(row);
		}
	}
}

export const sessionRuntimes = new SessionRuntimeRegistry();
