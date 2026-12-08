import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	classifySlashCommand,
	parseSlashCommand,
	RAW_OMP_COMMANDS,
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
	test("redirects all 18 excluded commands and their aliases to Raw OMP", () => {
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
