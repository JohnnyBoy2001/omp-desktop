/**
 * Pure slash-command routing table for OMP Desktop (zero React/Zustand/Tauri imports, unit-tested via `node --test`).
 *
 * Classifies a leading `/command [args]` into:
 * - `ui`: handled directly by an existing OMP Desktop modal, overlay, or right-panel tab;
 * - `bridgeMethod`: handled via a typed bridge RPC (`thinking.set`, `rename`, `compact`);
 * - `rawOmp`: interactive/terminal-only CLI command redirected to Raw OMP instead of trapping the hidden TUI;
 * - `invalid`: invalid argument for a Desktop-handled command;
 * - `passthrough`: forwarded to the bridge's `command.run`.
 */

export const THINKING_LEVELS = ["off", "auto", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export const SHAKE_MODES = ["elide", "images", "thinking"] as const;
export type ShakeMode = (typeof SHAKE_MODES)[number];
const THINKING_LEVEL_MAP: Readonly<Record<string, true>> = {
	off: true,
	auto: true,
	minimal: true,
	low: true,
	medium: true,
	high: true,
	xhigh: true,
	max: true,
};
const COMPACT_SUBCOMMANDS: Readonly<Record<string, true>> = {
	soft: true,
	remote: true,
	snapcompact: true,
	handoff: true,
};
const SHAKE_MODE_MAP: Readonly<Record<string, true>> = {
	elide: true,
	images: true,
	thinking: true,
};

export type DesktopUiAction =
	| "modelHub"
	| "modelSwitch"
	| "agentHub"
	| "renameDialog"
	| "newSession"
	| "endSession"
	| "previousSessions"
	| "settingsKeys"
	| "settingsUsage"
	| "panelChanges"
	| "panelTodos"
	| "panelBrowser"
	| "planReview"
	| "skillfulStatus"
	| "extendedContextStatus"
	| "addDirPicker"
	| "sessionInfo";

export type SlashRoute =
	| { kind: "ui"; action: DesktopUiAction; command: string; args: string }
	| { kind: "bridgeMethod"; method: "thinking.set"; params: { level: ThinkingLevel }; command: string }
	| { kind: "bridgeMethod"; method: "rename"; params: { name: string }; command: string }
	| { kind: "bridgeMethod"; method: "compact"; params: { instructions?: string }; command: string }
	| { kind: "bridgeMethod"; method: "session.fresh"; params: Record<string, never>; command: string }
	| { kind: "bridgeMethod"; method: "session.shake"; params: { mode: ShakeMode }; command: string }
	| { kind: "bridgeMethod"; method: "session.dirs"; params: { action: "list" } | { action: "add" | "remove"; path: string }; command: string }
	| { kind: "bridgeMethod"; method: "session.export"; params: { path?: string; themes?: boolean }; command: string }
	| { kind: "bridgeMethod"; method: "session.extract"; params: { kind: "lastReply" | "lastLink" }; command: string }
	| { kind: "invalid"; command: string; message: string }
	| { kind: "rawOmp"; command: string; canonical: string; reason: string }
	| { kind: "passthrough"; command: string; text: string; openTab?: "todos"; feedback?: string };
export interface ParsedSlashCommand {
	/** Command token without leading `/`, lower-cased. */
	name: string;
	/** Trimmed argument string after the command token (empty string if none). */
	args: string;
	/** First whitespace-delimited argument token, lower-cased (empty string if none). */
	subcommand: string;
	/** Whole trimmed command text, starting with `/`. */
	text: string;
}

/**
 * Interactive or terminal-only OMP CLI commands excluded from Desktop native UI.
 * Intercepted before `command.run` so they never open a hidden TUI overlay that blocks the composer.
 */
export const RAW_OMP_COMMANDS: Readonly<Record<string, { canonical: string; reason: string }>> = {
	// TUI dashboards
	settings: { canonical: "settings", reason: "OMP CLI's TUI settings menu runs in Raw OMP." },
	setup: { canonical: "setup", reason: "Provider setup is an interactive TUI wizard." },
	providers: { canonical: "setup", reason: "Provider setup is an interactive TUI wizard." },
	extensions: { canonical: "extensions", reason: "The Extension Control Center is a TUI dashboard." },
	status: { canonical: "extensions", reason: "The Extension Control Center is a TUI dashboard." },
	agents: { canonical: "agents", reason: "The per-agent configuration hub is a TUI dashboard." },
	debug: { canonical: "debug", reason: "OMP debug tools run in the TUI." },
	// Interactive auth / secrets / $EDITOR
	login: { canonical: "login", reason: "OAuth login prompts run in Raw OMP." },
	logout: { canonical: "logout", reason: "OAuth logout prompts run in Raw OMP." },
	secrets: { canonical: "secrets", reason: "Secret management uses hidden terminal input in Raw OMP." },
	local: { canonical: "local", reason: "Opening local:// files launches $EDITOR in Raw OMP." },
	// Multi-subcommand management CLIs
	mcp: { canonical: "mcp", reason: "MCP server management runs in Raw OMP." },
	ssh: { canonical: "ssh", reason: "SSH host management runs in Raw OMP." },
	marketplace: { canonical: "marketplace", reason: "Marketplace plugin management runs in Raw OMP." },
	plugins: { canonical: "plugins", reason: "Plugin management runs in Raw OMP." },
	plugin: { canonical: "plugins", reason: "Plugin management runs in Raw OMP." },
	skills: { canonical: "skills", reason: "Skill registry management runs in Raw OMP." },
	memory: { canonical: "memory", reason: "Memory diagnostics and mental models run in Raw OMP." },
	security: { canonical: "security", reason: "Security scan workflows run in Raw OMP." },
	// Terminal-native media
	live: { canonical: "live", reason: "Realtime voice mode runs in Raw OMP." },
	record: { canonical: "record", reason: "Terminal screen recording runs in Raw OMP." },
	pause: { canonical: "pause", reason: "/pause opens a blocking freeze overlay in Raw OMP (press a key there to resume)." },
};

/** Parses a leading `/command [args]` string, or returns null when `raw` is not a slash command. */
export function parseSlashCommand(raw: string): ParsedSlashCommand | null {
	const text = raw.trim();
	if (!text.startsWith("/") || text.length < 2) return null;
	const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text);
	if (!match) return null;
	const name = match[1].toLowerCase();
	const args = (match[2] ?? "").trim();
	const subcommand = args ? args.split(/\s+/, 1)[0].toLowerCase() : "";
	return { name, args, subcommand, text };
}

/** Classifies a slash command for OMP Desktop routing. Returns null when `raw` is not a slash command. */
export function classifySlashCommand(raw: string): SlashRoute | null {
	const parsed = parseSlashCommand(raw);
	if (!parsed) return null;
	const { name, args, subcommand, text } = parsed;

	// 1. Excluded TUI-only commands → Raw OMP redirect
	const rawEntry = RAW_OMP_COMMANDS[name];
	if (rawEntry) {
		return { kind: "rawOmp", command: name, canonical: rawEntry.canonical, reason: rawEntry.reason };
	}

	// 2. Existing Desktop UI intercepts & typed bridge methods
	switch (name) {
		case "model":
		case "models":
			if (!args) return { kind: "ui", action: "modelHub", command: name, args };
			return { kind: "passthrough", command: name, text };

		case "switch":
			if (!args) return { kind: "ui", action: "modelSwitch", command: name, args };
			return { kind: "passthrough", command: name, text };

		case "effort": {
			if (!args) return { kind: "ui", action: "modelHub", command: name, args };
			const level = args.toLowerCase();
			if (THINKING_LEVEL_MAP[level]) {
				return { kind: "bridgeMethod", method: "thinking.set", params: { level: level as ThinkingLevel }, command: name };
			}
			return {
				kind: "invalid",
				command: name,
				message: `Unknown effort level "${args}". Valid levels: ${THINKING_LEVELS.join(", ")}.`,
			};
		}

		case "rename":
			if (!args) return { kind: "ui", action: "renameDialog", command: name, args };
			return { kind: "bridgeMethod", method: "rename", params: { name: args }, command: name };

		case "compact":
			if (!args) return { kind: "bridgeMethod", method: "compact", params: {}, command: name };
			if (COMPACT_SUBCOMMANDS[subcommand]) return { kind: "passthrough", command: name, text };
			return { kind: "bridgeMethod", method: "compact", params: { instructions: args }, command: name };

		case "hub":
		case "subagents":
			return { kind: "ui", action: "agentHub", command: name, args };

		case "git":
			if (!args) return { kind: "ui", action: "panelChanges", command: name, args };
			return {
				kind: "rawOmp",
				command: name,
				canonical: "git",
				reason: "Viewing an arbitrary git revision runs in Raw OMP.",
			};

		case "todo":
			if (!args || subcommand === "expand" || subcommand === "collapse") {
				return { kind: "ui", action: "panelTodos", command: name, args };
			}
			if (subcommand === "edit") {
				return {
					kind: "rawOmp",
					command: name,
					canonical: "todo",
					reason: "/todo edit opens $EDITOR in Raw OMP.",
				};
			}
			return { kind: "passthrough", command: name, text, openTab: "todos" };

		case "usage":
			if (!args || subcommand === "show") {
				return { kind: "ui", action: "settingsUsage", command: name, args };
			}
			return { kind: "passthrough", command: name, text };

		case "new":
			return { kind: "ui", action: "newSession", command: name, args };

		case "resume":
			if (!args) return { kind: "ui", action: "previousSessions", command: name, args };
			return { kind: "passthrough", command: name, text };

		case "exit":
		case "quit":
		case "q":
			return { kind: "ui", action: "endSession", command: name, args };

		case "hotkeys":
			return { kind: "ui", action: "settingsKeys", command: name, args };

		case "browser":
			if (!args) return { kind: "ui", action: "panelBrowser", command: name, args };
			return { kind: "passthrough", command: name, text };

		// Phase 1B: session toggles & one-shot actions
		case "fresh":
			return { kind: "bridgeMethod", method: "session.fresh", params: {}, command: name };

		case "shake": {
			const mode = subcommand || "elide";
			if (SHAKE_MODE_MAP[mode]) {
				return { kind: "bridgeMethod", method: "session.shake", params: { mode: mode as ShakeMode }, command: name };
			}
			return {
				kind: "invalid",
				command: name,
				message: `Unknown shake mode "${args}". Valid modes: ${SHAKE_MODES.join(", ")}.`,
			};
		}

		case "plan-review":
			return { kind: "ui", action: "planReview", command: name, args };

		case "fast":
			return { kind: "passthrough", command: name, text, feedback: args ? `Fast tier: ${args}.` : "Toggled fast service tier." };

		case "ultrafast":
			return { kind: "passthrough", command: name, text, feedback: args ? `Ultrafast tier: ${args}.` : "Toggled Ultrafast service tier." };

		case "slow":
			return { kind: "passthrough", command: name, text, feedback: args ? `Slow mode: ${args}.` : "Toggled slow mode." };

		case "plan":
			return { kind: "passthrough", command: name, text, ...(args ? {} : { feedback: "Toggled plan mode." }) };

		case "vibe":
			return { kind: "passthrough", command: name, text, ...(args ? {} : { feedback: "Toggled vibe mode." }) };

		case "skillful":
			if (subcommand === "status") return { kind: "ui", action: "skillfulStatus", command: name, args };
			return { kind: "passthrough", command: name, text, feedback: args ? `Skill listing: ${args}.` : "Toggled skill listing in prompt." };

		case "extended-context":
			if (subcommand === "status") return { kind: "ui", action: "extendedContextStatus", command: name, args };
			return { kind: "passthrough", command: name, text, feedback: args ? `Extended context: ${args}.` : "Toggled extended context windows." };

		case "computer":
			return { kind: "passthrough", command: name, text, feedback: args ? `Computer use: ${args}.` : "Toggled computer use." };

		case "forget-approvals":
			return { kind: "passthrough", command: name, text, feedback: "Remembered file and folder approvals forgotten." };

		case "reload-plugins":
			return { kind: "passthrough", command: name, text, feedback: "Reloaded plugin skills, commands, agents, and MCP." };

		// Phase 1C: info, clipboard & utility commands
		case "dirs":
			return { kind: "bridgeMethod", method: "session.dirs", params: { action: "list" }, command: name };

		case "add-dir":
			if (!args) return { kind: "ui", action: "addDirPicker", command: name, args };
			return { kind: "bridgeMethod", method: "session.dirs", params: { action: "add", path: args }, command: name };

		case "remove-dir":
			if (!args) {
				return { kind: "invalid", command: name, message: "Usage: /remove-dir <path> (run /dirs to list workspace directories)." };
			}
			return { kind: "bridgeMethod", method: "session.dirs", params: { action: "remove", path: args }, command: name };

		case "open": {
			if (subcommand && subcommand !== "link" && subcommand !== "url") {
				return { kind: "invalid", command: name, message: "Usage: /open [link]" };
			}
			return { kind: "bridgeMethod", method: "session.extract", params: { kind: "lastLink" }, command: name };
		}

		case "copy":
			if (!args) return { kind: "bridgeMethod", method: "session.extract", params: { kind: "lastReply" }, command: name };
			return { kind: "passthrough", command: name, text, feedback: "Copied to clipboard." };

		case "export": {
			const tokens = args ? args.split(/\s+/) : [];
			let themes = false;
			const rest: string[] = [];
			for (const tok of tokens) {
				if (tok === "--themes") themes = true;
				else rest.push(tok);
			}
			const target = rest.join(" ").trim();
			if (target === "--copy" || target === "clipboard" || target === "copy") {
				return { kind: "invalid", command: name, message: "Use /dump to copy the session to clipboard." };
			}
			return {
				kind: "bridgeMethod",
				method: "session.export",
				params: { ...(target ? { path: target } : {}), ...(themes ? { themes: true } : {}) },
				command: name,
			};
		}

		case "dump":
			return {
				kind: "passthrough",
				command: name,
				text,
				feedback: subcommand === "all" || subcommand === "anon" ? `Writing /dump ${subcommand} zip…` : "Session transcript copied to clipboard.",
			};

		case "share":
			return { kind: "passthrough", command: name, text, feedback: "Sharing session — link will be copied when ready." };

		case "pin":
			return { kind: "passthrough", command: name, text, feedback: "Toggled session pin." };

		case "unpin":
			return { kind: "passthrough", command: name, text, feedback: "Session unpinned." };

		case "session":
			if (!args || subcommand === "info") return { kind: "ui", action: "sessionInfo", command: name, args };
			if (subcommand === "delete") {
				return {
					kind: "rawOmp",
					command: name,
					canonical: "session",
					reason: "/session delete removes the current session and returns to the TUI selector in Raw OMP.",
				};
			}
			if (subcommand === "pin") {
				return { kind: "passthrough", command: name, text, feedback: "Pinned OAuth account for this session." };
			}
			if (subcommand === "unpin") {
				return { kind: "passthrough", command: name, text, feedback: "Unpinned OAuth account for this session." };
			}
			return { kind: "passthrough", command: name, text };

		default:
			return { kind: "passthrough", command: name, text };
	}
}
