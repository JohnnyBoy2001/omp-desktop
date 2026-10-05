#!/usr/bin/env node
// Spike S2 harness: the OMP Desktop host side of the omp-desktop-bridge named-pipe protocol, driven against a
// throwaway interactive omp TUI session launched through `omp-test-session` (ConPTY, temp cwd, cheap model).
//
// Usage: node bridge/test/pipe-harness.mjs [--launcher <omp-test-session.exe>] [--model <selector>] [--keep]
// Prints one JSON summary to stdout; exits 1 when any check fails. Never prints collab URLs or tokens
// (omp-test-session redacts screen output; `omp collab list --json` carries no links).
import { execFile, spawn } from "node:child_process";
import * as net from "node:net";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");
const extensionPath = path.join(repoRoot, "bridge", "omp-desktop-bridge.ts");

const argv = process.argv.slice(2);
function argValue(name) {
	const index = argv.indexOf(name);
	return index === -1 ? undefined : argv[index + 1];
}
const launcher =
	argValue("--launcher") ?? process.env.OMP_TEST_SESSION ?? path.join(repoRoot, "target", "debug", "omp-test-session.exe");
// Reasoning-capable and cheap, so Shift+Tab has an effort ladder. Prompts run before any model cycling because
// Ctrl+P lands on the profile's (expensive) role models.
const model = argValue("--model") ?? "github-copilot/gpt-5-mini";
const keepSession = argv.includes("--keep");
// Re-runs must not spend model calls: the prompt scenario costs exactly three short prompts.
const skipPrompts = argv.includes("--skip-prompts");

const pipeName = `omp-desktop-bridge-test-${process.pid}-${Date.now().toString(36)}`;
const pipePath = `\\\\.\\pipe\\${pipeName}`;

// The harness may itself run inside an omp session; never leak that session's profile into `omp collab list`.
const cleanEnv = { ...process.env };
for (const key of Object.keys(cleanEnv)) {
	if (/^(OMP|PI)_/i.test(key)) delete cleanEnv[key];
}

const t0 = Date.now();
const elapsed = () => Date.now() - t0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const modelKey = value => (value ? `${value.provider}/${value.id}` : null);
const samePath = (a, b) => typeof a === "string" && typeof b === "string" && path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase();

const checks = [];
const timeline = [];
function note(label, data) {
	timeline.push({ t: elapsed(), label, ...(data === undefined ? {} : { data }) });
}
function check(name, ok, detail) {
	checks.push({ name, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) });
	note(`${ok ? "PASS" : "FAIL"} ${name}`);
	return Boolean(ok);
}

// ── omp-test-session (long-lived child, JSON lines on stdout, line commands on stdin) ──────────────

class TestSession {
	#child;
	#events = [];
	#waiters = [];
	#stderr = "";
	ready;

	static async start() {
		const session = new TestSession();
		session.#child = spawn(
			launcher,
			[
				"--name",
				"bridge-spike",
				"--model",
				model,
				"--extension",
				extensionPath,
				"--env",
				`OMP_DESKTOP_BRIDGE_PIPE=${pipeName}`,
				...(keepSession ? ["--keep"] : []),
			],
			{ env: cleanEnv, stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
		);
		let buffer = "";
		session.#child.stdout.setEncoding("utf8");
		session.#child.stdout.on("data", chunk => {
			buffer += chunk;
			let newline = buffer.indexOf("\n");
			while (newline !== -1) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				if (line) session.#onEvent(JSON.parse(line));
				newline = buffer.indexOf("\n");
			}
		});
		session.#child.stderr.setEncoding("utf8");
		session.#child.stderr.on("data", chunk => {
			session.#stderr += chunk;
		});
		const ready = await session.next(event => event.event === "ready" || event.event === "error", 150_000);
		if (!ready || ready.event !== "ready") {
			throw new Error(`omp-test-session failed: ${ready?.message ?? "no ready event"}; stderr=${session.#stderr.slice(-500)}`);
		}
		session.ready = ready;
		return session;
	}

	#onEvent(event) {
		this.#events.push(event);
		for (const waiter of [...this.#waiters]) {
			if (waiter.predicate(event)) {
				this.#waiters.splice(this.#waiters.indexOf(waiter), 1);
				waiter.resolve(event);
			}
		}
	}

	next(predicate, timeoutMs) {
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

	send(line) {
		this.#child.stdin.write(`${line}\n`);
	}

	async render() {
		const reply = this.next(event => event.event === "render" || event.event === "error", 15_000);
		this.send("render");
		const event = await reply;
		return event?.lines ?? [];
	}

	async stats() {
		const reply = this.next(event => event.event === "stats" || event.event === "error", 15_000);
		this.send("stats");
		return reply;
	}

	async quit() {
		const reply = this.next(event => event.event === "exit", 40_000);
		this.send("quit");
		const exit = await reply;
		this.#child.stdin.end();
		return exit;
	}
}

// ── collab registry (metadata only; no links) ─────────────────────────────────────────────────────

async function collabHost(pid) {
	const { stdout } = await execFileAsync("omp", ["collab", "list", "--json"], {
		env: cleanEnv,
		timeout: 60_000,
		windowsHide: true,
	});
	return (JSON.parse(stdout).hosts ?? []).find(host => host.pid === pid);
}

async function waitForCollab(pid, predicate, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	let last;
	while (Date.now() < deadline) {
		last = await collabHost(pid).catch(() => undefined);
		if (last && predicate(last)) return last;
		await sleep(500);
	}
	return last;
}

// ── pipe host (what omp-desktop-host.exe will own) ────────────────────────────────────────────────

class PipeHost {
	#server;
	#socket;
	#nextId = 1;
	#pending = new Map();
	#waiters = [];
	connections = 0;
	messages = [];

	listen() {
		const { promise, resolve, reject } = Promise.withResolvers();
		this.#server = net.createServer(socket => this.#accept(socket));
		this.#server.once("error", reject);
		this.#server.listen(pipePath, resolve);
		return promise;
	}

	#accept(socket) {
		if (this.#socket) {
			note("extra bridge connection rejected");
			socket.destroy();
			return;
		}
		this.connections++;
		this.#socket = socket;
		let buffer = "";
		socket.setEncoding("utf8");
		socket.on("data", chunk => {
			buffer += chunk;
			let newline = buffer.indexOf("\n");
			while (newline !== -1) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				if (line) this.#onMessage(JSON.parse(line));
				newline = buffer.indexOf("\n");
			}
		});
		socket.on("error", () => {});
		socket.on("close", () => {
			if (this.#socket === socket) this.#socket = undefined;
			note("bridge connection closed");
		});
	}

	#onMessage(message) {
		message.receivedAt = elapsed();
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

	async request(method, params = {}, timeoutMs = 20_000) {
		if (!this.#socket) throw new Error("bridge not connected");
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
		note(`${method} → ${response.ok ? "ok" : `error ${response.error?.code}`}`);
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

	dropClient() {
		this.#socket?.destroy();
		this.#socket = undefined;
	}

	close() {
		this.dropClient();
		this.#server?.close();
	}
}

// ── scenario ──────────────────────────────────────────────────────────────────────────────────────

const PROMPT_IDLE = "Reply with exactly: OK";
const PROMPT_FOLLOWUP = "Reply with exactly: FOLLOWUP";
const PROMPT_STEER = "Reply with exactly: STEER";

async function promptScenario(host) {
	const since = host.messages.length;
	const p1 = await host.request("prompt", { text: PROMPT_IDLE, streamingBehavior: "steer" });
	const pF = await host.request("prompt", { text: PROMPT_FOLLOWUP, streamingBehavior: "followUp" });
	const pS = await host.request("prompt", { text: PROMPT_STEER, streamingBehavior: "steer" });
	const queued = await host.request("state.get");
	check("prompt idle → delivery turn, admitted", p1.ok && p1.result.delivery === "turn" && p1.result.admitted, p1.result ?? p1.error);
	check("prompt followUp while streaming → queued as followUp", pF.ok && pF.result.delivery === "followUp" && pF.result.admitted, pF.result ?? pF.error);
	check("prompt steer while streaming → queued as steer", pS.ok && pS.result.delivery === "steer" && pS.result.admitted, pS.result ?? pS.error);
	check(
		"queue snapshot: followUp and steering lists hold the right texts",
		queued.ok && queued.result.queue.followUp.includes(PROMPT_FOLLOWUP) && queued.result.queue.steering.includes(PROMPT_STEER),
		queued.result?.queue,
	);
	const deadline = Date.now() + 150_000;
	let settled;
	while (Date.now() < deadline) {
		const users = host.messages.slice(since).filter(m => m.type === "event" && m.name === "user_message");
		const current = await host.request("state.get");
		const { busy, queue } = current.result ?? {};
		if (users.length >= 3 && current.ok && !busy && queue.followUp.length === 0 && queue.steering.length === 0) {
			settled = current.result;
			break;
		}
		await sleep(1_000);
	}
	const events = host.messages.slice(since).filter(m => m.type === "event");
	const userOrder = events.filter(m => m.name === "user_message").map(m => m.text);
	check("all three prompts delivered and session idle", settled, { userOrder });
	check("delivery order idle → steer → followUp", JSON.stringify(userOrder) === JSON.stringify([PROMPT_IDLE, PROMPT_STEER, PROMPT_FOLLOWUP]), userOrder);
	note(
		"prompt events",
		events.map(m => (m.name === "user_message" ? `user:${m.text}` : m.name === "agent_end" ? `agent_end(willContinue=${m.willContinue})` : m.name)),
	);
}

async function run(host, session) {
	const ready = session.ready;
	note("session ready", { pid: ready.pid, model: modelKey(ready.model), access: ready.access, readyMs: ready.readyMs });

	// 1. Host absent: the session must start and stay usable while the bridge retries quietly.
	await sleep(7_000);
	const absentStats = await session.stats();
	const absentScreen = await session.render();
	check("host absent: omp alive after 7s of failed connects", absentStats?.pty && absentStats.pty.exited === false);
	check(
		"host absent: TUI rendered, no bridge noise on screen",
		absentScreen.some(line => line.trim()) && !absentScreen.some(line => /desktop-bridge|ENOENT|pipe/i.test(line)),
	);
	session.send("type /desktop-bridge");
	await sleep(600);
	session.send("key enter");
	await sleep(1_500);
	const statusScreen = await session.render();
	check(
		"host absent: /desktop-bridge reports waiting for host",
		statusScreen.some(line => /OMP Desktop bridge: waiting for host/.test(line)),
		statusScreen.find(line => /OMP Desktop bridge/.test(line))?.trim(),
	);

	// 2. Host appears: the bridge reconnects on its backoff schedule and says hello.
	const listenAt = elapsed();
	await host.listen();
	note("host listening");
	const hello = await host.waitFor(message => message.type === "hello", 45_000);
	if (!check("hello received after host start", hello, hello ? { latencyMs: hello.receivedAt - listenAt } : undefined)) return;
	check("hello.v === 1", hello.v === 1);
	check("hello.pid matches omp pid", hello.pid === ready.pid, { hello: hello.pid, omp: ready.pid });
	check("hello.sessionId matches collab registry", hello.sessionId === ready.sessionId);
	check("hello.cwd matches session cwd", samePath(hello.cwd, ready.cwd), { hello: hello.cwd, collab: ready.cwd });
	check("hello.model matches session model", modelKey(hello.model) === modelKey(ready.model), {
		hello: modelKey(hello.model),
		collab: modelKey(ready.model),
	});
	check("hello.mode is tui and editor retained", hello.mode === "tui" && hello.bridge?.editor === true);
	check("hello carries sessionFile/agentDir/thinking", typeof hello.sessionFile === "string" && typeof hello.agentDir === "string" && hello.thinking);
	note("hello", {
		agentId: hello.agentId,
		profile: hello.profile,
		agentDir: hello.agentDir,
		title: hello.title,
		role: hello.role,
		thinking: hello.thinking,
		busy: hello.busy,
	});

	// 3. Read-only methods.
	const state0 = await host.request("state.get");
	check("state.get ok", state0.ok && state0.result.sessionId === ready.sessionId);
	const list = await host.request("commands.list");
	const commands = list.ok ? list.result.commands : [];
	check("commands.list has builtin /rename and extension /desktop-bridge", commands.some(c => c.name === "rename" && c.source === "builtin") && commands.some(c => c.name === "desktop-bridge" && c.source === "extension"), {
		total: commands.length,
		bySource: commands.reduce((acc, c) => ({ ...acc, [c.source]: (acc[c.source] ?? 0) + 1 }), {}),
	});
	const unknown = await host.request("nope.method");
	check("unknown method → error unknown_method", !unknown.ok && unknown.error?.code === "unknown_method");

	// 4. Non-builtin command through the live session prompt path (extension command; no model call).
	let since = host.messages.length;
	const extCmd = await host.request("command.run", { text: "/desktop-bridge ping" });
	const extEvent = await host.waitFor(m => m.type === "event" && m.name === "command" && m.args === "ping", 5_000, since);
	check("command.run /desktop-bridge → session path, handler ran", extCmd.ok && extCmd.result.via === "session" && extCmd.result.admitted && extEvent, extCmd.result ?? extCmd.error);

	// 5. True builtin through the retained CustomEditor: /rename.
	since = host.messages.length;
	const rename = await host.request("command.run", { text: "/rename Bridge Spike" });
	check("command.run /rename → editor submit", rename.ok && rename.result.via === "editor" && rename.result.submitted, rename.result ?? rename.error);
	const titled = await host.waitFor(m => m.type === "state" && m.title === "Bridge Spike", 5_000, since);
	check("state push: title = Bridge Spike", titled);
	const collabTitled = await waitForCollab(ready.pid, h => h.sessionName === "Bridge Spike", 10_000);
	check("collab registry sessionName = Bridge Spike", collabTitled?.sessionName === "Bridge Spike", collabTitled?.sessionName);

	// 6. Prompt semantics (3 cheap prompts total): idle prompt starts a turn; while it streams, queue a followUp
	//    and then a steer. Expected delivery order: idle, steer, followUp.
	if (!skipPrompts) await promptScenario(host);

	// 7. Thinking: bridge cycle vs native Shift+Tab from the same starting selector.
	since = host.messages.length;
	const before = (await host.request("state.get")).result.thinking.configured;
	const tc = await host.request("thinking.cycle");
	const bridgeNext = tc.ok ? tc.result.state.thinking.configured : undefined;
	check("thinking.cycle changes effort", tc.ok && tc.result.changed, { before, after: bridgeNext, via: tc.result?.via, available: tc.result?.state.thinking.available });
	const thinkingPush = await host.waitFor(m => m.type === "state" && m.thinking?.configured === bridgeNext, 3_000, since);
	check("state push on thinking change", thinkingPush);
	const reset = await host.request("thinking.set", { level: before });
	check("thinking.set restores selector", reset.ok && reset.result.state.thinking.configured === before, reset.result?.state.thinking ?? reset.error);
	// Send Shift+Tab immediately after thinking.set: the native change lands inside the bridge's 25 ms state debounce.
	// This is the regression for the push-dedupe bug seen in run 1 (push suppressed, host left showing "off").
	since = host.messages.length;
	session.send("key shift-tab");
	const nativeThinking = await host.waitFor(m => m.type === "state" && m.thinking?.configured !== before, 5_000, since);
	const statusAfter = (await session.render()).filter(line => line.includes(" π ")).at(-1)?.trim();
	check("Shift+Tab (native) reaches the same selector as thinking.cycle", nativeThinking?.thinking.configured === bridgeNext, {
		native: nativeThinking?.thinking.configured,
		bridge: bridgeNext,
		statusAfter,
	});
	const badLevel = await host.request("thinking.set", { level: "turbo" });
	check("thinking.set rejects unknown level", !badLevel.ok && badLevel.error?.code === "invalid_params");
	await host.request("thinking.set", { level: before });

	// 8. Model role cycle: bridge vs native Ctrl+P / Ctrl+Shift+P. No prompts after this point (role models are expensive).
	const m0 = modelKey((await host.request("state.get")).result.model);
	since = host.messages.length;
	const fwd = await host.request("model.cycle", { direction: "forward" });
	const m1 = fwd.ok ? modelKey(fwd.result.state.model) : undefined;
	check("model.cycle forward changes model", fwd.ok && fwd.result.changed, { from: m0, to: m1, role: fwd.result?.state.role, via: fwd.result?.via });
	check("state push on model change", await host.waitFor(m => m.type === "state" && modelKey(m.model) === m1, 3_000, since));
	const collab1 = await waitForCollab(ready.pid, h => modelKey(h.model) === m1, 10_000);
	check("collab registry model follows model.cycle forward", modelKey(collab1?.model) === m1, modelKey(collab1?.model));
	const back = await host.request("model.cycle", { direction: "backward" });
	const m2 = back.ok ? modelKey(back.result.state.model) : undefined;
	check("model.cycle backward changes model", back.ok && back.result.changed, { to: m2, role: back.result?.state.role });
	const collab2 = await waitForCollab(ready.pid, h => modelKey(h.model) === m2, 10_000);
	check("collab registry model follows model.cycle backward", modelKey(collab2?.model) === m2, modelKey(collab2?.model));
	// Native keys from the same state (role m2): Ctrl+P then Ctrl+Shift+P.
	since = host.messages.length;
	session.send("key ctrl-p");
	const keyFwd = await host.waitFor(m => m.type === "state" && modelKey(m.model) !== m2, 5_000, since);
	const k1 = modelKey(keyFwd?.model);
	since = host.messages.length;
	session.send("key ctrl-shift-p");
	const keyBack = await host.waitFor(m => m.type === "state" && modelKey(m.model) !== k1, 5_000, since);
	const k2 = modelKey(keyBack?.model);
	check("Ctrl+P works with the bridge editor installed", keyFwd && k1 !== m2, { from: m2, to: k1, role: keyFwd?.role });
	check("Ctrl+Shift+P works with the bridge editor installed", keyBack && k2 === m2, { to: k2, role: keyBack?.role });
	const fwd2 = await host.request("model.cycle", { direction: "forward" });
	check("model.cycle forward ≡ Ctrl+P from the same role", fwd2.ok && modelKey(fwd2.result.state.model) === k1, {
		bridge: modelKey(fwd2.result?.state.model),
		ctrlP: k1,
	});
	const viaSession = await host.request("model.cycle", { direction: "backward", via: "session" });
	check("model.cycle via session (cycleRoleModels) ≡ Ctrl+Shift+P", viaSession.ok && modelKey(viaSession.result.state.model) === k2, {
		session: modelKey(viaSession.result?.state.model),
		ctrlShiftP: k2,
	});

	// 9. Composer integrity: native typing still works; command.run refuses to clobber a terminal draft.
	session.send("type bridge draft");
	await sleep(800);
	const typed = await session.render();
	check("native typing reaches the bridge-installed composer", typed.some(line => line.includes("bridge draft")));
	const blocked = await host.request("command.run", { text: "/rename Should Not Apply" });
	check("command.run refuses while a terminal draft exists", !blocked.ok && blocked.error?.code === "composer_busy");
	for (let i = 0; i < "bridge draft".length; i++) session.send("key backspace");
	await sleep(500);

	// 10. Abort while idle (no-op) and transport resilience: host drops the client; bridge reconnects (≥5 s).
	const abort = await host.request("abort");
	check("abort ok (idle)", abort.ok && abort.result.wasBusy === false, abort.result ?? abort.error);
	const dropAt = elapsed();
	since = host.messages.length;
	host.dropClient();
	const hello2 = await host.waitFor(m => m.type === "hello", 20_000, since);
	check("bridge reconnects after host drop (backoff ≥5 s)", hello2 && hello2.receivedAt - dropAt >= 4_500, hello2 ? { latencyMs: hello2.receivedAt - dropAt } : undefined);
	check("re-hello carries current title/model", hello2?.title === "Bridge Spike" && modelKey(hello2?.model) === modelKey(viaSession.result?.state.model));
}

async function main() {
	const host = new PipeHost();
	let session;
	let exit;
	try {
		session = await TestSession.start();
		await run(host, session);
	} catch (error) {
		check("harness completed without exception", false, error instanceof Error ? error.message : String(error));
	} finally {
		if (session) exit = await session.quit().catch(error => ({ error: String(error) }));
		host.close();
	}
	if (exit) check("test session exited cleanly", exit.event === "exit" && exit.alive !== true, { graceful: exit.graceful, dirRemoved: exit.dirRemoved });
	const failed = checks.filter(c => !c.ok);
	process.stdout.write(
		`${JSON.stringify(
			{ pipe: pipeName, model, passed: checks.length - failed.length, failed: failed.length, checks, timeline, messages: host.messages.length, connections: host.connections },
			null,
			2,
		)}\n`,
	);
	process.exitCode = failed.length ? 1 : 0;
}

await main();
