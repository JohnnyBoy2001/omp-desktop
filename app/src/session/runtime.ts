/**
 * Live-session runtimes: one {@link SessionRuntime} (`runtimeCore.ts`: join, recovery, view coalescing) per opened
 * live session (keyed by registry `instanceId`), wired to the host's `session.link`, the Collab client, the bridge,
 * the window's timers/animation frames and the GUI log, and kept in an LRU of at most {@link MAX_JOINED} sessions.
 */
import { connect } from "@omp-desktop/collab-client";
import { bridgeCall, host, HostError, type LiveSession } from "../host";
import { guiLog } from "../host/guiLog";
import type { SubagentsGetResult } from "./bridge";
import { type RuntimeDeps, type SessionLink, SessionRuntime } from "./runtimeCore";

export type { ConnectionStatus, SessionRuntime, SessionRuntimeView } from "./runtimeCore";

/** Joined sessions kept warm (LRU). */
export const MAX_JOINED = 8;

const deps: RuntimeDeps = {
	link: instanceId => host.call<SessionLink>("session.link", { instanceId }),
	connect,
	subagents: instanceId =>
		bridgeCall<SubagentsGetResult>(instanceId, "subagents.get").catch((err: unknown) => {
			if (!(err instanceof HostError && err.code === "unknown_method")) {
				console.warn("subagents.get failed", err instanceof Error ? err.message : String(err));
			}
			return null;
		}),
	setTimer: (callback, ms) => window.setTimeout(callback, ms),
	clearTimer: handle => window.clearTimeout(handle),
	requestFrame: callback => requestAnimationFrame(callback),
	cancelFrame: handle => cancelAnimationFrame(handle),
	now: () => performance.now(),
	log: guiLog,
};

/** All joined sessions, most recently opened last. */
class SessionRuntimeRegistry {
	readonly #runtimes = new Map<string, SessionRuntime>();
	readonly #rows = new Map<string, LiveSession>();

	/** Runtime for an instance, created idle on first use (no join until {@link acquire}). */
	runtimeFor(instanceId: string): SessionRuntime {
		let runtime = this.#runtimes.get(instanceId);
		if (runtime === undefined) {
			runtime = new SessionRuntime(instanceId, deps);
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
