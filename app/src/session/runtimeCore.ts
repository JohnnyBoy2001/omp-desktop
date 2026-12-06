/**
 * Live-session runtime core: one Collab guest per opened live session (keyed by registry `instanceId`), joined
 * through the host's `session.link`. Independent of Tauri, the DOM and React: everything external comes in through
 * {@link RuntimeDeps} (wired up by `runtime.ts`; unit-tested by `runtimeCore.test.ts` under `node --test`).
 *
 * Recovery. A fresh link + join (a *pending* guest, while the current guest's snapshot stays on screen until the
 * replacement's snapshot is complete, then the two swap atomically) is needed only on a registry generation/sessionId
 * change (rotation), a current guest that ended, or a current guest stuck `reconnecting` (zombie room) for
 * {@link RECONNECT_GRACE_MS}. A same-generation relay drop needs none: the guest re-hellos on its own. So:
 * - The grace timer runs only while the current guest is `reconnecting` with no snapshot streaming, the registry row
 *   is `live` with omp's relay link up (`relayConnected`), and no join is outstanding (link fetch, pending guest,
 *   retry wait, deferred join). It restarts from the moment those hold again (relay back, snapshot done).
 * - No `session.link` while the row says omp's relay link is down: the join is deferred until the row reports it up.
 * - A pending/link for the same generation and sessionId as the current guest (pure recovery) is cancelled once the
 *   current guest is `live` again; a rotation pending is kept until it swaps in.
 * - Failed link fetches/joins back off ({@link RETRY_DELAYS_MS}); nothing else bypasses the wait.
 *
 * Rendering: guests publish a new snapshot per frame (every streamed token). The runtime coalesces those into at most
 * one view publication per animation frame, so React sees ≤60 updates/s regardless of the token rate.
 *
 * Diagnostics: transitions go to {@link RuntimeDeps.log} (the GUI log); never the link, room id/key or tokens.
 */
import type {
	ConnectionEvent,
	ConnectionPhase,
	GuestClient,
	GuestClientOptions,
	GuestSnapshot,
	Notice,
	SubagentLifecyclePayload,
	SubagentProgressPayload,
} from "@omp-desktop/collab-client";
import type { LiveSession } from "../host/types.ts";

const DISPLAY_NAME = "OMP Desktop";
/** A guest still `reconnecting` this long (relay up, nothing streaming, no join outstanding) is presumed to be in a dead room. */
export const RECONNECT_GRACE_MS = 4_000;
export const RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 5_000, 10_000, 30_000];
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

/** Host `session.link` result. */
export interface SessionLink {
	url: string;
	access: "view" | "control";
	generation: number;
}

/** Out-of-band subagent data to seed a guest with (bridge `subagents.get`). */
export interface SubagentSeed {
	progress: readonly SubagentProgressPayload[];
	lifecycle: readonly SubagentLifecyclePayload[];
}

export type RuntimeLogValue = string | number | boolean | null | undefined;

export interface RuntimeDeps {
	/** Host `session.link`. The link carries the room key: it is never stored beyond the connect or logged. */
	link(instanceId: string): Promise<SessionLink>;
	/** Opens a Collab guest on a link. */
	connect(url: string, options: GuestClientOptions): GuestClient;
	/** Bridge `subagents.get`; null when there is nothing to seed (no such method, failed call). Never rejects. */
	subagents(instanceId: string): Promise<SubagentSeed | null>;
	setTimer(callback: () => void, ms: number): number;
	clearTimer(handle: number): void;
	requestFrame(callback: () => void): number;
	cancelFrame(handle: number): void;
	/** Monotonic milliseconds (durations in log lines). */
	now(): number;
	/** Diagnostics line; fire-and-forget. */
	log(event: string, fields: Record<string, RuntimeLogValue>): void;
}

/** Why a join was started (logged; `rotate` joins are never cancelled as redundant). */
export type JoinReason = "open" | "registry" | "rotate" | "ended" | "grace" | "retry";

/** The outstanding join: from its link fetch (or deferral) through its pending guest and retry waits. */
interface JoinTarget {
	why: JoinReason;
	/**
	 * Registry generation when the join started (0: no row yet), then the link's generation once fetched. The row's
	 * value is provisional: the host may mint the link for a newer generation than the (debounced) row shows.
	 */
	generation: number;
	/** The link reply arrived: {@link generation} is the room's. */
	resolved: boolean;
	/** Registry sessionId when the join started (null: unknown; filled from the first row of its generation). */
	sessionId: string | null;
}

interface Attached {
	client: GuestClient;
	/** Registry generation the link was minted for. */
	generation: number;
	/** Registry sessionId when the link was requested (null: unknown; filled from the first row of its generation). */
	sessionId: string | null;
	/** Distinguishes notice ids of successive guests. */
	seq: number;
	/** `client.welcomeCount` the bridge subagent seed was requested for (0 = none yet); see {@link SessionRuntime#seedSubagents}. */
	seededWelcome: number;
	/** `client.welcomeCount` last logged. */
	loggedWelcome: number;
	/** Phase seen at the last change. */
	phase: ConnectionPhase | null;
	/** The guest has been `live` at least once. */
	wasLive: boolean;
	/** When the guest was created or last left `live` ({@link RuntimeDeps.now}). */
	offlineSince: number;
	unsubscribe: () => void;
}

const EMPTY_NOTICES: readonly Notice[] = [];

export class SessionRuntime {
	readonly instanceId: string;
	readonly #deps: RuntimeDeps;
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
	/** A join waits for omp's relay link to come back (`relayConnected`). */
	#deferred = false;
	/** The outstanding join, if any (see {@link JoinTarget}). */
	#target: JoinTarget | null = null;
	#attempt = 0;
	#retryTimer: number | null = null;
	#graceTimer: number | null = null;
	/** Last logged reason the grace could not run (one `skipped` line per reason and episode). */
	#graceBlockLogged: string | null = null;
	#frame: number | null = null;
	#error: string | null = null;
	#gone = false;
	#disposed = false;
	#wanted = false;
	#row: LiveSession | null = null;
	#openedAt: number | null = null;
	#lastLinkMs: number | null = null;
	#firstLiveLogged = false;
	#localNotices: readonly Notice[] = EMPTY_NOTICES;
	#localNoticeSeq = 0;
	#mergedNotices: { client: readonly Notice[]; local: readonly Notice[]; merged: readonly Notice[] } = {
		client: EMPTY_NOTICES,
		local: EMPTY_NOTICES,
		merged: EMPTY_NOTICES,
	};

	constructor(instanceId: string, deps: RuntimeDeps) {
		this.instanceId = instanceId;
		this.#deps = deps;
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
		if (this.#openedAt === null) this.#openedAt = this.#deps.now();
		if (this.#current === null && this.#pending === null) this.#join("open");
	}

	/** Registry row for this instance (`undefined` once the process is gone). */
	updateRegistry(row: LiveSession | undefined): void {
		if (this.#disposed) return;
		if (row === undefined) {
			if (!this.#gone) {
				this.#gone = true;
				this.#cancelJoin();
				this.#closePending();
				this.#syncGrace();
				this.#schedulePublish();
			}
			return;
		}
		const previous = this.#row;
		this.#row = row;
		if (previous !== null && previous.relayConnected !== row.relayConnected) {
			this.#log("registry.relay", { relayConnected: row.relayConnected });
		}
		// A bridge that (re)connected may hold subagent data the guests could not get yet: seed again (fills gaps only).
		if (row.bridge !== null && previous?.bridge == null) {
			for (const attached of [this.#current, this.#pending]) {
				if (attached === null) continue;
				attached.seededWelcome = 0;
				this.#seedSubagents(attached);
			}
		}
		// A join started before the first row (open() right after a reload) learns its session from it, so a later
		// sessionId change under the same generation is still a rotation.
		for (const identity of [this.#current, this.#pending, this.#target]) {
			if (identity !== null && identity.sessionId === null && (identity.generation === row.generation || identity.generation === 0)) {
				identity.sessionId = row.sessionId;
			}
		}
		if (this.#gone) {
			this.#gone = false;
			this.#schedulePublish();
		}
		if (this.#wanted && row.status === "live" && row.relayConnected) this.#reconcile(row);
		this.#syncGrace();
	}

	/** Notice a rotation, a displayed guest left ended, or a join waiting for the row (omp's relay link up, row live). */
	#reconcile(row: LiveSession): void {
		const joined = this.#pending ?? this.#current;
		// Generations only grow; a lagging registry row must not bounce a fresh join.
		const knownGeneration = Math.max(joined?.generation ?? 0, this.#target?.generation ?? 0);
		const knownSession = this.#target?.sessionId ?? joined?.sessionId ?? null;
		const sessionChanged = knownSession !== null && row.sessionId !== null && row.sessionId !== knownSession;
		const rotated = joined !== null && (row.generation > knownGeneration || sessionChanged);
		// A displayed guest whose room ended while the row was missing or omp's relay link was down.
		const stale =
			joined !== null &&
			joined === this.#current &&
			!this.#linking &&
			this.#retryTimer === null &&
			joined.client.getSnapshot().phase === "ended";
		if (rotated) {
			this.#log("registry.rotate", { fromGen: knownGeneration, toGen: row.generation, sessionChanged });
			this.#rejoin("rotate");
		} else if (stale) this.#rejoin("ended");
		// Wanted but nothing joined or joining (first row after a reload, row back after a gap, waiting out a
		// retry), or a join deferred while omp's relay link was down: join now.
		else if (this.#deferred || (joined === null && !this.#linking)) this.#join(this.#target?.why ?? "registry");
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
		if (this.#frame !== null) this.#deps.cancelFrame(this.#frame);
		this.#frame = null;
		this.#closePending();
		if (this.#current !== null) {
			this.#current.unsubscribe();
			this.#current.client.close();
			this.#current = null;
		}
		this.#listeners.clear();
	}

	#join(why: JoinReason): void {
		if (this.#linking || this.#disposed || this.#gone) return;
		const row = this.#row;
		// A host-started omp that hasn't registered yet has no room to link; its live row
		// (`updateRegistry`) starts the join.
		if (row?.status === "starting") {
			this.#target = null;
			return;
		}
		this.#clearRetry();
		this.#target = { why, generation: row?.generation ?? 0, resolved: false, sessionId: row?.sessionId ?? null };
		// omp's relay link is down: its room refuses guests until it is back (`updateRegistry` resumes the join).
		if (row !== null && !row.relayConnected) {
			if (!this.#deferred) this.#log("runtime.link", { action: "defer", why });
			this.#deferred = true;
			this.#schedulePublish();
			return;
		}
		this.#deferred = false;
		this.#linking = true;
		const seq = ++this.#joinSeq;
		const started = this.#deps.now();
		this.#log("runtime.link", { action: "start", why });
		this.#schedulePublish();
		void this.#deps
			.link(this.instanceId)
			.then(link => {
				if (seq !== this.#joinSeq || this.#disposed || this.#gone) return;
				const linkMs = Math.round(this.#deps.now() - started);
				this.#lastLinkMs = linkMs;
				this.#log("runtime.link", { action: "ok", why, ms: linkMs }, link.generation);
				const target = this.#target;
				if (target !== null) {
					target.generation = link.generation;
					target.resolved = true;
				}
				// The current guest recovered while the link was fetched, and the link is for its own room: not needed.
				if (target !== null && this.#current?.client.getSnapshot().phase === "live" && this.#isRecovery(target)) {
					this.#log("runtime.pending", { action: "cancel-redundant", why: target.why }, link.generation);
					this.#target = null;
					this.#joined();
					return;
				}
				const sessionId = target?.sessionId ?? null;
				let attached: Attached | null = null;
				// The link carries the room key: it is never stored beyond this call or logged.
				const client = this.#deps.connect(link.url, {
					displayName: DISPLAY_NAME,
					onConnection: event => this.#logConnection(attached, link.generation, event),
				});
				attached = this.#attach(client, link.generation, sessionId);
			})
			.catch((err: unknown) => {
				if (seq !== this.#joinSeq || this.#disposed) return;
				this.#error = err instanceof Error ? err.message : String(err);
				this.#log("runtime.link", { action: "error", error: errorCode(err), why, ms: Math.round(this.#deps.now() - started) });
				this.#scheduleRetry();
			})
			.finally(() => {
				if (seq !== this.#joinSeq) return;
				this.#linking = false;
				this.#syncGrace();
				this.#schedulePublish();
			});
	}

	/** Fresh link + join while the current guest stays displayed. */
	#rejoin(why: JoinReason): void {
		if (this.#disposed || this.#gone) return;
		this.#closePending();
		this.#cancelJoin();
		this.#join(why);
	}

	/** Drops the outstanding join's link fetch, deferral and retry wait (not its pending guest). */
	#cancelJoin(): void {
		this.#joinSeq++;
		this.#linking = false;
		this.#deferred = false;
		this.#target = null;
		this.#clearRetry();
	}

	#attach(client: GuestClient, generation: number, sessionId: string | null): Attached {
		const attached: Attached = {
			client,
			generation,
			sessionId,
			seq: ++this.#attachSeq,
			seededWelcome: 0,
			loggedWelcome: 0,
			phase: null,
			wasLive: false,
			offlineSince: this.#deps.now(),
			unsubscribe: () => {},
		};
		attached.unsubscribe = client.onChange(() => this.#onClientChange(attached));
		if (this.#current === null) {
			this.#current = attached;
			this.#target = null;
		} else {
			this.#closePending();
			this.#pending = attached;
		}
		this.#onClientChange(attached);
		return attached;
	}

	#onClientChange(attached: Attached): void {
		const snapshot = attached.client.getSnapshot();
		const phase = snapshot.phase;
		this.#trackGuest(attached, snapshot);
		this.#seedSubagents(attached);
		if (attached === this.#pending) {
			if (phase === "live") {
				const old = this.#current;
				this.#log("runtime.pending", { action: "swap", why: this.#target?.why }, attached.generation);
				this.#current = attached;
				this.#pending = null;
				this.#target = null;
				if (old !== null) {
					old.unsubscribe();
					old.client.close();
				}
				this.#joined();
			} else if (phase === "ended") {
				this.#error = snapshot.endedReason ?? "join failed";
				this.#log("runtime.pending", { action: "ended", why: this.#error }, attached.generation);
				this.#closePending();
				this.#scheduleRetry();
			}
		} else if (attached === this.#current) {
			if (phase === "live") {
				// The current guest recovered by itself: a join for the same room is no longer needed. A link still in
				// flight is left to its reply, whose generation may show a rotation the registry row has not yet.
				const target = this.#target;
				if (target !== null && this.#isRecovery(target) && (target.resolved || !this.#linking)) {
					this.#log("runtime.pending", { action: "cancel-redundant", why: target.why });
					this.#closePending();
					this.#cancelJoin();
				}
				this.#joined();
			} else if (phase === "ended") {
				if (this.#pending === null && !this.#linking) {
					this.#error = snapshot.endedReason;
					// Room ended (rotation, host restart): a fresh link is the only way back in.
					if (this.#retryTimer === null && !this.#deferred) this.#rejoin("ended");
				}
			}
		}
		this.#syncGrace();
		this.#schedulePublish();
	}

	/** The displayed guest is live: reset failure state unless a rotation join is still outstanding. */
	#joined(): void {
		if (this.#target !== null) return;
		this.#attempt = 0;
		this.#error = null;
		this.#clearRetry();
	}

	/** The join is for the room the current guest is in (same generation and sessionId): a pure recovery. */
	#isRecovery(target: JoinTarget): boolean {
		const current = this.#current;
		if (current === null || target.generation > current.generation) return false;
		return current.sessionId === null || target.sessionId === null || target.sessionId === current.sessionId;
	}

	/** Logs welcomes and returns to `live` of a guest. */
	#trackGuest(attached: Attached, snapshot: GuestSnapshot): void {
		const welcomes = attached.client.welcomeCount;
		if (welcomes !== attached.loggedWelcome) {
			attached.loggedWelcome = welcomes;
			this.#log(
				"collab.welcome",
				{ role: this.#role(attached), welcomeCount: welcomes, total: snapshot.loading?.total ?? snapshot.entries.length },
				attached.generation,
			);
		}
		if (snapshot.phase === attached.phase) return;
		const now = this.#deps.now();
		if (snapshot.phase === "live") {
			attached.wasLive = true;
			if (!this.#firstLiveLogged) {
				this.#firstLiveLogged = true;
				this.#log(
					"session.loaded",
					{
						totalMs: Math.round(now - (this.#openedAt ?? attached.offlineSince)),
						linkMs: this.#lastLinkMs ?? undefined,
						snapshotMs: Math.round(now - attached.offlineSince),
						entries: snapshot.entries.length,
					},
					attached.generation,
				);
			}
			this.#log("collab.live", { role: this.#role(attached), ms: Math.round(now - attached.offlineSince) }, attached.generation);
		} else if (attached.phase === "live") attached.offlineSince = now;
		attached.phase = snapshot.phase;
	}

	#role(attached: Attached | null): "current" | "pending" | "closed" {
		if (attached === null) return this.#current === null ? "current" : "pending";
		return attached === this.#current ? "current" : attached === this.#pending ? "pending" : "closed";
	}

	#logConnection(attached: Attached | null, generation: number, event: ConnectionEvent): void {
		if (event.kind === "open") {
			this.#log("collab.open", { role: this.#role(attached), attempt: event.attempt }, generation);
			return;
		}
		this.#log(
			"collab.close",
			{
				role: this.#role(attached),
				code: event.code,
				reason: event.reason,
				wasClean: event.wasClean,
				willRetry: event.willRetry,
				delayMs: event.delayMs,
				attempt: event.attempt,
			},
			generation,
		);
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
		void this.#deps.subagents(this.instanceId).then(seed => {
			if (seed !== null) attached.client.seedSubagents(welcome, seed.progress, seed.lifecycle);
		});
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
		this.#log("runtime.retry", { delayMs: delay, attempt: this.#attempt });
		this.#retryTimer = this.#deps.setTimer(() => {
			this.#retryTimer = null;
			this.#join("retry");
		}, delay);
		this.#schedulePublish();
	}

	#clearRetry(): void {
		if (this.#retryTimer !== null) {
			this.#deps.clearTimer(this.#retryTimer);
			this.#retryTimer = null;
		}
	}

	/** Why the reconnect grace may not run now; null when it may. */
	#graceBlocker(): string | null {
		if (this.#disposed || this.#gone) return "gone";
		const current = this.#current;
		if (current === null) return "no-guest";
		const snapshot = current.client.getSnapshot();
		if (snapshot.phase !== "reconnecting") return snapshot.phase;
		if (snapshot.loading !== null) return "loading";
		const row = this.#row;
		if (row === null || row.status !== "live") return "row-not-live";
		if (!row.relayConnected) return "relay-down";
		if (this.#pending !== null || this.#linking || this.#retryTimer !== null || this.#deferred) return "pending";
		return null;
	}

	/** Arms the grace when it may run (from now), cancels it when it may not. */
	#syncGrace(): void {
		const blocker = this.#graceBlocker();
		if (blocker === null) {
			this.#graceBlockLogged = null;
			if (this.#graceTimer !== null) return;
			this.#graceTimer = this.#deps.setTimer(() => this.#graceFired(), RECONNECT_GRACE_MS);
			this.#log("runtime.grace", { action: "armed" });
			return;
		}
		const reconnecting = this.#current?.client.getSnapshot().phase === "reconnecting";
		if (this.#graceTimer !== null) {
			this.#clearGrace();
			this.#log("runtime.grace", { action: "skipped", why: blocker });
			this.#graceBlockLogged = reconnecting ? blocker : null;
		} else if (!reconnecting) this.#graceBlockLogged = null;
		else if (blocker !== this.#graceBlockLogged) {
			this.#log("runtime.grace", { action: "skipped", why: blocker });
			this.#graceBlockLogged = blocker;
		}
	}

	#graceFired(): void {
		this.#graceTimer = null;
		const blocker = this.#graceBlocker();
		if (blocker !== null) {
			this.#log("runtime.grace", { action: "skipped", why: blocker });
			return;
		}
		this.#log("runtime.grace", { action: "fired" });
		this.#rejoin("grace");
	}

	#clearGrace(): void {
		if (this.#graceTimer !== null) {
			this.#deps.clearTimer(this.#graceTimer);
			this.#graceTimer = null;
		}
	}

	#schedulePublish(): void {
		if (this.#frame !== null || this.#disposed) return;
		this.#frame = this.#deps.requestFrame(() => {
			this.#frame = null;
			const from = this.#view.status;
			this.#view = this.#buildView();
			if (this.#view.status !== from) this.#log("runtime.status", { from, to: this.#view.status });
			for (const listener of this.#listeners) listener();
		});
	}

	#buildView(): SessionRuntimeView {
		const current = this.#current;
		const snapshot = current?.client.getSnapshot() ?? null;
		const outstanding = this.#pending !== null || this.#linking || this.#retryTimer !== null || this.#deferred;
		const rotating = outstanding && this.#target !== null && !this.#isRecovery(this.#target);
		let status: ConnectionStatus;
		if (this.#gone) status = "gone";
		else if (current === null || snapshot === null) {
			status = this.#linking || this.#pending !== null || this.#deferred ? "joining" : this.#error ? "error" : "idle";
		} else if (snapshot.phase === "live" && !rotating) status = "live";
		// Nothing was ever shown from this guest: still joining, not reconnecting.
		else if (!current.wasLive && snapshot.entries.length === 0) status = "joining";
		else if (outstanding || snapshot.phase === "reconnecting" || snapshot.phase === "ended") status = "reconnecting";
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

	/** One diagnostics line tagged with this instance and the generation it concerns. */
	#log(event: string, fields: Record<string, RuntimeLogValue>, generation?: number): void {
		this.#deps.log(event, {
			instance: this.instanceId,
			gen: generation ?? this.#current?.generation ?? this.#row?.generation,
			...fields,
		});
	}
}

/** Error code for a log line (never the message: it may echo a link). */
function errorCode(err: unknown): string {
	if (typeof err === "object" && err !== null && "code" in err && typeof err.code === "string") return err.code;
	return err instanceof Error ? err.name : "unknown";
}
