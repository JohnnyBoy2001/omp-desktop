/**
 * omp-desktop-bridge — connects the main interactive OMP session to the OMP Desktop host.
 *
 * Discovery: `host.json` (`OMP_DESKTOP_HOST_FILE`, else `%LOCALAPPDATA%\OmpDesktop\host.json`) is read on every
 * connect attempt. Its directory is watched so a (re)started host is reached immediately; otherwise attempts back
 * off 5 s → 30 s. With no host the cost of the bridge is one failed file read per backoff tick.
 *
 * Transport: this process is a client of the Windows named pipe `\\.\pipe\<host.json bridgePipe>`, NDJSON.
 *
 * Mutual auth (HMAC-SHA256 hex, key = base64url-decoded `bridgeSecret`):
 *   host   → {"type":"challenge","v":1,"nonce":<b64url>}
 *   bridge → {"type":"hello", v, …BridgeState, "auth":{"mac":HMAC(key,"bridge|"+hostNonce),"nonce":<b64url>}}
 *   host   → {"type":"welcome","mac":HMAC(key,"host|"+bridgeNonce)}
 * The bridge honors no request, pushes no state and emits no event until the welcome MAC verifies; a bad MAC or a
 * missing challenge/welcome (5 s) drops the connection.
 *
 * bridge → host (after welcome)
 *   {"type":"state", …BridgeState}                         full state, 25 ms after any change (never deduplicated)
 *   {"type":"event", name, …}                              agent_start · agent_end · user_message · command ·
 *                                                          prompt_error · ask · approval · cost · usage · handoff
 *   {"type":"response", id, ok:true, result} | {"type":"response", id, ok:false, error:{code,message}}
 * host → bridge: {"id", "method", "params"}
 *   state.get · model.list · model.set · model.setTask · model.clearTask · model.assignRole · model.clearRole ·
 *   model.cycle · thinking.set · thinking.cycle · command.run · prompt · abort · compact · rename · commands.list ·
 *   snippets.list · snippets.save · snippets.delete · cost.get · usage.get · subagents.get · subagents.prompt · browser.setTarget · session.shutdown · planReview.resolve
 *
 * Only the main agent of an interactive (TUI) session activates the bridge. Nothing is printed to the terminal and
 * no callback throws into omp.
 *
 * Agent tool `desktop_models` (same activation): catalog / policy / propose for OMP Desktop's model visibility, over a
 * separate WebSocket to the host (`host.json` port + token, `client=skill`). It never approves or writes settings; the
 * `omp-desktop-models` skill in `skills/` (loaded when omp gets this directory as `-e`, via `package.json`) explains it.
 *
 * Reply formatting (same activation): while the host's `settings.json` (next to `host.json`) has `replyFormatting: true`,
 * `before_agent_start` appends a short Markdown-formatting block to the main agent's system prompt. The file is re-read
 * on every prompt; only that key is used.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ImageContent, UsageLimit, UsageReport } from "@oh-my-pi/pi-ai";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import type {
	AgentSession,
	CustomEditor,
	ExtensionAPI,
	ExtensionContext,
	PlanReviewChoice,
	PlanReviewRequestedEvent,
} from "@oh-my-pi/pi-coding-agent";
import { acquireModelRoleMutation } from "@oh-my-pi/pi-coding-agent/config/model-presets";
import { resolveModelRoleValue } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { getKnownRoleIds, getRoleInfo, MODEL_ROLE_IDS, roleCandidatePool } from "@oh-my-pi/pi-coding-agent/config/model-roles";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { sessionFileBelongsToRoot } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import {
	BUILTIN_SLASH_COMMAND_DEFS,
	BUILTIN_SLASH_COMMAND_RESERVED_NAMES,
} from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { limitMatchesActiveAccount } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/active-oauth-account";
import { dropHeadlessTabs } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import * as piUtils from "@oh-my-pi/pi-utils";

/**
 * omp's configured thinking level (`auto` or an effort). Declared here: omp 19 rejects every
 * `@oh-my-pi/pi-tui/<subpath>` of the old pi-tui, type-only imports included.
 */
type ConfiguredThinkingLevel = "inherit" | "off" | "auto" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** A role value `selector[:level]`, as omp's model selector writes it (omp 18 pi-tui, omp 19 `config/model-selector`). */
function formatModelSelectorValue(selector: string, thinkingLevel: ConfiguredThinkingLevel | undefined): string {
	return thinkingLevel && thinkingLevel !== "inherit" ? `${selector}:${thinkingLevel}` : selector;
}

const PROTOCOL_VERSION = 1;
const PIPE_PREFIX = "\\\\.\\pipe\\";
const HOST_FILE_ENV = "OMP_DESKTOP_HOST_FILE";
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 30_000;
const WATCH_DEBOUNCE_MS = 100;
const AUTH_STEP_TIMEOUT_MS = 5_000;
const MAX_LINE_CHARS = 16 * 1024 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const IMAGE_BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const MIN_KEY_BYTES = 16;
const NONCE_BYTES = 32;
const ADMISSION_WAIT_MS = 5_000;
const STATE_DEBOUNCE_MS = 25;
const FEED_POLL_MS = 1_000;
/**
 * Cadence of the bridge's own `fetchUsageReports()`. AuthStorage caches reports (~5 min) and the auth-broker client
 * caches `/v1/usage` (15 s), so most refreshes cost no network call and the broker is never polled faster than this.
 */
const USAGE_REFRESH_MS = 2 * 60_000;
/** Retry delay after a failed or empty fetch. */
const USAGE_RETRY_MS = 60_000;
const USAGE_FETCH_TIMEOUT_MS = 10_000;
const PREVIEW_CHARS = 200;
/** Plan text carried by a pending plan review in BridgeState `input` (the GUI shows it next to the choices). */
const PLAN_CONTENT_CHARS = 100_000;
const PLAN_REVIEW_CHOICES: Record<string, true> = { execute: true, compact: true, keep: true, refine: true, save: true };
const SNIPPET_DEFAULT_ORDER = 9999;
const DEFAULT_CYCLE_ORDER = ["smol", "default", "slow"];
/** Per-agent model overrides; its `task` entry is the Task subagent model the native picker's Task mode switches. */
const TASK_MODEL_OVERRIDES = "task.agentModelOverrides";
const PIPE_NAME_PATTERN = /^[A-Za-z0-9._-]{1,200}$/;
/** Ctrl+Alt+Shift+F12: unbound in omp, and seen by the bridge's composer key handler only while the composer has focus. */
const COMPOSER_PROBE = "\x1b[24;8~";
/** Enter as a CSI-u key report, which omp decodes as `enter` in every keyboard mode. */
const COMPOSER_ENTER = "\x1b[13u";
/** Max wait for omp 19.4.6+'s native Windows console input thread to deliver a synthetic probe or Enter. */
const COMPOSER_CONSOLE_TIMEOUT_MS = 250;
const COMPOSER_CONSOLE_POLL_MS = 10;
const STD_INPUT_HANDLE = -10;
const KEY_EVENT = 1;
const INPUT_RECORD_BYTES = 20;

interface Kernel32Console {
	GetStdHandle(nStdHandle: number): unknown;
	WriteConsoleInputW(handle: unknown, records: unknown, length: number, written: unknown): number;
}

let cachedConsoleWriter: { api: Kernel32Console; ptr: (buf: ArrayBufferView) => unknown } | null | undefined;

/**
 * omp 19.4.6+ on Windows reads the console on a native thread (`startConsoleInputReader`) instead of
 * `process.stdin`, so synthetic `process.stdin.emit("data", ...)` never reaches the TUI. Writing `KEY_EVENT`
 * records to `STD_INPUT_HANDLE` feeds that reader directly (for both host ConPTY and external terminals).
 */
async function writeWindowsConsoleInput(text: string): Promise<boolean> {
	if (process.platform !== "win32" || !text.length) return false;
	if (cachedConsoleWriter === undefined) {
		try {
			// Runtime-only Bun built-in: static import breaks Node-hosted unit tests (`bridge-control.test.mjs`).
			const ffi = (await import("bun:ffi")) as {
				dlopen(path: string, symbols: Record<string, unknown>): { symbols: Kernel32Console };
				ptr(buf: ArrayBufferView): unknown;
			};
			const lib = ffi.dlopen("kernel32.dll", {
				GetStdHandle: { args: ["i32"], returns: "ptr" },
				WriteConsoleInputW: { args: ["ptr", "ptr", "u32", "ptr"], returns: "i32" },
			});
			cachedConsoleWriter = { api: lib.symbols, ptr: ffi.ptr };
		} catch (error) {
			cachedConsoleWriter = null;
			log("windows console input writer unavailable", { error: errorMessage(error) });
		}
	}
	if (!cachedConsoleWriter) return false;
	const { api, ptr } = cachedConsoleWriter;
	const handle = api.GetStdHandle(STD_INPUT_HANDLE);
	if (!handle || handle === -1 || handle === -1n || handle === 0xffffffffffffffffn) return false;
	const buf = new Uint8Array(text.length * INPUT_RECORD_BYTES);
	const view = new DataView(buf.buffer);
	for (let i = 0; i < text.length; i++) {
		const off = i * INPUT_RECORD_BYTES;
		view.setUint16(off, KEY_EVENT, true);
		view.setInt32(off + 4, 1, true); // bKeyDown = TRUE
		view.setUint16(off + 8, 1, true); // wRepeatCount = 1
		view.setUint16(off + 14, text.charCodeAt(i), true); // UnicodeChar
	}
	const written = new Uint32Array(1);
	const ok = api.WriteConsoleInputW(handle, ptr(buf), text.length, ptr(written));
	return ok !== 0 && written[0] === text.length;
}
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+={0,2}$/;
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
type BrowserMode = "default" | "embedded" | "relay";
type Phase = "idle" | "connecting" | "challenge" | "welcome" | "ready";
type CommandRoute = "editor" | "session";
type RoleScope = "global" | "project";

/**
 * A dialog open in the omp terminal (BridgeState `input`): an `ask` tool call, a tool approval, or the plan review.
 * Collab mirrors asks and approvals to the GUI only while its room is healthy, and never mirrors the plan review, so
 * this list is how the GUI learns that the terminal is waiting on the user.
 */
type TerminalInput =
	| { kind: "ask" | "approval"; id: string; title: string }
	| {
			kind: "planReview";
			id: string;
			title: string;
			planFilePath: string;
			planContent: string;
			options: Array<{ id: string; label: string; disabled: boolean }>;
			tiers: Array<{ role: string; provider: string; model: string }>;
	  };

interface ResolvedRole {
	role: string;
	selector: string | null;
	model: { provider: string; id: string } | null;
	thinkingLevel: string | null;
	source: "runtime" | "overlay" | "project" | "global" | "default" | null;
}

class BridgeError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}

/** Validate encoded size without allocating a decoded copy of every attachment. */
function promptImages(images: unknown[]): ImageContent[] {
	for (let index = 0; index < images.length; index++) {
		const image = asRecord(images[index]);
		if (image?.type !== "image" || typeof image.mimeType !== "string" || !IMAGE_MIME_TYPES.has(image.mimeType)) {
			throw new BridgeError("invalid_params", `images[${index}] must be a PNG, JPEG, GIF or WebP ImageContent`);
		}
		const data = image.data;
		if (typeof data !== "string" || data.length === 0 || data.length % 4 !== 0 || !IMAGE_BASE64_PATTERN.test(data)) {
			throw new BridgeError("invalid_params", `images[${index}].data must be nonempty standard base64`);
		}
		const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
		const bytes = data.length / 4 * 3 - padding;
		if (bytes > MAX_IMAGE_BYTES) throw new BridgeError("invalid_params", `images[${index}] exceeds the 5 MiB image limit`);
		// Padding bits must be zero: Node's forgiving decoder would otherwise accept malformed encodings.
		if (padding && (BASE64_ALPHABET.indexOf(data[data.length - padding - 1]) & (padding === 2 ? 15 : 3)) !== 0) {
			throw new BridgeError("invalid_params", `images[${index}].data must be canonical base64`);
		}
	}
	return images as ImageContent[];
}

function subagentPromptParams(params: Json): { agentId: string; text: string; images: ImageContent[] } {
	const { agentId, text, images } = params;
	if (typeof agentId !== "string" || !agentId.trim()) throw new BridgeError("invalid_params", "agentId is required");
	if (typeof text !== "string") throw new BridgeError("invalid_params", "text must be a string (empty is allowed with images)");
	if (!Array.isArray(images) || images.length === 0) throw new BridgeError("invalid_params", "images must be a nonempty array");
	return { agentId, text, images: promptImages(images) };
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

/**
 * Session entry types omp's Collab host replicates to guests (`WIRE_SESSION_ENTRY_TYPES` in omp `collab/host.ts`). A
 * guest never receives the `reset_boundary` entry itself, so the boundary is located by the nearest of these before it.
 */
const COLLAB_ENTRY_TYPES: Record<string, true> = {
	message: true,
	custom_message: true,
	compaction: true,
	branch_summary: true,
	model_change: true,
	thinking_level_change: true,
};

/** BridgeState `resetBoundary`: the latest `/clear` on the active branch (docs/protocol.md). */
interface ResetBoundary {
	id: string;
	/** Nearest Collab-replicated entry before the boundary in file order; null when none precedes it. */
	lastHiddenId: string | null;
}

/** Latest `reset_boundary` on the active branch (omp's own rebuild rule), or null when the branch has none. */
function latestResetBoundary(sessionManager: ExtensionContext["sessionManager"]): ResetBoundary | null {
	const branch = sessionManager.getBranch();
	let id: string | undefined;
	for (let i = branch.length - 1; i >= 0; i--) {
		if (branch[i].type === "reset_boundary") {
			id = branch[i].id;
			break;
		}
	}
	if (id === undefined) return null;
	const entries = sessionManager.getEntries();
	let index = entries.length - 1;
	while (index >= 0 && entries[index].id !== id) index--;
	for (let i = index - 1; i >= 0; i--) {
		if (COLLAB_ENTRY_TYPES[entries[i].type]) return { id, lastHiddenId: entries[i].id };
	}
	return { id, lastHiddenId: null };
}

function resetBoundaryKey(boundary: ResetBoundary | null): string {
	return boundary ? `${boundary.id}\n${boundary.lastHiddenId ?? ""}` : "";
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string {
	if (error && typeof error === "object" && "code" in error && typeof error.code === "string") return error.code;
	return errorMessage(error);
}

function log(message: string, fields?: Json, level: "debug" | "warn" = "debug"): void {
	try {
		piUtils.logger?.[level]?.(`omp-desktop-bridge: ${message}`, fields);
	} catch {
		// Logging must never affect the session.
	}
}

function preview(text: string): string {
	return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text;
}

/**
 * The thinking selectors `model.assignRole` accepts for `model`: the omp model hub's `#thinkingOptionsFor`
 * (packages/tui/src/overlays/model-hub.ts), no `auto` for an unverified ladder. A non-reasoning model gets only
 * `inherit`, the level the hub falls back to when it offers none.
 */
function roleThinkingOptions(model: Model): string[] {
	if (!model.reasoning) return ["inherit"];
	const auto = model.thinking?.unverified ? [] : ["auto"];
	return ["inherit", "off", ...auto, ...getSupportedEfforts(model)];
}

function slashCommandName(text: string): string {
	const body = text.slice(1);
	const end = body.search(/\s/);
	return end === -1 ? body : body.slice(0, end);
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

function asRecord(value: unknown): Json | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined;
}

function sameDir(a: string, b: string): boolean {
	const left = path.resolve(a);
	const right = path.resolve(b);
	return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

// ── host discovery and auth ─────────────────────────────────────────────────

interface HostEndpoint {
	pipe: string;
	pipePath: string;
	key: Buffer;
}

function resolveHostFile(): string | undefined {
	const configured = process.env[HOST_FILE_ENV]?.trim();
	if (configured) return path.resolve(configured);
	const localAppData = process.env.LOCALAPPDATA?.trim();
	return localAppData ? path.join(localAppData, "OmpDesktop", "host.json") : undefined;
}

function decodeBase64Url(value: unknown, minBytes: number): Buffer | undefined {
	if (typeof value !== "string" || !BASE64URL_PATTERN.test(value)) return undefined;
	const bytes = Buffer.from(value, "base64url");
	return bytes.length >= minBytes ? bytes : undefined;
}

/** Parse `host.json` and check its version. Returns the object, or a short reason (never containing file contents). */
function readHostJson(file: string): Json | string {
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch (error) {
		return errorCode(error) === "ENOENT" ? "no host.json" : `host.json unreadable (${errorCode(error)})`;
	}
	let parsed: Json | undefined;
	try {
		parsed = asRecord(JSON.parse(raw));
	} catch {
		return "host.json is not JSON";
	}
	if (!parsed || parsed.v !== PROTOCOL_VERSION) return "host.json has an unsupported version";
	return parsed;
}

/** Read `host.json`. Returns the endpoint, or a short reason (never containing file contents). */
function readHostEndpoint(file: string): HostEndpoint | string {
	const parsed = readHostJson(file);
	if (typeof parsed === "string") return parsed;
	const pipe = parsed.bridgePipe;
	if (typeof pipe !== "string" || !PIPE_NAME_PATTERN.test(pipe)) return "host.json has no valid bridgePipe";
	const key = decodeBase64Url(parsed.bridgeSecret, MIN_KEY_BYTES);
	if (!key) return "host.json has no valid bridgeSecret";
	return { pipe, pipePath: PIPE_PREFIX + pipe, key };
}

/** Identity of the current host.json write (stat only: reading would bump last-access and re-fire the watcher). */
function hostFileStamp(file: string): string | undefined {
	try {
		const stat = fs.statSync(file);
		return `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
	} catch {
		return undefined;
	}
}

function hmacHex(key: Buffer, message: string): string {
	return crypto.createHmac("sha256", key).update(message, "utf8").digest("hex");
}

function macMatches(expected: string, actual: unknown): boolean {
	if (typeof actual !== "string" || actual.length !== expected.length) return false;
	return crypto.timingSafeEqual(Buffer.from(expected, "utf8"), Buffer.from(actual, "utf8"));
}

// ── prompt snippets (same discovery/inheritance/order as ~/.omp/agent/extensions/prompt-snippets.ts) ───────

type SnippetSource = "builtin" | "inherited" | "user" | "project";
type SnippetScope = "builtin" | "user" | "project";
type WritableSnippetScope = "user" | "project";

interface PromptSnippet {
	id: string;
	path: string;
	name: string;
	description: string;
	placement: "prepend" | "append";
	order: number;
	body: string;
	scope: SnippetScope;
	source: SnippetSource;
}

const BUILTIN_SNIPPETS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "snippets");
const SNIPPET_MAX_NAME = 120;
const SNIPPET_MAX_DESCRIPTION = 300;
const SNIPPET_MAX_BODY = 64 * 1024;
const WINDOWS_RESERVED_BASENAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const SAFE_YAML_PLAIN = /^[A-Za-z0-9 _./()-]+$/;
const YAML_AMBIGUOUS_LITERAL = /^(true|false|yes|no|on|off|null|~|[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)$/i;

/** Default agent dir behind a standard `<root>/profiles/<name>/agent` profile agent dir. */
function inheritedAgentDirOf(agentDir: string): string | undefined {
	const resolved = path.resolve(agentDir);
	const agentDirName = path.basename(resolved);
	const profilesDir = path.dirname(path.dirname(resolved));
	const profilesDirName = path.basename(profilesDir);
	const standard =
		process.platform === "win32"
			? agentDirName.toLowerCase() === "agent" && profilesDirName.toLowerCase() === "profiles"
			: agentDirName === "agent" && profilesDirName === "profiles";
	return standard ? path.join(path.dirname(profilesDir), "agent") : undefined;
}

function snippetDirs(cwd: string): { builtin: string; inheritedUser?: string; user: string; project: string } {
	const agentDir = piUtils.getAgentDir();
	const inherited = inheritedAgentDirOf(agentDir);
	return {
		builtin: BUILTIN_SNIPPETS_DIR,
		inheritedUser: inherited && !sameDir(inherited, agentDir) ? path.join(inherited, "snippets") : undefined,
		user: path.join(agentDir, "snippets"),
		project: path.join(piUtils.getProjectAgentDir(cwd), "snippets"),
	};
}

function snippetScopeOf(source: SnippetSource): SnippetScope {
	if (source === "builtin") return "builtin";
	if (source === "project") return "project";
	return "user";
}

function parseSnippet(filePath: string, raw: string, source: SnippetSource): PromptSnippet | undefined {
	if (!/^---\r?\n/.test(raw)) return undefined;
	const { frontmatter, body: rawBody } = piUtils.parseFrontmatter(raw, { source: filePath });
	const body = rawBody.trim();
	if (!body) return undefined;
	const rawName = typeof frontmatter.name === "string" ? frontmatter.name.trim() : "";
	const rawOrder = frontmatter.order;
	const order =
		typeof rawOrder === "number"
			? Math.trunc(rawOrder)
			: Number.parseInt(typeof rawOrder === "string" ? rawOrder : "", 10);
	const resolved = path.resolve(filePath);
	return {
		id: resolved,
		path: resolved,
		name: rawName || path.basename(filePath).replace(/\.md$/i, ""),
		description: typeof frontmatter.description === "string" ? frontmatter.description.trim() : "",
		placement: frontmatter.placement === "prepend" ? "prepend" : "append",
		order: Number.isFinite(order) ? order : SNIPPET_DEFAULT_ORDER,
		body,
		scope: snippetScopeOf(source),
		source,
	};
}

async function readSnippetText(filePath: string): Promise<string> {
	if (typeof Bun !== "undefined") return Bun.file(filePath).text();
	return (await fs.promises.readFile(filePath, "utf8")).replace(/^\uFEFF/, "");
}

async function loadSnippetDir(dir: string, source: SnippetSource): Promise<PromptSnippet[]> {
	let names: string[];
	try {
		names = await fs.promises.readdir(dir);
	} catch (error) {
		if (!piUtils.isEnoent(error)) log("snippet directory unreadable", { dir, error: errorMessage(error) });
		return [];
	}
	const files = names.filter(name => name.toLowerCase().endsWith(".md")).sort((a, b) => a.localeCompare(b));
	const loaded = await Promise.all(
		files.map(async name => {
			const filePath = path.join(dir, name);
			try {
				return parseSnippet(filePath, await readSnippetText(filePath), source);
			} catch (error) {
				log("snippet unreadable", { path: filePath, error: errorMessage(error) });
				return undefined;
			}
		}),
	);
	return loaded.filter((snippet): snippet is PromptSnippet => snippet !== undefined);
}

function compareSnippets(a: PromptSnippet, b: PromptSnippet): number {
	if (a.placement !== b.placement) return a.placement === "prepend" ? -1 : 1;
	return a.order - b.order || a.name.localeCompare(b.name) || a.path.localeCompare(b.path);
}

function yamlScalar(value: string): string {
	if (SAFE_YAML_PLAIN.test(value) && value === value.trim() && !YAML_AMBIGUOUS_LITERAL.test(value)) return value;
	return JSON.stringify(value);
}

function serializeSnippetMarkdown(fields: {
	name: string;
	description: string;
	placement: "prepend" | "append";
	order: number;
	body: string;
}): string {
	const lines = [
		"---",
		`name: ${yamlScalar(fields.name)}`,
		...(fields.description ? [`description: ${yamlScalar(fields.description)}`] : []),
		`placement: ${fields.placement}`,
		...(fields.order !== SNIPPET_DEFAULT_ORDER ? [`order: ${fields.order}`] : []),
		"---",
		fields.body,
		"",
	];
	return lines.join("\n");
}

function slugifySnippetName(name: string): string {
	const base = name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 64);
	if (!base) return "snippet";
	return WINDOWS_RESERVED_BASENAME.test(base) ? `snippet-${base}` : base;
}

function sameFilePath(a: string, b: string): boolean {
	const left = path.resolve(a);
	const right = path.resolve(b);
	return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function writableSnippetScopeOf(filePath: string, dirs: { user: string; project: string }): WritableSnippetScope | null {
	const resolved = path.resolve(filePath);
	const base = path.basename(resolved);
	if (!base.toLowerCase().endsWith(".md") || base.length <= 3) return null;
	const parent = path.dirname(resolved);
	if (sameDir(parent, dirs.user)) return "user";
	if (sameDir(parent, dirs.project)) return "project";
	return null;
}

async function allocateSnippetPath(dir: string, name: string): Promise<string> {
	const slug = slugifySnippetName(name);
	for (let attempt = 1; attempt <= 999; attempt++) {
		const candidate = path.join(dir, attempt === 1 ? `${slug}.md` : `${slug}-${attempt}.md`);
		try {
			await fs.promises.access(candidate);
		} catch (error) {
			if (piUtils.isEnoent(error)) return path.resolve(candidate);
			throw error;
		}
	}
	throw new BridgeError("internal", "Could not allocate a unique snippet filename");
}

async function writeFileAtomic(targetPath: string, content: string): Promise<void> {
	const dir = path.dirname(targetPath);
	await fs.promises.mkdir(dir, { recursive: true });
	const tmp = path.join(dir, `.${path.basename(targetPath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
	try {
		await fs.promises.writeFile(tmp, content, "utf8");
		await fs.promises.rename(tmp, targetPath);
	} catch (error) {
		await fs.promises.unlink(tmp).catch(() => {});
		throw error;
	}
}

// ── session cost ────────────────────────────────────────────────────────────

interface CostWindowSnapshot {
	cost: number;
	premiumRequests: number;
	unknownCount: number;
	incomplete: boolean;
	sinceClear: boolean;
}

type CostManager = Pick<
	AgentSession["sessionManager"],
	"getSessionId" | "getLeafId" | "getEntry" | "getEntries" | "getArtifactsDir"
>;

interface CostWindow {
	snapshot(manager: CostManager): Promise<CostWindowSnapshot>;
}

type CostWindowClass = new () => CostWindow;

interface CostPayload {
	main: number;
	agents: number;
	total: number;
	premiumRequests: number;
	incomplete: boolean;
	unknownCount: number;
	sinceClear: boolean;
	source: "session-cost-report" | "native";
}

/**
 * Live cost of the main session plus its descendant agents. Prefers the user's session-cost-report live window
 * (`CostDisplayWindow`, the same projection as its "Session cost (main + agents)" widget); the main share is the same
 * window computed without the artifacts directory, so `agents = total − main` uses identical eligibility, dedupe and
 * `/clear` rules. Without that extension it falls back to the native usage index (status-line floor).
 */
class CostTracker {
	#module: Promise<CostWindowClass | undefined> | undefined;
	#total: CostWindow | undefined;
	#main: CostWindow | undefined;
	#mainManager: CostManager | undefined;
	#mainSource: CostManager | undefined;

	#loadModule(): Promise<CostWindowClass | undefined> {
		this.#module ??= (async () => {
			const file = path.join(piUtils.getBaseConfigRoot(), "extensions", "session-cost-report", "display.ts");
			if (!fs.existsSync(file)) {
				return undefined;
			}
			try {
				// Runtime-selected user file that may be absent: cannot be a static import.
				const module: unknown = await import(pathToFileURL(file).href);
				const ctor = asRecord(module)?.CostDisplayWindow;
				if (typeof ctor !== "function") {
					return undefined;
				}
				return ctor as CostWindowClass;
			} catch {
				return undefined;
			}
		})();
		return this.#module;
	}

	/** A stable root-only view of `manager` (no artifacts dir ⇒ no descendant journals). */
	#rootOnly(manager: CostManager): CostManager {
		if (this.#mainSource !== manager || !this.#mainManager) {
			this.#mainSource = manager;
			this.#mainManager = {
				getSessionId: () => manager.getSessionId(),
				getLeafId: () => manager.getLeafId(),
				getEntry: id => manager.getEntry(id),
				getEntries: () => manager.getEntries(),
				getArtifactsDir: () => null,
			};
		}
		return this.#mainManager;
	}

	async snapshot(live: AgentSession, selfAgentId: string, registryRefs: () => Iterable<{ id: string; status: string }>): Promise<CostPayload> {
		const Window = await this.#loadModule();
		if (Window) {
			this.#total ??= new Window();
			this.#main ??= new Window();
			const manager = live.sessionManager;
			try {
				const [total, main] = await Promise.all([
					this.#total.snapshot(manager),
					this.#main.snapshot(this.#rootOnly(manager)),
				]);
				const agents = Math.max(0, Number((total.cost - main.cost).toFixed(12)));
				return {
					main: main.cost,
					agents,
					total: total.cost,
					premiumRequests: total.premiumRequests,
					incomplete: total.incomplete || total.unknownCount > 0 || main.incomplete,
					unknownCount: total.unknownCount,
					sinceClear: total.sinceClear,
					source: "session-cost-report",
				};
			} catch (error) {
				log("cost window failed", { error: errorMessage(error) });
				return { ...this.#native(live, selfAgentId, registryRefs), incomplete: true };
			}
		}
		return this.#native(live, selfAgentId, registryRefs);
	}

	/** Native usage index: own spend plus completed task results; running subagents are not yet counted. */
	#native(live: AgentSession, selfAgentId: string, registryRefs: () => Iterable<{ id: string; status: string }>): CostPayload {
		const stats = live.sessionManager.getUsageStatistics();
		const agents = Math.max(0, stats.subagentCost ?? 0);
		let running = false;
		for (const ref of registryRefs()) {
			if (ref.id !== selfAgentId && ref.status === "running") {
				running = true;
				break;
			}
		}
		return {
			main: Math.max(0, stats.cost - agents),
			agents,
			total: stats.cost,
			premiumRequests: stats.premiumRequests,
			incomplete: running,
			unknownCount: 0,
			sinceClear: false,
			source: "native",
		};
	}
}

// ── subscription usage ──────────────────────────────────────────────────────

interface UsageWindow {
	/** Used share of the window, 0–100 (unrounded). */
	percent: number;
	/** Epoch ms of the window reset; null when the provider gives none. */
	resetsAt: number | null;
}

interface UsagePayload {
	provider: string | null;
	tier: string | null;
	fiveHour: UsageWindow | null;
	daily: UsageWindow | null;
	sevenDay: UsageWindow | null;
	monthly: UsageWindow | null;
	/** Newest `fetchedAt` (epoch ms) of the reports behind the shown windows. */
	fetchedAt: number | null;
}

type UsageWindowClass = "fiveHour" | "daily" | "sevenDay" | "monthly";
type AccountIdentity = Parameters<typeof limitMatchesActiveAccount>[2];

interface UsageCandidate {
	id: string | undefined;
	windowClass: UsageWindowClass;
	window: UsageWindow;
	fetchedAt: number | undefined;
}

interface UsageScopeGroup {
	priority: number;
	tier: string | undefined;
	candidates: UsageCandidate[];
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/**
 * Providers whose subscription quota is one monthly bucket, so their `monthly`/`30d` window is the one to show.
 * Mirrors omp's status line `MONTHLY_SUBSCRIPTION_PROVIDERS` (`packages/tui/src/status-line/component.ts`).
 */
const MONTHLY_SUBSCRIPTION_PROVIDERS: Record<string, true> = {
	"alibaba-token-plan": true,
	cursor: true,
	"opencode-go": true,
};

function usageScopeValue(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined;
}

function usageWindowClass(windowId: unknown, durationMs: unknown, monthlyProvider: boolean): UsageWindowClass | undefined {
	if (windowId === "5h") return "fiveHour";
	if (windowId === "7d") return "sevenDay";
	if (windowId === "daily" || windowId === "24h" || windowId === "1d") return "daily";
	if (typeof durationMs === "number") {
		if (Math.abs(durationMs - 5 * HOUR_MS) <= 60_000) return "fiveHour";
		if (Math.abs(durationMs - DAY_MS) <= 60_000) return "daily";
		if (Math.abs(durationMs - 7 * DAY_MS) <= 60_000) return "sevenDay";
	}
	if (monthlyProvider && (windowId === "monthly" || windowId === "30d")) return "monthly";
	return undefined;
}

/** Cursor's merged endpoints: prefer the personal dashboard rails over legacy per-model request fractions. */
function cursorMonthlyPriority(limitId: string | undefined): number {
	if (limitId === "cursor:usd:individual-auto") return 0;
	if (limitId === "cursor:usd:individual-plan" || limitId === "cursor:usd:individual-overall") return 1;
	if (limitId?.startsWith("cursor:usd:individual-")) return 2;
	return 3;
}

/**
 * The quota windows omp's status-line `usage` segment shows for the active model: reports of the model's provider,
 * limits of the active OAuth account, model-scoped groups before provider-wide ones, untiered before tiered. Port of
 * `StatusLineComponent#normalizeUsageReports` (omp 18.11) without the saved-reset (✦) summary.
 */
function normalizeUsage(
	reports: readonly unknown[],
	provider: string | undefined,
	modelId: string | undefined,
	identity: AccountIdentity,
): UsagePayload {
	const activeModelId = usageScopeValue(modelId);
	const monthlyProvider = provider !== undefined && MONTHLY_SUBSCRIPTION_PROVIDERS[provider] === true;
	const groups = new Map<string, UsageScopeGroup>();
	for (const entry of reports) {
		const report = asRecord(entry);
		if (!report || !Array.isArray(report.limits)) continue;
		if (provider && report.provider !== provider) continue;
		const usageReport = report as unknown as UsageReport;
		const limits: readonly unknown[] = usageReport.limits;
		const fetchedAt = typeof usageReport.fetchedAt === "number" ? usageReport.fetchedAt : undefined;
		const planType = usageReport.metadata?.planType;
		for (const item of limits) {
			const limit = asRecord(item);
			const scope = asRecord(limit?.scope);
			const amount = asRecord(limit?.amount);
			if (!limit || !scope || !amount) continue;
			if (identity && !limitMatchesActiveAccount(usageReport, limit as unknown as UsageLimit, identity)) continue;
			const fraction = amount.usedFraction;
			if (typeof fraction !== "number" || !Number.isFinite(fraction)) continue;
			const window = asRecord(limit.window);
			const windowClass = usageWindowClass(scope.windowId, window?.durationMs, monthlyProvider);
			if (!windowClass) continue;
			const scopeModel = usageScopeValue(scope.modelId);
			if (scopeModel && scopeModel !== activeModelId) continue;
			// Scoped tiers (Claude Fable, Codex Spark) win; plan-wide tiers label otherwise-untiered windows.
			const tier =
				(typeof scope.tier === "string" && scope.tier.trim() ? scope.tier.trim() : undefined) ??
				(typeof planType === "string" && planType.trim() ? planType.trim() : undefined);
			const normalizedTier = usageScopeValue(tier);
			const key = `${scopeModel ?? ""}\0${normalizedTier ?? ""}`;
			const priority = scopeModel ? (normalizedTier ? 1 : 0) : normalizedTier ? 3 : 2;
			const resetsAt = window?.resetsAt;
			const candidate: UsageCandidate = {
				id: typeof limit.id === "string" ? limit.id : undefined,
				windowClass,
				window: {
					percent: fraction * 100,
					resetsAt: typeof resetsAt === "number" && Number.isFinite(resetsAt) ? resetsAt : null,
				},
				fetchedAt,
			};
			const group = groups.get(key);
			if (group) group.candidates.push(candidate);
			else groups.set(key, { priority, tier, candidates: [candidate] });
		}
	}
	let selected: UsageScopeGroup | undefined;
	for (const group of groups.values()) {
		if (!selected || group.priority < selected.priority) selected = group;
	}
	const payload: UsagePayload = {
		provider: provider ?? null,
		tier: selected?.tier ?? null,
		fiveHour: null,
		daily: null,
		sevenDay: null,
		monthly: null,
		fetchedAt: null,
	};
	let monthlyPriority = Number.POSITIVE_INFINITY;
	for (const candidate of selected?.candidates ?? []) {
		if (candidate.windowClass === "monthly") {
			const priority = cursorMonthlyPriority(candidate.id);
			if (priority >= monthlyPriority) continue;
			monthlyPriority = priority;
			payload.monthly = candidate.window;
		} else if (payload[candidate.windowClass] === null) {
			payload[candidate.windowClass] = candidate.window;
		} else {
			continue;
		}
		if (candidate.fetchedAt !== undefined) payload.fetchedAt = Math.max(payload.fetchedAt ?? 0, candidate.fetchedAt);
	}
	return payload;
}

/**
 * Subscription quota of the session's active model and account. omp 18.11 keeps no session-side report snapshot, so
 * the tracker keeps the last `live.fetchUsageReports()` result itself: one fetch at first use, then every
 * {@link USAGE_REFRESH_MS} (after a failure: {@link USAGE_RETRY_MS}), and immediately when the session id or provider
 * changes (new session, model switch, account handoff). Polls in between read the kept reports, costing nothing.
 */
class UsageTracker {
	#reports: readonly unknown[] = [];
	#key: string | undefined;
	#nextFetchAt = 0;
	#fetching = false;
	#generation = 0;

	snapshot(live: AgentSession): UsagePayload {
		const model = live.model;
		const provider = model?.provider;
		this.#refreshIfDue(live, `${live.sessionId}\0${provider ?? ""}`);
		let identity: AccountIdentity;
		if (provider) {
			try {
				identity = live.modelRegistry.authStorage.oauth.identity(provider, live.sessionId);
			} catch {
				identity = undefined;
			}
		}
		return normalizeUsage(this.#reports, provider, model?.id, identity);
	}

	/** Forces a fetch on the next snapshot (e.g. after an account handoff). */
	invalidate(): void {
		this.#nextFetchAt = 0;
	}

	#refreshIfDue(live: AgentSession, key: string): void {
		if (key !== this.#key) {
			this.#key = key;
			this.#nextFetchAt = 0;
			this.#generation++;
		}
		const now = Date.now();
		if (this.#fetching || now < this.#nextFetchAt || typeof live.fetchUsageReports !== "function") return;
		this.#fetching = true;
		const generation = this.#generation;
		live
			.fetchUsageReports(AbortSignal.timeout(USAGE_FETCH_TIMEOUT_MS))
			.then(reports => {
				if (generation !== this.#generation) return false;
				if (Array.isArray(reports)) this.#reports = reports;
				return Array.isArray(reports) && reports.length > 0;
			})
			.catch(error => {
				log("usage fetch failed", { error: errorMessage(error) });
				return false;
			})
			.then(ok => {
				this.#fetching = false;
				if (generation !== this.#generation) {
					this.#nextFetchAt = 0;
					return;
				}
				this.#nextFetchAt = Date.now() + (ok ? USAGE_REFRESH_MS : USAGE_RETRY_MS);
			});
	}
}

// ── subagent progress cache ─────────────────────────────────────────────────

/** omp's subagent bus channels (`TASK_SUBAGENT_*_CHANNEL`, `task/types.ts`), as literals so the bridge imports no new module. */
const TASK_SUBAGENT_PROGRESS_CHANNEL = "task:subagent:progress";
const TASK_SUBAGENT_LIFECYCLE_CHANNEL = "task:subagent:lifecycle";
/** Agents kept by {@link SubagentFrames}; the least recently updated is dropped beyond this. */
const MAX_SUBAGENT_RECORDS = 256;
/**
 * Serialized-size budget of one `subagents.get` result (UTF-16 chars, ≤3 UTF-8 bytes each): well inside the host's
 * 4 MiB bridge line limit. Progress payloads carry the task text up to four times, so many agents can exceed it.
 */
const SUBAGENT_RESULT_CHARS = 1 << 20;
/** Unbounded nested data the Agent Hub never reads: finished `task` results and in-flight nested task details. */
const SUBAGENT_PROGRESS_DROPPED: Record<string, true> = { extractedToolData: true, inflightTaskDetails: true };

interface SubagentFramesSnapshot {
	progress: Json[];
	lifecycle: Json[];
	omitted: number;
}

/**
 * Latest `task:subagent:progress` and `task:subagent:lifecycle` payload per agent id, for the main session's lifetime.
 * The Collab host forwards these bus frames to guests live but never replays them, so a GUI that links after a
 * subagent ran would have no metrics for it; `subagents.get` returns this cache to seed the GUI.
 */
class SubagentFrames {
	readonly #progress = new Map<string, Json>();
	readonly #lifecycle = new Map<string, Json>();

	recordProgress(data: unknown): void {
		const payload = asRecord(data);
		const progress = asRecord(payload?.progress);
		if (!payload || !progress || typeof progress.id !== "string") return;
		const kept: Json = {};
		for (const key in progress) if (!Object.hasOwn(SUBAGENT_PROGRESS_DROPPED, key)) kept[key] = progress[key];
		SubagentFrames.#put(this.#progress, progress.id, { ...payload, progress: kept });
	}

	recordLifecycle(data: unknown): void {
		const payload = asRecord(data);
		if (payload && typeof payload.id === "string") SubagentFrames.#put(this.#lifecycle, payload.id, payload);
	}

	/** Every lifecycle payload, then progress payloads newest first while they fit {@link SUBAGENT_RESULT_CHARS}. */
	snapshot(): SubagentFramesSnapshot {
		const lifecycle = [...this.#lifecycle.values()];
		let budget = SUBAGENT_RESULT_CHARS - JSON.stringify(lifecycle).length;
		const newestFirst = [...this.#progress.values()].reverse();
		const progress: Json[] = [];
		for (const payload of newestFirst) {
			budget -= JSON.stringify(payload).length + 1;
			if (budget < 0) break;
			progress.push(payload);
		}
		return { progress: progress.reverse(), lifecycle, omitted: newestFirst.length - progress.length };
	}

	/** Re-inserting keeps map order = update order, so eviction drops the least recently updated agent. */
	static #put(map: Map<string, Json>, id: string, payload: Json): void {
		map.delete(id);
		map.set(id, payload);
		if (map.size > MAX_SUBAGENT_RECORDS) {
			const oldest = map.keys().next().value;
			if (oldest !== undefined) map.delete(oldest);
		}
	}
}

// ── usage-limit handoff relay ───────────────────────────────────────────────

/** Status channel of the usage-handoff extension (`extensions/usage-handoff/`), contract version 1. */
const USAGE_HANDOFF_CHANNEL = "usage-handoff:status";
const HANDOFF_PHASES: Record<string, true> = {
	armed: true,
	reserve: true,
	triggered: true,
	freezing: true,
	writing: true,
	killing: true,
	switching: true,
	waiting: true,
	switched: true,
	cancelled: true,
	exhausted: true,
	failed: true,
};
const HANDOFF_TEXT_CHARS = 2_000;
const HANDOFF_MAX_WORKTREES = 64;

/**
 * Latest status of this process. Module-level because the handoff replaces the session: the old main binding's
 * bridge may be disposed (`session_shutdown`) between `switching` and `switched`; the next bridge re-sends it once
 * connected.
 */
let lastHandoff: Json | undefined;

/** Copies the contract fields of a version-1 status (bounded strings, ≤64 worktrees); anything else is dropped. */
function sanitizeHandoff(data: unknown): Json | undefined {
	const raw = asRecord(data);
	if (!raw || raw.v !== 1 || typeof raw.phase !== "string" || !HANDOFF_PHASES[raw.phase]) return undefined;
	const text = (value: unknown): string | undefined =>
		typeof value === "string" && value ? value.slice(0, HANDOFF_TEXT_CHARS) : undefined;
	const num = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
	const out: Json = { v: 1, phase: raw.phase, ts: num(raw.ts) ?? Date.now() };
	for (const key of ["rootAgentId", "sessionId", "provider", "window", "fromAccount", "toAccount", "indexPath", "error"]) {
		const value = text(raw[key]);
		if (value !== undefined) out[key] = value;
	}
	for (const key of ["usedFraction", "shortUsed", "longUsed", "soft", "hard", "resumeAt"]) {
		const value = num(raw[key]);
		if (value !== undefined) out[key] = value;
	}
	if (Array.isArray(raw.worktrees)) {
		const worktrees: Json[] = [];
		for (const entry of raw.worktrees.slice(0, HANDOFF_MAX_WORKTREES)) {
			const item = asRecord(entry);
			const root = text(item?.root);
			const doc = text(item?.doc);
			if (root && doc) worktrees.push({ root, doc });
		}
		out.worktrees = worktrees;
	}
	return out;
}

function onHandoffStatus(data: unknown): void {
	const status = sanitizeHandoff(data);
	if (!status) return;
	lastHandoff = status;
	bridge?.relayHandoff(status);
}

// ── bridge ──────────────────────────────────────────────────────────────────

class DesktopBridge {
	readonly #hostFile: string;
	readonly #cost = new CostTracker();
	readonly #usage = new UsageTracker();
	/** Fed by every session binding of this extension (main and subagents) through module-level `bridge`. */
	readonly subagents = new SubagentFrames();
	#pi: ExtensionAPI | undefined;
	#ctx: ExtensionContext | undefined;
	#editor: CustomEditor | undefined;
	/** omp 19+: removes the composer key handler that answers {@link COMPOSER_PROBE}; set while installed. */
	#removeProbeHandler: (() => void) | undefined;
	#probeSeen = false;
	#probeWaiter: (() => void) | undefined;
	#submittingComposer = false;
	#disposed = false;
	// transport
	#socket: net.Socket | undefined;
	#endpoint: HostEndpoint | undefined;
	#phase: Phase = "idle";
	#bridgeNonce: string | undefined;
	#authTimer: NodeJS.Timeout | undefined;
	#retryTimer: NodeJS.Timeout | undefined;
	#retryMs = RETRY_MIN_MS;
	#watcher: fs.FSWatcher | undefined;
	#watchTimer: NodeJS.Timeout | undefined;
	#hostStamp: string | undefined;
	readonly #inboundParts: string[] = [];
	#inboundChars = 0;
	#status = "starting";
	// live session observation
	#observed: AgentSession | undefined;
	#unobserve: Array<() => void> = [];
	#stateTimer: NodeJS.Timeout | undefined;
	#taskOverrideCache: { settings: AgentSession["settings"]; revision: number; value: Json | undefined } | undefined;
	// cost and usage pushes
	#pollTimer: NodeJS.Timeout | undefined;
	#costReading = false;
	#lastCost: string | undefined;
	#lastUsage: string | undefined;
	// `/clear` boundary: leaf-keyed cache and the value the last state snapshot carried
	#resetCache: { manager: ExtensionContext["sessionManager"]; key: string; value: ResetBoundary | null } | undefined;
	#publishedReset: string | undefined;
	#publishedModes: string | undefined;
	// browser target
	#browserMode: BrowserMode = "default";
	// asks and approvals open in the terminal (BridgeState `input`), keyed `<kind>:<toolCallId>`, with the id of the
	// agent whose event opened them
	readonly #toolInput = new Map<string, { input: TerminalInput; owner: string }>();
	// reviewId of the plan review the last state push listed; the feed tick re-pushes once omp stops awaiting it
	#advertisedReview: string | undefined;
	// active interactive `/login` OAuth / API-key flow driven by the GUI
	#activeLogin:
		| {
				flowId: string;
				providerId: string;
				providerName: string;
				abort: AbortController;
				pendingPrompt:
					| {
							promptId: string;
							resolve: (value: string) => void;
							reject: (err: Error) => void;
					  }
					| null;
		  }
		| undefined;

	constructor(hostFile: string) {
		this.#hostFile = hostFile;
	}

	get status(): string {
		return this.#status;
	}

	get ready(): boolean {
		return this.#phase === "ready";
	}

	attach(pi: ExtensionAPI, ctx: ExtensionContext): void {
		this.#pi = pi;
		this.#ctx = ctx;
		if (!this.#editor && !this.#removeProbeHandler) this.#installEditor(ctx);
		this.#observeLiveSession();
		if (this.ready) this.scheduleState();
		else if (this.#phase === "idle" && !this.#retryTimer) this.#connect();
	}

	/** Refresh the stored context (session switch, fresh event ctx) and optionally push state. */
	refresh(ctx: ExtensionContext, announce: boolean): void {
		this.#ctx = ctx;
		this.#observeLiveSession();
		if (announce) this.scheduleState();
	}

	/** Relay a usage-handoff status; a finished switch also forces a usage refetch for the new account. */
	relayHandoff(status: Json): void {
		if (status.phase === "switched") this.#usage.invalidate();
		this.emitEvent("handoff", { status });
	}

	/** An ask or approval dialog opened in the terminal; listed in BridgeState `input` until {@link toolInputClosed}. */
	toolInputOpened(kind: "ask" | "approval", id: string, title: string, owner: string): void {
		this.#toolInput.set(`${kind}:${id}`, { input: { kind, id, title }, owner });
		this.scheduleState();
	}

	toolInputClosed(kind: "ask" | "approval", id: string): void {
		if (this.#toolInput.delete(`${kind}:${id}`)) this.scheduleState();
	}

	/**
	 * Drops dialogs whose closing event will never come: every one on a session switch, or (`owner`) the asks of an
	 * agent whose run ended. Approvals always report `tool_approval_resolved`, and an advisor's may outlive the main
	 * turn, so a run end keeps them.
	 */
	clearToolInput(owner?: string): void {
		let changed = false;
		for (const [key, entry] of this.#toolInput) {
			if (owner !== undefined && (entry.owner !== owner || entry.input.kind !== "ask")) continue;
			this.#toolInput.delete(key);
			changed = true;
		}
		if (changed) this.scheduleState();
	}

	dispose(): void {
		this.#disposed = true;
		clearTimeout(this.#retryTimer);
		clearTimeout(this.#stateTimer);
		clearTimeout(this.#watchTimer);
		this.#retryTimer = undefined;
		this.#stateTimer = undefined;
		this.#watchTimer = undefined;
		this.#stopPolling();
		this.#unbindObservers();
		this.#closeWatcher();
		this.#removeProbeHandler?.();
		this.#removeProbeHandler = undefined;
		this.#probeWaiter = undefined;
		this.#abortActiveLogin();
		this.#dropConnection();
	}

	emitEvent(name: string, fields: Json = {}): void {
		if (this.ready) this.#send({ type: "event", name, ...fields });
	}

	/**
	 * Push the full current state shortly after a change. Deliberately not deduplicated: method results also carry
	 * snapshots, so suppressing "unchanged" pushes left the host stale when a native change landed inside the debounce
	 * window (seen live: thinking.set off, then Shift+Tab back to auto → no push, host still showed off).
	 */
	scheduleState(): void {
		if (this.#stateTimer || !this.ready) return;
		this.#stateTimer = setTimeout(() => {
			this.#stateTimer = undefined;
			this.#guard("state push", () => {
				if (this.ready && this.#ctx) this.#send({ type: "state", ...this.#state() });
			});
		}, STATE_DEBOUNCE_MS);
		this.#stateTimer.unref?.();
	}

	// ── editor ──────────────────────────────────────────────────────────────

	#installEditor(ctx: ExtensionContext): void {
		const pi = this.#pi;
		if (!pi || ctx.mode !== "tui" || !ctx.hasUI) return;
		// omp 19 removed custom editors: the built-in composer is submitted by input instead (`#submitThroughComposer`).
		if (typeof ctx.ui.setEditorComponent !== "function") {
			this.#removeProbeHandler = ctx.ui.composer?.addKeyHandler(key => {
				if (key.raw !== COMPOSER_PROBE) return false;
				this.#probeSeen = true;
				this.#probeWaiter?.();
				return true;
			});
			return;
		}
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
	async #submitThroughEditor(text: string): Promise<Json> {
		if (!this.#editor && this.#removeProbeHandler) return await this.#submitThroughComposer(text);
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

	/**
	 * omp 19+: native Enter on the built-in composer, which extensions can no longer hold. The probe key reaches the
	 * bridge's composer key handler only while the composer has focus, so Enter never lands in a dialog.
	 * - When `process.stdin` has `"data"` listeners (omp 19.0–19.4.5, or non-console stdin), emit synchronously.
	 * - When `process.stdin` has no `"data"` listener (omp 19.4.6+ Windows native console reader), write `KEY_EVENT`
	 *   records to `STD_INPUT_HANDLE` via `WriteConsoleInputW` and await the probe/submit round-trip.
	 */
	async #submitThroughComposer(text: string): Promise<Json> {
		if (this.#submittingComposer) {
			throw new BridgeError("composer_busy", "a command submission is already in progress");
		}
		this.#submittingComposer = true;
		try {
			const ctx = this.#requireCtx();
			if (ctx.ui.getEditorText().trim()) {
				throw new BridgeError("composer_busy", "the terminal composer holds an unsent draft");
			}
			ctx.ui.setEditorText(text);
			if (ctx.ui.getEditorText() !== text) {
				throw new BridgeError("editor_not_active", "the composer did not take the command");
			}
			if (process.stdin.listenerCount("data") > 0) {
				this.#probeSeen = false;
				process.stdin.emit("data", COMPOSER_PROBE);
				if (!this.#probeSeen) {
					ctx.ui.setEditorText("");
					throw new BridgeError("composer_not_focused", "a dialog has focus in the terminal; answer it, then retry");
				}
				// CSI-u Enter, not a bare CR: omp holds a read carrying CR/LF and no ESC as a possible unbracketed paste,
				// which would deliver the Enter later, outside the probe's focus guarantee.
				process.stdin.emit("data", COMPOSER_ENTER);
				if (ctx.ui.getEditorText() === text) {
					ctx.ui.setEditorText("");
					throw new BridgeError("submit_refused", "the composer did not submit the command");
				}
				return { via: "editor", submitted: true };
			}
			this.#probeSeen = false;
			const { promise: probeArrived, resolve: resolveProbe } = Promise.withResolvers<void>();
			this.#probeWaiter = () => {
				this.#probeWaiter = undefined;
				resolveProbe();
			};
			let probeTimer: NodeJS.Timeout | undefined;
			try {
				const wroteProbe = await writeWindowsConsoleInput(COMPOSER_PROBE);
				if (!wroteProbe) {
					ctx.ui.setEditorText("");
					throw new BridgeError("composer_not_focused", "a dialog has focus in the terminal; answer it, then retry");
				}
				if (!this.#probeSeen) {
					const { promise: probeTimeout, resolve: resolveTimeout } = Promise.withResolvers<void>();
					probeTimer = setTimeout(resolveTimeout, COMPOSER_CONSOLE_TIMEOUT_MS);
					probeTimer.unref?.();
					await Promise.race([probeArrived, probeTimeout]);
				}
			} finally {
				clearTimeout(probeTimer);
				this.#probeWaiter = undefined;
			}
			if (!this.#probeSeen) {
				if (ctx.ui.getEditorText() === text) ctx.ui.setEditorText("");
				throw new BridgeError("composer_not_focused", "a dialog has focus in the terminal; answer it, then retry");
			}
			if (ctx.ui.getEditorText() !== text) {
				throw new BridgeError("composer_busy", "the terminal composer changed before submission");
			}
			const wroteEnter = await writeWindowsConsoleInput(COMPOSER_ENTER);
			if (!wroteEnter) {
				if (ctx.ui.getEditorText() === text) ctx.ui.setEditorText("");
				throw new BridgeError("submit_refused", "the composer did not submit the command");
			}
			const deadline = Date.now() + COMPOSER_CONSOLE_TIMEOUT_MS;
			while (ctx.ui.getEditorText() === text && Date.now() < deadline) {
				const { promise: tick, resolve: resolveTick } = Promise.withResolvers<void>();
				const timer = setTimeout(resolveTick, COMPOSER_CONSOLE_POLL_MS);
				timer.unref?.();
				await tick;
			}
			if (ctx.ui.getEditorText() === text) {
				ctx.ui.setEditorText("");
				throw new BridgeError("submit_refused", "the composer did not submit the command");
			}
			return { via: "editor", submitted: true };
		} finally {
			this.#submittingComposer = false;
		}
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

	#browserState(live: AgentSession | undefined): Json {
		const cdpSetting = lookup("browser.cdpUrl");
		const relaySetting = lookup("browser.relay");
		const settings = live?.settings ?? this.#pi?.pi.settings;
		if (!settings || !cdpSetting || !relaySetting) return { mode: this.#browserMode, cdpUrl: null, relay: false };
		const cdpUrl = cdpSetting.get(settings);
		const relay = piUtils.parseFlag(process.env.PI_BROWSER_RELAY, relaySetting.get(settings) === true);
		return { mode: this.#browserMode, cdpUrl: typeof cdpUrl === "string" && cdpUrl.trim() ? cdpUrl.trim() : null, relay };
	}

	#modesState(live: AgentSession | undefined): Json {
		if (!live) return { serviceTier: null, skillful: null, extendedContext: null, computer: null };
		const settings = live.settings;
		let rawTier: unknown = null;
		if ("serviceTier" in live) rawTier = live.serviceTier;
		else if ("agent" in live && live.agent && typeof live.agent === "object" && "serviceTier" in live.agent) {
			rawTier = live.agent.serviceTier;
		}
		const serviceTier = typeof rawTier === "string" && rawTier !== "default" && rawTier.length > 0 ? rawTier : null;
		const skillful = lookup("skillful")?.get(settings);
		const extendedContext = lookup("extendedContext")?.get(settings);
		const computer = lookup("computer.enabled")?.get(settings);
		return {
			serviceTier,
			skillful: typeof skillful === "boolean" ? skillful : null,
			extendedContext: typeof extendedContext === "boolean" ? extendedContext : null,
			computer: typeof computer === "boolean" ? computer : null,
		};
	}

	/** Full BridgeState (CONTRACTS.md): identity + session snapshot. Hello, state pushes and results all carry it. */
	#state(): Json {
		const ctx = this.#requireCtx();
		const live = this.#resolveLive();
		const sessionManager = live?.sessionManager ?? ctx.sessionManager;
		const model = live?.model ?? ctx.model;
		const queue = live?.getQueuedMessages();
		const resetBoundary = this.#resetBoundary(sessionManager);
		this.#publishedReset = resetBoundaryKey(resetBoundary);
		const modes = this.#modesState(live);
		this.#publishedModes = JSON.stringify(modes);
		return {
			pid: process.pid,
			agentId: ctx.agent.id,
			mode: ctx.mode,
			profile: piUtils.getActiveProfile?.() ?? null,
			agentDir: piUtils.getAgentDir?.() ?? null,
			sessionId: sessionManager.getSessionId(),
			sessionFile: sessionManager.getSessionFile() ?? null,
			cwd: live ? live.sessionManager.getCwd() : ctx.cwd,
			title: sessionManager.getSessionName() ?? null,
			model: model
				? { provider: model.provider, id: model.id, name: model.name ?? null, vendor: model.identity?.class ?? "unknown" }
				: null,
			role: live?.sessionManager.getLastModelChangeRole() ?? null,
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
			browser: this.#browserState(live),
			bridge: { editor: Boolean(this.#editor || this.#removeProbeHandler), pipe: this.#endpoint?.pipe ?? null },
			input: this.#terminalInput(ctx),
			resetBoundary,
			modes,
		};
	}

	/** Dialogs open in the terminal, oldest first; the plan review is read live from omp (`ctx.getPendingPlanReview`). */
	#terminalInput(ctx: ExtensionContext): TerminalInput[] {
		const input = [...this.#toolInput.values()].map(entry => entry.input);
		const review = this.#pendingPlanReview(ctx);
		this.#advertisedReview = review?.reviewId;
		if (review) {
			input.push({
				kind: "planReview",
				id: review.reviewId,
				title: review.title,
				planFilePath: review.planFilePath,
				planContent:
					review.planContent.length > PLAN_CONTENT_CHARS
						? `${review.planContent.slice(0, PLAN_CONTENT_CHARS)}…`
						: review.planContent,
				options: review.options.map(option => ({ id: option.id, label: option.label, disabled: option.disabled })),
				tiers: (review.tiers ?? []).map(tier => ({ role: tier.role, provider: tier.provider, model: tier.model })),
			});
		}
		return input;
	}

	#pendingPlanReview(ctx: ExtensionContext): PlanReviewRequestedEvent | undefined {
		try {
			return ctx.getPendingPlanReview?.();
		} catch (error) {
			// The hello carries this state: a failing read must not cost the connection.
			log("pending plan review read failed", { error: errorMessage(error) });
			return undefined;
		}
	}

	/**
	 * omp stops awaiting a review at the pick, but `plan_review_resolved` fires only when the overlay closes, which
	 * "Approve and compact context" holds open through the compaction. Re-push once the listed review is gone, so the
	 * GUI never offers choices omp would refuse.
	 */
	#pollPlanReview(): void {
		if (this.#advertisedReview === undefined || !this.#ctx) return;
		if (this.#pendingPlanReview(this.#ctx)?.reviewId !== this.#advertisedReview) this.scheduleState();
	}

	// ── transport ───────────────────────────────────────────────────────────

	#connect(): void {
		clearTimeout(this.#retryTimer);
		this.#retryTimer = undefined;
		if (this.#disposed || this.#phase !== "idle") return;
		this.#ensureWatcher();
		this.#hostStamp = hostFileStamp(this.#hostFile);
		const endpoint = readHostEndpoint(this.#hostFile);
		if (typeof endpoint === "string") {
			this.#status = `waiting for host (${endpoint})`;
			this.#scheduleReconnect();
			return;
		}
		this.#endpoint = endpoint;
		let socket: net.Socket;
		try {
			socket = net.createConnection({ path: endpoint.pipePath });
		} catch (error) {
			this.#status = `waiting for host (${errorCode(error)})`;
			this.#endpoint = undefined;
			this.#scheduleReconnect();
			return;
		}
		this.#socket = socket;
		this.#phase = "connecting";
		this.#inboundParts.length = 0;
		this.#inboundChars = 0;
		socket.setEncoding("utf8");
		socket.unref?.();
		socket.on("connect", () =>
			this.#guard("connect", () => {
				if (this.#socket !== socket) return;
				this.#phase = "challenge";
				this.#status = "authenticating";
				this.#armAuthTimer(socket, "no challenge from host");
			}),
		);
		socket.on("data", chunk => this.#guard("data", () => this.#onData(socket, String(chunk))));
		socket.on("error", error => {
			if (this.#socket === socket) this.#status = `waiting for host (${errorCode(error)})`;
		});
		socket.on("close", () => this.#guard("close", () => this.#onClose(socket)));
	}

	#onClose(socket: net.Socket): void {
		if (this.#socket !== socket) return;
		const wasReady = this.#phase === "ready";
		this.#socket = undefined;
		this.#phase = "idle";
		this.#inboundParts.length = 0;
		this.#inboundChars = 0;
		this.#bridgeNonce = undefined;
		clearTimeout(this.#authTimer);
		this.#authTimer = undefined;
		this.#stopPolling();
		if (wasReady) {
			log("disconnected");
			this.#status = "waiting for host (disconnected)";
			this.#releaseEmbeddedBrowser();
		}
		if (!this.#disposed) this.#scheduleReconnect();
	}

	/** Close the current connection without scheduling a backoff retry (caller decides what happens next). */
	#dropConnection(): void {
		const socket = this.#socket;
		const wasReady = this.#phase === "ready";
		this.#socket = undefined;
		this.#phase = "idle";
		this.#inboundParts.length = 0;
		this.#inboundChars = 0;
		this.#bridgeNonce = undefined;
		clearTimeout(this.#authTimer);
		this.#authTimer = undefined;
		this.#stopPolling();
		if (wasReady) this.#releaseEmbeddedBrowser();
		try {
			socket?.destroy();
		} catch {
			// Teardown must not throw.
		}
	}

	#armAuthTimer(socket: net.Socket, reason: string): void {
		clearTimeout(this.#authTimer);
		this.#authTimer = setTimeout(() => {
			this.#guard("auth timeout", () => {
				if (this.#socket !== socket || this.#phase === "ready") return;
				this.#status = `waiting for host (${reason})`;
				socket.destroy();
			});
		}, AUTH_STEP_TIMEOUT_MS);
		this.#authTimer.unref?.();
	}

	#scheduleReconnect(): void {
		if (this.#disposed || this.#retryTimer || this.#phase !== "idle") return;
		const delay = this.#retryMs;
		this.#retryMs = Math.min(this.#retryMs * 2, RETRY_MAX_MS);
		this.#retryTimer = setTimeout(() => this.#guard("reconnect", () => this.#connect()), delay);
		this.#retryTimer.unref?.();
	}

	/**
	 * Watch host.json's directory: a (re)started host atomically rewrites the file, which reconnects immediately
	 * instead of waiting out the backoff. The directory only exists once a host has run; until then the backoff
	 * ticks retry the watch.
	 */
	#ensureWatcher(): void {
		if (this.#watcher || this.#disposed) return;
		const dir = path.dirname(this.#hostFile);
		const base = path.basename(this.#hostFile).toLowerCase();
		try {
			const watcher = fs.watch(dir, { persistent: false }, (_event, filename) => {
				if (filename && String(filename).toLowerCase() !== base) return;
				this.#onHostFileChanged();
			});
			watcher.on("error", () => {
				if (this.#watcher === watcher) this.#closeWatcher();
			});
			watcher.unref?.();
			this.#watcher = watcher;
		} catch {
			// Directory absent (host never ran) or not watchable: backoff retries cover it.
		}
	}

	#closeWatcher(): void {
		const watcher = this.#watcher;
		this.#watcher = undefined;
		try {
			watcher?.close();
		} catch {
			// Ignore.
		}
	}

	#onHostFileChanged(): void {
		if (this.#disposed || this.#watchTimer) return;
		this.#watchTimer = setTimeout(() => {
			this.#watchTimer = undefined;
			this.#guard("host.json change", () => {
				if (this.#disposed) return;
				// Reading host.json bumps its last-access time, which the directory watcher reports as a change too
				// (seen live). Only a rewrite — new mtime/size/file id — announces a different host.
				const stamp = hostFileStamp(this.#hostFile);
				if (stamp === this.#hostStamp) return;
				this.#hostStamp = stamp;
				// Removed: the current connection (if any) closes by itself when its host exits.
				if (stamp === undefined) return;
				const endpoint = readHostEndpoint(this.#hostFile);
				if (typeof endpoint === "string") return;
				// Same host still being served/attempted: nothing to do.
				if (this.#phase !== "idle" && this.#endpoint?.pipe === endpoint.pipe) return;
				this.#dropConnection();
				clearTimeout(this.#retryTimer);
				this.#retryTimer = undefined;
				this.#retryMs = RETRY_MIN_MS;
				this.#connect();
			});
		}, WATCH_DEBOUNCE_MS);
		this.#watchTimer.unref?.();
	}

	/** `flushed` runs once the line is written out, or right away when it cannot be sent. */
	#send(message: Json, flushed?: () => void): void {
		const socket = this.#socket;
		if (!socket || socket.destroyed || this.#phase === "idle" || this.#phase === "connecting") {
			flushed?.();
			return;
		}
		try {
			socket.write(`${JSON.stringify(message)}\n`, flushed && (() => flushed()));
		} catch (error) {
			log("write failed", { error: errorMessage(error) });
			flushed?.();
		}
	}

	#onData(socket: net.Socket, chunk: string): void {
		if (this.#socket !== socket || socket.destroyed) return;
		let start = 0;
		while (start < chunk.length && this.#socket === socket && !socket.destroyed) {
			// Search each new chunk once; fragmented images must not repeatedly copy or scan the accumulated line.
			const newline = chunk.indexOf("\n", start);
			const end = newline === -1 ? chunk.length : newline;
			const chars = end - start;
			if (this.#inboundChars + chars > MAX_LINE_CHARS) {
				this.#inboundParts.length = 0;
				this.#inboundChars = 0;
				log("oversized frame; dropping connection");
				socket.destroy();
				return;
			}
			const part = chunk.slice(start, end);
			if (newline === -1) {
				if (chars) this.#inboundParts.push(part);
				this.#inboundChars += chars;
				return;
			}
			let line = part;
			if (this.#inboundParts.length) {
				if (chars) this.#inboundParts.push(part);
				line = this.#inboundParts.join("");
				this.#inboundParts.length = 0;
			}
			this.#inboundChars = 0;
			line = line.trim();
			if (line) this.#onLine(socket, line);
			start = end + 1;
		}
	}

	#onLine(socket: net.Socket, line: string): void {
		let message: Json | undefined;
		try {
			message = asRecord(JSON.parse(line));
		} catch {
			message = undefined;
		}
		if (this.#phase === "challenge") {
			this.#onChallenge(socket, message);
			return;
		}
		if (this.#phase === "welcome" && message?.type === "welcome") {
			this.#onWelcome(socket, message);
			return;
		}
		if (!message) {
			if (this.ready) {
				this.#send({ type: "response", id: null, ok: false, error: { code: "bad_json", message: "frame is not JSON" } });
			}
			return;
		}
		const id = message.id ?? null;
		const method = message.method;
		if (!this.ready) {
			// Requests are refused until the host has proven it holds the bridge secret.
			if (typeof method === "string") {
				this.#send({
					type: "response",
					id,
					ok: false,
					error: { code: "unauthenticated", message: "host has not completed authentication" },
				});
			}
			return;
		}
		if (typeof method !== "string") {
			this.#send({ type: "response", id, ok: false, error: { code: "bad_request", message: "missing method" } });
			return;
		}
		const params: Json = {};
		const rawParams = asRecord(message.params);
		if (rawParams) Object.assign(params, rawParams);
		void this.#dispatch(id, method, params);
	}

	#onChallenge(socket: net.Socket, message: Json | undefined): void {
		const endpoint = this.#endpoint;
		const nonce = message?.nonce;
		if (!endpoint || message?.type !== "challenge" || message.v !== PROTOCOL_VERSION || !decodeBase64Url(nonce, MIN_KEY_BYTES)) {
			this.#status = "waiting for host (bad challenge)";
			socket.destroy();
			return;
		}
		if (!this.#ctx) {
			socket.destroy();
			return;
		}
		const bridgeNonce = crypto.randomBytes(NONCE_BYTES).toString("base64url");
		this.#bridgeNonce = bridgeNonce;
		this.#phase = "welcome";
		this.#armAuthTimer(socket, "no welcome from host");
		this.#send({
			type: "hello",
			v: PROTOCOL_VERSION,
			...this.#state(),
			auth: { mac: hmacHex(endpoint.key, `bridge|${String(nonce)}`), nonce: bridgeNonce },
		});
	}

	#onWelcome(socket: net.Socket, message: Json): void {
		const endpoint = this.#endpoint;
		const nonce = this.#bridgeNonce;
		if (!endpoint || !nonce || !macMatches(hmacHex(endpoint.key, `host|${nonce}`), message.mac)) {
			this.#status = "waiting for host (host failed authentication)";
			log("host failed authentication");
			socket.destroy();
			return;
		}
		clearTimeout(this.#authTimer);
		this.#authTimer = undefined;
		this.#bridgeNonce = undefined;
		this.#phase = "ready";
		this.#retryMs = RETRY_MIN_MS;
		this.#status = "connected";
		log("connected");
		this.#observeLiveSession();
		this.#send({ type: "state", ...this.#state() });
		if (lastHandoff) this.emitEvent("handoff", { status: lastHandoff });
		this.#startPolling();
	}

	async #dispatch(id: unknown, method: string, params: Json): Promise<void> {
		try {
			const result = await this.#call(method, params);
			// The process exits on shutdown, so the reply goes out first.
			const after = method === "session.shutdown" ? () => this.#shutdownNow() : undefined;
			this.#send({ type: "response", id, ok: true, result }, after);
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
				return this.#state();
			case "model.list":
				return this.#listModels();
			case "model.set":
				return this.#setModel(params);
			case "model.cycle":
				return this.#cycleModel(params);
			case "model.setTask":
				return this.#setTaskModel(params);
			case "model.clearTask":
				return this.#clearTaskModel();
			case "model.assignRole":
				return this.#assignRole(params);
			case "model.clearRole":
				return this.#clearRole(params);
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
			case "compact":
				return this.#compact(params);
			case "rename":
				return this.#rename(params);
			case "commands.list":
				return this.#listCommands();
			case "snippets.list":
				return this.#listSnippets();
			case "snippets.save":
				return this.#saveSnippet(params);
			case "snippets.delete":
				return this.#deleteSnippet(params);
			case "cost.get":
				return this.#costSnapshot();
			case "usage.get":
				return this.#usage.snapshot(this.#requireLive());
			case "subagents.get":
				return this.subagents.snapshot();
			case "subagents.prompt":
				return this.#promptSubagent(params);
			case "browser.setTarget":
				return this.#setBrowserTarget(params);
			case "session.shutdown":
				return this.#shutdown();
			case "planReview.resolve":
				return this.#resolvePlanReview(params);
			case "session.fresh":
				return this.#freshSession();
			case "session.shake":
				return this.#shakeContext(params);
			case "session.dirs":
				return this.#workspaceDirs(params);
			case "session.export":
				return this.#exportSession(params);
			case "session.extract":
				return this.#extractFromMessages(params);
			case "session.inspect":
				return this.#inspectSession(params);
			case "session.cancelJob":
				return this.#cancelJob(params);
			case "auth.providers":
				return this.#listAuthProviders();
			case "auth.login.start":
				return this.#startAuthLogin(params);
			case "auth.login.respond":
				return this.#respondAuthLogin(params);
			case "auth.login.cancel":
				return this.#cancelAuthLogin(params);
			case "auth.logout.list":
				return this.#listLogoutAccounts();
			case "auth.logout.remove":
				return this.#removeLogoutAccount(params);
			case "mcp.list":
				return this.#listMcpServers();
			case "mcp.toggle":
				return this.#toggleMcpServer(params);
			case "mcp.test":
				return this.#testMcpServer(params);
			case "mcp.add":
				return this.#addMcpServer(params);
			case "mcp.remove":
				return this.#removeMcpServer(params);
			case "mcp.restart":
				return this.#restartMcpServer(params);
			default:
				throw new BridgeError("unknown_method", `unknown method: ${method}`);
		}
	}

	/**
	 * Answers the terminal's open plan review as if the user picked `choice` there (`ctx.resolvePlanReview`). omp
	 * refuses a closed or replaced review, a disabled choice, `refine` without feedback, and an unknown `role`.
	 */
	#resolvePlanReview(params: Json): Json {
		const ctx = this.#requireCtx();
		const { reviewId, choice, feedback, role } = params;
		if (typeof reviewId !== "string" || !reviewId) throw new BridgeError("invalid_params", "reviewId is required");
		if (typeof choice !== "string" || !PLAN_REVIEW_CHOICES[choice]) {
			throw new BridgeError("invalid_params", "choice must be execute, compact, keep, refine or save");
		}
		if (feedback !== undefined && typeof feedback !== "string") throw new BridgeError("invalid_params", "feedback must be a string");
		if (role !== undefined && typeof role !== "string") throw new BridgeError("invalid_params", "role must be a string");
		if (!ctx.resolvePlanReview) throw new BridgeError("unsupported", "this omp cannot answer plan reviews from extensions");
		// Membership in PLAN_REVIEW_CHOICES was checked above.
		const resolved = ctx.resolvePlanReview(reviewId, choice as PlanReviewChoice, {
			...(feedback !== undefined ? { feedback } : {}),
			...(role !== undefined ? { role } : {}),
		});
		if (!resolved) throw new BridgeError("review_unavailable", "the plan review is closed or refused that choice");
		this.scheduleState();
		return { resolved: true };
	}

	/** Resets provider stream state without modifying the local transcript (`AgentSession.freshSession`). */
	#freshSession(): Json {
		const live = this.#requireLive();
		if (!("freshSession" in live) || typeof live.freshSession !== "function") {
			throw new BridgeError("unsupported", "this omp cannot reset provider stream state from extensions");
		}
		const result: unknown = live.freshSession();
		if (!result || typeof result !== "object") {
			throw new BridgeError("session_busy", "Wait for the current response to finish or abort it before refreshing provider state.");
		}
		const closedProviderSessions =
			"closedProviderSessions" in result && typeof result.closedProviderSessions === "number"
				? result.closedProviderSessions
				: 0;
		this.scheduleState();
		return { closedProviderSessions, state: this.#state() };
	}

	/** Drops heavy blocks from conversation context (`AgentSession.shake`). */
	async #shakeContext(params: Json): Promise<Json> {
		const rawMode = params.mode === undefined ? "elide" : params.mode;
		if (rawMode !== "elide" && rawMode !== "images" && rawMode !== "thinking") {
			throw new BridgeError("invalid_params", "mode must be elide, images, or thinking");
		}
		const live = this.#requireLive();
		if (!("shake" in live) || typeof live.shake !== "function") {
			throw new BridgeError("unsupported", "this omp cannot shake context from extensions");
		}
		const tokensBefore = live.getContextUsage()?.tokens ?? null;
		const stats: unknown = await live.shake(rawMode);
		const tokensAfter = live.getContextUsage()?.tokens ?? null;
		const count = (key: string): number => {
			if (!stats || typeof stats !== "object" || !(key in stats)) return 0;
			const value = Object.getOwnPropertyDescriptor(stats, key)?.value;
			return typeof value === "number" ? value : 0;
		};
		const dropped =
			count("toolResultsDropped") +
			count("blocksDropped") +
			count("imagesDropped") +
			count("thinkingBlocksDropped") +
			count("interruptedThinkingNotesDropped");
		this.scheduleState();
		return { mode: rawMode, dropped, tokensBefore, tokensAfter, state: this.#state() };
	}

	/** Lists, adds, or removes multi-root workspace directories on the live session. */
	async #workspaceDirs(params: Json): Promise<Json> {
		const action = params.action;
		if (action !== "list" && action !== "add" && action !== "remove") {
			throw new BridgeError("invalid_params", "action must be list, add, or remove");
		}
		const live = this.#requireLive();
		const sm = live.sessionManager;
		const cwd = sm.getCwd();
		const readAdditional = (): string[] => {
			const holder = "getAdditionalDirectories" in sm ? sm : "getAdditionalDirectories" in live ? live : null;
			if (!holder || !("getAdditionalDirectories" in holder) || typeof holder.getAdditionalDirectories !== "function") return [];
			const raw: unknown = holder.getAdditionalDirectories();
			return Array.isArray(raw) ? raw.filter((d): d is string => typeof d === "string") : [];
		};
		if (action === "list") return { cwd, additional: readAdditional() };
		const dirPath = typeof params.path === "string" ? params.path.trim() : "";
		if (!dirPath) throw new BridgeError("invalid_params", "path is required");
		if (action === "add") {
			const holder = "addWorkspaceDirectory" in sm ? sm : "addWorkspaceDirectory" in live ? live : null;
			if (!holder || !("addWorkspaceDirectory" in holder) || typeof holder.addWorkspaceDirectory !== "function") {
				throw new BridgeError("unsupported", "this omp cannot add workspace directories from extensions");
			}
			const added: unknown = await holder.addWorkspaceDirectory(dirPath);
			return { added: typeof added === "string" ? added : null, cwd, additional: readAdditional() };
		}
		const holder = "removeWorkspaceDirectory" in sm ? sm : "removeWorkspaceDirectory" in live ? live : null;
		if (!holder || !("removeWorkspaceDirectory" in holder) || typeof holder.removeWorkspaceDirectory !== "function") {
			throw new BridgeError("unsupported", "this omp cannot remove workspace directories from extensions");
		}
		const removed: unknown = await holder.removeWorkspaceDirectory(dirPath);
		return { removed: typeof removed === "string" ? removed : null, cwd, additional: readAdditional() };
	}

	/** Exports the current session to an HTML file (`AgentSession.exportToHtml`). */
	async #exportSession(params: Json): Promise<Json> {
		const live = this.#requireLive();
		if (!("exportToHtml" in live) || typeof live.exportToHtml !== "function") {
			throw new BridgeError("unsupported", "this omp cannot export sessions from extensions");
		}
		const outputPath = typeof params.path === "string" && params.path.trim() ? params.path.trim() : undefined;
		const useUserThemes = params.themes === true;
		const exported: unknown = await live.exportToHtml(outputPath, useUserThemes);
		if (typeof exported !== "string" || !exported) {
			throw new BridgeError("internal", "export returned no file path");
		}
		return { path: exported };
	}

	/** Extracts the last assistant reply or last http(s) URL from the live session's messages. */
	#extractFromMessages(params: Json): Json {
		const kind = params.kind;
		if (kind !== "lastReply" && kind !== "lastLink") {
			throw new BridgeError("invalid_params", "kind must be lastReply or lastLink");
		}
		const live = this.#requireLive();
		const messages: unknown = "messages" in live ? live.messages : null;
		if (!Array.isArray(messages)) return kind === "lastReply" ? { text: null } : { url: null };

		const extractText = (msg: unknown): string => {
			if (!msg || typeof msg !== "object" || !("content" in msg)) return "";
			const content = msg.content;
			if (typeof content === "string") return content;
			if (!Array.isArray(content)) return "";
			const parts: string[] = [];
			for (const block of content) {
				if (block && typeof block === "object" && "type" in block && block.type === "text" && "text" in block && typeof block.text === "string") {
					parts.push(block.text);
				}
			}
			return parts.join("\n").trim();
		};

		if (kind === "lastReply") {
			for (let i = messages.length - 1; i >= 0; i--) {
				const msg = messages[i];
				if (msg && typeof msg === "object" && "role" in msg && msg.role === "assistant") {
					const text = extractText(msg);
					if (text) return { text };
				}
			}
			return { text: null };
		}

		const urlRe = /https?:\/\/[^\s<>()[\]"'`]+/gi;
		for (let i = messages.length - 1; i >= 0; i--) {
			const text = extractText(messages[i]);
			if (!text) continue;
			const matches = text.match(urlRe);
			if (matches && matches.length > 0) {
				const raw = matches[matches.length - 1].replace(/[.,;:!?]+$/, "");
				if (raw) return { url: raw };
			}
		}
		return { url: null };
	}

	/** Read-only session inspection for Desktop modals (`/context`, `/tools`, `/jobs`). */
	#inspectSession(params: Json): Json {
		const kind = params.kind;
		if (kind !== "context" && kind !== "tools" && kind !== "jobs") {
			throw new BridgeError("invalid_params", "kind must be context, tools, or jobs");
		}
		const live = this.#requireLive();
		const readNames = (method: "getActiveToolNames" | "getAllToolNames"): string[] => {
			if (!(method in live)) return [];
			const fn = Object.getOwnPropertyDescriptor(live, method)?.value ?? Object.getPrototypeOf(live)?.[method];
			if (typeof fn !== "function") return [];
			const raw: unknown = fn.call(live);
			return Array.isArray(raw) ? raw.filter((n): n is string => typeof n === "string") : [];
		};

		if (kind === "tools") {
			return { active: readNames("getActiveToolNames"), all: readNames("getAllToolNames") };
		}

		if (kind === "context") {
			const usage = live.getContextUsage();
			const messages: unknown = "messages" in live ? live.messages : [];
			let user = 0;
			let assistant = 0;
			let toolResult = 0;
			if (Array.isArray(messages)) {
				for (const msg of messages) {
					if (!msg || typeof msg !== "object" || !("role" in msg)) continue;
					if (msg.role === "user") user++;
					else if (msg.role === "assistant") assistant++;
					else if (msg.role === "toolResult") toolResult++;
				}
			}
			return {
				tokens: usage?.tokens ?? null,
				contextWindow: usage?.contextWindow ?? null,
				percent: usage?.percent ?? null,
				messages: { total: Array.isArray(messages) ? messages.length : 0, user, assistant, toolResult },
				activeToolsCount: readNames("getActiveToolNames").length,
				totalToolsCount: readNames("getAllToolNames").length,
			};
		}

		const normJob = (raw: unknown): Json => {
			if (!raw || typeof raw !== "object") return { id: "", label: "", status: "unknown", startedAt: null, finishedAt: null };
			const get = (k: string): unknown => (k in raw ? Object.getOwnPropertyDescriptor(raw, k)?.value : undefined);
			const id = typeof get("id") === "string" ? String(get("id")) : "";
			const label =
				typeof get("label") === "string"
					? String(get("label"))
					: typeof get("command") === "string"
						? String(get("command"))
						: id;
			const status = typeof get("status") === "string" ? String(get("status")) : "unknown";
			const startedAt = typeof get("startedAt") === "number" ? (get("startedAt") as number) : null;
			const finishedAt = typeof get("finishedAt") === "number" ? (get("finishedAt") as number) : null;
			return { id, label, status, startedAt, finishedAt };
		};
		if (!("getAsyncJobSnapshot" in live) || typeof live.getAsyncJobSnapshot !== "function") {
			return { running: [], recent: [] };
		}
		const snap: unknown = live.getAsyncJobSnapshot({ recentLimit: 20 });
		const running =
			snap && typeof snap === "object" && "running" in snap && Array.isArray(snap.running) ? snap.running.map(normJob) : [];
		const recent =
			snap && typeof snap === "object" && "recent" in snap && Array.isArray(snap.recent) ? snap.recent.map(normJob) : [];
		return { running, recent };
	}

	/** Cancels one running background job or `"all"` running jobs in this session. */
	async #cancelJob(params: Json): Promise<Json> {
		const id = typeof params.id === "string" ? params.id.trim() : "";
		if (!id) throw new BridgeError("invalid_params", "id is required");
		const live = this.#requireLive();
		if (!("cancelAsyncJob" in live) || typeof live.cancelAsyncJob !== "function") {
			throw new BridgeError("unsupported", "this omp cannot cancel background jobs from extensions");
		}
		if (id.toLowerCase() === "all") {
			const snap = this.#inspectSession({ kind: "jobs" });
			const running = Array.isArray(snap.running) ? snap.running : [];
			let cancelled = 0;
			for (const job of running) {
				if (job && typeof job === "object" && "id" in job && typeof job.id === "string" && job.id) {
					const ok = await live.cancelAsyncJob(job.id);
					if (ok !== false) cancelled++;
				}
			}
			return { cancelled };
		}
		const ok = await live.cancelAsyncJob(id);
		return { cancelled: ok === false ? 0 : 1 };
	}

	#abortActiveLogin(): void {
		const active = this.#activeLogin;
		if (!active) return;
		this.#activeLogin = undefined;
		active.abort.abort();
		const pending = active.pendingPrompt;
		active.pendingPrompt = null;
		pending?.reject(new Error("Login cancelled"));
	}

	async #loadAuthModules(): Promise<{
		getOAuthProviders: () => Array<{
			id: string;
			name: string;
			available?: boolean;
			storeCredentialsAs?: string;
			loginGroup?: { title: string; label: string; order: number };
		}>;
		isLoginListed: ((provider: unknown, credentials: unknown) => boolean) | undefined;
		pasteCodeProviders: ReadonlySet<string>;
	}> {
		const [piAi, oauth] = await Promise.all([
			import("@oh-my-pi/pi-ai").catch(() => ({})),
			import("@oh-my-pi/pi-ai/oauth").catch(() => ({})),
		]);
		const aiObj = piAi as Record<string, unknown>;
		const oauthObj = oauth as Record<string, unknown>;
		const getOAuthProviders =
			typeof oauthObj.getOAuthProviders === "function"
				? (oauthObj.getOAuthProviders as () => Array<{
						id: string;
						name: string;
						available?: boolean;
						storeCredentialsAs?: string;
						loginGroup?: { title: string; label: string; order: number };
					}>)
				: typeof aiObj.getOAuthProviders === "function"
					? (aiObj.getOAuthProviders as () => Array<{
							id: string;
							name: string;
							available?: boolean;
							storeCredentialsAs?: string;
							loginGroup?: { title: string; label: string; order: number };
						}>)
					: null;
		if (!getOAuthProviders) {
			throw new BridgeError("unsupported", "this omp does not expose OAuth providers to extensions");
		}
		const isLoginListed =
			typeof oauthObj.isLoginListed === "function"
				? (oauthObj.isLoginListed as (provider: unknown, credentials: unknown) => boolean)
				: undefined;
		const pasteCodeProviders =
			aiObj.PASTE_CODE_LOGIN_PROVIDERS instanceof Set
				? (aiObj.PASTE_CODE_LOGIN_PROVIDERS as ReadonlySet<string>)
				: new Set<string>();
		return { getOAuthProviders, isLoginListed, pasteCodeProviders };
	}

	#requireAuthStorage(live: AgentSession): {
		credentials?: { has?: (id: string) => boolean };
		keys?: { source?: (id: string) => { kind: string; envVar?: string } | undefined };
		oauth?: {
			login?: (
				providerId: string,
				ctrl: {
					signal?: AbortSignal;
					onAuth: (info: { url: string; launchUrl?: string; instructions?: string }) => void;
					onProgress: (message: string) => void;
					onPrompt: (prompt: {
						message: string;
						placeholder?: string;
						secret?: boolean;
						riskAcknowledgement?: boolean;
					}) => Promise<string>;
					onManualCodeInput?: (signal?: AbortSignal) => Promise<string>;
				},
			) => Promise<unknown>;
		};
	} {
		const registry = "modelRegistry" in live ? (live.modelRegistry as Record<string, unknown> | undefined) : undefined;
		const storage = registry && typeof registry === "object" ? (registry.authStorage as Record<string, unknown> | undefined) : undefined;
		if (!storage || typeof storage !== "object") {
			throw new BridgeError("unsupported", "this omp does not expose authStorage on the live session");
		}
		return storage as {
			credentials?: { has?: (id: string) => boolean };
			keys?: { source?: (id: string) => { kind: string; envVar?: string } | undefined };
			oauth?: {
				login?: (
					providerId: string,
					ctrl: {
						signal?: AbortSignal;
						onAuth: (info: { url: string; launchUrl?: string; instructions?: string }) => void;
						onProgress: (message: string) => void;
						onPrompt: (prompt: {
							message: string;
							placeholder?: string;
							secret?: boolean;
							riskAcknowledgement?: boolean;
						}) => Promise<string>;
						onManualCodeInput?: (signal?: AbortSignal) => Promise<string>;
					},
				) => Promise<unknown>;
			};
		};
	}

	async #listAuthProviders(): Promise<Json> {
		const live = this.#requireLive();
		const authStorage = this.#requireAuthStorage(live);
		const { getOAuthProviders, isLoginListed } = await this.#loadAuthModules();
		const disabledRaw = lookup("disabledProviders")?.get(live.settings);
		const disabled = new Set(Array.isArray(disabledRaw) ? disabledRaw.filter((v): v is string => typeof v === "string") : []);
		const originLabels: Record<string, string> = {
			runtime: "--api-key",
			config: "config",
			oauth: "login",
			api_key: "api key",
			env: "env",
		};
		const listed = getOAuthProviders().filter(provider => {
			if (isLoginListed && authStorage.credentials && !isLoginListed(provider, authStorage.credentials)) return false;
			if (disabled.has(provider.id)) return false;
			if (provider.storeCredentialsAs && disabled.has(provider.storeCredentialsAs)) return false;
			return true;
		});
		const providers = listed.map(provider => {
			const origin = authStorage.keys?.source?.(provider.id);
			const storedId = provider.storeCredentialsAs ?? provider.id;
			const hasCred = Boolean(origin || authStorage.credentials?.has?.(storedId));
			const sourceKind = origin?.kind ?? (hasCred ? "oauth" : null);
			const sourceLabel = origin
				? origin.kind === "env" && origin.envVar
					? `env: ${origin.envVar}`
					: (originLabels[origin.kind] ?? origin.kind)
				: hasCred
					? "login"
					: null;
			return {
				id: provider.id,
				name: provider.name,
				available: provider.available !== false,
				storeCredentialsAs: provider.storeCredentialsAs ?? null,
				loginGroup: provider.loginGroup
					? { title: provider.loginGroup.title, label: provider.loginGroup.label, order: provider.loginGroup.order }
					: null,
				authenticated: hasCred,
				sourceKind,
				sourceLabel,
			};
		});
		return {
			providers,
			activeFlow: this.#activeLogin
				? {
						flowId: this.#activeLogin.flowId,
						providerId: this.#activeLogin.providerId,
						providerName: this.#activeLogin.providerName,
					}
				: null,
		};
	}

	async #startAuthLogin(params: Json): Promise<Json> {
		const providerId = typeof params.providerId === "string" ? params.providerId.trim() : "";
		if (!providerId) throw new BridgeError("invalid_params", "providerId is required");
		const live = this.#requireLive();
		const authStorage = this.#requireAuthStorage(live);
		if (typeof authStorage.oauth?.login !== "function") {
			throw new BridgeError("unsupported", "this omp does not expose oauth.login to extensions");
		}
		const { getOAuthProviders, pasteCodeProviders } = await this.#loadAuthModules();
		const provider = getOAuthProviders().find(p => p.id === providerId);
		if (!provider) throw new BridgeError("unknown_provider", `Unknown login provider: ${providerId}`);
		if (provider.available === false) {
			throw new BridgeError("provider_unavailable", "Provider unavailable in this environment.");
		}

		this.#abortActiveLogin();
		const flowId = crypto.randomBytes(8).toString("hex");
		const abort = new AbortController();
		const providerName = provider.name || providerId;
		const namedMethod = provider.loginGroup !== undefined;
		const flow = {
			flowId,
			providerId,
			providerName,
			abort,
			pendingPrompt: null as
				| { promptId: string; resolve: (value: string) => void; reject: (err: Error) => void }
				| null,
		};
		this.#activeLogin = flow;

		const stripAnsi = (value: string): string => value.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").trim();
		const deviceCodeRe = /^(.*\bcode:?\s+)([A-Za-z0-9][A-Za-z0-9-]{3,})\s*$/s;
		let manualInputAttempts = 0;

		const askGui = (
			payload: Json,
			signal?: AbortSignal,
		): Promise<string> => {
			if (abort.signal.aborted || signal?.aborted) {
				return Promise.reject(new Error("Login cancelled"));
			}
			const promptId = crypto.randomBytes(6).toString("hex");
			const { promise, resolve, reject } = Promise.withResolvers<string>();
			const onAbort = () => {
				if (flow.pendingPrompt?.promptId === promptId) flow.pendingPrompt = null;
				this.emitEvent("auth_login", { flowId, kind: "prompt_closed", promptId });
				reject(new Error("Login input cancelled"));
			};
			const cleanup = () => {
				abort.signal.removeEventListener("abort", onAbort);
				signal?.removeEventListener("abort", onAbort);
			};
			flow.pendingPrompt = {
				promptId,
				resolve: (val: string) => {
					cleanup();
					resolve(val);
				},
				reject: (err: Error) => {
					cleanup();
					reject(err);
				},
			};
			abort.signal.addEventListener("abort", onAbort, { once: true });
			signal?.addEventListener("abort", onAbort, { once: true });
			this.emitEvent("auth_login", { flowId, kind: "prompt", promptId, ...payload });
			return promise;
		};

		const useManualInput = pasteCodeProviders.has(providerId);
		const loginPromise = authStorage.oauth.login(providerId, {
			signal: abort.signal,
			onAuth: info => {
				const instructions = info.instructions ? stripAnsi(info.instructions) : null;
				const deviceMatch = instructions ? deviceCodeRe.exec(instructions) : null;
				this.emitEvent("auth_login", {
					flowId,
					kind: "auth",
					url: info.url,
					launchUrl: info.launchUrl && info.launchUrl !== info.url ? info.launchUrl : null,
					instructions,
					deviceCode: deviceMatch ? deviceMatch[2] : null,
				});
			},
			onProgress: message => {
				this.emitEvent("auth_login", {
					flowId,
					kind: "progress",
					message: stripAnsi(message),
				});
			},
			onPrompt: prompt =>
				askGui({
					message: stripAnsi(prompt.message),
					placeholder: prompt.placeholder ? stripAnsi(prompt.placeholder) : null,
					secret: prompt.secret === true,
					manualInput: false,
					riskAcknowledgement: prompt.riskAcknowledgement === true,
				}),
			...(useManualInput
				? {
						onManualCodeInput: (signal?: AbortSignal) => {
							const retry = manualInputAttempts > 0;
							manualInputAttempts++;
							return askGui(
								{
									message: "If sign-in didn't finish, paste the address from your browser (or the code it shows):",
									placeholder: "https://… or code",
									secret: false,
									manualInput: true,
									retry,
								},
								signal,
							);
						},
					}
				: {}),
		});

		void loginPromise
			.then(async identity => {
				if ("refreshAfterLogin" in live && typeof live.refreshAfterLogin === "function") {
					await live.refreshAfterLogin(providerId);
				}
				this.#usage.invalidate();
				this.scheduleState();
				const idObj = identity && typeof identity === "object" ? (identity as Record<string, unknown>) : null;
				const email = typeof idObj?.email === "string" && idObj.email ? idObj.email : null;
				const orgName = typeof idObj?.orgName === "string" && idObj.orgName ? idObj.orgName : null;
				const accountId = typeof idObj?.accountId === "string" && idObj.accountId ? idObj.accountId : null;
				const who =
					email && orgName ? `${email} (${orgName})` : email ?? orgName ?? accountId ?? null;
				this.emitEvent("auth_login", {
					flowId,
					kind: "complete",
					providerId,
					providerName,
					identity: who,
					accessOff: idObj?.accessOff === true,
				});
			})
			.catch(err => {
				const cancelled =
					abort.signal.aborted ||
					(err instanceof Error && err.name === "LoginCancelledError");
				const message = err instanceof Error ? err.message : String(err);
				this.emitEvent("auth_login", {
					flowId,
					kind: "error",
					cancelled,
					message: cancelled ? (err instanceof Error && err.name === "LoginCancelledError" ? message : "Login cancelled") : message,
				});
			})
			.finally(() => {
				if (this.#activeLogin?.flowId === flowId) this.#activeLogin = undefined;
			});

		return { flowId, providerId, providerName, namedMethod };
	}

	#respondAuthLogin(params: Json): Json {
		const flowId = typeof params.flowId === "string" ? params.flowId : "";
		const promptId = typeof params.promptId === "string" ? params.promptId : "";
		const value = typeof params.value === "string" ? params.value : null;
		if (!flowId || !promptId || value === null) {
			throw new BridgeError("invalid_params", "flowId, promptId, and string value are required");
		}
		const active = this.#activeLogin;
		if (!active || active.flowId !== flowId) {
			throw new BridgeError("login_not_active", "no matching active login flow");
		}
		const pending = active.pendingPrompt;
		if (!pending || pending.promptId !== promptId) {
			throw new BridgeError("prompt_not_active", "no matching pending login prompt");
		}
		active.pendingPrompt = null;
		pending.resolve(value);
		return { accepted: true };
	}

	#cancelAuthLogin(params: Json): Json {
		const flowId = typeof params.flowId === "string" ? params.flowId : "";
		if (!this.#activeLogin) return { cancelled: false };
		if (flowId && this.#activeLogin.flowId !== flowId) return { cancelled: false };
		this.#abortActiveLogin();
		return { cancelled: true };
	}

	async #listLogoutAccounts(): Promise<Json> {
		const live = this.#requireLive();
		const registry = "modelRegistry" in live ? (live.modelRegistry as Record<string, unknown> | undefined) : undefined;
		const authStorage = registry && typeof registry === "object" ? (registry.authStorage as Record<string, unknown> | undefined) : undefined;
		if (!authStorage || typeof authStorage !== "object") {
			throw new BridgeError("unsupported", "this omp does not expose authStorage on the live session");
		}
		const { getOAuthProviders } = await this.#loadAuthModules();
		const creds = authStorage.credentials as
			| {
					reload?: () => Promise<void>;
					list?: (provider: string) => Array<{ id: number; credential: Record<string, unknown> }>;
			  }
			| undefined;
		const oauthApi = authStorage.oauth as
			| { identity?: (provider: string, sessionId?: string) => Record<string, unknown> | undefined }
			| undefined;
		const keysApi = authStorage.keys as
			| { source?: (provider: string) => { kind?: string } | undefined }
			| undefined;
		await creds?.reload?.();
		const sessionId = live.sessionManager.getSessionId();
		const seenStores = new Set<string>();
		const providers: Json[] = [];

		for (const p of getOAuthProviders()) {
			const storedId = p.storeCredentialsAs ?? p.id;
			if (seenStores.has(storedId)) continue;
			const rows = creds?.list?.(storedId) ?? [];
			if (rows.length === 0) continue;
			seenStores.add(storedId);
			const activeIdentity = oauthApi?.identity?.(storedId, sessionId);
			const activeApiKey = keysApi?.source?.(storedId)?.kind === "api_key";
			const accounts = rows
				.map(row => {
					const c = row.credential ?? {};
					const type = c.type === "api_key" ? "api_key" : "oauth";
					const str = (k: string): string | null =>
						typeof c[k] === "string" && (c[k] as string).trim().length > 0 ? (c[k] as string).trim() : null;
					const email = str("email");
					const accountId = str("accountId");
					const projectId = str("projectId");
					const enterpriseUrl = str("enterpriseUrl");
					const org = str("orgName") ?? str("orgId");
					const base =
						type === "api_key"
							? `API key #${row.id}`
							: (email ?? accountId ?? projectId ?? enterpriseUrl ?? `OAuth credential #${row.id}`);
					const label = type === "oauth" && org && org !== base ? `${base} (${org})` : base;
					const detailParts: string[] = [];
					if (type === "api_key") {
						detailParts.push(`stored API key #${row.id}`);
					} else {
						if (email && email !== label) detailParts.push(email);
						if (accountId && accountId !== label) detailParts.push(`account ${accountId}`);
						if (projectId && projectId !== label) detailParts.push(`project ${projectId}`);
						if (enterpriseUrl && enterpriseUrl !== label) detailParts.push(enterpriseUrl);
						detailParts.push(`oauth #${row.id}`);
					}
					let active = false;
					if (type === "api_key") {
						active = activeApiKey;
					} else if (activeIdentity) {
						const aiEmail = typeof activeIdentity.email === "string" ? activeIdentity.email : undefined;
						const aiAcc = typeof activeIdentity.accountId === "string" ? activeIdentity.accountId : undefined;
						const aiProj = typeof activeIdentity.projectId === "string" ? activeIdentity.projectId : undefined;
						const aiOrg = typeof activeIdentity.orgId === "string" ? activeIdentity.orgId : undefined;
						const rowOrg = str("orgId") ?? undefined;
						if (aiOrg !== undefined || rowOrg !== undefined) {
							if (rowOrg === aiOrg) {
								if (!aiEmail && !aiAcc && !aiProj) active = true;
								else if (aiEmail && email) active = email === aiEmail;
								else active = Boolean((aiAcc && accountId === aiAcc) || (aiProj && projectId === aiProj));
							}
						} else if (aiEmail && email) {
							active = email === aiEmail;
						} else {
							active = Boolean((aiAcc && accountId === aiAcc) || (aiProj && projectId === aiProj));
						}
					}
					return {
						credentialId: row.id,
						label,
						detail: detailParts.join(" · "),
						type,
						active,
					};
				})
				.sort((a, b) => (a.active !== b.active ? (a.active ? -1 : 1) : a.label.localeCompare(b.label)));

			providers.push({
				id: p.id,
				name: p.name,
				storeCredentialsAs: storedId,
				accounts,
			});
		}
		return { providers };
	}

	async #removeLogoutAccount(params: Json): Promise<Json> {
		const providerId = typeof params.providerId === "string" ? params.providerId.trim() : "";
		const credentialId = typeof params.credentialId === "number" ? params.credentialId : NaN;
		const localOnly = params.localOnly === true;
		if (!providerId || !Number.isInteger(credentialId)) {
			throw new BridgeError("invalid_params", "providerId and integer credentialId are required");
		}
		const live = this.#requireLive();
		const registry = "modelRegistry" in live ? (live.modelRegistry as Record<string, unknown> | undefined) : undefined;
		const authStorage = registry && typeof registry === "object" ? (registry.authStorage as Record<string, unknown> | undefined) : undefined;
		if (!authStorage || typeof authStorage !== "object") {
			throw new BridgeError("unsupported", "this omp does not expose authStorage on the live session");
		}
		const { getOAuthProviders } = await this.#loadAuthModules();
		const matched = getOAuthProviders().find(p => p.id === providerId || p.storeCredentialsAs === providerId);
		const storedId = matched?.storeCredentialsAs ?? providerId;
		const creds = authStorage.credentials as
			| { reload?: () => Promise<void>; removeById?: (provider: string, id: number) => Promise<boolean> }
			| undefined;
		const oauthApi = authStorage.oauth as
			| { signOut?: (provider: string, id: number) => Promise<{ removed: boolean; signOutError?: string }> }
			| undefined;
		const keysApi = authStorage.keys as
			| { describe?: (provider: string, sessionId?: string) => string | undefined }
			| undefined;

		await creds?.reload?.();
		let removed = false;
		let signOutError: string | null = null;
		if (localOnly || typeof oauthApi?.signOut !== "function") {
			if (typeof creds?.removeById !== "function") {
				throw new BridgeError("unsupported", "this omp cannot remove credentials from extensions");
			}
			removed = await creds.removeById(storedId, credentialId);
		} else {
			const res = await oauthApi.signOut(storedId, credentialId);
			removed = Boolean(res?.removed);
			signOutError = typeof res?.signOutError === "string" ? res.signOutError : null;
		}
		if (removed) {
			const refreshProvider = registry?.refreshProvider as ((p: string, mode?: string) => Promise<void>) | undefined;
			if (typeof refreshProvider === "function") await refreshProvider.call(registry, storedId, "online").catch(() => {});
			if ("refreshScopedModels" in live && typeof live.refreshScopedModels === "function") {
				await (live.refreshScopedModels as () => Promise<void>)().catch(() => {});
			}
			this.#usage.invalidate();
			this.scheduleState();
		}
		const remainingSource = keysApi?.describe?.(storedId, live.sessionManager.getSessionId()) ?? null;
		return { removed, remainingSource, signOutError };
	}

	async #loadMcpModules(): Promise<{
		getMCPConfigPath: (scope: "user" | "project", cwd: string) => string;
		readMCPConfigFile: (filePath: string) => Promise<{ mcpServers?: Record<string, Record<string, unknown>> } | null>;
		addMCPServer: (filePath: string, name: string, config: Record<string, unknown>) => Promise<void>;
		removeMCPServer: (filePath: string, name: string) => Promise<void>;
		setMcpServerEnabled: (opts: { userPath: string; projectPath?: string; serverName: string; enabled: boolean }) => Promise<void>;
		isMcpServerEnabled: (name: string, config: Record<string, unknown>, overrides: unknown) => boolean;
		mcpServerOverrideLists: (userConfig: unknown) => unknown;
		enableProjectConfig: (settings: unknown) => boolean;
		MCPManager?: new (cwd: string) => { setAuthStorage?: (s: unknown) => void; prepareConfig: (c: Record<string, unknown>) => Promise<Record<string, unknown>> };
		connectToServer?: (name: string, config: Record<string, unknown>, opts: { live: boolean; cwd: string }) => Promise<unknown>;
		disconnectServer?: (conn: unknown) => Promise<void>;
		listTools?: (conn: unknown) => Promise<Array<{ name: string; description?: string }>>;
		listResources?: (conn: unknown) => Promise<unknown[]>;
	}> {
		const [cfg, writer, settingsMod, clientMod, managerMod] = await Promise.all([
			import("@oh-my-pi/pi-coding-agent/mcp/config").catch(() => ({})),
			import("@oh-my-pi/pi-coding-agent/mcp/config-writer").catch(() => ({})),
			import("@oh-my-pi/pi-coding-agent/mcp/settings").catch(() => ({})),
			import("@oh-my-pi/pi-coding-agent/mcp/client").catch(() => ({})),
			import("@oh-my-pi/pi-coding-agent/mcp/manager").catch(() => ({})),
		]);
		const u = piUtils as Record<string, unknown>;
		const c = cfg as Record<string, unknown>;
		const w = writer as Record<string, unknown>;
		const s = settingsMod as Record<string, unknown>;
		const cl = clientMod as Record<string, unknown>;
		const m = managerMod as Record<string, unknown>;
		if (
			typeof u.getMCPConfigPath !== "function" ||
			typeof w.readMCPConfigFile !== "function" ||
			typeof c.isMcpServerEnabled !== "function" ||
			typeof c.mcpServerOverrideLists !== "function"
		) {
			throw new BridgeError("unsupported", "this omp does not expose MCP config helpers to extensions");
		}
		const projSetting = s.cfgMcpEnableProjectConfig as { get?: (settings: unknown) => boolean } | undefined;
		return {
			getMCPConfigPath: u.getMCPConfigPath as (scope: "user" | "project", cwd: string) => string,
			readMCPConfigFile: w.readMCPConfigFile as (filePath: string) => Promise<{ mcpServers?: Record<string, Record<string, unknown>> } | null>,
			addMCPServer: w.addMCPServer as (filePath: string, name: string, config: Record<string, unknown>) => Promise<void>,
			removeMCPServer: w.removeMCPServer as (filePath: string, name: string) => Promise<void>,
			setMcpServerEnabled: w.setMcpServerEnabled as (opts: { userPath: string; projectPath?: string; serverName: string; enabled: boolean }) => Promise<void>,
			isMcpServerEnabled: c.isMcpServerEnabled as (name: string, config: Record<string, unknown>, overrides: unknown) => boolean,
			mcpServerOverrideLists: c.mcpServerOverrideLists as (userConfig: unknown) => unknown,
			enableProjectConfig: settings => (typeof projSetting?.get === "function" ? Boolean(projSetting.get(settings)) : true),
			MCPManager: typeof m.MCPManager === "function" ? (m.MCPManager as never) : undefined,
			connectToServer: typeof cl.connectToServer === "function" ? (cl.connectToServer as never) : undefined,
			disconnectServer: typeof cl.disconnectServer === "function" ? (cl.disconnectServer as never) : undefined,
			listTools: typeof cl.listTools === "function" ? (cl.listTools as never) : undefined,
			listResources: typeof cl.listResources === "function" ? (cl.listResources as never) : undefined,
		};
	}

	async #readMcpEntries(live: AgentSession): Promise<
		Array<{
			name: string;
			scope: "project" | "user";
			enabled: boolean;
			config: Record<string, unknown>;
		}>
	> {
		const mod = await this.#loadMcpModules();
		const cwd = live.sessionManager.getCwd();
		const [userConfig, projectConfig] = await Promise.all([
			mod.readMCPConfigFile(mod.getMCPConfigPath("user", cwd)),
			mod.enableProjectConfig(live.settings)
				? mod.readMCPConfigFile(mod.getMCPConfigPath("project", cwd))
				: Promise.resolve(null),
		]);
		const overrideLists = mod.mcpServerOverrideLists(userConfig ?? {});
		const entries = new Map<string, { name: string; scope: "project" | "user"; enabled: boolean; config: Record<string, unknown> }>();
		for (const [scope, servers] of [
			["project", projectConfig?.mcpServers] as const,
			["user", userConfig?.mcpServers] as const,
		]) {
			if (!servers) continue;
			for (const [name, config] of Object.entries(servers)) {
				if (entries.has(name) || !config || typeof config !== "object") continue;
				entries.set(name, {
					name,
					scope,
					enabled: mod.isMcpServerEnabled(name, config, overrideLists),
					config,
				});
			}
		}
		return [...entries.values()].sort((a, b) => a.name.localeCompare(b.name));
	}

	async #listMcpServers(): Promise<Json> {
		const live = this.#requireLive();
		const entries = await this.#readMcpEntries(live);
		const allTools: string[] =
			"getAllToolNames" in live && typeof live.getAllToolNames === "function"
				? ((live.getAllToolNames as () => unknown)() as string[])
				: [];
		const activeTools = new Set<string>(
			"getActiveToolNames" in live && typeof live.getActiveToolNames === "function"
				? ((live.getActiveToolNames as () => unknown)() as string[])
				: [],
		);
		const servers = entries.map(entry => {
			const cfg = entry.config;
			const rawType = typeof cfg.type === "string" ? cfg.type.toLowerCase() : typeof cfg.url === "string" ? "http" : "stdio";
			const transport = rawType === "sse" ? "sse" : rawType === "http" || rawType === "streamable-http" ? "http" : "stdio";
			const target =
				transport === "stdio"
					? [
							typeof cfg.command === "string" ? cfg.command : "",
							...(Array.isArray(cfg.args) ? cfg.args.filter((a): a is string => typeof a === "string") : []),
						]
							.filter(Boolean)
							.join(" ")
					: typeof cfg.url === "string"
						? cfg.url
						: "";
			const norm = entry.name.toLowerCase().replace(/[^a-z0-9]/g, "_");
			const prefixes = [`mcp__${entry.name}__`, `mcp_${entry.name}_`, `mcp__${norm}__`, `mcp_${norm}_`];
			const matchedTools = allTools.filter(t => prefixes.some(p => t.startsWith(p)));
			const activeCount = matchedTools.filter(t => activeTools.has(t)).length;
			return {
				name: entry.name,
				scope: entry.scope,
				enabled: entry.enabled,
				transport,
				target,
				toolCount: matchedTools.length,
				activeToolCount: activeCount,
			};
		});
		return { servers };
	}

	async #toggleMcpServer(params: Json): Promise<Json> {
		const name = typeof params.name === "string" ? params.name.trim() : "";
		const enabled = typeof params.enabled === "boolean" ? params.enabled : null;
		if (!name || enabled === null) throw new BridgeError("invalid_params", "name and boolean enabled are required");
		const live = this.#requireLive();
		const mod = await this.#loadMcpModules();
		if (typeof mod.setMcpServerEnabled !== "function") {
			throw new BridgeError("unsupported", "this omp cannot toggle MCP servers from extensions");
		}
		const cwd = live.sessionManager.getCwd();
		await mod.setMcpServerEnabled({
			userPath: mod.getMCPConfigPath("user", cwd),
			projectPath: mod.enableProjectConfig(live.settings) ? mod.getMCPConfigPath("project", cwd) : undefined,
			serverName: name,
			enabled,
		});
		return { name, enabled };
	}

	async #testMcpServer(params: Json): Promise<Json> {
		const name = typeof params.name === "string" ? params.name.trim() : "";
		if (!name) throw new BridgeError("invalid_params", "name is required");
		const live = this.#requireLive();
		const mod = await this.#loadMcpModules();
		if (!mod.MCPManager || !mod.connectToServer || !mod.disconnectServer || !mod.listTools) {
			throw new BridgeError("unsupported", "this omp cannot test MCP servers from extensions");
		}
		const entries = await this.#readMcpEntries(live);
		const entry = entries.find(e => e.name === name);
		if (!entry) throw new BridgeError("not_found", `MCP server "${name}" not found`);
		const cwd = live.sessionManager.getCwd();
		let conn: unknown;
		try {
			const manager = new mod.MCPManager(cwd);
			const registry = "modelRegistry" in live ? (live.modelRegistry as Record<string, unknown> | undefined) : undefined;
			if (registry && typeof registry === "object" && registry.authStorage) {
				manager.setAuthStorage?.(registry.authStorage);
			}
			const resolved = await manager.prepareConfig(entry.config);
			conn = await mod.connectToServer(name, resolved, { live: true, cwd });
			const tools = await mod.listTools(conn);
			let resourceCount = 0;
			if (mod.listResources) {
				const resources = await mod.listResources(conn).catch(() => []);
				resourceCount = Array.isArray(resources) ? resources.length : 0;
			}
			return {
				ok: true,
				name,
				tools: tools.map(t => ({ name: t.name, description: t.description ?? null })),
				resourceCount,
			};
		} finally {
			if (conn) await mod.disconnectServer(conn).catch(() => {});
		}
	}

	async #addMcpServer(params: Json): Promise<Json> {
		const name = typeof params.name === "string" ? params.name.trim() : "";
		const scope = params.scope === "user" ? "user" : params.scope === "project" ? "project" : null;
		const transport = params.transport === "stdio" || params.transport === "http" || params.transport === "sse" ? params.transport : null;
		if (!name || !scope || !transport) {
			throw new BridgeError("invalid_params", "name, scope (project|user), and transport (stdio|http|sse) are required");
		}
		const live = this.#requireLive();
		const mod = await this.#loadMcpModules();
		if (typeof mod.addMCPServer !== "function") {
			throw new BridgeError("unsupported", "this omp cannot add MCP servers from extensions");
		}
		let config: Record<string, unknown>;
		if (transport === "stdio") {
			const command = typeof params.command === "string" ? params.command.trim() : "";
			if (!command) throw new BridgeError("invalid_params", "command is required for stdio transport");
			const args = Array.isArray(params.args)
				? params.args.filter((a): a is string => typeof a === "string" && a.length > 0)
				: [];
			config = { type: "stdio", command, ...(args.length > 0 ? { args } : {}) };
		} else {
			const rawUrl = typeof params.url === "string" ? params.url.trim() : "";
			if (!rawUrl) throw new BridgeError("invalid_params", "url is required for http/sse transport");
			const url = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
			const token = typeof params.token === "string" ? params.token.trim() : "";
			config = {
				type: transport,
				url,
				...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
			};
		}
		await mod.addMCPServer(mod.getMCPConfigPath(scope, live.sessionManager.getCwd()), name, config);
		return { added: true, name, scope };
	}

	async #removeMcpServer(params: Json): Promise<Json> {
		const name = typeof params.name === "string" ? params.name.trim() : "";
		const scope = params.scope === "user" ? "user" : params.scope === "project" ? "project" : null;
		if (!name || !scope) throw new BridgeError("invalid_params", "name and scope (project|user) are required");
		const live = this.#requireLive();
		const mod = await this.#loadMcpModules();
		if (typeof mod.removeMCPServer !== "function") {
			throw new BridgeError("unsupported", "this omp cannot remove MCP servers from extensions");
		}
		await mod.removeMCPServer(mod.getMCPConfigPath(scope, live.sessionManager.getCwd()), name);
		return { removed: true, name, scope };
	}

	async #restartMcpServer(params: Json): Promise<Json> {
		const name = typeof params.name === "string" ? params.name.trim() : "";
		const live = this.#requireLive();
		const liveObj = live as unknown as Record<string, unknown>;
		const manager = liveObj.mcpManager as
			| { restartServer?: (serverName: string) => Promise<{ status?: string; tools?: string[]; error?: string }> }
			| undefined;
		if (name && typeof manager?.restartServer === "function") {
			const summary = await manager.restartServer(name);
			this.scheduleState();
			return {
				restarted: true,
				scope: "server",
				name,
				status: summary?.status ?? "connected",
				toolCount: Array.isArray(summary?.tools) ? summary.tools.length : null,
				error: typeof summary?.error === "string" ? summary.error : null,
			};
		}
		const reload = liveObj.reloadMCPServers as
			| (() => Promise<{ connectedServers?: string[]; errors?: Map<string, string> | Record<string, string> } | undefined>)
			| undefined;
		if (typeof reload !== "function") {
			throw new BridgeError("unsupported", "this omp cannot restart MCP servers from extensions");
		}
		const res = await reload.call(live);
		this.scheduleState();
		const connectedServers = Array.isArray(res?.connectedServers) ? res.connectedServers : [];
		const errors: Record<string, string> = {};
		if (res?.errors instanceof Map) {
			for (const [k, v] of res.errors) errors[k] = String(v);
		} else if (res?.errors && typeof res.errors === "object") {
			for (const [k, v] of Object.entries(res.errors)) errors[k] = String(v);
		}
		const targetError = name && errors[name] ? errors[name] : null;
		return {
			restarted: true,
			scope: "all",
			name: name || null,
			connectedServers,
			errors,
			error: targetError,
		};
	}

	#viaEditor(params: Json): boolean {
		if (params.via === "session") return false;
		if (params.via === "editor") {
			this.#requireEditor();
			return true;
		}
		return Boolean(this.#editor);
	}

	#cycleOrder(live: AgentSession): string[] {
		const order = lookup("cycleOrder")?.get(live.settings);
		return Array.isArray(order) && order.every(role => typeof role === "string") ? order : DEFAULT_CYCLE_ORDER;
	}

	#resolvedRoles(live: AgentSession, roleIds: string[]): ResolvedRole[] {
		// Keep chat-role resolution identical to Ctrl+P; kind roles use their own eligible catalog.
		const resolved = new Map((live.getRoleModelCycle(roleIds)?.models ?? []).map(entry => [entry.role, entry]));
		return roleIds.map(role => {
			const selector =
				role === "default"
					? (live.settings.getModelRole(role) ?? (live.model ? `${live.model.provider}/${live.model.id}` : null))
					: (live.settings.getModelRole(role) ?? null);
			let entry = resolved.get(role);
			if (!entry && selector && getRoleInfo(role, live.settings).section === "kind") {
				const result = resolveModelRoleValue(selector, roleCandidatePool(role, live.settings, live.modelRegistry), {
					settings: live.settings,
				});
				if (result.model) entry = { role, ...result, model: result.model };
			}
			const source = live.settings.getModelRoleProvenance(role);
			return {
				role,
				selector: entry ? selector : null,
				model: entry ? { provider: entry.model.provider, id: entry.model.id } : null,
				thinkingLevel: entry?.explicitThinkingLevel ? (entry.thinkingLevel ?? null) : null,
				source: source === "env" ? null : source,
			};
		});
	}

	#listModels(): Json {
		const live = this.#requireLive();
		const current = live.model;
		const cycleOrder = this.#cycleOrder(live);
		const configured = live.settings.getModelRoles();
		const roleIds = getKnownRoleIds(live.settings);
		const roleInfo = roleIds.map(role => {
			const info = getRoleInfo(role, live.settings);
			return {
				role,
				name: info.name,
				tag: info.tag ?? null,
				color: info.color ?? null,
				section: info.section,
				hidden: info.hidden === true,
				builtin: MODEL_ROLE_IDS.some(id => id === role),
			};
		});
		const resolvedRoles = this.#resolvedRoles(live, roleIds);
		const rolesByModel = new Map<string, string[]>();
		for (const entry of resolvedRoles) {
			if (!entry.model) continue;
			const key = `${entry.model.provider}/${entry.model.id}`;
			const roles = rolesByModel.get(key);
			if (roles) roles.push(entry.role);
			else rolesByModel.set(key, [entry.role]);
		}
		const roles: Record<string, string> = {};
		for (const [role, value] of Object.entries(configured)) {
			if (typeof value === "string") roles[role] = value;
		}
		const models = live.getAvailableModels().map(model => ({
			provider: model.provider,
			id: model.id,
			name: model.name ?? model.id,
			description: model.description ?? null,
			reasoning: model.reasoning === true,
			vendor: model.identity?.class ?? "unknown",
			thinkingLevels: model.reasoning ? [...(model.thinking?.efforts ?? [])] : [],
			assignableThinkingLevels: roleThinkingOptions(model),
			contextWindow: typeof model.contextWindow === "number" && model.contextWindow > 0 ? model.contextWindow : null,
			roles: rolesByModel.get(`${model.provider}/${model.id}`) ?? [],
		}));
		return {
			models,
			current: current ? { provider: current.provider, id: current.id } : null,
			role: live.sessionManager.getLastModelChangeRole() ?? null,
			roles,
			roleInfo,
			resolvedRoles,
			cycleOrder,
			contextTokens: live.getContextUsage()?.tokens ?? null,
			taskModel: this.#taskModel(live),
			taskOverridden: Object.hasOwn(this.#sessionTaskOverrides(live) ?? {}, "task"),
			modelRoleStorage: lookup("modelRoleStorage")?.get(live.settings) === "project" ? "project" : "global",
		};
	}

	/** The Task subagent selector (first entry of a fallback list), as the native picker reads it; null = unset. */
	#taskModel(live: AgentSession): string | null {
		const overrides = lookup(TASK_MODEL_OVERRIDES)?.get(live.settings);
		const task = overrides && typeof overrides === "object" ? (overrides as Record<string, unknown>).task : undefined;
		const selector = Array.isArray(task) ? task[0] : task;
		return typeof selector === "string" && selector ? selector : null;
	}

	/** Read the raw session map, not the merged value: persisted task entries are not session overrides. */
	#sessionTaskOverrides(live: AgentSession): Json | undefined {
		const settings = live.settings;
		const revision = settings.revision;
		if (this.#taskOverrideCache?.settings === settings && this.#taskOverrideCache.revision === revision) {
			return this.#taskOverrideCache.value;
		}
		let value: Json | undefined;
		if (lookup(TASK_MODEL_OVERRIDES)?.provenance(settings) === "runtime") {
			// omp exposes raw overrides only as a layer snapshot. Cache by revision to avoid cloning on each list.
			const task = settings.overlayLayers().overrides.task;
			const overrides = task && typeof task === "object" ? (task as Json).agentModelOverrides : undefined;
			if (overrides && typeof overrides === "object" && !Array.isArray(overrides)) value = overrides as Json;
		}
		this.#taskOverrideCache = { settings, revision, value };
		return value;
	}

	#clearTaskModel(): Json {
		const live = this.#requireLive();
		const overrides = this.#sessionTaskOverrides(live);
		if (overrides && Object.hasOwn(overrides, "task")) {
			const setting = lookup(TASK_MODEL_OVERRIDES);
			if (!setting) throw new BridgeError("internal", `${TASK_MODEL_OVERRIDES} is not a registered setting`);
			const next = { ...overrides };
			delete next.task;
			if (Object.keys(next).length) setting.override(live.settings, next);
			else setting.clearOverride(live.settings);
		}
		return { taskModel: this.#taskModel(live) };
	}

	/**
	 * The native picker's Task mode (alt+p inside alt+p): a session-only settings override of the `task` entry, so
	 * Task subagents spawned from now on use the model. Nothing persists; `/agents` does that.
	 */
	#setTaskModel(params: Json): Json {
		const live = this.#requireLive();
		const provider = params.provider;
		const id = params.id;
		if (typeof provider !== "string" || typeof id !== "string" || !provider || !id) {
			throw new BridgeError("invalid_params", "provider and id are required");
		}
		const model = live.getAvailableModels().find(candidate => candidate.provider === provider && candidate.id === id);
		if (!model) throw new BridgeError("invalid_params", `model ${provider}/${id} is not available`);
		const setting = lookup(TASK_MODEL_OVERRIDES);
		if (!setting) throw new BridgeError("internal", `${TASK_MODEL_OVERRIDES} is not a registered setting`);
		const overrides = setting.get(live.settings);
		setting.override(live.settings, {
			...(overrides && typeof overrides === "object" ? overrides : {}),
			task: `${model.provider}/${model.id}`,
		});
		return { taskModel: this.#taskModel(live) };
	}

	/**
	 * Reassign a model role: the omp model hub's `onAssign` (packages/coding-agent/src/modes/controllers/
	 * selector-controller.ts, omp v18.11.1). `modelRoleStorage: project` writes the project layer unless
	 * `scope: "global"`; otherwise the global config. `default` switches this session (and persists through
	 * `setModel`) unless a higher settings layer would shadow the write, in which case only settings change; other
	 * roles only write settings. The write is flushed before responding.
	 */
	async #assignRole(params: Json): Promise<Json> {
		const live = this.#requireLive();
		const role = typeof params.role === "string" ? params.role : "";
		// Trim only to reject blank roles; the identifier is used as given (omp's onAssign does not trim).
		if (!role.trim()) throw new BridgeError("invalid_params", "role is required");
		const { provider, id, thinkingLevel, scope } = params;
		if (typeof provider !== "string" || typeof id !== "string" || !provider || !id) {
			throw new BridgeError("invalid_params", "provider and id are required");
		}
		if (scope !== undefined && scope !== "global" && scope !== "project") {
			throw new BridgeError("invalid_params", "scope must be global or project");
		}
		const model = live.getAvailableModels().find(candidate => candidate.provider === provider && candidate.id === id);
		if (!model) throw new BridgeError("invalid_params", `model ${provider}/${id} is not available`);
		const offered = roleThinkingOptions(model);
		if (typeof thinkingLevel !== "string" || !offered.includes(thinkingLevel)) {
			throw new BridgeError("invalid_params", `thinkingLevel for ${provider}/${id} must be one of ${offered.join(", ")}`);
		}
		// Validated against the model hub's options above.
		const level = thinkingLevel as ConfiguredThinkingLevel;
		const settings = live.settings;
		const storage: RoleScope = lookup("modelRoleStorage")?.get(settings) === "project" ? "project" : "global";
		const targetScope: RoleScope = storage === "project" ? ((scope as RoleScope | undefined) ?? "project") : "global";
		const selector = `${model.provider}/${model.id}`;
		const before = live.model ? `${live.model.provider}/${live.model.id}` : null;
		let value: string;
		// The hub serializes default-role mutations through this process-wide lock; share it.
		const release = role === "default" ? await acquireModelRoleMutation() : undefined;
		try {
			if (role === "default") {
				// `auto` on the default role configures the session (defaultThinkingLevel), not the role suffix.
				const isAuto = level === "auto";
				const concrete = isAuto ? undefined : (level as Exclude<ConfiguredThinkingLevel, "auto">);
				value = formatModelSelectorValue(selector, concrete);
				const provenance = settings.getModelRoleProvenance("default");
				const shadowedGlobal =
					storage === "project" &&
					targetScope === "global" &&
					(provenance === "project" ||
						provenance === "overlay" ||
						(provenance === "runtime" && settings.isProjectModelRoleRuntimeOverrideActive("default")));
				const shadowedProject = storage === "project" && targetScope === "project" && provenance === "overlay";
				if (shadowedGlobal || shadowedProject) {
					if (shadowedGlobal) settings.setModelRole("default", value);
					else settings.setProjectModelRole("default", value);
					if (isAuto) {
						const defaultThinking = lookup("defaultThinkingLevel");
						if (!defaultThinking) throw new BridgeError("internal", "defaultThinkingLevel is not a registered setting");
						defaultThinking.set(settings, "auto");
					}
				} else {
					try {
						await live.setModel(model, role, {
							selector,
							thinkingLevel: concrete ?? "inherit",
							persist: targetScope === "global",
						});
					} catch (error) {
						throw new BridgeError("model_unavailable", errorMessage(error));
					}
					if (targetScope === "project") settings.setProjectModelRole("default", value);
					if (isAuto) live.setThinkingLevel("auto", true);
					else if (concrete && concrete !== "inherit") live.setThinkingLevel(concrete);
				}
			} else {
				value = formatModelSelectorValue(selector, level);
				if (targetScope === "project") settings.setProjectModelRole(role, value);
				else settings.setModelRole(role, value);
			}
			await settings.flush();
		} finally {
			release?.();
		}
		const after = live.model ? `${live.model.provider}/${live.model.id}` : null;
		this.scheduleState();
		return { role, value, switched: before !== after };
	}

	/** Mirror the native model hub's onUnassign, including an exposed persisted default fallback. */
	async #clearRole(params: Json): Promise<Json> {
		const live = this.#requireLive();
		const role = params.role;
		if (typeof role !== "string" || !getKnownRoleIds(live.settings).includes(role)) {
			throw new BridgeError("invalid_params", "role must be a known model role");
		}
		const { scope } = params;
		if (scope !== undefined && scope !== "global" && scope !== "project") {
			throw new BridgeError("invalid_params", "scope must be global or project");
		}
		const settings = live.settings;
		const storage: RoleScope = lookup("modelRoleStorage")?.get(settings) === "project" ? "project" : "global";
		const targetScope: RoleScope = storage === "project" ? ((scope as RoleScope | undefined) ?? "project") : "global";
		const before = live.model ? `${live.model.provider}/${live.model.id}` : null;
		let cleared = false;
		const release = role === "default" ? await acquireModelRoleMutation() : undefined;
		try {
			const previousValue = settings.getModelRole(role);
			const previousSource = settings.getModelRoleProvenance(role);
			const targetValue = targetScope === "project" ? settings.getProjectModelRole(role) : settings.getGlobalModelRole(role);
			if (targetScope === "project") settings.clearProjectModelRole(role);
			else settings.setModelRole(role, undefined);
			const fallbackValue = settings.getModelRole(role);
			const fallbackSource = settings.getModelRoleProvenance(role);
			cleared = Boolean(targetValue) || previousValue !== fallbackValue || previousSource !== fallbackSource;
			if (role === "default" && fallbackValue && (fallbackSource === "project" || fallbackSource === "global")) {
				const scopedModels = live.scopedModels.map(entry => entry.model);
				const available = scopedModels.length ? scopedModels : live.getAvailableModels();
				const resolved = resolveModelRoleValue(fallbackValue, available, { settings });
				const model = resolved.model;
				const liveDiffers = !live.model || !model || live.model.provider !== model.provider || live.model.id !== model.id;
				if (model && (fallbackValue !== previousValue || liveDiffers)) {
					let isAuto = resolved.thinkingLevel === "auto";
					let level = isAuto ? undefined : resolved.thinkingLevel;
					if (!resolved.explicitThinkingLevel && !level) {
						const configured = lookup("defaultThinkingLevel")?.get(settings);
						if (configured === "auto") isAuto = true;
						else if (typeof configured === "string" && THINKING_SELECTORS[configured] === true) level = configured as ConfiguredThinkingLevel;
					}
					try {
						const result = await live.setModel(model, "default", {
							persist: false,
							thinkingLevel: isAuto ? "inherit" : (level ?? "inherit"),
						});
						if (result.switched) {
							if (isAuto) live.setThinkingLevel("auto", true);
							else if (level && level !== "inherit") live.setThinkingLevel(level);
						}
					} catch (error) {
						throw new BridgeError("model_unavailable", errorMessage(error));
					}
				}
			}
		} finally {
			try {
				await settings.flush();
			} finally {
				release?.();
				this.scheduleState();
			}
		}
		const after = live.model ? `${live.model.provider}/${live.model.id}` : null;
		return { role, cleared, switched: before !== after, resolved: this.#resolvedRoles(live, [role])[0], state: this.#state() };
	}

	/**
	 * `{provider,id}` = the session-only switch of the native model picker (alt+p / `/switch`): never persists, keeps
	 * the role assignments, applies the picker's thinking resolution. `{role}` = land on that configured role exactly
	 * as Ctrl+P would (role recorded, explicit role effort applied).
	 */
	async #setModel(params: Json): Promise<Json> {
		const live = this.#requireLive();
		const before = live.model ? `${live.model.provider}/${live.model.id}` : null;
		if (typeof params.role === "string" && params.role) {
			const role = params.role;
			const entry = live.getRoleModelCycle([role])?.models.find(candidate => candidate.role === role);
			if (!entry) throw new BridgeError("invalid_params", `role ${role} has no available model`);
			await live.applyRoleModel(entry);
			const after = live.model ? `${live.model.provider}/${live.model.id}` : null;
			this.scheduleState();
			return { changed: before !== after, role, state: this.#state() };
		}
		const provider = params.provider;
		const id = params.id;
		if (typeof provider !== "string" || typeof id !== "string" || !provider || !id) {
			throw new BridgeError("invalid_params", "provider and id (or role) are required");
		}
		const model = live.getAvailableModels().find(candidate => candidate.provider === provider && candidate.id === id);
		if (!model) throw new BridgeError("invalid_params", `model ${provider}/${id} is not available`);
		const contextTokens = live.getContextUsage()?.tokens ?? 0;
		if (model.contextWindow && contextTokens > model.contextWindow) {
			throw new BridgeError(
				"context_too_large",
				`the conversation (${contextTokens} tokens) exceeds ${provider}/${id}'s context window; compact first`,
			);
		}
		// Like omp's model selector: omp 18 derives the level from the model's role; omp 19 removed that resolver and,
		// given no level, carries the session's level over (clamped to the model).
		const level =
			"resolveTemporaryModelThinkingLevel" in live && typeof live.resolveTemporaryModelThinkingLevel === "function"
				? (live.resolveTemporaryModelThinkingLevel(model) as ConfiguredThinkingLevel | undefined)
				: undefined;
		try {
			await live.setModelTemporary(model, level);
		} catch (error) {
			throw new BridgeError("model_unavailable", errorMessage(error));
		}
		const after = live.model ? `${live.model.provider}/${live.model.id}` : null;
		this.scheduleState();
		return { changed: before !== after, state: this.#state() };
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
			await live.cycleRoleModels(this.#cycleOrder(live), direction);
			via = "session";
		}
		const after = live.model ? `${live.model.provider}/${live.model.id}` : null;
		this.scheduleState();
		return { via, direction, changed: before !== after, state: this.#state() };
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
		return { via, changed: before !== after, state: this.#state() };
	}

	#setThinking(params: Json): Json {
		const level = params.level;
		if (typeof level !== "string" || THINKING_SELECTORS[level] !== true) {
			throw new BridgeError("invalid_params", `level must be one of ${Object.keys(THINKING_SELECTORS).join(", ")}`);
		}
		const live = this.#requireLive();
		// Validated against the selector table above.
		live.setThinkingLevel(level as ConfiguredThinkingLevel);
		this.scheduleState();
		return { state: this.#state() };
	}

	async #runCommand(params: Json): Promise<Json> {
		const text = typeof params.text === "string" ? params.text.trim() : "";
		if (!text.startsWith("/") || text.length < 2) {
			throw new BridgeError("invalid_params", "text must be a slash command");
		}
		const name = slashCommandName(text);
		const route = this.#commandRoute(name, params.via);
		if (route === "editor") return { command: name, ...(await this.#submitThroughEditor(text)) };
		const live = this.#requireLive();
		const outcome = await this.#dispatchPrompt(live, text, "steer");
		return { command: name, via: "session", ...outcome };
	}

	/**
	 * Builtins (`/rename`, `/model`, …) and `/skill:*` exist only in the TUI input controller; extension and
	 * custom/bundled TypeScript commands are executed by `AgentSession.prompt`. Anything else (file commands,
	 * templates, unknown text) goes through the composer so it behaves exactly as if typed.
	 */
	#commandRoute(name: string, requested: unknown): CommandRoute {
		if (requested === "editor" || requested === "session") return requested;
		if (BUILTIN_NAMES.has(name) || name.startsWith("skill:")) return "editor";
		const dynamic = this.#pi?.getCommands() ?? [];
		const known = dynamic.find(command => command.name === name);
		if (known && (known.source === "extension" || known.source === "prompt")) return "session";
		return "editor";
	}

	async #prompt(params: Json): Promise<Json> {
		const text = typeof params.text === "string" ? params.text : "";
		const rawImages = params.images ?? [];
		if (!Array.isArray(rawImages)) throw new BridgeError("invalid_params", "images must be an array");
		const images = promptImages(rawImages);
		if (images.length === 0 && !text.trim()) throw new BridgeError("invalid_params", "text is required");
		const behavior = (params.streamingBehavior ?? "steer") as StreamingBehavior;
		if (behavior !== "steer" && behavior !== "followUp") {
			throw new BridgeError("invalid_params", "streamingBehavior must be steer or followUp");
		}
		const live = this.#requireLive();
		const wasStreaming = live.isStreaming;
		const outcome = await this.#dispatchPrompt(live, text, behavior, images);
		this.scheduleState();
		return { delivery: wasStreaming ? behavior : "turn", ...outcome };
	}

	/** Image-bearing Agent Hub chat; text-only chat continues through Collab's agent-cmd. */
	async #promptSubagent(params: Json): Promise<{ agentId: string; admitted: true }> {
		const { agentId, text, images } = subagentPromptParams(params);
		const main = this.#requireLive();
		const rootId = main.sessionManager.getSessionId();
		const rootFile = main.sessionManager.getSessionFile();
		if (!rootFile) throw new BridgeError("session_unavailable", "the current main session has no transcript");
		const registry = this.#pi!.pi.AgentRegistry.global();
		const requireTarget = () => {
			const ref = registry.get(agentId);
			if (!ref) throw new BridgeError("subagent_unavailable", "subagent is not registered");
			if (ref.kind !== "sub" || !ref.sessionFile || sameDir(ref.sessionFile, rootFile) || !sessionFileBelongsToRoot(ref.sessionFile, rootFile)) {
				throw new BridgeError("subagent_forbidden", "target must be a subagent in the current main session's artifact tree");
			}
			return ref;
		};
		const targetFile = requireTarget().sessionFile;
		let target: AgentSession;
		try {
			target = await AgentLifecycleManager.global().ensureLive(agentId);
		} catch (error) {
			throw new BridgeError("subagent_unavailable", errorMessage(error));
		}
		// Revival can yield while the TUI switches roots or another generation claims the id. Killed-agent reopening
		// legitimately replaces the ref, so authorize the current transcript and returned session, not ref identity.
		if (this.#disposed || this.#resolveLive() !== main || main.sessionManager.getSessionId() !== rootId || main.sessionManager.getSessionFile() !== rootFile) {
			throw new BridgeError("session_unavailable", "the current main session changed while opening the subagent");
		}
		const current = requireTarget();
		if (current.sessionFile !== targetFile || current.session !== target || target === main || target.sessionManager.getSessionFile() !== targetFile) {
			throw new BridgeError("subagent_unavailable", "the subagent changed while it was being opened");
		}
		const admission = Promise.withResolvers<void>();
		let admitted = false;
		try {
			const run = target.prompt(text, {
				images,
				// Image-bearing chat is a user prompt, not a local slash command that can consume only its text.
				expandPromptTemplates: false,
				runCommands: false,
				streamingBehavior: "steer",
				onPromptAdmitted: () => {
					admitted = true;
					admission.resolve();
				},
			});
			void run.then(
				() => {
					if (!admitted) admission.reject(new BridgeError("prompt_failed", "subagent prompt completed without admission"));
				},
				error => {
					if (admitted) this.emitEvent("prompt_error", { agentId, message: errorMessage(error) });
					else admission.reject(new BridgeError("prompt_failed", errorMessage(error)));
				},
			);
		} catch (error) {
			if (admitted) this.emitEvent("prompt_error", { agentId, message: errorMessage(error) });
			else throw new BridgeError("prompt_failed", errorMessage(error));
		}
		// Unlike the main prompt's legacy timeout outcome, success here always means actual CLI admission.
		await admission.promise;
		return { agentId, admitted: true };
	}

	/**
	 * Start `AgentSession.prompt` and acknowledge at admission (turn started, message queued, or command routed),
	 * never at turn completion. Failures after the acknowledgement surface as a `prompt_error` event.
	 */
	async #dispatchPrompt(live: AgentSession, text: string, behavior: StreamingBehavior, images: ImageContent[] = []): Promise<Json> {
		const admission = Promise.withResolvers<void>();
		let admitted = false;
		let settled = false;
		let forwarded: boolean | undefined;
		let failure: unknown;
		const run = live.prompt(text, {
			// Image prompts are user prompts: a slash command or template must not consume the text and drop the images.
			...(images.length > 0 ? { images, expandPromptTemplates: false, runCommands: false } : {}),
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

	/**
	 * Interrupt like the TUI's Esc: queued steering/follow-up messages (including steers already handed to the
	 * running turn but not yet delivered) are withdrawn first, so the abort doesn't immediately start a new turn
	 * for them. They are returned as `restored` for the caller to put back into its composer, the same way the
	 * TUI restores them into its editor.
	 */
	#abort(): Json {
		const ctx = this.#requireCtx();
		const live = this.#resolveLive();
		const wasBusy = live ? live.isStreaming : !ctx.isIdle();
		const restored = live && wasBusy ? live.clearQueue({ forInterrupt: true }) : { steering: [], followUp: [] };
		ctx.abort();
		this.scheduleState();
		return { wasBusy, restored };
	}

	/**
	 * Ends the omp process cleanly with `ctx.shutdown()`, run by `#shutdownNow` once the reply is flushed. A running
	 * turn is interrupted first and queued messages are dropped, so neither holds up the exit.
	 */
	#shutdown(): Json {
		const ctx = this.#requireCtx();
		const live = this.#resolveLive();
		const wasBusy = live ? live.isStreaming : !ctx.isIdle();
		if (wasBusy) {
			live?.clearQueue({ forInterrupt: true });
			ctx.abort();
		}
		return { wasBusy };
	}

	#shutdownNow(): void {
		const ctx = this.#ctx;
		if (!ctx) return;
		log("shutdown requested by host");
		void Promise.resolve()
			.then(() => ctx.shutdown())
			.catch(error => log("shutdown failed", { error: errorMessage(error) }));
	}

	/**
	 * `ctx.compact` in TUI mode is the interactive `/compact` path (loader, transcript rebuild, error display) and
	 * resolves whatever happened, so success is read from the journal: a new compaction entry. Without focus
	 * instructions the options form also reports the failure reason (`onError`); the string form — the only one
	 * that carries instructions as `/compact <focus>` does — reports none.
	 */
	async #compact(params: Json): Promise<Json> {
		const raw = params.instructions;
		if (raw !== undefined && raw !== null && typeof raw !== "string") {
			throw new BridgeError("invalid_params", "instructions must be a string");
		}
		const instructions = typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
		const ctx = this.#requireCtx();
		const live = this.#requireLive();
		const countEntries = (type: string) =>
			live.sessionManager.getEntries().filter(entry => entry.type === type).length;
		if (countEntries("message") < 2) throw new BridgeError("nothing_to_compact", "Nothing to compact (no messages yet)");
		const compactionsBefore = countEntries("compaction");
		const tokensBefore = live.getContextUsage()?.tokens ?? null;
		let failure: unknown;
		if (instructions) await ctx.compact(instructions);
		else {
			await ctx.compact({
				onError: error => {
					failure = error;
				},
			});
		}
		if (countEntries("compaction") <= compactionsBefore) {
			if (failure instanceof Error && failure.name === "ManualCompactionNoOpError") {
				throw new BridgeError("nothing_to_compact", failure.message);
			}
			throw new BridgeError(
				"compact_failed",
				failure === undefined ? "compaction did not complete (failed or cancelled; see the terminal)" : errorMessage(failure),
			);
		}
		this.scheduleState();
		return {
			compacted: true,
			tokensBefore,
			tokensAfter: live.getContextUsage()?.tokens ?? null,
			state: this.#state(),
		};
	}

	/** Same persistence as native `/rename <title>` (user-sourced title; terminal title follows its listener). */
	async #rename(params: Json): Promise<Json> {
		const name = typeof params.name === "string" ? params.name.trim() : "";
		if (!name) throw new BridgeError("invalid_params", "name is required");
		const live = this.#requireLive();
		const stored = await live.sessionManager.setSessionName(name, "user");
		if (!stored) throw new BridgeError("invalid_params", "Session name cannot be empty.");
		this.scheduleState();
		return { title: live.sessionManager.getSessionName() ?? name, state: this.#state() };
	}

	/**
	 * The TUI slash palette: builtins, extension commands, custom TS/MCP-prompt commands, `/skill:*`, file commands
	 * and prompt templates (templates shadowed by any other command name are dropped, as in the TUI).
	 */
	#listCommands(): Json {
		const commands: Json[] = [];
		for (const def of BUILTIN_SLASH_COMMAND_DEFS) {
			let description: string | null;
			try {
				description = def.description ?? null;
			} catch {
				description = null;
			}
			commands.push({
				name: def.name,
				aliases: def.aliases ?? [],
				description,
				allowArgs: def.allowArgs === true,
				...(def.inlineHint ? { inlineHint: def.inlineHint } : {}),
				...(def.subcommands?.length
					? { subcommands: def.subcommands.map(sub => ({ name: sub.name, description: sub.description ?? null, usage: sub.usage ?? null })) }
					: {}),
				source: "builtin",
				route: "editor",
			});
		}
		const live = this.#resolveLive();
		if (live) {
			for (const command of live.extensionRunner?.getRegisteredCommands(BUILTIN_SLASH_COMMAND_RESERVED_NAMES) ?? []) {
				commands.push({
					name: command.name,
					aliases: [],
					description: command.description ?? null,
					allowArgs: true,
					source: "extension",
					route: "session",
				});
			}
			for (const loaded of live.customCommands) {
				commands.push({
					name: loaded.command.name,
					aliases: [],
					description: loaded.command.description ?? null,
					allowArgs: true,
					source: loaded.path.startsWith("mcp:") ? "mcp_prompt" : "custom",
					location: loaded.source,
					path: loaded.resolvedPath,
					route: "session",
				});
			}
			if (live.skillsSettings?.enableSkillCommands !== false) {
				for (const skill of live.skills) {
					commands.push({
						name: `skill:${skill.name}`,
						aliases: [],
						description: skill.description || null,
						allowArgs: true,
						source: "skill",
						path: skill.filePath,
						route: "editor",
					});
				}
			}
			for (const command of live.slashCommands) {
				commands.push({
					name: command.name,
					aliases: [],
					description: command.description || null,
					allowArgs: true,
					...(command.argumentHint ? { inlineHint: command.argumentHint } : {}),
					source: "file",
					location: command.source,
					route: "editor",
				});
			}
			const reserved = new Set<string>();
			for (const command of commands) {
				reserved.add(String(command.name));
				for (const alias of command.aliases as string[]) reserved.add(alias);
			}
			for (const template of live.promptTemplates) {
				if (reserved.has(template.name)) continue;
				commands.push({
					name: template.name,
					aliases: [],
					description: template.description || null,
					allowArgs: true,
					source: "template",
					location: template.source,
					route: "editor",
				});
			}
		} else {
			for (const command of this.#pi?.getCommands() ?? []) {
				commands.push({
					name: command.name,
					aliases: [],
					description: command.description ?? null,
					allowArgs: true,
					source: command.source === "prompt" ? "custom" : command.source,
					...(command.path ? { path: command.path } : {}),
					route: this.#commandRoute(command.name, undefined),
				});
			}
		}
		const counts: Record<string, number> = {};
		for (const command of commands) counts[String(command.source)] = (counts[String(command.source)] ?? 0) + 1;
		return {
			commands,
			counts,
			omitted: [
				"argument completions (functions in the TUI process: extension/custom getArgumentCompletions, /mcp, /effort, /switch, /move, file paths)",
				"live TUI-only descriptions (getTuiAutocompleteDescription, e.g. /compact context %); static descriptions are returned",
				"autocomplete icons",
				...(live ? [] : ["file commands and prompt templates (live session unavailable)"]),
			],
		};
	}

	#snippetDirs(): { builtin: string; inheritedUser?: string; user: string; project: string } {
		const ctx = this.#requireCtx();
		const live = this.#resolveLive();
		return snippetDirs(live ? live.sessionManager.getCwd() : ctx.cwd);
	}

	async #listSnippets(): Promise<{ snippets: PromptSnippet[]; dirs: { builtin: string; inheritedUser?: string; user: string; project: string } }> {
		const dirs = this.#snippetDirs();
		const [builtin, inherited, user, project] = await Promise.all([
			loadSnippetDir(dirs.builtin, "builtin"),
			dirs.inheritedUser ? loadSnippetDir(dirs.inheritedUser, "inherited") : Promise.resolve([]),
			loadSnippetDir(dirs.user, "user"),
			loadSnippetDir(dirs.project, "project"),
		]);
		// builtin → inherited → user → project, later exact-name entries replace earlier ones.
		const merged = new Map<string, PromptSnippet>();
		for (const snippet of [...builtin, ...inherited, ...user, ...project]) merged.set(snippet.name, snippet);
		return { snippets: [...merged.values()].sort(compareSnippets), dirs };
	}

	async #saveSnippet(params: Json): Promise<Json> {
		const dirs = this.#snippetDirs();
		const scope = params.scope === "user" ? "user" : params.scope === "project" ? "project" : null;
		if (!scope) throw new BridgeError("invalid_params", 'scope must be "user" or "project"');
		if (typeof params.name !== "string") throw new BridgeError("invalid_params", "name must be a string");
		const name = params.name.trim();
		if (!name || name.length > SNIPPET_MAX_NAME || /[\r\n]/.test(name)) {
			throw new BridgeError("invalid_params", `name must be 1–${SNIPPET_MAX_NAME} single-line characters`);
		}
		const rawDescription = params.description === undefined || params.description === null ? "" : params.description;
		if (typeof rawDescription !== "string") throw new BridgeError("invalid_params", "description must be a string");
		const description = rawDescription.trim();
		if (description.length > SNIPPET_MAX_DESCRIPTION || /[\r\n]/.test(description)) {
			throw new BridgeError("invalid_params", `description must be at most ${SNIPPET_MAX_DESCRIPTION} single-line characters`);
		}
		const placement = params.placement === "prepend" ? "prepend" : params.placement === "append" ? "append" : null;
		if (!placement) throw new BridgeError("invalid_params", 'placement must be "prepend" or "append"');
		let order = SNIPPET_DEFAULT_ORDER;
		if (params.order !== undefined && params.order !== null && params.order !== "") {
			if (typeof params.order !== "number" || !Number.isFinite(params.order)) {
				throw new BridgeError("invalid_params", "order must be a finite number");
			}
			order = Math.trunc(params.order);
		}
		if (typeof params.body !== "string") throw new BridgeError("invalid_params", "body must be a string");
		const body = params.body.trim();
		if (!body || body.length > SNIPPET_MAX_BODY) {
			throw new BridgeError("invalid_params", `body must be 1–${SNIPPET_MAX_BODY} characters`);
		}
		let existingPath: string | null = null;
		if (params.path !== undefined && params.path !== null && params.path !== "") {
			if (typeof params.path !== "string") throw new BridgeError("invalid_params", "path must be a string");
			if (!writableSnippetScopeOf(params.path, dirs)) {
				throw new BridgeError("snippet_forbidden", "Only user and project snippets can be edited in place");
			}
			existingPath = path.resolve(params.path);
			try {
				await fs.promises.access(existingPath);
			} catch (error) {
				if (piUtils.isEnoent(error)) throw new BridgeError("not_found", "Snippet file not found");
				throw error;
			}
		}
		const targetDir = scope === "project" ? dirs.project : dirs.user;
		const existingInTarget = await loadSnippetDir(targetDir, scope);
		const duplicate = existingInTarget.find(
			s => s.name === name && (!existingPath || !sameFilePath(s.path, existingPath)),
		);
		if (duplicate) {
			throw new BridgeError("snippet_exists", `A ${scope} snippet named "${name}" already exists`);
		}
		const targetPath =
			existingPath && sameDir(path.dirname(existingPath), targetDir)
				? existingPath
				: await allocateSnippetPath(targetDir, name);
		const content = serializeSnippetMarkdown({ name, description, placement, order, body });
		await writeFileAtomic(targetPath, content);
		if (existingPath && !sameFilePath(existingPath, targetPath)) {
			await fs.promises.unlink(existingPath).catch(error => {
				if (!piUtils.isEnoent(error)) log("snippet move cleanup failed", { path: existingPath, error: errorMessage(error) });
			});
		}
		const saved = parseSnippet(targetPath, content, scope);
		if (!saved) throw new BridgeError("internal", "Saved snippet failed to parse");
		const listed = await this.#listSnippets();
		return { snippet: saved, ...listed };
	}

	async #deleteSnippet(params: Json): Promise<Json> {
		const dirs = this.#snippetDirs();
		if (typeof params.path !== "string" || !params.path.trim()) {
			throw new BridgeError("invalid_params", "path must be a non-empty string");
		}
		if (!writableSnippetScopeOf(params.path, dirs)) {
			throw new BridgeError("snippet_forbidden", "Only user and project snippets can be deleted");
		}
		const resolved = path.resolve(params.path);
		try {
			await fs.promises.unlink(resolved);
		} catch (error) {
			if (piUtils.isEnoent(error)) throw new BridgeError("not_found", "Snippet file not found");
			throw error;
		}
		const listed = await this.#listSnippets();
		return { deleted: resolved, ...listed };
	}

	async #costSnapshot(): Promise<CostPayload> {
		const live = this.#requireLive();
		const ctx = this.#requireCtx();
		const registry = this.#pi?.pi.AgentRegistry.global();
		return this.#cost.snapshot(live, ctx.agent.id, () => registry?.list() ?? []);
	}

	/** Cost and usage feeds, the plan review check and the `/clear` check share one 1 Hz tick, running only while a host is connected. */
	#startPolling(): void {
		this.#stopPolling();
		this.#lastCost = undefined;
		this.#lastUsage = undefined;
		const tick = (): void => {
			void this.#pollCost();
			this.#pollPlanReview();
			this.#pollUsage();
			this.#pollResetBoundary();
			this.#pollModes();
		};
		this.#pollTimer = setInterval(tick, FEED_POLL_MS);
		this.#pollTimer.unref?.();
	}

	#stopPolling(): void {
		clearInterval(this.#pollTimer);
		this.#pollTimer = undefined;
	}

	/**
	 * Latest `/clear` on the active branch, cached per session leaf (the walk is O(entries)). Every append and branch
	 * move changes the leaf; a context reset appends its `reset_boundary` entry.
	 */
	#resetBoundary(sessionManager: ExtensionContext["sessionManager"]): ResetBoundary | null {
		const key = `${sessionManager.getSessionId()}\n${sessionManager.getLeafId() ?? ""}`;
		const cached = this.#resetCache;
		if (cached?.manager === sessionManager && cached.key === key) return cached.value;
		const value = latestResetBoundary(sessionManager);
		this.#resetCache = { manager: sessionManager, key, value };
		return value;
	}

	/** omp emits no event for a context reset (`/clear` from the desktop or the terminal): push state once it lands. */
	#pollResetBoundary(): void {
		if (!this.ready || !this.#ctx) return;
		try {
			const sessionManager = this.#resolveLive()?.sessionManager ?? this.#ctx.sessionManager;
			if (resetBoundaryKey(this.#resetBoundary(sessionManager)) !== this.#publishedReset) this.scheduleState();
		} catch (error) {
			log("reset boundary poll failed", { error: errorMessage(error) });
		}
	}

	#pollModes(): void {
		if (!this.ready || !this.#ctx) return;
		try {
			const live = this.#resolveLive();
			if (JSON.stringify(this.#modesState(live)) !== this.#publishedModes) this.scheduleState();
		} catch (error) {
			log("modes poll failed", { error: errorMessage(error) });
		}
	}

	/** Push `usage` only when the active account's quota windows (or their report time) change. */
	#pollUsage(): void {
		if (!this.ready) return;
		try {
			const live = this.#resolveLive();
			if (!live) return;
			const payload = this.#usage.snapshot(live);
			const key = JSON.stringify(payload);
			if (key === this.#lastUsage) return;
			this.#lastUsage = key;
			this.emitEvent("usage", { ...payload });
		} catch (error) {
			log("usage poll failed", { error: errorMessage(error) });
		}
	}

	/** Push `cost` only when a value changes; at most once per poll (1 Hz, only while a host is connected). */
	async #pollCost(): Promise<void> {
		if (this.#costReading || !this.ready) return;
		this.#costReading = true;
		try {
			if (!this.#resolveLive()) return;
			const payload = await this.#costSnapshot();
			const key = JSON.stringify(payload);
			if (this.ready && key !== this.#lastCost) {
				this.#lastCost = key;
				this.emitEvent("cost", { ...payload });
			}
		} catch (error) {
			log("cost poll failed", { error: errorMessage(error) });
		} finally {
			this.#costReading = false;
		}
	}

	/**
	 * Runtime-only (never persisted) override of the session's browser target. omp resolves the target on every
	 * `open` (relay → browser.cdpUrl → headless), so already-open tabs stay where they are until reopened; switching
	 * away from the default also drops OMP's headless tabs so the same tab name can be reopened on the new target.
	 */
	async #setBrowserTarget(params: Json): Promise<Json> {
		const mode = params.mode;
		if (mode !== "embedded" && mode !== "relay" && mode !== "default") {
			throw new BridgeError("invalid_params", "mode must be embedded, relay or default");
		}
		const live = this.#requireLive();
		const cdpSetting = lookup("browser.cdpUrl");
		const relaySetting = lookup("browser.relay");
		if (!cdpSetting || !relaySetting) throw new BridgeError("settings_unavailable", "browser settings are not registered");
		const previous = this.#browserState(live);
		if (mode === "embedded") {
			const cdpUrl = normalizeLocalCdpUrl(params.cdpUrl);
			cdpSetting.override(live, cdpUrl);
			relaySetting.override(live, false);
		} else if (mode === "relay") {
			cdpSetting.clearOverride(live);
			relaySetting.override(live, true);
		} else {
			cdpSetting.clearOverride(live);
			relaySetting.clearOverride(live);
		}
		this.#browserMode = mode;
		const next = this.#browserState(live);
		let headlessTabsDropped = false;
		if (mode !== "default" && (previous.mode !== mode || previous.cdpUrl !== next.cdpUrl)) {
			try {
				await dropHeadlessTabs();
				headlessTabsDropped = true;
			} catch (error) {
				log("browser tab reset failed", { error: errorMessage(error) });
			}
		}
		this.scheduleState();
		return { ...next, headlessTabsDropped, state: this.#state() };
	}

	/** An embedded target points at a GUI pane; when the host connection is gone, so is that pane. */
	#releaseEmbeddedBrowser(): void {
		if (this.#browserMode !== "embedded") return;
		this.#browserMode = "default";
		const live = this.#resolveLive();
		if (!live) return;
		try {
			lookup("browser.cdpUrl")?.clearOverride(live);
			lookup("browser.relay")?.clearOverride(live);
		} catch (error) {
			log("browser override release failed", { error: errorMessage(error) });
		}
	}
}

function normalizeLocalCdpUrl(value: unknown): string {
	if (typeof value !== "string") throw new BridgeError("invalid_params", "cdpUrl is required for embedded mode");
	let url: URL;
	try {
		url = new URL(value.trim());
	} catch {
		throw new BridgeError("invalid_params", "cdpUrl is not a URL");
	}
	const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
	if (url.protocol !== "http:" || !loopback || !url.port || url.username || url.password) {
		throw new BridgeError("invalid_params", "cdpUrl must be http://127.0.0.1:<port> (loopback CDP endpoint)");
	}
	return `${url.protocol}//${url.host}`;
}

// ── desktop_models tool (model visibility proposals, host WebSocket client=skill) ──────────────────────────────

/** Name of the product skill shipped next to the bridge (`bridge/skills/<name>/SKILL.md`). */
const MODELS_SKILL_NAME = "omp-desktop-models";
/** Whole-request budget of one `desktop_models` call: connect, one host request, answer. */
const MODELS_REQUEST_TIMEOUT_MS = 20_000;
const MODELS_SUMMARY_CHARS = 500;
const MODELS_REQUEST_ID = 1;

/** Host WebSocket endpoint from `host.json` (`port`, `token`); a short reason when unusable (never its contents). */
function readHostSocket(file: string): { port: number; token: string } | string {
	const parsed = readHostJson(file);
	if (typeof parsed === "string") return parsed;
	const { port, token } = parsed;
	if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535) return "host.json has no valid port";
	if (typeof token !== "string" || !BASE64URL_PATTERN.test(token)) return "host.json has no valid token";
	return { port, token };
}

/**
 * One request on a fresh `client=skill` WebSocket to the host this session's bridge uses. The host restricts that
 * client to `models.catalog`, `models.visibility.get` and `models.visibility.propose` and sends it no events. The
 * token stays in the URL and is never logged or returned; failures carry the host's error code and message only.
 */
function requestHost(method: string, params: Json, signal: AbortSignal | undefined): Promise<unknown> {
	const hostFile = resolveHostFile();
	if (!hostFile) {
		return Promise.reject(new BridgeError("no_host", `neither ${HOST_FILE_ENV} nor LOCALAPPDATA is set, so OMP Desktop cannot be located`));
	}
	const endpoint = readHostSocket(hostFile);
	if (typeof endpoint === "string") return Promise.reject(new BridgeError("no_host", `OMP Desktop host unavailable: ${endpoint}`));
	if (signal?.aborted) return Promise.reject(new BridgeError("cancelled", "desktop_models request cancelled"));
	const { promise, resolve, reject } = Promise.withResolvers<unknown>();
	let socket: WebSocket;
	try {
		socket = new WebSocket(`ws://127.0.0.1:${endpoint.port}/v1?token=${encodeURIComponent(endpoint.token)}&client=skill`);
	} catch {
		return Promise.reject(new BridgeError("no_host", "could not open a connection to the OMP Desktop host"));
	}
	let settled = false;
	const finish = (error: BridgeError | undefined, result?: unknown) => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
		try {
			socket.close();
		} catch {
			// Already closed.
		}
		if (error) reject(error);
		else resolve(result);
	};
	const onAbort = () => finish(new BridgeError("cancelled", "desktop_models request cancelled"));
	const timer = setTimeout(
		() => finish(new BridgeError("timeout", `OMP Desktop host did not answer ${method} within ${MODELS_REQUEST_TIMEOUT_MS / 1000}s`)),
		MODELS_REQUEST_TIMEOUT_MS,
	);
	timer.unref?.();
	signal?.addEventListener("abort", onAbort, { once: true });
	socket.addEventListener("open", () => {
		socket.send(JSON.stringify({ t: "req", id: MODELS_REQUEST_ID, m: method, p: params }));
	});
	socket.addEventListener("message", event => {
		if (typeof event.data !== "string") return;
		let frame: Json | undefined;
		try {
			frame = asRecord(JSON.parse(event.data));
		} catch {
			return;
		}
		if (frame?.t !== "res" || frame.id !== MODELS_REQUEST_ID) return;
		if (frame.ok === true) {
			finish(undefined, frame.r);
			return;
		}
		const failure = asRecord(frame.e);
		finish(
			new BridgeError(
				typeof failure?.code === "string" ? failure.code : "host_error",
				typeof failure?.message === "string" ? failure.message : `${method} failed`,
			),
		);
	});
	socket.addEventListener("error", () => finish(new BridgeError("no_host", "could not reach the OMP Desktop host")));
	socket.addEventListener("close", () => finish(new BridgeError("no_host", "the OMP Desktop host closed the connection without answering")));
	return promise;
}

/** Exact `{provider, id}` pairs of a host response; anything malformed is dropped. */
function modelKeys(value: unknown): Array<{ provider: string; id: string; reason?: string }> {
	if (!Array.isArray(value)) return [];
	const keys: Array<{ provider: string; id: string; reason?: string }> = [];
	for (const item of value) {
		const row = asRecord(item);
		if (typeof row?.provider !== "string" || typeof row.id !== "string") continue;
		keys.push(typeof row.reason === "string" ? { provider: row.provider, id: row.id, reason: row.reason } : { provider: row.provider, id: row.id });
	}
	return keys;
}

/**
 * The model-facing view of a CatalogResult/VisibilityPreview: every catalog row with its exact identity, display
 * metadata and visibility under `policy`, plus the session's current model, Task model and resolved roles. Thinking
 * levels, descriptions and other picker-only fields are left out.
 */
function catalogView(result: Json): Json {
	const catalog = asRecord(result.catalog) ?? {};
	// NUL cannot occur in a provider name, so the joined lookup key is unambiguous; identities are never split.
	const hidden = new Set(modelKeys(result.hidden).map(key => `${key.provider}\0${key.id}`));
	const uncertain = new Map(modelKeys(result.uncertain).map(key => [`${key.provider}\0${key.id}`, key.reason ?? "unclassified"]));
	const models: Json[] = [];
	for (const item of Array.isArray(catalog.models) ? catalog.models : []) {
		const row = asRecord(item);
		if (typeof row?.provider !== "string" || typeof row.id !== "string") continue;
		const key = `${row.provider}\0${row.id}`;
		const reason = uncertain.get(key);
		models.push({
			provider: row.provider,
			id: row.id,
			name: typeof row.name === "string" ? row.name : row.id,
			vendor: typeof row.vendor === "string" ? row.vendor : null,
			hidden: hidden.has(key),
			...(reason !== undefined ? { uncertain: reason } : {}),
		});
	}
	const roles: Json[] = [];
	for (const item of Array.isArray(catalog.resolvedRoles) ? catalog.resolvedRoles : []) {
		const row = asRecord(item);
		if (typeof row?.role !== "string") continue;
		const model = asRecord(row.model);
		roles.push({
			role: row.role,
			model: typeof model?.provider === "string" && typeof model.id === "string" ? { provider: model.provider, id: model.id } : null,
		});
	}
	const source = asRecord(result.source);
	return {
		source: source ? { profile: source.profile ?? null, cwd: source.cwd ?? null, label: source.label ?? null } : null,
		counts: { models: models.length, hidden: hidden.size, uncertain: uncertain.size },
		models,
		current: catalog.current ?? null,
		taskModel: catalog.taskModel ?? null,
		roles,
	};
}

/** A pending proposal without its catalog copy. */
function proposalView(value: unknown): Json | undefined {
	const proposal = asRecord(value);
	if (!proposal || typeof proposal.id !== "string") return undefined;
	return {
		proposalId: proposal.id,
		createdAt: proposal.createdAt ?? null,
		summary: proposal.summary ?? "",
		origin: proposal.origin ?? null,
		basePolicy: proposal.basePolicy ?? null,
		policy: proposal.policy ?? null,
		hiddenCount: modelKeys(proposal.hidden).length,
		uncertainCount: modelKeys(proposal.uncertain).length,
	};
}

/**
 * Registers `desktop_models` on a main interactive session's binding: `catalog` and `policy` read the host's
 * visibility state for this session, `propose` creates a pending proposal the user approves or cancels in OMP Desktop.
 * Nothing here approves, persists or changes omp settings, roles or the session's model.
 */
function registerModelsTool(pi: ExtensionAPI): void {
	const z = pi.zod;
	pi.registerTool({
		name: "desktop_models",
		label: "Desktop Models",
		description: [
			"Read OMP Desktop's model catalog and model-visibility policy for this session, or propose a new policy for the user to approve in OMP Desktop.",
			`Read skill://${MODELS_SKILL_NAME} before proposing.`,
			"action=catalog: every catalog model with exact provider/id, name, vendor, hidden/uncertain status, the approved policy, current/task/role models.",
			"action=policy: the approved policy and pending proposals.",
			"action=propose: submit the COMPLETE merged policy (existing rules and overrides preserved). Returns at once with a pending proposal; nothing is applied until the user clicks Approve in OMP Desktop.",
		].join(" "),
		parameters: z.object({
			action: z.enum(["catalog", "policy", "propose"]).describe("catalog | policy | propose"),
			policy: z
				.object({
					v: z.literal(1),
					rules: z
						.array(
							z.object({
								family: z.enum(["gpt", "claude"]),
								minimumGeneration: z.number().int().positive().describe("Lowest major generation kept visible"),
							}),
						)
						.describe("At most one rule per family"),
					overrides: z
						.array(
							z.object({
								provider: z.string().min(1).describe("Exact provider from the catalog"),
								id: z.string().min(1).describe("Exact model id from the catalog (may contain slashes)"),
								visibility: z.enum(["hide", "keep"]),
							}),
						)
						.describe("At most one override per exact provider+id"),
				})
				.optional()
				.describe("propose only: the complete policy to propose"),
			summary: z.string().optional().describe("propose only: one sentence describing the change for the approval preview"),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (!isMainTui(ctx)) throw new Error("desktop_models is only available to the main agent of an interactive OMP Desktop session");
			const self = { pid: process.pid, sessionId: ctx.sessionManager.getSessionId() };
			let view: Json;
			try {
				switch (params.action) {
					case "catalog": {
						const result = asRecord(await requestHost("models.catalog", self, signal)) ?? {};
						view = { policy: result.policy ?? null, ...catalogView(result) };
						break;
					}
					case "policy": {
						const result = asRecord(await requestHost("models.visibility.get", {}, signal)) ?? {};
						const proposals = Array.isArray(result.proposals) ? result.proposals : [];
						view = { policy: result.policy ?? null, pendingProposals: proposals.map(proposalView).filter(Boolean) };
						break;
					}
					case "propose": {
						if (!params.policy) throw new BridgeError("invalid_params", "propose needs the complete policy");
						const summary = params.summary?.trim().slice(0, MODELS_SUMMARY_CHARS);
						const result = asRecord(
							await requestHost("models.visibility.propose", { ...self, policy: params.policy, ...(summary ? { summary } : {}) }, signal),
						) ?? {};
						const proposal = proposalView(result);
						if (!proposal) throw new BridgeError("host_error", "OMP Desktop returned no proposal");
						const scope = catalogView(result);
						const models = scope.models as Json[];
						view = {
							status: "pending_approval",
							...proposal,
							source: scope.source,
							hidden: models.filter(model => model.hidden),
							uncertain: models.filter(model => model.uncertain !== undefined),
							next: "NOT applied. Review this proposal in OMP Desktop and click Approve (or Cancel). Do not report the change as done.",
						};
						break;
					}
					default:
						throw new BridgeError("invalid_params", "action must be catalog, policy or propose");
				}
			} catch (error) {
				// The model sees `<code>: <message>`, the codes the omp-desktop-models skill documents.
				throw error instanceof BridgeError ? new Error(`${error.code}: ${error.message}`) : error;
			}
			return { content: [{ type: "text", text: JSON.stringify(view) }], details: { action: params.action } };
		},
	});
}

let bridge: DesktopBridge | undefined;

function isMainTui(ctx: ExtensionContext): boolean {
	return ctx.agent.kind === "main" && ctx.mode === "tui" && ctx.hasUI;
}

// ── reply formatting ────────────────────────────────────────────────────────

/** System-prompt block appended while Settings → "Format replies for the desktop" (`replyFormatting`) is on. */
const REPLY_FORMATTING_GUIDANCE = [
	"# Reply formatting (OMP Desktop)",
	"The user reads your replies as rendered Markdown in the OMP Desktop chat. Format them for that:",
	"- Keep paragraphs short (two to four sentences); never send one giant paragraph.",
	"- Give answers with several parts short `##` headings.",
	"- Start key lines with a bold label such as `**Cause:**`, `**Fix:**` or `**Next:**`.",
	"- Bold status words and quantities when they matter (**failed**, **fixed**, **3 files**, **15 minutes**); never bold whole sentences.",
	"- Compare options or list attributes side by side in a Markdown table.",
	"- Put steps and sets of items in numbered or bulleted lists.",
].join("\n");

/**
 * Whether the host's `settings.json` (next to `host.json`) has `replyFormatting: true`. Read on every prompt, so a change
 * applies to the next prompt; a missing, unreadable or malformed file means off. Only that key is used.
 */
function replyFormattingEnabled(hostFile: string): boolean {
	try {
		return asRecord(JSON.parse(fs.readFileSync(path.join(path.dirname(hostFile), "settings.json"), "utf8")))?.replyFormatting === true;
	} catch {
		return false;
	}
}

/** Title of an ask: the first question of `questions[]` (omp < 18.18.3) or the first caption of the HTML form (`html`). */
function askTitle(input: unknown): string {
	const html = asRecord(input)?.html;
	if (typeof html === "string") return formTitle(html);
	const questions = asRecord(input)?.questions;
	if (!Array.isArray(questions) || questions.length === 0) return "Question";
	const first = asRecord(questions[0]);
	const header = typeof first?.header === "string" ? first.header.trim() : "";
	const question = typeof first?.question === "string" ? first.question.trim() : "";
	const title = preview(question || header || "Question");
	return questions.length > 1 ? `${title} (+${questions.length - 1} more)` : title;
}

/** First fieldset legend, else the first paragraph/label/heading text before a control; `(+n more)` named fields. */
function formTitle(html: string): string {
	const caption =
		/<legend\b[^>]*>([\s\S]*?)<\/legend>/i.exec(html) ??
		/<(?:p|label|h[1-6])\b[^>]*>([\s\S]*?)(?:<(?:input|select|textarea|\/p|\/label|\/h[1-6])\b|$)/i.exec(html);
	const text = (caption?.[1] ?? "")
		.replace(/<[^>]*>?/g, " ")
		.replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, entity: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " })[entity]!)
		.replace(/\s+/g, " ")
		.trim();
	const names = new Set<string>();
	for (const match of html.matchAll(/<(?:input|select|textarea)\b([^>]*)>/gi)) {
		if (/\btype\s*=\s*["']?(hidden|submit|button|reset|image)\b/i.test(match[1]!)) continue;
		const name = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(match[1]!);
		const value = name?.[1] ?? name?.[2] ?? name?.[3];
		if (value) names.add(value);
	}
	const title = preview(text || "Question");
	return names.size > 1 ? `${title} (+${names.size - 1} more)` : title;
}

function agentEndFields(messages: unknown): Json {
	if (!Array.isArray(messages)) return {};
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = asRecord(messages[index]);
		if (message?.role !== "assistant") continue;
		const stopReason = typeof message.stopReason === "string" ? message.stopReason : undefined;
		if (!stopReason) return {};
		if (stopReason !== "error") return { stopReason };
		const error = typeof message.errorMessage === "string" && message.errorMessage ? message.errorMessage : "error";
		return { stopReason, error: preview(error) };
	}
	return {};
}

export default function ompDesktopBridge(pi: ExtensionAPI): void {
	let warnedNoHostFile = false;
	let modelsToolRegistered = false;
	pi.on("session_start", (_event, ctx) => {
		if (!isMainTui(ctx)) return;
		const hostFile = resolveHostFile();
		if (!hostFile) {
			if (!warnedNoHostFile) log(`inactive: neither ${HOST_FILE_ENV} nor LOCALAPPDATA is set, so host.json cannot be located`, undefined, "warn");
			warnedNoHostFile = true;
			return;
		}
		bridge ??= new DesktopBridge(hostFile);
		bridge.attach(pi, ctx);
		// Registered here rather than in the factory so subagent bindings (rebound to every subagent session) and
		// non-interactive sessions never see the tool; a late registration is mounted into the live tool registry.
		if (!modelsToolRegistered) {
			modelsToolRegistered = true;
			try {
				registerModelsTool(pi);
			} catch (error) {
				log("desktop_models registration failed", { error: errorMessage(error) }, "warn");
			}
		}
	});

	// `pi.events` is this binding's session bus. A task run publishes its subagents' frames on the bus of the session
	// that spawned them (omp `emitSubagentFrame`); subagent sessions rebind this extension to their own bus, so the
	// main binding sees depth-1 agents and each subagent binding its children. All of them feed the main session's
	// bridge; without one (not an interactive main session, or no host file) nothing is kept.
	pi.events.on(TASK_SUBAGENT_PROGRESS_CHANNEL, data => bridge?.subagents.recordProgress(data));
	pi.events.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, data => bridge?.subagents.recordLifecycle(data));
	// Usage-limit handoff status: every binding forwards, so a status emitted from any session of this process (its
	// own bus) reaches the main session's bridge.
	pi.events.on(USAGE_HANDOFF_CHANNEL, onHandoffStatus);

	for (const name of ["session_switch", "session_branch", "session_tree", "session_compact"] as const) {
		pi.on(name, (_event, ctx) => {
			if (!isMainTui(ctx)) return;
			if (name === "session_switch") bridge?.clearToolInput();
			bridge?.refresh(ctx, true);
		});
	}

	// Reply formatting for the Desktop chat: appended to the main agent's system prompt, never to subagents'.
	pi.on("before_agent_start", (event, ctx) => {
		if (!isMainTui(ctx) || !bridge || !Array.isArray(event.systemPrompt)) return;
		const hostFile = resolveHostFile();
		if (!hostFile || !replyFormattingEnabled(hostFile)) return;
		return { systemPrompt: [...event.systemPrompt, REPLY_FORMATTING_GUIDANCE] };
	});

	pi.on("agent_start", (_event, ctx) => {
		if (!isMainTui(ctx) || !bridge) return;
		bridge.refresh(ctx, false);
		bridge.emitEvent("agent_start");
		bridge.scheduleState();
	});

	pi.on("agent_end", (event, ctx) => {
		if (!isMainTui(ctx) || !bridge) return;
		bridge.clearToolInput(ctx.agent.id);
		bridge.emitEvent("agent_end", { willContinue: event.willContinue === true, ...agentEndFields(event.messages) });
		bridge.scheduleState();
	});

	pi.on("message_start", (event, ctx) => {
		if (!isMainTui(ctx) || !bridge) return;
		if (event.message.role !== "user") return;
		bridge.emitEvent("user_message", { text: preview(messageText(event.message)) });
		bridge.scheduleState();
	});

	// Ask/approval need the user at this terminal; subagents count only when they can actually show a dialog.
	pi.on("tool_call", (event, ctx) => {
		if (!bridge || event.toolName !== "ask" || !ctx.hasUI) return;
		const title = askTitle(event.input);
		bridge.toolInputOpened("ask", event.toolCallId, title, ctx.agent.id);
		bridge.emitEvent("ask", { title, toolCallId: event.toolCallId, agentId: ctx.agent.id });
	});

	pi.on("tool_execution_end", event => {
		if (event.toolName === "ask") bridge?.toolInputClosed("ask", event.toolCallId);
		bridge?.toolInputClosed("approval", event.toolCallId);
	});

	pi.on("tool_approval_requested", (event, ctx) => {
		if (!bridge || !ctx.hasUI) return;
		bridge.toolInputOpened("approval", event.toolCallId, event.toolName, ctx.agent.id);
		bridge.emitEvent("approval", {
			tool: event.toolName,
			toolCallId: event.toolCallId,
			agentId: ctx.agent.id,
			...(event.reason ? { reason: preview(event.reason) } : {}),
		});
	});

	pi.on("tool_approval_resolved", event => bridge?.toolInputClosed("approval", event.toolCallId));

	// The plan review is read live into BridgeState `input`; these only push the change.
	pi.on("plan_review_requested", (_event, ctx) => {
		if (isMainTui(ctx)) bridge?.scheduleState();
	});
	pi.on("plan_review_resolved", (_event, ctx) => {
		if (isMainTui(ctx)) bridge?.scheduleState();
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
			ctx.ui.notify(current.ready ? "OMP Desktop bridge: connected." : `OMP Desktop bridge: ${current.status}.`, "info");
		},
	});
}
