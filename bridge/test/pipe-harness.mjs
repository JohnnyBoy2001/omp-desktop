#!/usr/bin/env node
// omp-desktop-bridge harness: plays the OMP Desktop host (temp host.json + named pipe + mutual HMAC handshake) against
// throwaway interactive omp TUI sessions launched through `omp-test-session` (ConPTY, temp cwd, cheap model).
//
// Usage: node bridge/test/pipe-harness.mjs [--skip-prompts] [--skip-profile] [--keep]
//                                         [--launcher <omp-test-session.exe>] [--model <selector>]
//   --skip-prompts  no model calls (prompt/ask/approval/compaction sections are skipped or run in their no-op form)
//   --skip-profile  skip the second session that verifies prompt-snippet profile inheritance (temp agent dir)
// Prints one JSON summary to stdout; exits 1 when any check fails. Never prints secrets: bridge secrets and MACs stay
// in memory, `omp collab list --json` carries no links and omp-test-session redacts screen output.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import {
	argValue,
	argv,
	bridgePath,
	COST_EXTENSION_ABSENT,
	check,
	compareCost,
	costExtensionInstalled,
	costExtensionPath,
	cpuSeconds,
	elapsed,
	finish,
	keepSession,
	model,
	modelKey,
	note,
	repoRoot,
	SNIPPET_ORDER,
	samePath,
	skip,
	sleep,
	snippetListProblems,
	TestSession,
	waitForCollab,
} from "./session-kit.mjs";

const skipPrompts = argv.includes("--skip-prompts");
const skipProfile = argv.includes("--skip-profile");
const runDir = path.join(repoRoot, ".spike-tmp", `bridge-harness-${process.pid}-${Date.now().toString(36)}`);
const hmac = (key, message) => crypto.createHmac("sha256", key).update(message, "utf8").digest("hex");

// ── fake host: host.json publisher + pipe server + host side of the handshake ─────────────────────

/** Atomic write like the real host (temp file + rename), so the bridge's directory watcher sees one rename. */
function publishHostFile(file, host) {
	const body = {
		v: 1,
		pid: process.pid,
		port: 0,
		token: crypto.randomBytes(32).toString("base64url"),
		bridgePipe: host.pipe,
		bridgeSecret: host.secret,
		startedAt: Date.now(),
	};
	const temp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(temp, JSON.stringify(body));
	fs.renameSync(temp, file);
	return elapsed();
}

class FakeHost {
	#server;
	#socket;
	#nextId = 1;
	#pending = new Map();
	#waiters = [];
	#key;
	#challengeNonce;
	#bridgeNonce;
	pipe = `omp-desktop-bridge-test-${crypto.randomBytes(8).toString("hex")}`;
	secret = crypto.randomBytes(32).toString("base64url");
	connections = [];
	messages = [];

	/**
	 * @param {string} label
	 * @param {{ challenge?: boolean, welcome?: "valid" | "bad" | "none" }} behavior
	 */
	constructor(label, behavior = {}) {
		this.label = label;
		this.challenge = behavior.challenge ?? true;
		this.welcome = behavior.welcome ?? "valid";
		this.#key = Buffer.from(this.secret, "base64url");
	}

	listen() {
		const { promise, resolve, reject } = Promise.withResolvers();
		this.#server = net.createServer(socket => this.#accept(socket));
		this.#server.once("error", reject);
		this.#server.listen(`\\\\.\\pipe\\${this.pipe}`, resolve);
		return promise;
	}

	#accept(socket) {
		if (this.#socket) {
			note(`${this.label}: extra bridge connection rejected`);
			socket.destroy();
			return;
		}
		const connection = { index: this.connections.length, openedAt: elapsed(), closedAt: undefined };
		this.connections.push(connection);
		this.#socket = socket;
		let buffer = "";
		socket.setEncoding("utf8");
		socket.on("data", chunk => {
			buffer += chunk;
			let newline = buffer.indexOf("\n");
			while (newline !== -1) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				if (line) this.#onMessage(connection, JSON.parse(line));
				newline = buffer.indexOf("\n");
			}
		});
		socket.on("error", () => {});
		socket.on("close", () => {
			connection.closedAt = elapsed();
			if (this.#socket === socket) this.#socket = undefined;
			this.#record(connection, { type: "_closed" });
		});
		if (this.challenge) {
			this.#challengeNonce = crypto.randomBytes(32).toString("base64url");
			socket.write(`${JSON.stringify({ type: "challenge", v: 1, nonce: this.#challengeNonce })}\n`);
		}
	}

	#onMessage(connection, message) {
		if (message.type === "hello") {
			const auth = message.auth ?? {};
			message.authValid = typeof auth.mac === "string" && auth.mac === hmac(this.#key, `bridge|${this.#challengeNonce}`);
			message.authWithWrongKey = auth.mac === hmac(crypto.randomBytes(32), `bridge|${this.#challengeNonce}`);
			this.#bridgeNonce = auth.nonce;
			message.auth = { nonceBytes: typeof auth.nonce === "string" ? Buffer.from(auth.nonce, "base64url").length : 0 };
			if (this.welcome === "valid") this.sendWelcome(true);
		}
		this.#record(connection, message);
	}

	#record(connection, message) {
		message.receivedAt = elapsed();
		message.connection = connection.index;
		this.messages.push(message);
		if (message.type === "response") {
			const pending = this.#pending.get(message.id);
			if (pending) {
				this.#pending.delete(message.id);
				pending(message);
			}
		}
		for (const waiter of [...this.#waiters]) {
			if (waiter.predicate(message)) {
				this.#waiters.splice(this.#waiters.indexOf(waiter), 1);
				waiter.resolve(message);
			}
		}
	}

	sendWelcome(valid) {
		const key = valid ? this.#key : crypto.randomBytes(32);
		this.#socket?.write(`${JSON.stringify({ type: "welcome", mac: hmac(key, `host|${this.#bridgeNonce}`) })}\n`);
	}

	async request(method, params = {}, timeoutMs = 20_000) {
		if (!this.#socket) throw new Error(`${this.label}: bridge not connected`);
		const id = this.#nextId++;
		const { promise, resolve, reject } = Promise.withResolvers();
		const timer = setTimeout(() => {
			this.#pending.delete(id);
			reject(new Error(`${method} timed out`));
		}, timeoutMs);
		this.#pending.set(id, message => {
			clearTimeout(timer);
			resolve(message);
		});
		this.#socket.write(`${JSON.stringify({ id, method, params })}\n`);
		const response = await promise;
		note(`${this.label} ${method} → ${response.ok ? "ok" : `error ${response.error?.code}`}`);
		return response;
	}

	/** First message after index `since` matching predicate (already received or future). */
	waitFor(predicate, timeoutMs, since = 0) {
		const existing = this.messages.slice(since).find(predicate);
		if (existing) return Promise.resolve(existing);
		const { promise, resolve } = Promise.withResolvers();
		const waiter = { predicate, resolve };
		this.#waiters.push(waiter);
		setTimeout(() => {
			const index = this.#waiters.indexOf(waiter);
			if (index !== -1) {
				this.#waiters.splice(index, 1);
				resolve(undefined);
			}
		}, timeoutMs);
		return promise;
	}

	get connected() {
		return Boolean(this.#socket);
	}

	dropClient() {
		this.#socket?.destroy();
		this.#socket = undefined;
	}

	close() {
		this.dropClient();
		this.#server?.close();
	}
}

/** Start a host, publish host.json, and wait for the first connection's hello. */
async function startHost(hostFile, label, behavior) {
	const host = new FakeHost(label, behavior);
	await host.listen();
	const publishedAt = publishHostFile(hostFile, host);
	return { host, publishedAt };
}

// ── scenario parts ────────────────────────────────────────────────────────────────────────────────

const WATCHER_CONNECT_LIMIT_MS = 3_000;

async function queryBridgeStatus(session, expected, timeoutMs = 5_000) {
	session.send("type /desktop-bridge");
	await sleep(600);
	session.send("key enter");
	const deadline = Date.now() + timeoutMs;
	let lastNotice;
	while (Date.now() < deadline) {
		await sleep(200);
		// Match the status notice ("OMP Desktop bridge: ...") rather than the slash-command autocomplete description,
		// and take the newest line because omp 19.1+ keeps earlier extension notices on screen.
		const notice = (await session.render()).findLast(line => /OMP Desktop bridge:/.test(line))?.trim();
		if (notice) {
			lastNotice = notice;
			if (expected.test(notice)) return notice;
		}
	}
	return lastNotice;
}

async function hostAbsent(session) {
	await sleep(5_000);
	const stats = await session.stats();
	const screen = await session.render();
	check("host absent: omp alive after 5 s without host.json", stats?.pty && stats.pty.exited === false);
	check(
		"host absent: TUI rendered, no bridge noise on screen",
		screen.some(line => line.trim()) && !screen.some(line => /desktop-bridge|ENOENT|pipe|host\.json/i.test(line)),
	);
	const status = await queryBridgeStatus(session, /waiting for host \(no host\.json\)/);
	check("host absent: /desktop-bridge reports waiting for host (no host.json)", /waiting for host \(no host\.json\)/.test(status ?? ""), status);
}

async function badAuth(session, hostFile) {
	// 1. Host answers hello with a welcome MAC made from the wrong key.
	const { host: bad, publishedAt } = await startHost(hostFile, "bad-welcome", { welcome: "bad" });
	const hello = await bad.waitFor(m => m.type === "hello", 10_000);
	check("watcher: bridge reaches a freshly published host.json within 3 s", hello && hello.receivedAt - publishedAt < WATCHER_CONNECT_LIMIT_MS, hello ? { helloMs: hello.receivedAt - publishedAt } : undefined);
	check("hello proves the bridge secret (HMAC over host nonce), 32-byte bridge nonce", hello?.authValid === true && hello.authWithWrongKey === false && hello.auth?.nonceBytes === 32);
	const early = await bad.request("state.get").catch(error => ({ ok: false, error: { code: String(error) } }));
	check("request before welcome → unauthenticated", !early.ok && early.error?.code === "unauthenticated", early.error);
	const sentBadAt = elapsed();
	bad.sendWelcome(false);
	const closed = await bad.waitFor(m => m.type === "_closed", 3_000);
	check("bad welcome MAC → bridge drops the connection", closed && closed.receivedAt - sentBadAt < 1_500, closed ? { closeMs: closed.receivedAt - sentBadAt } : undefined);
	check("bad-welcome host never received state or events", !bad.messages.some(m => m.type === "state" || m.type === "event"));
	const status = await queryBridgeStatus(session, /host failed authentication/);
	check("/desktop-bridge reports the failed host authentication", /host failed authentication/.test(status ?? ""), status);
	bad.close();

	// 2. Host sends the challenge but never a welcome.
	const { host: silent } = await startHost(hostFile, "no-welcome", { welcome: "none" });
	const hello2 = await silent.waitFor(m => m.type === "hello", 10_000);
	const pending = await silent.request("abort").catch(error => ({ ok: false, error: { code: String(error) } }));
	check("no welcome: requests refused (unauthenticated)", hello2 && !pending.ok && pending.error?.code === "unauthenticated", pending.error);
	const closed2 = await silent.waitFor(m => m.type === "_closed", 9_000);
	check("no welcome: bridge gives up after the 5 s auth step timeout", closed2 && hello2 && closed2.receivedAt - hello2.receivedAt >= 4_500 && closed2.receivedAt - hello2.receivedAt < 7_000, closed2 && hello2 ? { closeMs: closed2.receivedAt - hello2.receivedAt } : undefined);
	check("no welcome: no state/events leaked", !silent.messages.some(m => m.type === "state" || m.type === "event"));
	silent.close();

	// 3. Pipe server that never challenges.
	const { host: mute, publishedAt: muteAt } = await startHost(hostFile, "no-challenge", { challenge: false });
	// Allow headroom for both a delayed reconnect (up to 5 s backoff) and the 5 s auth-step timeout.
	const closed3 = await mute.waitFor(m => m.type === "_closed", 15_000);
	const opened = mute.connections[0]?.openedAt;
	check(
		"no challenge: bridge sends no hello and disconnects after ~5 s",
		closed3 && opened !== undefined && !mute.messages.some(m => m.type === "hello") && closed3.receivedAt - opened >= 4_500,
		{
			connectMs: opened !== undefined ? opened - muteAt : undefined,
			closeMs: closed3 && opened !== undefined ? closed3.receivedAt - opened : undefined,
			closed: Boolean(closed3),
		},
	);
	mute.close();
}

async function readOnlyMethods(host, session) {
	const ready = session.ready;
	const state0 = await host.request("state.get");
	const s = state0.result ?? {};
	check("state.get: full BridgeState incl. identity and browser", state0.ok && s.sessionId === ready.sessionId && s.pid === ready.pid && s.mode === "tui" && s.browser?.mode === "default" && s.bridge?.pipe === host.pipe, { browser: s.browser, bridge: s.bridge });
	check("state.get: resetBoundary null before any /clear", state0.ok && s.resetBoundary === null, s.resetBoundary);

	const list = await host.request("commands.list");
	const commands = list.result?.commands ?? [];
	check(
		"commands.list: builtins + extension + palette sources, counts reported",
		list.ok &&
			commands.some(c => c.name === "rename" && c.source === "builtin" && c.route === "editor") &&
			commands.some(c => c.name === "desktop-bridge" && c.source === "extension" && c.route === "session") &&
			Object.values(list.result.counts).reduce((a, b) => a + b, 0) === commands.length,
		{ counts: list.result?.counts, omitted: list.result?.omitted },
	);
	if (costExtensionInstalled) {
		check("commands.list: second extension's command (/session-cost-snapshot)", commands.some(c => c.name === "session-cost-snapshot" && c.source === "extension"));
	} else {
		skip(COST_EXTENSION_ABSENT, "commands.list: second extension's command (/session-cost-snapshot)");
	}

	// The session's snippet folders (`dirs`; user = `<agentDir>\snippets`); none on a fresh machine → empty list.
	const snippets = await host.request("snippets.list");
	const items = snippets.result?.snippets ?? [];
	const snippetCheck = snippetListProblems(snippets.result, s.agentDir);
	check(
		"snippets.list: each from a valid .md in its source folder, unique names, none if no files",
		snippets.ok && snippetCheck.problems.length === 0,
		{ count: items.length, ...snippetCheck },
	);
	check(
		"snippets.list: sorted prepend→append, order, name, path; fields complete",
		JSON.stringify(items.map(i => i.id)) === JSON.stringify([...items].sort(SNIPPET_ORDER).map(i => i.id)) &&
			items.every(i => typeof i.body === "string" && i.body.length > 0 && Number.isInteger(i.order) && typeof i.description === "string"),
		items.map(i => `${i.placement}:${i.order}:${i.name}`),
	);

	// No task has run in the fresh test session, so the subagent cache is empty.
	const subagents = await host.request("subagents.get");
	check(
		"subagents.get: empty progress/lifecycle cache before any task",
		subagents.ok && Array.isArray(subagents.result.progress) && subagents.result.progress.length === 0 && Array.isArray(subagents.result.lifecycle) && subagents.result.lifecycle.length === 0 && subagents.result.omitted === 0,
		subagents.result ?? subagents.error,
	);

	const models = await host.request("model.list");
	const m = models.result ?? {};
	check(
		"model.list: models, current, role assignments, cycleOrder",
		models.ok &&
			m.models.length > 0 &&
			modelKey(m.current) === modelKey(s.model) &&
			Array.isArray(m.cycleOrder) &&
			(m.contextTokens === null || Number.isInteger(m.contextTokens)) &&
			(m.taskModel === null || typeof m.taskModel === "string") &&
			m.resolvedRoles.some(r => r.role === "default" && r.model) &&
			m.models.some(x => modelKey(x) === modelKey(m.current)),
		{ models: m.models?.length, current: modelKey(m.current), role: m.role, cycleOrder: m.cycleOrder, contextTokens: m.contextTokens, taskModel: m.taskModel, roles: m.resolvedRoles?.filter(r => r.model).map(r => `${r.role}=${modelKey(r.model)}`) },
	);
	check(
		"model.list: role metadata, provenance, descriptions, storage and task override shape",
		models.ok &&
			Array.isArray(m.roleInfo) && m.roleInfo.length > 0 && m.roleInfo.some(r => r.role === "default") &&
			m.roleInfo.every(r => typeof r.role === "string" && typeof r.name === "string" &&
				(r.tag === null || typeof r.tag === "string") && (r.color === null || typeof r.color === "string") &&
				["chat", "kind"].includes(r.section) && typeof r.hidden === "boolean" && typeof r.builtin === "boolean" &&
				m.resolvedRoles.some(resolved => resolved.role === r.role && Object.hasOwn(resolved, "source") &&
					["runtime", "overlay", "project", "global", "default", null].includes(resolved.source))) &&
			m.models.every(x => Object.hasOwn(x, "description") && (x.description === null || typeof x.description === "string")) &&
			["global", "project"].includes(m.modelRoleStorage) && typeof m.taskOverridden === "boolean",
		{ roles: m.roleInfo?.length, modelRoleStorage: m.modelRoleStorage, taskOverridden: m.taskOverridden },
	);

	const unknown = await host.request("nope.method");
	check("unknown method → unknown_method", !unknown.ok && unknown.error?.code === "unknown_method");
	return { state: s, models: m };
}

async function browserTarget(host) {
	let since = host.messages.length;
	const embedded = await host.request("browser.setTarget", { mode: "embedded", cdpUrl: "http://127.0.0.1:9333/" });
	check("browser.setTarget embedded → browser.cdpUrl override effective, relay off", embedded.ok && embedded.result.mode === "embedded" && embedded.result.cdpUrl === "http://127.0.0.1:9333" && embedded.result.relay === false, embedded.result ?? embedded.error);
	check("state push carries browser target", await host.waitFor(m => m.type === "state" && m.browser?.mode === "embedded" && m.browser.cdpUrl === "http://127.0.0.1:9333", 3_000, since));
	since = host.messages.length;
	const relay = await host.request("browser.setTarget", { mode: "relay" });
	check("browser.setTarget relay → relay on, cdpUrl override cleared", relay.ok && relay.result.relay === true && relay.result.cdpUrl === null && relay.result.state.browser.mode === "relay", relay.result ?? relay.error);
	const def = await host.request("browser.setTarget", { mode: "default" });
	check("browser.setTarget default → overrides cleared", def.ok && def.result.relay === false && def.result.cdpUrl === null && def.result.mode === "default", def.result ?? def.error);
	const readback = await host.request("state.get");
	check("settings readback after default: no cdpUrl, relay off", readback.ok && readback.result.browser.cdpUrl === null && readback.result.browser.relay === false);
	const bad = await host.request("browser.setTarget", { mode: "embedded", cdpUrl: "http://example.com:9222" });
	check("browser.setTarget rejects non-loopback CDP URLs", !bad.ok && bad.error?.code === "invalid_params");
}

async function renameMethods(host, session) {
	const ready = session.ready;
	let since = host.messages.length;
	const extCmd = await host.request("command.run", { text: "/desktop-bridge ping" });
	const extEvent = await host.waitFor(m => m.type === "event" && m.name === "command" && m.args === "ping", 5_000, since);
	check("command.run /desktop-bridge → session path, handler ran", extCmd.ok && extCmd.result.via === "session" && extCmd.result.admitted && extEvent, extCmd.result ?? extCmd.error);

	since = host.messages.length;
	const rename = await host.request("rename", { name: "Harness Renamed" });
	check("rename → title persisted", rename.ok && rename.result.title === "Harness Renamed" && rename.result.state.title === "Harness Renamed", rename.result ?? rename.error);
	check("state push after rename", await host.waitFor(m => m.type === "state" && m.title === "Harness Renamed", 3_000, since));
	const collab = await waitForCollab(ready.pid, h => h.sessionName === "Harness Renamed", 10_000);
	check("collab registry sessionName follows rename", collab?.sessionName === "Harness Renamed", collab?.sessionName);
	const empty = await host.request("rename", { name: "   " });
	check("rename rejects an empty name", !empty.ok && empty.error?.code === "invalid_params");
}

async function waitIdle(host, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const current = await host.request("state.get");
		const { busy, queue } = current.result ?? {};
		if (current.ok && !busy && queue.followUp.length === 0 && queue.steering.length === 0) return current.result;
		await sleep(1_000);
	}
	return undefined;
}

async function promptMethods(host, session) {
	// Prompt 1: idle turn (agent_start/user_message/agent_end, cost pushes).
	let since = host.messages.length;
	const p1 = await host.request("prompt", { text: "Reply with exactly: OK", streamingBehavior: "steer" });
	check("prompt idle → delivery turn, admitted", p1.ok && p1.result.delivery === "turn" && p1.result.admitted, p1.result ?? p1.error);
	check("session idle after prompt", await waitIdle(host, 120_000));
	const end = await host.waitFor(m => m.type === "event" && m.name === "agent_end" && m.willContinue === false, 5_000, since);
	check("agent_end carries willContinue + stopReason", end && typeof end.stopReason === "string" && end.error === undefined, end && { stopReason: end.stopReason });
	const events = host.messages.slice(since).filter(m => m.type === "event").map(m => m.name);
	check("events: agent_start, user_message, agent_end", ["agent_start", "user_message", "agent_end"].every(name => events.includes(name)), events);
	await compareCost(host, session, "after prompt");

	// Prompt 2: approval (tools.approval bash: prompt) then ask; both answered from the terminal with Enter
	// (Approve; first option).
	since = host.messages.length;
	const p2 = await host.request("prompt", {
		text: "Use the bash tool to run `echo harness`. Then, whatever happened, call the ask tool once with one question 'Continue?' (id c) and options Yes and No. Do nothing else.",
		streamingBehavior: "steer",
	});
	check("prompt 2 admitted", p2.ok && p2.result.admitted, p2.result ?? p2.error);
	const approval = await host.waitFor(m => m.type === "event" && m.name === "approval", 90_000, since);
	check("approval event (tool_approval_requested) names the tool", approval?.tool === "bash", approval && { tool: approval.tool, agentId: approval.agentId });
	if (approval) {
		await sleep(800);
		session.send("key enter");
	}
	const ask = await host.waitFor(m => m.type === "event" && m.name === "ask", 90_000, since);
	check("ask event (ask tool call) carries the question title", ask && /Continue\?/.test(ask.title), ask && { title: ask.title });
	if (ask) {
		await sleep(800);
		session.send("key enter");
	}
	let idle = await waitIdle(host, 60_000);
	if (!idle) {
		await host.request("abort");
		idle = await waitIdle(host, 20_000);
	}
	check("session idle after approval/ask prompt", idle);

	// Compaction on the tiny session (one summarizer call).
	since = host.messages.length;
	const compact = await host.request("compact", { instructions: "Keep it to one sentence." }, 180_000);
	check("compact → compaction entry appended", compact.ok && compact.result.compacted === true, compact.result ?? compact.error);
	check("state push after compaction", await host.waitFor(m => m.type === "state", 5_000, since));
	const again = await host.request("compact", {}, 60_000);
	check("compact right after compacting → nothing_to_compact with the native reason", !again.ok && again.error?.code === "nothing_to_compact" && /already compacted/i.test(again.error.message), again.error ?? again.result);
	await compareCost(host, session, "after compaction");
}

async function modelAndThinking(host, session, models) {
	const ready = session.ready;
	// Thinking: bridge cycle vs native Shift+Tab from the same selector.
	let since = host.messages.length;
	const before = (await host.request("state.get")).result.thinking.configured;
	const tc = await host.request("thinking.cycle");
	const bridgeNext = tc.ok ? tc.result.state.thinking.configured : undefined;
	check("thinking.cycle changes effort", tc.ok && tc.result.changed, { before, after: bridgeNext, via: tc.result?.via });
	check("state push on thinking change", await host.waitFor(m => m.type === "state" && m.thinking?.configured === bridgeNext, 3_000, since));
	const reset = await host.request("thinking.set", { level: before });
	check("thinking.set restores selector", reset.ok && reset.result.state.thinking.configured === before);
	since = host.messages.length;
	session.send("key shift-tab"); // inside the 25 ms state debounce: regression for the push-dedupe bug
	const native = await host.waitFor(m => m.type === "state" && m.thinking?.configured !== before, 5_000, since);
	check("Shift+Tab (native) reaches the same selector as thinking.cycle", native?.thinking.configured === bridgeNext, { native: native?.thinking.configured, bridge: bridgeNext });
	const badLevel = await host.request("thinking.set", { level: "turbo" });
	check("thinking.set rejects unknown level", !badLevel.ok && badLevel.error?.code === "invalid_params");
	await host.request("thinking.set", { level: before });

	// model.set (session-only switch) and back.
	const original = (await host.request("state.get")).result.model;
	const other = models.models.find(x => modelKey(x) !== modelKey(original) && /gpt-4\.1$|gpt-5-mini|gpt-4o/.test(x.id)) ?? models.models.find(x => modelKey(x) !== modelKey(original));
	since = host.messages.length;
	const set = await host.request("model.set", { provider: other.provider, id: other.id });
	check("model.set {provider,id} switches the session model", set.ok && set.result.changed && modelKey(set.result.state.model) === modelKey(other), { to: modelKey(set.result?.state.model), error: set.error });
	check("state push on model.set", await host.waitFor(m => m.type === "state" && modelKey(m.model) === modelKey(other), 3_000, since));
	const collabSet = await waitForCollab(ready.pid, h => modelKey(h.model) === modelKey(other), 10_000);
	check("collab registry model follows model.set", modelKey(collabSet?.model) === modelKey(other), modelKey(collabSet?.model));
	const back = await host.request("model.set", { provider: original.provider, id: original.id });
	check("model.set back to the original model", back.ok && modelKey(back.result.state.model) === modelKey(original));
	const missing = await host.request("model.set", { provider: "nope", id: "nope" });
	check("model.set rejects unavailable models", !missing.ok && missing.error?.code === "invalid_params");
	// The primary harness uses the user's agent dir, so never test persisted role mutations here.
	const unknownRole = await host.request("model.clearRole", { role: "nope-unknown-model-role" });
	check("model.clearRole rejects unknown roles", !unknownRole.ok && unknownRole.error?.code === "invalid_params");
	const defaultRole = models.resolvedRoles.find(r => r.role === "default" && r.model);
	const role = await host.request("model.set", { role: "default" });
	check("model.set {role:default} lands on the default role model", role.ok && role.result.role === "default" && modelKey(role.result.state.model) === modelKey(defaultRole?.model) && role.result.state.role === "default", { to: modelKey(role.result?.state.model), expected: modelKey(defaultRole?.model), error: role.error });

	// Task mode of the native Alt+P picker: session-only `task.agentModelOverrides.task`, session model untouched.
	const sessionModel = modelKey((await host.request("state.get")).result.model);
	const taskBefore = (await host.request("model.list")).result;
	const taskSet = await host.request("model.setTask", { provider: other.provider, id: other.id });
	const taskList = (await host.request("model.list")).result;
	check(
		"model.setTask overrides the Task subagent model only",
		taskSet.ok && taskSet.result.taskModel === modelKey(other) && taskList?.taskModel === modelKey(other) && taskList?.taskOverridden === true && modelKey(taskList?.current) === sessionModel,
		{ taskModel: taskSet.result?.taskModel, listed: taskList?.taskModel, error: taskSet.error },
	);
	const taskMissing = await host.request("model.setTask", { provider: "nope", id: "nope" });
	check("model.setTask rejects unavailable models", !taskMissing.ok && taskMissing.error?.code === "invalid_params");
	const taskClear = await host.request("model.clearTask");
	const taskClearedList = (await host.request("model.list")).result;
	check(
		"model.clearTask restores the prior Task model and removes the session task override",
		taskClear.ok && taskClear.result.taskModel === taskBefore.taskModel &&
			taskClearedList?.taskModel === taskBefore.taskModel && taskClearedList?.taskOverridden === false &&
			modelKey(taskClearedList?.current) === sessionModel,
		{ before: taskBefore.taskModel, taskModel: taskClear.result?.taskModel, taskOverridden: taskClearedList?.taskOverridden, error: taskClear.error },
	);
	const taskClearAgain = await host.request("model.clearTask");
	check("model.clearTask is a no-op when task is not overridden", taskClearAgain.ok && taskClearAgain.result.taskModel === taskBefore.taskModel);

	// Role cycle: bridge vs native Ctrl+P / Ctrl+Shift+P (no prompts after this point).
	const m0 = modelKey((await host.request("state.get")).result.model);
	since = host.messages.length;
	const fwd = await host.request("model.cycle", { direction: "forward" });
	const m1 = fwd.ok ? modelKey(fwd.result.state.model) : undefined;
	check("model.cycle forward changes model", fwd.ok && fwd.result.changed, { from: m0, to: m1, role: fwd.result?.state.role });
	check("state push on model.cycle", await host.waitFor(m => m.type === "state" && modelKey(m.model) === m1, 3_000, since));
	const bwd = await host.request("model.cycle", { direction: "backward" });
	const m2 = bwd.ok ? modelKey(bwd.result.state.model) : undefined;
	check("model.cycle backward changes model", bwd.ok && bwd.result.changed, { to: m2 });
	since = host.messages.length;
	session.send("key ctrl-p");
	const keyFwd = await host.waitFor(m => m.type === "state" && modelKey(m.model) !== m2, 5_000, since);
	const k1 = modelKey(keyFwd?.model);
	since = host.messages.length;
	session.send("key ctrl-shift-p");
	const keyBack = await host.waitFor(m => m.type === "state" && modelKey(m.model) !== k1, 5_000, since);
	check("Ctrl+P / Ctrl+Shift+P work with the bridge editor installed", keyFwd && keyBack && modelKey(keyBack.model) === m2, { ctrlP: k1, back: modelKey(keyBack?.model) });
	const fwd2 = await host.request("model.cycle", { direction: "forward" });
	check("model.cycle forward ≡ Ctrl+P from the same role", fwd2.ok && modelKey(fwd2.result.state.model) === k1);
	const viaSession = await host.request("model.cycle", { direction: "backward", via: "session" });
	check("model.cycle via session ≡ Ctrl+Shift+P", viaSession.ok && modelKey(viaSession.result.state.model) === m2);
}

async function composerAndAbort(host, session) {
	session.send("type bridge draft");
	await sleep(800);
	check("native typing reaches the bridge-installed composer", (await session.render()).some(line => line.includes("bridge draft")));
	const blocked = await host.request("command.run", { text: "/rename Should Not Apply" });
	check("command.run refuses while a terminal draft exists", !blocked.ok && blocked.error?.code === "composer_busy");
	for (let i = 0; i < "bridge draft".length; i++) session.send("key backspace");
	await sleep(500);
	const abort = await host.request("abort");
	check("abort ok (idle)", abort.ok && abort.result.wasBusy === false, abort.result ?? abort.error);
	if (skipPrompts) {
		const compact = await host.request("compact");
		check("compact on an empty session → nothing_to_compact", !compact.ok && compact.error?.code === "nothing_to_compact", compact.error);
	}
}

/** `/clear` emits no omp event: the bridge's 1 Hz check must publish the new `resetBoundary` for both entry paths. */
async function clearContext(host, session) {
	const before = (await host.request("state.get")).result;
	let since = host.messages.length;
	const run = await host.request("command.run", { text: "/clear" });
	check("command.run /clear → editor submit", run.ok && run.result.via === "editor" && run.result.submitted, run.result ?? run.error);
	const first = await host.waitFor(m => m.type === "state" && m.resetBoundary, 5_000, since);
	const boundary = first?.resetBoundary;
	check("state push after /clear carries resetBoundary", typeof boundary?.id === "string" && (boundary.lastHiddenId === null || typeof boundary.lastHiddenId === "string"), boundary);
	check("/clear keeps the session (same id and file)", first?.sessionId === before?.sessionId && first?.sessionFile === before?.sessionFile, first && { sessionId: first.sessionId === before?.sessionId, sessionFile: first.sessionFile === before?.sessionFile });
	if (!skipPrompts) check("after prompts: entries precede the boundary (lastHiddenId set)", typeof boundary?.lastHiddenId === "string", boundary);

	since = host.messages.length;
	session.send("type /clear");
	await sleep(500);
	session.send("key enter");
	const second = await host.waitFor(m => m.type === "state" && m.resetBoundary && m.resetBoundary.id !== boundary?.id, 5_000, since);
	check(
		"terminal /clear → state push with a new boundary, same last hidden entry",
		second && boundary && second.resetBoundary.lastHiddenId === boundary.lastHiddenId,
		second?.resetBoundary,
	);
	const state = await host.request("state.get");
	check("state.get carries the latest boundary", state.ok && JSON.stringify(state.result.resetBoundary) === JSON.stringify(second?.resetBoundary), state.result?.resetBoundary);
}

async function validHost(session, hostFile) {
	const { host, publishedAt } = await startHost(hostFile, "host-1");
	const hello = await host.waitFor(m => m.type === "hello", 10_000);
	if (!check("valid host: hello via watcher within 3 s of host.json", hello && hello.receivedAt - publishedAt < WATCHER_CONNECT_LIMIT_MS, hello ? { helloMs: hello.receivedAt - publishedAt } : undefined)) return host;
	const ready = session.ready;
	check("hello: mac valid, identity matches the session", hello.authValid && hello.v === 1 && hello.pid === ready.pid && hello.sessionId === ready.sessionId && samePath(hello.cwd, ready.cwd) && modelKey(hello.model) === modelKey(ready.model) && hello.mode === "tui" && hello.bridge?.editor === true);
	const state = await host.waitFor(m => m.type === "state", 3_000);
	check("welcome verified → immediate full state push", state && state.receivedAt - hello.receivedAt < 1_000 && state.sessionId === ready.sessionId);
	const costEvent = await host.waitFor(m => m.type === "event" && m.name === "cost", 5_000);
	check("cost event pushed after welcome", costEvent && typeof costEvent.total === "number", costEvent && { total: costEvent.total, source: costEvent.source, incomplete: costEvent.incomplete });
	const usageEvent = await host.waitFor(m => m.type === "event" && m.name === "usage", 5_000);
	const usageShape = u =>
		u &&
		u.provider === ready.model?.provider &&
		["fiveHour", "daily", "sevenDay", "monthly"].every(k => u[k] === null || (typeof u[k].percent === "number" && (u[k].resetsAt === null || Number.isFinite(u[k].resetsAt))));
	check("usage event pushed after welcome: active provider, quota windows well-formed", usageShape(usageEvent), usageEvent && { provider: usageEvent.provider, tier: usageEvent.tier, fiveHour: usageEvent.fiveHour, sevenDay: usageEvent.sevenDay, monthly: usageEvent.monthly });
	const cpuBefore = await cpuSeconds(ready.pid);
	await sleep(5_000);
	const cpuAfter = await cpuSeconds(ready.pid);
	const costEvents = host.messages.filter(m => m.type === "event" && m.name === "cost").length;
	check("cost events only on change (idle session: one push in 5 s)", costEvents === 1, { costEvents });
	const usageEvents = host.messages.filter(m => m.type === "event" && m.name === "usage");
	check("usage events only on change (idle session: at most one refresh in 5 s)", usageEvents.length <= 2, { usageEvents: usageEvents.length });
	const usage = await host.request("usage.get");
	const { type: _type, name: _name, receivedAt: _at, connection: _conn, ...lastUsage } = usageEvents.at(-1) ?? {};
	check("usage.get matches the last usage push", usage.ok && usageShape(usage.result) && JSON.stringify(usage.result) === JSON.stringify(lastUsage), usage.result ?? usage.error);
	check("idle with host connected: omp CPU < 10% over 5 s", cpuAfter - cpuBefore < 0.5, { cpuSeconds: Number((cpuAfter - cpuBefore).toFixed(3)) });

	const { models } = await readOnlyMethods(host, session);
	await compareCost(host, session, "idle");
	await browserTarget(host);
	await renameMethods(host, session);
	if (!skipPrompts) await promptMethods(host, session);
	await modelAndThinking(host, session, models);
	await composerAndAbort(host, session);
	await clearContext(host, session);
	return host;
}

const RESTART_CYCLES = Number(argValue("--restart-cycles") ?? 3);

async function restartAndDrop(session, hostFile, previous) {
	// Host restart: old pipe closes and host.json disappears; a new host (new pipe + secret) publishes a new file.
	const before = await previous.request("state.get");
	let host = previous;
	const cycles = [];
	for (let cycle = 1; cycle <= RESTART_CYCLES; cycle++) {
		host.close();
		fs.rmSync(hostFile, { force: true });
		await sleep(1_500);
		const started = await startHost(hostFile, `host-${cycle + 1}`);
		host = started.host;
		const hello = await host.waitFor(m => m.type === "hello", 15_000);
		const opened = host.connections[0]?.openedAt;
		cycles.push({
			connectMs: opened === undefined ? null : opened - started.publishedAt,
			helloMs: hello ? hello.receivedAt - started.publishedAt : null,
			authValid: hello?.authValid ?? false,
			connections: host.connections.length,
		});
		await host.waitFor(m => m.type === "state", 3_000);
	}
	check("host restart ×N (new pipe/secret): bridge reconnects within 3 s via watcher", cycles.every(c => c.authValid && c.helloMs !== null && c.helloMs < WATCHER_CONNECT_LIMIT_MS), cycles);
	const state = await host.request("state.get");
	check("after restart: requests work; title/model/resetBoundary unchanged", state.ok && state.result.title === before.result?.title && modelKey(state.result.model) === modelKey(before.result?.model) && JSON.stringify(state.result.resetBoundary) === JSON.stringify(before.result?.resetBoundary));

	// Transport drop with host.json unchanged: backoff retry (≥5 s), full re-auth.
	const dropAt = elapsed();
	const since = host.messages.length;
	host.dropClient();
	const hello2 = await host.waitFor(m => m.type === "hello", 20_000, since);
	check("host drop: bridge re-authenticates after backoff (≥5 s)", hello2 && hello2.authValid && hello2.receivedAt - dropAt >= 4_500, hello2 ? { helloMs: hello2.receivedAt - dropAt } : undefined);
	const state2 = await host.waitFor(m => m.type === "state", 3_000, since);
	check("re-auth → state push", Boolean(state2));
	host.close();
}

// Prompt-snippet inheritance in a temp agent dir laid out like `<root>/profiles/<p>/agent`.
function writeSnippet(dir, file, frontmatter, body) {
	fs.mkdirSync(dir, { recursive: true });
	const head = frontmatter === null ? "" : `---\n${Object.entries(frontmatter).map(([k, v]) => `${k}: ${v}`).join("\n")}\n---\n`;
	fs.writeFileSync(path.join(dir, file), `${head}${body}`);
}

async function profileInheritance() {
	const home = path.join(runDir, "omp-home");
	const inherited = path.join(home, "agent", "snippets");
	const agentDir = path.join(home, "profiles", "ptest", "agent");
	const profile = path.join(agentDir, "snippets");
	writeSnippet(inherited, "a-shared.md", { name: "Shared", placement: "prepend", order: 5 }, "inherited shared");
	writeSnippet(inherited, "b-inherited.md", { name: "Inherited only", placement: "prepend", order: '"7"' }, "inherited body");
	writeSnippet(inherited, "x-invalid.md", null, "no frontmatter");
	writeSnippet(profile, "a-shared.md", { name: "Shared", placement: "append", order: 1 }, "profile shared");
	writeSnippet(profile, "c-profile.md", { name: "Profile only", description: "From the profile" }, "profile body");
	writeSnippet(profile, "y-empty.md", { name: "Empty" }, "   \n");
	const hostDir = path.join(runDir, "host-profile");
	fs.mkdirSync(hostDir, { recursive: true });
	const hostFile = path.join(hostDir, "host.json");
	const session = await TestSession.start({
		name: "bridge-harness-profile",
		extensions: [bridgePath],
		env: { OMP_DESKTOP_HOST_FILE: hostFile, PI_CODING_AGENT_DIR: agentDir },
	});
	try {
		const project = path.join(session.ready.cwd, ".omp", "snippets");
		writeSnippet(project, "shared.md", { name: "Shared", placement: "prepend", order: 50 }, "project shared");
		writeSnippet(project, "g-project.md", { order: 2 }, "project body");
		const { host } = await startHost(hostFile, "host-profile");
		const hello = await host.waitFor(m => m.type === "hello", 15_000);
		check("profile session: bridge connects", hello?.authValid && samePath(hello.agentDir, agentDir), hello && { agentDir: hello.agentDir, profile: hello.profile });
		await host.waitFor(m => m.type === "state", 3_000);
		const list = await host.request("snippets.list");
		const allSnippets = list.result?.snippets ?? [];
		const got = allSnippets
			.filter(i => i.source !== "builtin")
			.map(i => ({ name: i.name, placement: i.placement, order: i.order, source: i.source, body: i.body }));
		const expected = [
			{ name: "Inherited only", placement: "prepend", order: 7, source: "inherited", body: "inherited body" },
			{ name: "Shared", placement: "prepend", order: 50, source: "project", body: "project shared" },
			{ name: "g-project", placement: "append", order: 2, source: "project", body: "project body" },
			{ name: "Profile only", placement: "append", order: 9999, source: "user", body: "profile body" },
		];
		const hasBuiltins = allSnippets.some(i => i.source === "builtin");
		check("snippets.list: builtin + inherited → profile → project merge by name, invalid/empty skipped, sorted", hasBuiltins && JSON.stringify(got) === JSON.stringify(expected), { got, hasBuiltins, dirs: list.result?.dirs });
		host.close();
	} finally {
		const exit = await session.quit().catch(error => ({ error: String(error) }));
		check("profile test session exited and cleaned up", exit?.event === "exit" && exit.alive !== true && exit.dirRemoved !== false, { graceful: exit?.graceful, dirRemoved: exit?.dirRemoved });
	}
}

async function main() {
	fs.mkdirSync(path.join(runDir, "host"), { recursive: true });
	const hostFile = path.join(runDir, "host", "host.json");
	const extensions = [bridgePath];
	if (costExtensionInstalled) extensions.push(costExtensionPath);
	// Session overlay (PI_CONFIG_FILES, loaded before omp-test-session's --config): bash needs approval so
	// tool_approval_requested fires, and compaction uses a model-backed summary (soft) that keeps almost no
	// recent history so the tiny session compacts (the default 20k keepRecentTokens makes /compact a no-op:
	// "Nothing to compact (session too small)").
	const overlay = path.join(runDir, "overlay.yml");
	fs.writeFileSync(overlay, "tools:\n  approval:\n    bash: prompt\ncompaction:\n  keepRecentTokens: 1\n  methodOrder: [soft]\n");
	let session;
	let exit;
	let host;
	try {
		session = await TestSession.start({
			name: "bridge-harness",
			extensions,
			env: { OMP_DESKTOP_HOST_FILE: hostFile, PI_CONFIG_FILES: overlay },
		});
		note("session ready", { pid: session.ready.pid, model: modelKey(session.ready.model), readyMs: session.ready.readyMs });
		await hostAbsent(session);
		await badAuth(session, hostFile);
		host = await validHost(session, hostFile);
		await restartAndDrop(session, hostFile, host);
	} catch (error) {
		check("harness completed without exception", false, error instanceof Error ? `${error.message}\n${error.stack}` : String(error));
	} finally {
		if (session) exit = await session.quit().catch(error => ({ error: String(error) }));
		host?.close();
	}
	if (exit) check("test session exited and cleaned up", exit.event === "exit" && exit.alive !== true, { graceful: exit.graceful, dirRemoved: exit.dirRemoved });
	if (!skipProfile) {
		try {
			await profileInheritance();
		} catch (error) {
			check("profile inheritance completed without exception", false, error instanceof Error ? error.message : String(error));
		}
	}
	if (!keepSession) {
		try {
			fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
		} catch {}
	}
	finish({ model, skipPrompts });
}

await main();
