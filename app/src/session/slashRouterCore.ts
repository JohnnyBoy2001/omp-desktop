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
	| "sessionInfo"
	| "inspectContext"
	| "inspectTools"
	| "inspectJobs"
	| "phoneLink"
	| "loginDialog"
	| "logoutDialog"
	| "mcpDialog"
	| "moveDirPicker";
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
	| { kind: "bridgeMethod"; method: "session.cancelJob"; params: { id: string }; command: string }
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
	secrets: { canonical: "secrets", reason: "Secret management uses hidden terminal input in Raw OMP." },
	local: { canonical: "local", reason: "Opening local:// files launches $EDITOR in Raw OMP." },
	// Multi-subcommand management CLIs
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


		case "login":
			return { kind: "ui", action: "loginDialog", command: name, args };
		case "logout":
			return { kind: "ui", action: "logoutDialog", command: name, args };
		case "mcp":
			if (!args || subcommand === "list") return { kind: "ui", action: "mcpDialog", command: name, args };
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

		// Phase 2A: Inspectors & dashboards
		case "context":
			return { kind: "ui", action: "inspectContext", command: name, args };

		case "tools":
			return { kind: "ui", action: "inspectTools", command: name, args };

		case "jobs": {
			if (subcommand === "kill") {
				const target = args.slice(4).trim();
				if (!target) return { kind: "invalid", command: name, message: "Usage: /jobs kill <id|all>" };
				return { kind: "bridgeMethod", method: "session.cancelJob", params: { id: target }, command: name };
			}
			return { kind: "ui", action: "inspectJobs", command: name, args };
		}

		case "changelog":
			return { kind: "rawOmp", command: name, canonical: "changelog", reason: "OMP CLI release notes print in Raw OMP." };

		case "trace":
			return { kind: "passthrough", command: name, text, feedback: "Opening session trace in the stats dashboard…" };

		case "stats":
			return { kind: "passthrough", command: name, text, feedback: "Launching the local stats dashboard…" };

		// Phase 2B: Session & workspace lifecycle
		case "collab":
			if (!args || subcommand === "start" || subcommand === "view" || subcommand === "status") {
				return { kind: "ui", action: "phoneLink", command: name, args };
			}
			return { kind: "passthrough", command: name, text, feedback: `Ran /collab ${subcommand}.` };

		case "join":
			if (!args) return { kind: "invalid", command: name, message: "Usage: /join <collab-link>" };
			return { kind: "passthrough", command: name, text, feedback: "Joining shared collab session…" };

		case "leave":
			return { kind: "passthrough", command: name, text, feedback: "Leaving collab session…" };

		case "move":
			if (!args) return { kind: "ui", action: "moveDirPicker", command: name, args };
			return { kind: "passthrough", command: name, text, feedback: `Moving session to ${args}…` };

		case "wt":
		case "worktree":
			return { kind: "passthrough", command: name, text, feedback: "Creating worktree and moving session…" };

		case "fork":
			if (subcommand === "pane" || subcommand === "window" || subcommand === "tab") {
				return {
					kind: "rawOmp",
					command: name,
					canonical: "fork",
					reason: `/fork ${subcommand} requires a terminal multiplexer in Raw OMP.`,
				};
			}
			return { kind: "passthrough", command: name, text, feedback: "Forking session…" };

		case "delete":
			return {
				kind: "rawOmp",
				command: name,
				canonical: "delete",
				reason: "/delete prompts for confirmation in Raw OMP.",
			};

		case "restart":
			return { kind: "passthrough", command: name, text, feedback: "Restarting omp — Desktop will reattach automatically." };

		// Phase 2C: Modes & runtime config
		case "goal":
			if (subcommand === "show") {
				return { kind: "rawOmp", command: name, canonical: "goal", reason: "/goal show displays goal details in Raw OMP." };
			}
			return { kind: "passthrough", command: name, text, feedback: args ? `Goal updated (${subcommand || "set"}).` : "Toggled goal mode." };

		case "loop":
			return { kind: "passthrough", command: name, text, feedback: args ? "Loop mode configured." : "Toggled loop mode." };

		case "schedule":
			if (!args || subcommand === "list") {
				return { kind: "rawOmp", command: name, canonical: "schedule", reason: "/schedule list displays scheduled prompts in Raw OMP." };
			}
			return {
				kind: "passthrough",
				command: name,
				text,
				feedback: subcommand === "cancel" ? "Cancelled scheduled prompt." : "Scheduled prompt.",
			};

		case "sampling":
			if (!args) {
				return {
					kind: "rawOmp",
					command: name,
					canonical: "sampling",
					reason: "Viewing current sampling overrides runs in Raw OMP (pass a parameter and value to set one).",
				};
			}
			return { kind: "passthrough", command: name, text, feedback: `Sampling updated: ${args}.` };

		case "prewalk":
			return {
				kind: "passthrough",
				command: name,
				text,
				feedback: subcommand === "off" ? "Prewalk handoff cancelled." : "Prewalk handoff updated.",
			};

		case "modelpreset":
			if (!args || subcommand === "list") {
				return { kind: "rawOmp", command: name, canonical: "modelpreset", reason: "/modelpreset list displays saved presets in Raw OMP." };
			}
			return { kind: "passthrough", command: name, text, feedback: `Model preset: ${args}.` };

		case "advisor":
			if (subcommand === "configure" || subcommand === "status") {
				return {
					kind: "rawOmp",
					command: name,
					canonical: "advisor",
					reason: subcommand === "configure" ? "/advisor configure opens the interactive TUI editor in Raw OMP." : "/advisor status prints in Raw OMP.",
				};
			}
			return {
				kind: "passthrough",
				command: name,
				text,
				feedback: subcommand === "dump" ? "Copied advisor transcript to clipboard." : args ? `Advisor: ${args}.` : "Toggled advisor.",
			};

		// Phase 2D: Transcript navigation overlays (TUI-only selectors/drawers)
		case "branch":
		case "rewind":
			return { kind: "rawOmp", command: name, canonical: "branch", reason: "/branch opens an interactive message selector in Raw OMP." };

		case "tree":
			return { kind: "rawOmp", command: name, canonical: "tree", reason: "/tree opens an interactive branch tree selector in Raw OMP." };

		case "btw":
			return { kind: "rawOmp", command: name, canonical: "btw", reason: "/btw runs in a TUI side-question overlay in Raw OMP." };

		default:
			return { kind: "passthrough", command: name, text };
	}
}
