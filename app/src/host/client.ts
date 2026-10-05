/**
 * Host WebSocket client (docs/protocol.md "Host-GUI WebSocket"): request/response correlation, broadcast events,
 * binary PTY frames, auto-reconnect with backoff, and PTY re-attach after reconnect.
 */
import { resolveEndpoint } from "./platform";
import type { HostConnectionState, HostEvents, HostStatus, UiViewing } from "./types";

const PTY_OUTPUT = 1;
const PTY_INPUT = 2;
const FRAME_HEADER = 5;
const DEFAULT_TIMEOUT_MS = 60_000;
const BACKOFF_MS = [500, 1000, 2000, 4000, 8000];

/** A failed host request or bridge call; `code` is the host/bridge error code (e.g. `composer_busy`). */
export class HostError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "HostError";
    this.code = code;
  }
}

export type CallOptions = {
  /** Client-side deadline in ms (default 60 s); 0 = none (`bridgeCall`: the host enforces the bridge deadlines). */
  timeoutMs?: number;
};

export type PtyListenerOptions = {
  /** Called right before the client re-attaches this PTY after a reconnect (the host then replays scrollback). */
  onReattach?: () => void;
  /** Called once that re-attach succeeded: every replayed scrollback frame has been delivered before it. */
  onReattached?: () => void;
};

type Pending = {
  resolve: (value: unknown) => void;
  reject: (err: HostError) => void;
  timer: number | undefined;
};

type PtyListener = { onData: (bytes: Uint8Array) => void } & PtyListenerOptions;

type ResponseFrame =
  | { t: "res"; id: number; ok: true; r?: unknown }
  | { t: "res"; id: number; ok: false; e?: { code?: string; message?: string } };
type EventFrame = { t: "evt"; e: string; p: unknown };

type AnyHandler = (payload: never) => void;

export class HostClient {
  #ws: WebSocket | null = null;
  #connecting = false;
  #started = false;
  #nextId = 1;
  #pending = new Map<number, Pending>();
  /** Frames of requests issued while disconnected, by request id; flushed in insertion order on connect. */
  #outbox = new Map<number, string>();
  #events = new Map<string, Set<AnyHandler>>();
  #pty = new Map<number, Set<PtyListener>>();
  /** PTYs this connection attached (with last size) — re-attached after a reconnect. */
  #attached = new Map<number, { cols?: number; rows?: number }>();
  #statusListeners = new Set<(status: HostStatus) => void>();
  #retryTimer: number | undefined;
  #everConnected = false;
  #status: HostStatus = { state: "connecting", error: null, endpoint: null, connectedAt: null, attempts: 0 };
  #encoder = new TextEncoder();
  /** Last reported `ui.viewing`; the host forgets it on disconnect, so it is re-sent after every connect. */
  #viewing: UiViewing | null = null;

  get status(): HostStatus {
    return this.#status;
  }

  get connected(): boolean {
    return this.#status.state === "connected";
  }

  /** Starts connecting (idempotent). Retries immediately when the window becomes visible or the network returns. */
  start(): void {
    if (this.#started) return;
    this.#started = true;
    const retryNow = () => {
      if (this.#ws || this.#connecting) return;
      clearTimeout(this.#retryTimer);
      void this.#connect();
    };
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") retryNow();
    });
    window.addEventListener("online", retryNow);
    window.addEventListener("focus", retryNow);
    void this.#connect();
  }

  /** Forces a fresh connection attempt (e.g. "Reconnect" in settings). */
  reconnect(): void {
    clearTimeout(this.#retryTimer);
    if (this.#ws) this.#ws.close(4000, "reconnect");
    else if (!this.#connecting) void this.#connect();
  }

  onStatus(cb: (status: HostStatus) => void): () => void {
    this.#statusListeners.add(cb);
    return () => this.#statusListeners.delete(cb);
  }

  /** Sends a request; queued while disconnected. Rejects with {@link HostError}; a rejected request is never sent. */
  call<T = unknown>(method: string, params?: unknown, options?: CallOptions): Promise<T> {
    const id = this.#nextId++;
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            this.#take(id)?.reject(new HostError("timeout", `${method} timed out after ${Math.round(timeoutMs / 1000)} s`));
          }, timeoutMs)
        : undefined;
    this.#pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
    this.#trackPty(method, params);
    const frame = JSON.stringify({ t: "req", id, m: method, p: params ?? {} });
    if (this.#ws && this.connected) this.#ws.send(frame);
    else this.#outbox.set(id, frame);
    return promise;
  }

  /** Subscribes to a host event; returns an unsubscribe function. */
  on<E extends keyof HostEvents>(event: E, cb: (payload: HostEvents[E]) => void): () => void;
  on(event: string, cb: (payload: unknown) => void): () => void;
  on(event: string, cb: (payload: never) => void): () => void {
    let set = this.#events.get(event);
    if (!set) this.#events.set(event, (set = new Set()));
    set.add(cb);
    return () => {
      set.delete(cb);
    };
  }

  /** Receives PTY output frames for `ptyId` (only flows after `pty.attach`). */
  onPty(ptyId: number, onData: (bytes: Uint8Array) => void, options?: PtyListenerOptions): () => void {
    let set = this.#pty.get(ptyId);
    if (!set) this.#pty.set(ptyId, (set = new Set()));
    const listener: PtyListener = { onData, ...options };
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.#pty.delete(ptyId);
    };
  }

  /** Sends keyboard input to a PTY. Returns false (input dropped) while disconnected. */
  ptyInput(ptyId: number, data: Uint8Array | string): boolean {
    if (!this.#ws || !this.connected) return false;
    const payload = typeof data === "string" ? this.#encoder.encode(data) : data;
    const frame = new Uint8Array(FRAME_HEADER + payload.byteLength);
    frame[0] = PTY_INPUT;
    new DataView(frame.buffer).setUint32(1, ptyId, false);
    frame.set(payload, FRAME_HEADER);
    this.#ws.send(frame);
    return true;
  }

  /** Tells the host what this window shows (`ui.viewing`, drives unread marks). Sent on change and after (re)connect. */
  setViewing(viewing: UiViewing): void {
    const prev = this.#viewing;
    this.#viewing = viewing;
    if (prev?.instanceId === viewing.instanceId && prev.focused === viewing.focused) return;
    if (this.connected) this.call("ui.viewing", viewing).catch(() => {});
  }

  #trackPty(method: string, params: unknown): void {
    const p = params as { ptyId?: number; cols?: number; rows?: number } | undefined;
    if (typeof p?.ptyId !== "number") return;
    if (method === "pty.attach") this.#attached.set(p.ptyId, { cols: p.cols, rows: p.rows });
    else if (method === "pty.detach" || method === "pty.kill") this.#attached.delete(p.ptyId);
    else if (method === "pty.resize" && this.#attached.has(p.ptyId)) {
      this.#attached.set(p.ptyId, { cols: p.cols, rows: p.rows });
    }
  }

  /** Removes a pending request, its timer and any unsent frame, so it settles once and a rejected one is never sent. */
  #take(id: number): Pending | undefined {
    const pending = this.#pending.get(id);
    if (!pending) return undefined;
    this.#pending.delete(id);
    this.#outbox.delete(id);
    clearTimeout(pending.timer);
    return pending;
  }

  #setStatus(patch: Partial<HostStatus>): void {
    this.#status = { ...this.#status, ...patch };
    for (const cb of this.#statusListeners) cb(this.#status);
  }

  async #connect(): Promise<void> {
    if (this.#connecting || this.#ws) return;
    this.#connecting = true;
    const waiting: HostConnectionState = this.#everConnected ? "reconnecting" : "connecting";
    this.#setStatus({ state: waiting });
    let endpoint;
    try {
      // `host_endpoint` launches a missing host only while the window is on screen: a GUI hidden to the tray
      // (WebView2 still reports `document.visibilityState` "visible") or minimized must not resurrect a quit host.
      endpoint = await resolveEndpoint();
    } catch (err) {
      this.#connecting = false;
      this.#fail(err instanceof Error ? err.message : String(err));
      return;
    }
    const ws = new WebSocket(`ws://127.0.0.1:${endpoint.port}/v1?token=${encodeURIComponent(endpoint.token)}`);
    ws.binaryType = "arraybuffer";
    ws.onopen = () => {
      this.#connecting = false;
      this.#ws = ws;
      this.#everConnected = true;
      this.#setStatus({
        state: "connected",
        error: null,
        attempts: 0,
        connectedAt: Date.now(),
        endpoint: { pid: endpoint.pid, port: endpoint.port, startedAt: endpoint.startedAt },
      });
      for (const frame of this.#outbox.values()) ws.send(frame);
      this.#outbox.clear();
      this.#reattachPtys();
      if (this.#viewing) this.call("ui.viewing", this.#viewing).catch(() => {});
    };
    ws.onmessage = (ev) => this.#onMessage(ev.data);
    ws.onclose = (ev) => {
      const wasOpen = this.#ws === ws;
      this.#connecting = false;
      this.#ws = null;
      this.#fail(wasOpen ? `connection closed (${ev.code})` : "could not connect to OMP Desktop host");
    };
  }

  /** A connection attempt failed or the connection closed: rejects every outstanding request, then retries. */
  #fail(error: string): void {
    for (const id of this.#pending.keys()) {
      this.#take(id)?.reject(new HostError("disconnected", "connection to OMP Desktop host lost"));
    }
    const attempts = this.#status.attempts + 1;
    this.#setStatus({ state: "unavailable", error, attempts, connectedAt: null });
    clearTimeout(this.#retryTimer);
    const delay = BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)];
    this.#retryTimer = setTimeout(() => void this.#connect(), delay);
  }

  #reattachPtys(): void {
    for (const [ptyId, size] of this.#attached) {
      for (const listener of this.#pty.get(ptyId) ?? []) listener.onReattach?.();
      this.call("pty.attach", { ptyId, ...size }).then(
        () => {
          for (const listener of this.#pty.get(ptyId) ?? []) listener.onReattached?.();
        },
        () => this.#attached.delete(ptyId),
      );
    }
  }

  #onMessage(data: unknown): void {
    if (data instanceof ArrayBuffer) {
      if (data.byteLength < FRAME_HEADER) return;
      const view = new DataView(data);
      if (view.getUint8(0) !== PTY_OUTPUT) return;
      const listeners = this.#pty.get(view.getUint32(1, false));
      if (!listeners) return;
      const bytes = new Uint8Array(data, FRAME_HEADER);
      for (const listener of listeners) listener.onData(bytes);
      return;
    }
    if (typeof data !== "string") return;
    let frame: ResponseFrame | EventFrame;
    try {
      frame = JSON.parse(data) as ResponseFrame | EventFrame;
    } catch {
      return;
    }
    if (frame.t === "res") {
      const pending = this.#take(frame.id);
      if (!pending) return;
      if (frame.ok) pending.resolve(frame.r);
      else pending.reject(new HostError(frame.e?.code ?? "error", frame.e?.message ?? "request failed"));
    } else if (frame.t === "evt") {
      for (const cb of this.#events.get(frame.e) ?? []) {
        try {
          (cb as (payload: unknown) => void)(frame.p);
        } catch (err) {
          console.error(`host event handler for ${frame.e} failed`, err);
        }
      }
    }
  }
}
