import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	classifySlashCommand,
	parseSlashCommand,
	RAW_OMP_COMMANDS,
	SHAKE_MODES,
	THINKING_LEVELS,
} from "./slashRouterCore.ts";

describe("parseSlashCommand", () => {
	test("returns null for non-commands and bare slash", () => {
		assert.equal(parseSlashCommand(""), null);
		assert.equal(parseSlashCommand("   "), null);
		assert.equal(parseSlashCommand("hello /model"), null);
		assert.equal(parseSlashCommand("/"), null);
		assert.equal(parseSlashCommand(" /  "), null);
	});

	test("normalizes case, trims whitespace, and extracts args/subcommand", () => {
		assert.deepEqual(parseSlashCommand("  /Todo   Append   Fix bug  "), {
			name: "todo",
			args: "Append   Fix bug",
			subcommand: "append",
			text: "/Todo   Append   Fix bug",
		});
	});
});

describe("classifySlashCommand — Phase 1 Desktop UI intercepts", () => {
	test("routes no-arg UI intercepts to the matching Desktop action", () => {
		const cases: Array<[string, string]> = [
			["/model", "modelHub"],
			["/models", "modelHub"],
			["/MODEL", "modelHub"],
			["/switch", "modelSwitch"],
			["/effort", "modelHub"],
			["/rename", "renameDialog"],
			["/hub", "agentHub"],
			["/subagents", "agentHub"],
			["/git", "panelChanges"],
			["/todo", "panelTodos"],
			["/todo expand", "panelTodos"],
			["/todo collapse", "panelTodos"],
			["/usage", "settingsUsage"],
			["/usage show", "settingsUsage"],
			["/new", "newSession"],
			["/resume", "previousSessions"],
			["/exit", "endSession"],
			["/quit", "endSession"],
			["/q", "endSession"],
			["/hotkeys", "settingsKeys"],
			["/browser", "panelBrowser"],
		];
		for (const [input, expectedAction] of cases) {
			const route = classifySlashCommand(input);
			assert.equal(route?.kind, "ui", `expected ui route for ${input}`);
			assert.equal(route.action, expectedAction, `wrong action for ${input}`);
		}
	});

	test("routes /effort <level> to thinking.set and rejects unknown levels", () => {
		for (const level of THINKING_LEVELS) {
			const route = classifySlashCommand(`/effort ${level.toUpperCase()}`);
			assert.deepEqual(route, {
				kind: "bridgeMethod",
				method: "thinking.set",
				params: { level },
				command: "effort",
			});
		}
		const bad = classifySlashCommand("/effort turbo");
		assert.equal(bad?.kind, "invalid");
		assert.match(bad.message, /turbo/);
	});

	test("routes /rename <title> to bridge rename method", () => {
		assert.deepEqual(classifySlashCommand("/rename Fix auth flow"), {
			kind: "bridgeMethod",
			method: "rename",
			params: { name: "Fix auth flow" },
			command: "rename",
		});
	});

	test("routes /compact to bridge compact method except TUI subcommands", () => {
		assert.deepEqual(classifySlashCommand("/compact"), {
			kind: "bridgeMethod",
			method: "compact",
			params: {},
			command: "compact",
		});
		assert.deepEqual(classifySlashCommand("/compact focus on API contract"), {
			kind: "bridgeMethod",
			method: "compact",
			params: { instructions: "focus on API contract" },
			command: "compact",
		});
		for (const sub of ["soft", "remote", "snapcompact", "handoff"]) {
			const route = classifySlashCommand(`/compact ${sub}`);
			assert.equal(route?.kind, "passthrough", `expected passthrough for /compact ${sub}`);
		}
	});

	test("passes through argument forms of model, switch, usage reset, resume, browser, and todo mutations", () => {
		for (const input of [
			"/model openai/gpt-5",
			"/switch @fast",
			"/usage reset anthropic/active",
			"/resume @codex",
			"/browser headless",
			"/browser visible",
		]) {
			const route = classifySlashCommand(input);
			assert.equal(route?.kind, "passthrough", `expected passthrough for ${input}`);
		}

		const todoMut = classifySlashCommand("/todo done Ship phase 1");
		assert.equal(todoMut?.kind, "passthrough");
		assert.equal(todoMut.openTab, "todos");
	});
});

describe("classifySlashCommand — Phase 1 Raw OMP redirects", () => {
	test("redirects all 19 excluded commands and their aliases to Raw OMP", () => {
		const expectedExcluded = [
			"settings",
			"setup",
			"providers",
			"extensions",
			"status",
			"agents",
			"debug",
			"login",
			"logout",
			"secrets",
			"local",
			"mcp",
			"ssh",
			"marketplace",
			"plugins",
			"plugin",
			"skills",
			"memory",
			"security",
			"live",
			"record",
			"pause",
		];
		assert.deepEqual(Object.keys(RAW_OMP_COMMANDS).sort(), [...expectedExcluded].sort());

		for (const name of expectedExcluded) {
			const route = classifySlashCommand(`/${name}`);
			assert.equal(route?.kind, "rawOmp", `expected rawOmp for /${name}`);
			assert.equal(route.command, name);
			assert.ok(route.reason.length > 0);

			const withArgs = classifySlashCommand(`/${name} list`);
			assert.equal(withArgs?.kind, "rawOmp", `expected rawOmp for /${name} list`);
		}
	});

	test("redirects /todo edit and /git <revision> to Raw OMP", () => {
		const todoEdit = classifySlashCommand("/todo edit");
		assert.equal(todoEdit?.kind, "rawOmp");
		assert.equal(todoEdit.canonical, "todo");

		const gitRev = classifySlashCommand("/git HEAD~1");
		assert.equal(gitRev?.kind, "rawOmp");
		assert.equal(gitRev.canonical, "git");
	});
});

describe("classifySlashCommand — Phase 1B toggles and one-shots", () => {
	test("routes /fresh and /shake to typed bridge methods and validates shake modes", () => {
		assert.deepEqual(classifySlashCommand("/fresh"), {
			kind: "bridgeMethod",
			method: "session.fresh",
			params: {},
			command: "fresh",
		});
		assert.deepEqual(classifySlashCommand("/shake"), {
			kind: "bridgeMethod",
			method: "session.shake",
			params: { mode: "elide" },
			command: "shake",
		});
		for (const mode of SHAKE_MODES) {
			assert.deepEqual(classifySlashCommand(`/shake ${mode.toUpperCase()}`), {
				kind: "bridgeMethod",
				method: "session.shake",
				params: { mode },
				command: "shake",
			});
		}
		const bad = classifySlashCommand("/shake everything");
		assert.equal(bad?.kind, "invalid");
		assert.match(bad.message, /everything/);
	});

	test("routes /plan-review, /skillful status, and /extended-context status to Desktop UI actions", () => {
		const pr = classifySlashCommand("/plan-review");
		assert.equal(pr?.kind, "ui");
		assert.equal(pr.action, "planReview");

		const sk = classifySlashCommand("/skillful status");
		assert.equal(sk?.kind, "ui");
		assert.equal(sk.action, "skillfulStatus");

		const ec = classifySlashCommand("/extended-context status");
		assert.equal(ec?.kind, "ui");
		assert.equal(ec.action, "extendedContextStatus");
	});

	test("attaches confirmation feedback to session toggles and one-shot passthroughs", () => {
		for (const input of [
			"/fast",
			"/fast on",
			"/ultrafast",
			"/slow",
			"/plan",
			"/vibe",
			"/skillful on",
			"/extended-context off",
			"/computer",
			"/forget-approvals",
			"/reload-plugins",
		]) {
			const route = classifySlashCommand(input);
			assert.equal(route?.kind, "passthrough", `expected passthrough for ${input}`);
			assert.ok(route.feedback && route.feedback.length > 0, `expected feedback for ${input}`);
		}

		// Prompt-bearing /plan and /vibe start a turn and should not show a toggle-only toast.
		const planPrompt = classifySlashCommand("/plan refactor auth");
		assert.equal(planPrompt?.kind, "passthrough");
		assert.equal(planPrompt.feedback, undefined);
		const vibePrompt = classifySlashCommand("/vibe audit logs");
		assert.equal(vibePrompt?.kind, "passthrough");
		assert.equal(vibePrompt.feedback, undefined);
	});
});

describe("classifySlashCommand — Phase 1C info, clipboard, and utility commands", () => {
	test("routes /dirs, /add-dir, and /remove-dir", () => {
		assert.deepEqual(classifySlashCommand("/dirs"), {
			kind: "bridgeMethod",
			method: "session.dirs",
			params: { action: "list" },
			command: "dirs",
		});
		const addPicker = classifySlashCommand("/add-dir");
		assert.equal(addPicker?.kind, "ui");
		assert.equal(addPicker.action, "addDirPicker");
		assert.deepEqual(classifySlashCommand("/add-dir ../shared"), {
			kind: "bridgeMethod",
			method: "session.dirs",
			params: { action: "add", path: "../shared" },
			command: "add-dir",
		});
		assert.equal(classifySlashCommand("/remove-dir")?.kind, "invalid");
		assert.deepEqual(classifySlashCommand("/remove-dir ../shared"), {
			kind: "bridgeMethod",
			method: "session.dirs",
			params: { action: "remove", path: "../shared" },
			command: "remove-dir",
		});
	});

	test("routes /open, /copy, and /export", () => {
		assert.deepEqual(classifySlashCommand("/open"), {
			kind: "bridgeMethod",
			method: "session.extract",
			params: { kind: "lastLink" },
			command: "open",
		});
		assert.equal(classifySlashCommand("/open link")?.kind, "bridgeMethod");
		assert.equal(classifySlashCommand("/open bogus")?.kind, "invalid");

		assert.deepEqual(classifySlashCommand("/copy"), {
			kind: "bridgeMethod",
			method: "session.extract",
			params: { kind: "lastReply" },
			command: "copy",
		});
		const copyLocal = classifySlashCommand("/copy local");
		assert.equal(copyLocal?.kind, "passthrough");
		assert.ok(copyLocal.feedback);

		assert.deepEqual(classifySlashCommand("/export"), {
			kind: "bridgeMethod",
			method: "session.export",
			params: {},
			command: "export",
		});
		assert.deepEqual(classifySlashCommand("/export --themes out.html"), {
			kind: "bridgeMethod",
			method: "session.export",
			params: { path: "out.html", themes: true },
			command: "export",
		});
		assert.equal(classifySlashCommand("/export clipboard")?.kind, "invalid");
	});

	test("routes /dump, /share, /pin, /unpin, and /session subcommands", () => {
		for (const input of ["/dump", "/dump all", "/dump anon", "/share", "/pin", "/unpin", "/session pin", "/session unpin"]) {
			const route = classifySlashCommand(input);
			assert.equal(route?.kind, "passthrough", `expected passthrough for ${input}`);
			assert.ok(route.feedback && route.feedback.length > 0, `expected feedback for ${input}`);
		}
		for (const input of ["/session", "/session info"]) {
			const route = classifySlashCommand(input);
			assert.equal(route?.kind, "ui");
			assert.equal(route.action, "sessionInfo");
		}
		const del = classifySlashCommand("/session delete");
		assert.equal(del?.kind, "rawOmp");
		assert.equal(del.canonical, "session");
	});
});

describe("classifySlashCommand — passthrough commands", () => {
	test("passes through agent-turn, skill, extension, and unintercepted commands", () => {
		for (const input of [
			"/clear",
			"/queue check tests",
			"/commit",
			"/tan audit logs",
			"/handoff",
			"/skill:omp-desktop-models hide old models",
			"/desktop-bridge",
		]) {
			const route = classifySlashCommand(input);
			assert.equal(route?.kind, "passthrough", `expected passthrough for ${input}`);
		}
	});
});
