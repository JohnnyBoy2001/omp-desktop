/**
 * Dictation lifecycle, independent of Tauri and React (wired up by `dictation.ts`; unit-tested by
 * `dictationCore.test.ts` under `node --test`).
 *
 * One dictation request is current at a time (`state`); each start gets a new generation, and async completions of an
 * older generation never touch a newer one. Backend dictations are serialized: `start` never calls the backend's
 * start while an earlier dictation (any session) still owes its `stopped` event; it stops that one and waits. The
 * backend sends exactly one `stopped` per accepted start, so the outstanding `stopped` always belongs to `#running`.
 *
 * While turned off ({@link DictationCore.setEnabled}) nothing starts: no `stt_status`/`stt_start` call, no setup dialog.
 */

/** A session composer that takes dictated text. */
export type DictationTarget = {
  /** Inserts a finalized segment at the caret (replacing the selection). */
  insert(text: string): void;
  focus(): void;
};

/** `hold`: started by the hold shortcut, no idle timeout. `toggle`: mic button or toggle action, 60 s idle timeout. */
export type DictationMode = "hold" | "toggle";
export type DictationPhase = "idle" | "starting" | "listening" | "stopping";

export type DictationSnapshot = {
  phase: DictationPhase;
  /** Session the current request inserts into; null while idle. */
  sessionId: string | null;
  mode: DictationMode | null;
  /** Provisional text of the segment being spoken ("" when none). */
  partial: string;
  /** Voice level 0..1. */
  level: number;
  /** Session whose Send is waiting for its dictation to finish ({@link DictationCore.finish}); null when none. */
  finishing: string | null;
};

export type DictationBackend = {
  status(): Promise<{ state: "missing" | "downloading" | "ready" }>;
  start(sessionId: string, micId: string | null, idleTimeoutMs: number | null): Promise<void>;
  stop(): Promise<void>;
  setIdleTimeout(idleTimeoutMs: number | null): Promise<void>;
};

export type DictationHost = {
  backend: DictationBackend;
  /** The new snapshot after every change. */
  publish(state: DictationSnapshot): void;
  micId(): string | null;
  /** The model isn't installed: show the setup dialog. */
  openSetup(): void;
  /** Message under a session's composer. */
  note(sessionId: string, tone: "info" | "error", text: string): void;
  /** A failure with no composer to show it in (stop/timeout changes). */
  fail(title: string, message: string): void;
  errorText(err: unknown): string;
};

export const IDLE_TIMEOUT_MS = 60_000;

const IDLE = { phase: "idle", sessionId: null, mode: null, partial: "", level: 0 } as const;

/** A backend dictation from its `start` call until its `stopped` event. */
type Run = {
  gen: number;
  sessionId: string;
  /** `start` resolved. */
  accepted: boolean;
  stopSent: boolean;
  /** Resolved by its `stopped` event (or when its start/stop call failed). */
  done: PromiseWithResolvers<void>;
};

export class DictationCore {
  #host: DictationHost;
  #state: DictationSnapshot = { ...IDLE, finishing: null };
  #gen = 0;
  /** The current request asked to stop while still starting. */
  #stopRequested = false;
  #running: Run | null = null;
  #targets = new Map<string, DictationTarget>();
  /** Sessions whose composer went away mid-dictation: their target stays until that dictation's `stopped`. */
  #retiring = new Set<string>();
  /** Woken whenever a request ends or a backend dictation stops ({@link finish}). */
  #settled = new Set<() => void>();
  /** Speech-to-text is turned on (settings `speech.enabled`). */
  #enabled = true;

  constructor(host: DictationHost) {
    this.#host = host;
  }

  get state(): DictationSnapshot {
    return this.#state;
  }

  /** Turns dictation on or off; turning it off stops the current request like {@link stop}. */
  setEnabled(enabled: boolean): void {
    if (enabled === this.#enabled) return;
    this.#enabled = enabled;
    if (!enabled) this.stop();
  }

  #set(patch: Partial<DictationSnapshot>): void {
    this.#state = { ...this.#state, ...patch };
    this.#host.publish(this.#state);
  }

  #settle(): void {
    for (const wake of [...this.#settled]) wake();
  }

  /** Whether the current request (starting, listening or stopping) inserts into `sessionId`. */
  #active(sessionId: string): boolean {
    return this.#state.phase !== "idle" && this.#state.sessionId === sessionId;
  }

  /** Ends request `gen` if it is still the current one. */
  #end(gen: number): void {
    if (gen !== this.#gen || this.#state.phase === "idle") return;
    const sessionId = this.#state.sessionId;
    if (sessionId !== null && this.#running?.sessionId !== sessionId && this.#retiring.delete(sessionId)) {
      this.#targets.delete(sessionId);
    }
    this.#set(IDLE);
    this.#settle();
  }

  /** Sends the backend stop for `run` once; a failed stop counts as stopped (no `stopped` event will follow). */
  #stopRun(run: Run): void {
    if (run.stopSent) return;
    run.stopSent = true;
    this.#host.backend.stop().catch((err: unknown) => {
      this.#host.fail("Stop dictation", this.#host.errorText(err));
      if (this.#running === run) this.#running = null;
      run.done.resolve();
      this.#end(run.gen);
      this.#settle();
    });
  }

  /**
   * Registers the composer of `sessionId` while it is shown. Its cleanup stops a dictation into it; the target keeps
   * receiving that dictation's last segment until its `stopped`.
   */
  registerTarget(sessionId: string, target: DictationTarget): () => void {
    this.#targets.set(sessionId, target);
    this.#retiring.delete(sessionId);
    return () => {
      if (this.#targets.get(sessionId) !== target) return;
      if (this.#active(sessionId) || this.#running?.sessionId === sessionId) {
        this.#retiring.add(sessionId);
        if (this.#active(sessionId)) this.stop();
      } else this.#targets.delete(sessionId);
    };
  }

  /** `sessionId` when its composer is shown (a target that is not retiring), else null. */
  shownTarget(sessionId: string | null): string | null {
    return sessionId !== null && this.#targets.has(sessionId) && !this.#retiring.has(sessionId) ? sessionId : null;
  }

  /**
   * Starts dictation into `sessionId`'s composer, after stopping (and waiting for) any earlier one; opens the setup
   * dialog instead while the model isn't installed. A hold start on a running request for the same session takes it
   * over: no idle timeout, and the hold release stops it. Does nothing while turned off.
   */
  async start(sessionId: string, mode: DictationMode): Promise<void> {
    const target = this.#targets.get(sessionId);
    if (!target || !this.#enabled) return;
    const { phase, sessionId: active, mode: activeMode } = this.#state;
    if ((phase === "starting" || phase === "listening") && active === sessionId) {
      if (mode === "hold" && activeMode !== "hold") {
        this.#set({ mode: "hold" });
        // Still starting: the start continuation applies it once the backend accepted the start.
        const run = this.#running;
        if (phase === "listening" && run?.gen === this.#gen && run.accepted) this.#disableIdleTimeout();
      }
      return;
    }
    const gen = ++this.#gen;
    this.#stopRequested = false;
    this.#set({ phase: "starting", sessionId, mode, partial: "", level: 0 });
    target.focus();
    const current = () => gen === this.#gen && this.#state.phase === "starting";
    let run: Run;
    try {
      // Serialize: the previous backend dictation must have sent `stopped` before this one starts.
      for (let prev = this.#running; prev !== null; prev = this.#running) {
        if (prev.accepted) this.#stopRun(prev);
        await prev.done.promise;
        if (!current()) return;
      }
      const status = await this.#host.backend.status();
      if (!current()) return;
      // Turned off while starting: `setEnabled` asked to stop; no setup dialog either.
      if (!this.#enabled) {
        this.#end(gen);
        return;
      }
      if (status.state !== "ready") {
        this.#end(gen);
        this.#host.openSetup();
        return;
      }
      if (this.#stopRequested) {
        this.#end(gen);
        return;
      }
      run = { gen, sessionId, accepted: false, stopSent: false, done: Promise.withResolvers<void>() };
      this.#running = run;
      await this.#host.backend.start(sessionId, this.#host.micId(), mode === "hold" ? null : IDLE_TIMEOUT_MS);
      run.accepted = true;
    } catch (err) {
      const failed = this.#running;
      if (failed?.gen === gen) {
        // A rejected start never sends `stopped`.
        this.#running = null;
        failed.done.resolve();
        this.#settle();
      }
      if (current()) {
        this.#end(gen);
        this.#host.note(sessionId, "error", this.#host.errorText(err));
      }
      return;
    }
    // `stopped` may already have arrived (and ended it).
    if (this.#running !== run) return;
    if (!current() || this.#stopRequested) {
      if (current()) this.#set({ phase: "stopping" });
      this.#stopRun(run);
      return;
    }
    this.#set({ phase: "listening" });
    if (this.#state.mode === "hold" && mode !== "hold") this.#disableIdleTimeout();
  }

  #disableIdleTimeout(): void {
    this.#host.backend
      .setIdleTimeout(null)
      .catch((err: unknown) => this.#host.fail("Hold to dictate", this.#host.errorText(err)));
  }

  /** Stops the current request (any session, any mode); its last segment still arrives. */
  stop(): void {
    const { phase } = this.#state;
    if (phase === "starting") this.#stopRequested = true;
    if (phase !== "listening") return;
    this.#set({ phase: "stopping" });
    const run = this.#running;
    if (run?.gen === this.#gen) this.#stopRun(run);
  }

  /**
   * Mic button / toggle action: stops a dictation into `sessionId` (nothing more while it is already stopping), else
   * starts one (60 s idle timeout).
   */
  toggle(sessionId: string): void {
    if (this.#active(sessionId)) this.stop();
    else void this.start(sessionId, "toggle");
  }

  /** The selection moved: a dictation into another session stops. */
  selectionChanged(selected: string | null): void {
    if (this.#state.phase !== "idle" && this.#state.sessionId !== selected) this.stop();
  }

  /**
   * Stops dictation into `sessionId` and resolves true once nothing dictates into it any more (its last segment is in
   * the draft); true at once when nothing does. Resolves false after `timeoutMs` without that.
   */
  async finish(sessionId: string, timeoutMs: number): Promise<boolean> {
    const busy = () => this.#active(sessionId) || this.#running?.sessionId === sessionId;
    if (!busy()) return true;
    this.#set({ finishing: sessionId });
    const { promise: timedOut, resolve: timeout } = Promise.withResolvers<"timeout">();
    const timer = setTimeout(() => timeout("timeout"), timeoutMs);
    try {
      while (busy()) {
        if (this.#active(sessionId)) this.stop();
        const { promise: changed, resolve } = Promise.withResolvers<"changed">();
        const wake = () => resolve("changed");
        this.#settled.add(wake);
        const result = await Promise.race([changed, timedOut]);
        this.#settled.delete(wake);
        if (result === "timeout") return false;
      }
      return true;
    } finally {
      clearTimeout(timer);
      if (this.#state.finishing === sessionId) this.#set({ finishing: null });
    }
  }

  /** Whether events of `sessionId` belong to the current, accepted request. */
  #live(sessionId: string): boolean {
    const run = this.#running;
    return run !== null && run.gen === this.#gen && run.sessionId === sessionId && this.#active(sessionId);
  }

  onPartial(sessionId: string, text: string): void {
    if (this.#live(sessionId)) this.#set({ partial: text });
  }

  onFinal(sessionId: string, text: string): void {
    if (text.trim()) this.#targets.get(sessionId)?.insert(text);
    if (this.#live(sessionId)) this.#set({ partial: "" });
  }

  onLevel(sessionId: string, level: number): void {
    if (this.#live(sessionId)) this.#set({ level });
  }

  onStopped(sessionId: string, reason: "user" | "silence" | "error", error: string | null): void {
    const run = this.#running;
    if (run === null || run.sessionId !== sessionId) return;
    this.#running = null;
    run.done.resolve();
    if (this.#retiring.has(sessionId) && !this.#active(sessionId)) {
      this.#retiring.delete(sessionId);
      this.#targets.delete(sessionId);
    }
    if (run.gen === this.#gen) {
      this.#end(run.gen);
      if (reason === "silence") this.#host.note(sessionId, "info", "Dictation stopped: no speech for 60 s");
      else if (reason === "error") this.#host.note(sessionId, "error", error ?? "Dictation stopped after an error");
    }
    this.#settle();
  }
}
