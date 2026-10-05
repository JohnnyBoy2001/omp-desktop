/**
 * omp-desktop-bridge — connects the main interactive OMP session to the OMP Desktop host.
 *
 * Transport: this process is a *client* of the Windows named pipe
 * `\\.\pipe\<OMP_DESKTOP_BRIDGE_PIPE | omp-desktop-bridge>`, speaking NDJSON (one JSON object per line).
 *
 * bridge → host
 *   {"type":"hello", v, pid, agentId, mode, profile, agentDir, sessionId, sessionFile, cwd, title, model, role, thinking, busy, queue, bridge}
 *   {"type":"state", ...same session fields as hello}      full state, pushed 25 ms after any model / thinking /
 *                                                          title / turn / queue change (never deduplicated)
 *   {"type":"event", name, ...}                             agent_start | agent_end | user_message | command | prompt_error
 *   {"type":"response", id, ok:true, result} | {"type":"response", id, ok:false, error:{code,message}}
 *
 * host → bridge
 *   {"id", "method", "params"} with method one of:
 *   state.get · model.cycle {direction} · thinking.cycle · thinking.set {level} · command.run {text, via?}
 *   prompt {text, streamingBehavior} · abort · commands.list
 *
 * Only the main agent of an interactive (TUI) session activates the bridge. With no host listening the
 * connect attempt fails immediately (ENOENT) and is retried with backoff (5 s doubling to 30 s); the session is
 * never blocked and nothing is printed to the terminal.
 */
import * as net from "node:net";
import type { AgentSession, CustomEditor, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-tui/render/render-utils";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { BUILTIN_SLASH_COMMAND_DEFS } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import * as piUtils from "@oh-my-pi/pi-utils";

const PROTOCOL_VERSION = 1;
const PIPE_PREFIX = "\\\\.\\pipe\\";
const DEFAULT_PIPE_NAME = "omp-desktop-bridge";
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 30_000;
const MAX_LINE_CHARS = 1 << 20;
const ADMISSION_WAIT_MS = 5_000;
const STATE_DEBOUNCE_MS = 25;
const QUEUE_PREVIEW_CHARS = 200;
const DEFAULT_CYCLE_ORDER = ["smol", "default", "slow"];
const THINKING_SELECTORS: Record<string, true> = {
	off: true,
	auto: true,
	minimal: true,
	low: true,
	medium: true,
	high: true,
	xhigh: true,
	max: true,
};

type Json = Record<string, unknown>;
type CycleDirection = "forward" | "backward";
type StreamingBehavior = "steer" | "followUp";

class BridgeError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}

/** Builtin names and aliases: these are TUI-only commands that never reach `AgentSession.prompt`. */
const BUILTIN_NAMES: ReadonlySet<string> = (() => {
	const names = new Set<string>();
	for (const def of BUILTIN_SLASH_COMMAND_DEFS) {
		names.add(def.name);
		for (const alias of def.aliases ?? []) names.add(alias);
	}
	return names;
})();

function resolvePipePath(): string | undefined {
	const configured = process.env.OMP_DESKTOP_BRIDGE_PIPE?.trim();
	if (process.platform !== "win32") return configured || undefined;
	const name = configured || DEFAULT_PIPE_NAME;
	return name.startsWith(PIPE_PREFIX) ? name : PIPE_PREFIX + name;
}

function slashCommandName(text: string): string {
	const body = text.slice(1);
	const end = body.search(/\s/);
	return end === -1 ? body : body.slice(0, end);
}

function preview(text: string): string {
	return text.length > QUEUE_PREVIEW_CHARS ? `${text.slice(0, QUEUE_PREVIEW_CHARS)}…` : text;
}

function messageText(message: unknown): string {
	if (!message || typeof message !== "object" || !("content" in message)) return "";
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	let text = "";
	for (const part of content) {
		if (part && typeof part === "object" && "type" in part && part.type === "text" && "text" in part) {
			text += String(part.text ?? "");
		}
	}
	return text;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function log(message: string, fields?: Json): void {
	try {
		piUtils.logger?.debug?.(`omp-desktop-bridge: ${message}`, fields);
	} catch {
		// Logging must never affect the session.
	}
}

class DesktopBridge {
	readonly #pipePath: string;
	#pi: ExtensionAPI | undefined;
	#ctx: ExtensionContext | undefined;
	#editor: CustomEditor | undefined;
	#socket: net.Socket | undefined;
	#connected = false;
	#disposed = false;
	#retryTimer: NodeJS.Timeout | undefined;
	#retryMs = RETRY_MIN_MS;
	#lastConnectError: string | undefined;
	#inbound = "";
	#observed: AgentSession | undefined;
	#unobserve: Array<() => void> = [];
	#stateTimer: NodeJS.Timeout | undefined;

	constructor(pipePath: string) {
		this.#pipePath = pipePath;
	}

	get connected(): boolean {
		return this.#connected;
	}

	get lastConnectError(): string | undefined {
		return this.#lastConnectError;
	}

	attach(pi: ExtensionAPI, ctx: ExtensionContext): void {
		this.#pi = pi;
		this.#ctx = ctx;
		if (!this.#editor) this.#installEditor(ctx);
		this.#observeLiveSession();
		if (this.#connected) this.#sendHello();
		else if (!this.#socket && !this.#retryTimer) this.#connect();
	}

	/** Refresh the stored context (session switch, fresh event ctx) and re-announce identity. */
	refresh(ctx: ExtensionContext, announce: boolean): void {
		this.#ctx = ctx;
		this.#observeLiveSession();
		if (announce && this.#connected) this.#sendHello();
	}

	dispose(): void {
		this.#disposed = true;
		clearTimeout(this.#retryTimer);
		clearTimeout(this.#stateTimer);
		this.#retryTimer = undefined;
		this.#stateTimer = undefined;
		this.#unbindObservers();
		const socket = this.#socket;
		this.#socket = undefined;
		this.#connected = false;
		try {
			socket?.destroy();
		} catch {
			// Shutdown must not throw.
		}
	}

	emitEvent(name: string, fields: Json = {}): void {
		this.#send({ type: "event", name, ...fields });
	}

	/**
	 * Push the full current state shortly after a change. Deliberately not deduplicated: method results also carry
	 * snapshots, so suppressing "unchanged" pushes left the host stale when a native change landed inside the debounce
	 * window (seen live: thinking.set off, then Shift+Tab back to auto → no push, host still showed off).
	 */
	scheduleState(): void {
		if (this.#stateTimer || !this.#connected) return;
		this.#stateTimer = setTimeout(() => {
			this.#stateTimer = undefined;
			this.#guard("state push", () => {
				if (this.#connected && this.#ctx) this.#send({ type: "state", ...this.#snapshot() });
			});
		}, STATE_DEBOUNCE_MS);
		this.#stateTimer.unref?.();
	}

	// ── editor ──────────────────────────────────────────────────────────────

	#installEditor(ctx: ExtensionContext): void {
		const pi = this.#pi;
		if (!pi || ctx.mode !== "tui" || !ctx.hasUI) return;
		const EditorClass = pi.pi.CustomEditor;
		try {
			// InteractiveMode installs the returned instance as its main composer and then wires the native
			// submit handler and action-key callbacks (Ctrl+P, Shift+Tab, …) onto it. No method is overridden,
			// so editing and key handling stay native; the bridge only retains the reference.
			ctx.ui.setEditorComponent((tui, theme, keybindings) => {
				const editor = new EditorClass(tui, theme, keybindings);
				this.#editor = editor;
				return editor;
			});
		} catch (error) {
			this.#editor = undefined;
			log("custom editor install failed", { error: errorMessage(error) });
		}
	}

	#requireEditor(): CustomEditor {
		if (!this.#editor) throw new BridgeError("editor_unavailable", "native composer is not available in this session");
		return this.#editor;
	}

	/** Exactly what native Enter does on a composer that holds `text`. Acknowledges submission, not completion. */
	#submitThroughEditor(text: string): Json {
		const editor = this.#requireEditor();
		const ctx = this.#requireCtx();
		if (editor.disableSubmit) throw new BridgeError("submit_disabled", "the composer currently refuses submission");
		const draft = editor.getText();
		// Builtins clear the composer after they run, so a terminal draft cannot be stashed and restored safely.
		if (draft.trim() || editor.pendingImages.length > 0) {
			throw new BridgeError("composer_busy", "the terminal composer holds an unsent draft");
		}
		editor.setText(text);
		// Identity proof: the UI context reads the *installed* composer. If another extension replaced ours the
		// retained instance is stale and submitting it would bypass the live composer.
		if (ctx.ui.getEditorText() !== text) {
			editor.setText("");
			throw new BridgeError("editor_not_active", "the retained composer is no longer the active editor");
		}
		editor.submit();
		return { via: "editor", submitted: true };
	}

	// ── live session ────────────────────────────────────────────────────────

	#requireCtx(): ExtensionContext {
		if (!this.#ctx) throw new BridgeError("session_unavailable", "bridge is not attached to a session");
		return this.#ctx;
	}

	#resolveLive(): AgentSession | undefined {
		const ctx = this.#ctx;
		const pi = this.#pi;
		if (!ctx || !pi) return undefined;
		const live = pi.pi.AgentRegistry.global().get(ctx.agent.id)?.session ?? undefined;
		if (!live) return undefined;
		if (live.sessionManager.getSessionId() !== ctx.sessionManager.getSessionId()) return undefined;
		return live;
	}

	#requireLive(): AgentSession {
		const live = this.#resolveLive();
		if (!live) throw new BridgeError("session_unavailable", "live session not found in the agent registry");
		if (live !== this.#observed) this.#observeLiveSession();
		return live;
	}

	#observeLiveSession(): void {
		const live = this.#resolveLive();
		if (live === this.#observed) return;
		this.#unbindObservers();
		if (!live) return;
		this.#observed = live;
		this.#unobserve.push(
			live.subscribe(event => {
				if (event.type === "model_changed" || event.type === "thinking_level_changed") this.scheduleState();
			}),
		);
		this.#unobserve.push(live.sessionManager.onSessionNameChanged(() => this.scheduleState()));
	}

	#unbindObservers(): void {
		for (const off of this.#unobserve.splice(0)) {
			try {
				off();
			} catch {
				// Ignore teardown failures.
			}
		}
		this.#observed = undefined;
	}

	#snapshot(): Json {
		const ctx = this.#requireCtx();
		const live = this.#resolveLive();
		const sessionManager = live?.sessionManager ?? ctx.sessionManager;
		const model = live?.model ?? ctx.model;
		const role = live?.sessionManager.getLastModelChangeRole() ?? null;
		const queue = live?.getQueuedMessages();
		return {
			sessionId: sessionManager.getSessionId(),
			sessionFile: sessionManager.getSessionFile() ?? null,
			cwd: live ? live.sessionManager.getCwd() : ctx.cwd,
			title: sessionManager.getSessionName() ?? null,
			model: model ? { provider: model.provider, id: model.id, name: model.name ?? null } : null,
			role,
			thinking: live
				? {
						effective: live.thinkingLevel ?? null,
						configured: live.configuredThinkingLevel() ?? null,
						autoResolved: live.autoResolvedThinkingLevel() ?? null,
						available: live.getAvailableEffortSelectors(),
					}
				: { effective: this.#pi?.getThinkingLevel() ?? null, configured: null, autoResolved: null, available: [] },
			busy: live ? live.isStreaming : !ctx.isIdle(),
			queue: queue
				? { steering: queue.steering.map(preview), followUp: queue.followUp.map(preview) }
				: { steering: [], followUp: [] },
			live: Boolean(live),
		};
	}

	// ── transport ───────────────────────────────────────────────────────────

	#connect(): void {
		this.#retryTimer = undefined;
		if (this.#disposed) return;
		let socket: net.Socket;
		try {
			socket = net.createConnection({ path: this.#pipePath });
		} catch (error) {
			this.#lastConnectError = errorMessage(error);
			this.#scheduleReconnect();
			return;
		}
		this.#socket = socket;
		socket.setEncoding("utf8");
		socket.unref?.();
		socket.on("connect", () =>
			this.#guard("connect", () => {
				if (this.#socket !== socket) return;
				this.#connected = true;
				this.#retryMs = RETRY_MIN_MS;
				this.#lastConnectError = undefined;
				this.#inbound = "";
				log("connected");
				this.#observeLiveSession();
				this.#sendHello();
			}),
		);
		socket.on("data", chunk => this.#guard("data", () => this.#onData(socket, String(chunk))));
		socket.on("error", error => {
			this.#lastConnectError = "code" in error && typeof error.code === "string" ? error.code : errorMessage(error);
		});
		socket.on("close", () =>
			this.#guard("close", () => {
				if (this.#socket !== socket) return;
				if (this.#connected) log("disconnected");
				this.#socket = undefined;
				this.#connected = false;
				this.#inbound = "";
				if (!this.#disposed) this.#scheduleReconnect();
			}),
		);
	}

	#scheduleReconnect(): void {
		if (this.#disposed || this.#retryTimer) return;
		const delay = this.#retryMs;
		this.#retryMs = Math.min(this.#retryMs * 2, RETRY_MAX_MS);
		this.#retryTimer = setTimeout(() => this.#guard("reconnect", () => this.#connect()), delay);
		this.#retryTimer.unref?.();
	}

	#send(message: Json): void {
		const socket = this.#socket;
		if (!socket || !this.#connected || socket.destroyed) return;
		try {
			socket.write(`${JSON.stringify(message)}\n`);
		} catch (error) {
			log("write failed", { error: errorMessage(error) });
		}
	}

	#sendHello(): void {
		const ctx = this.#ctx;
		if (!ctx) return;
		const snapshot = this.#snapshot();
		this.#send({
			type: "hello",
			v: PROTOCOL_VERSION,
			pid: process.pid,
			agentId: ctx.agent.id,
			mode: ctx.mode,
			profile: piUtils.getActiveProfile?.() ?? null,
			agentDir: piUtils.getAgentDir?.() ?? null,
			...snapshot,
			bridge: { editor: Boolean(this.#editor), pipe: this.#pipePath },
		});
	}

	#onData(socket: net.Socket, chunk: string): void {
		if (this.#socket !== socket) return;
		this.#inbound += chunk;
		let newline = this.#inbound.indexOf("\n");
		while (newline !== -1) {
			const line = this.#inbound.slice(0, newline).trim();
			this.#inbound = this.#inbound.slice(newline + 1);
			if (line) this.#onLine(line);
			newline = this.#inbound.indexOf("\n");
		}
		if (this.#inbound.length > MAX_LINE_CHARS) {
			log("oversized frame; dropping connection");
			socket.destroy();
		}
	}

	#onLine(line: string): void {
		let request: unknown;
		try {
			request = JSON.parse(line);
		} catch {
			this.#send({ type: "response", id: null, ok: false, error: { code: "bad_json", message: "frame is not JSON" } });
			return;
		}
		if (!request || typeof request !== "object") return;
		const id = "id" in request ? request.id : undefined;
		const method = "method" in request ? request.method : undefined;
		const params = "params" in request ? request.params : undefined;
		if (typeof method !== "string") {
			this.#send({
				type: "response",
				id: id ?? null,
				ok: false,
				error: { code: "bad_request", message: "missing method" },
			});
			return;
		}
		const args: Json = {};
		if (params && typeof params === "object") Object.assign(args, params);
		void this.#dispatch(id ?? null, method, args);
	}

	async #dispatch(id: unknown, method: string, params: Json): Promise<void> {
		try {
			const result = await this.#call(method, params);
			this.#send({ type: "response", id, ok: true, result });
		} catch (error) {
			const code = error instanceof BridgeError ? error.code : "internal";
			this.#send({ type: "response", id, ok: false, error: { code, message: errorMessage(error) } });
		}
	}

	#guard(label: string, fn: () => void): void {
		try {
			fn();
		} catch (error) {
			log(`${label} failed`, { error: errorMessage(error) });
		}
	}

	// ── methods ─────────────────────────────────────────────────────────────

	async #call(method: string, params: Json): Promise<unknown> {
		switch (method) {
			case "state.get":
				return this.#snapshot();
			case "model.cycle":
				return this.#cycleModel(params);
			case "thinking.cycle":
				return this.#cycleThinking(params);
			case "thinking.set":
				return this.#setThinking(params);
			case "command.run":
				return this.#runCommand(params);
			case "prompt":
				return this.#prompt(params);
			case "abort":
				return this.#abort();
			case "commands.list":
				return this.#listCommands();
			default:
				throw new BridgeError("unknown_method", `unknown method: ${method}`);
		}
	}

	#viaEditor(params: Json): boolean {
		if (params.via === "session") return false;
		if (params.via === "editor") {
			this.#requireEditor();
			return true;
		}
		return Boolean(this.#editor);
	}

	async #cycleModel(params: Json): Promise<Json> {
		const direction = (params.direction ?? "forward") as CycleDirection;
		if (direction !== "forward" && direction !== "backward") {
			throw new BridgeError("invalid_params", "direction must be forward or backward");
		}
		const live = this.#requireLive();
		const before = live.model ? `${live.model.provider}/${live.model.id}` : null;
		let via: "editor" | "session";
		if (this.#viaEditor(params)) {
			// The exact callbacks bound to app.model.cycleForward/Backward (Ctrl+P / Shift+Ctrl+P), including the
			// TUI chip track and the focused-subagent guard.
			const editor = this.#requireEditor();
			const callback = direction === "forward" ? editor.onCycleModelForward : editor.onCycleModelBackward;
			if (!callback) throw new BridgeError("editor_unwired", "model cycle callback is not wired");
			await (callback.call(editor) as unknown);
			via = "editor";
		} else {
			const order = (lookup("cycleOrder")?.get(live.settings) as string[] | undefined) ?? DEFAULT_CYCLE_ORDER;
			await live.cycleRoleModels(order, direction);
			via = "session";
		}
		const after = live.model ? `${live.model.provider}/${live.model.id}` : null;
		this.scheduleState();
		return { via, direction, changed: before !== after, state: this.#snapshot() };
	}

	#cycleThinking(params: Json): Json {
		const live = this.#requireLive();
		const before = live.configuredThinkingLevel() ?? null;
		let via: "editor" | "session";
		if (this.#viaEditor(params)) {
			// The exact callback bound to app.thinking.cycle (Shift+Tab).
			const editor = this.#requireEditor();
			if (!editor.onCycleThinkingLevel) throw new BridgeError("editor_unwired", "thinking cycle callback is not wired");
			editor.onCycleThinkingLevel.call(editor);
			via = "editor";
		} else {
			live.cycleThinkingLevel();
			via = "session";
		}
		const after = live.configuredThinkingLevel() ?? null;
		this.scheduleState();
		return { via, changed: before !== after, state: this.#snapshot() };
	}

	#setThinking(params: Json): Json {
		const level = params.level;
		if (typeof level !== "string" || THINKING_SELECTORS[level] !== true) {
			throw new BridgeError("invalid_params", `level must be one of ${Object.keys(THINKING_SELECTORS).join(", ")}`);
		}
		const live = this.#requireLive();
		// Validated against the selector table above.
		const selector = level as ConfiguredThinkingLevel;
		live.setThinkingLevel(selector);
		this.scheduleState();
		return { state: this.#snapshot() };
	}

	async #runCommand(params: Json): Promise<Json> {
		const text = typeof params.text === "string" ? params.text.trim() : "";
		if (!text.startsWith("/") || text.length < 2) {
			throw new BridgeError("invalid_params", "text must be a slash command");
		}
		const name = slashCommandName(text);
		const route = this.#commandRoute(name, params.via);
		if (route === "editor") return { command: name, ...this.#submitThroughEditor(text) };
		const live = this.#requireLive();
		const outcome = await this.#dispatchPrompt(live, text, "steer");
		return { command: name, via: "session", ...outcome };
	}

	/**
	 * Builtins (`/rename`, `/model`, …) and `/skill:*` exist only in the TUI input controller; extension and
	 * custom/bundled TypeScript commands are executed by `AgentSession.prompt`. Anything else (file commands,
	 * templates, unknown text) goes through the composer so it behaves exactly as if typed.
	 */
	#commandRoute(name: string, requested: unknown): "editor" | "session" {
		if (requested === "editor" || requested === "session") return requested;
		if (BUILTIN_NAMES.has(name) || name.startsWith("skill:")) return "editor";
		const dynamic = this.#pi?.getCommands() ?? [];
		const known = dynamic.find(command => command.name === name);
		if (known && (known.source === "extension" || known.source === "prompt")) return "session";
		return "editor";
	}

	async #prompt(params: Json): Promise<Json> {
		const text = typeof params.text === "string" ? params.text : "";
		if (!text.trim()) throw new BridgeError("invalid_params", "text is required");
		const behavior = (params.streamingBehavior ?? "steer") as StreamingBehavior;
		if (behavior !== "steer" && behavior !== "followUp") {
			throw new BridgeError("invalid_params", "streamingBehavior must be steer or followUp");
		}
		const live = this.#requireLive();
		const wasStreaming = live.isStreaming;
		const outcome = await this.#dispatchPrompt(live, text, behavior);
		this.scheduleState();
		return { delivery: wasStreaming ? behavior : "turn", ...outcome };
	}

	/**
	 * Start `AgentSession.prompt` and acknowledge at admission (turn started, message queued, or command routed),
	 * never at turn completion. Failures after the acknowledgement surface as a `prompt_error` event.
	 */
	async #dispatchPrompt(live: AgentSession, text: string, behavior: StreamingBehavior): Promise<Json> {
		const admission = Promise.withResolvers<void>();
		let admitted = false;
		let settled = false;
		let forwarded: boolean | undefined;
		let failure: unknown;
		const run = live.prompt(text, {
			streamingBehavior: behavior,
			onPromptAdmitted: () => {
				admitted = true;
				admission.resolve();
			},
		});
		const settledPromise = run.then(
			value => {
				settled = true;
				forwarded = value;
			},
			error => {
				settled = true;
				failure = error;
			},
		);
		let timer: NodeJS.Timeout | undefined;
		const timeout = new Promise<void>(resolve => {
			timer = setTimeout(resolve, ADMISSION_WAIT_MS);
			timer.unref?.();
		});
		await Promise.race([admission.promise, settledPromise, timeout]);
		clearTimeout(timer);
		if (failure !== undefined && !admitted) throw new BridgeError("prompt_failed", errorMessage(failure));
		if (!settled) {
			void settledPromise.then(() => {
				if (failure !== undefined) this.emitEvent("prompt_error", { message: errorMessage(failure) });
			});
		}
		return {
			admitted,
			settled,
			...(forwarded !== undefined ? { forwardedToModel: forwarded } : {}),
			...(failure !== undefined ? { error: errorMessage(failure) } : {}),
		};
	}

	#abort(): Json {
		const ctx = this.#requireCtx();
		const live = this.#resolveLive();
		const wasBusy = live ? live.isStreaming : !ctx.isIdle();
		ctx.abort();
		this.scheduleState();
		return { wasBusy };
	}

	#listCommands(): Json {
		const commands: Json[] = [];
		for (const def of BUILTIN_SLASH_COMMAND_DEFS) {
			let description: string | undefined;
			try {
				description = def.description;
			} catch {
				description = undefined;
			}
			commands.push({
				name: def.name,
				aliases: def.aliases ?? [],
				description: description ?? null,
				allowArgs: def.allowArgs === true,
				source: "builtin",
			});
		}
		for (const command of this.#pi?.getCommands() ?? []) {
			commands.push({
				name: command.name,
				aliases: [],
				description: command.description ?? null,
				allowArgs: true,
				source: command.source,
				...(command.location ? { location: command.location } : {}),
			});
		}
		return { commands };
	}
}

let bridge: DesktopBridge | undefined;

function isMainTui(ctx: ExtensionContext): boolean {
	return ctx.agent.kind === "main" && ctx.mode === "tui" && ctx.hasUI;
}

export default function ompDesktopBridge(pi: ExtensionAPI): void {
	pi.on("session_start", (_event, ctx) => {
		if (!isMainTui(ctx)) return;
		const pipePath = resolvePipePath();
		if (!pipePath) return;
		bridge ??= new DesktopBridge(pipePath);
		bridge.attach(pi, ctx);
	});

	pi.on("session_switch", (_event, ctx) => {
		if (isMainTui(ctx)) bridge?.refresh(ctx, true);
	});

	pi.on("agent_start", (_event, ctx) => {
		if (!isMainTui(ctx) || !bridge) return;
		bridge.refresh(ctx, false);
		bridge.emitEvent("agent_start");
		bridge.scheduleState();
	});

	pi.on("agent_end", (event, ctx) => {
		if (!isMainTui(ctx) || !bridge) return;
		bridge.emitEvent("agent_end", { willContinue: event.willContinue === true });
		bridge.scheduleState();
	});

	pi.on("message_start", (event, ctx) => {
		if (!isMainTui(ctx) || !bridge) return;
		if (event.message.role !== "user") return;
		bridge.emitEvent("user_message", { text: preview(messageText(event.message)) });
		bridge.scheduleState();
	});

	pi.on("session_shutdown", (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		bridge?.dispose();
		bridge = undefined;
	});

	pi.registerCommand("desktop-bridge", {
		description: "Show OMP Desktop bridge connection status",
		handler: async (args, ctx) => {
			const current = bridge;
			if (!current) {
				ctx.ui.notify("OMP Desktop bridge is inactive in this session.", "info");
				return;
			}
			current.emitEvent("command", { command: "desktop-bridge", args: args.trim() });
			ctx.ui.notify(
				current.connected
					? "OMP Desktop bridge: connected."
					: `OMP Desktop bridge: waiting for host${current.lastConnectError ? ` (${current.lastConnectError})` : ""}.`,
				"info",
			);
		},
	});
}
