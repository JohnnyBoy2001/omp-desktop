#!/usr/bin/env node
// Live check of omp-desktop-bridge against the REAL omp-desktop-host (isolated: temp OMP_DESKTOP_HOST_FILE and
// --test-only-own --test-spawn-dir), driven as a GUI client over the host WebSocket (`bridge.call`, `bridge.state`, `bridge.event`).
// Covers discovery/auth with the real pipe server, every read-only + cheap method through `bridge.call`, and a host
// restart (new pipe + secret) reconnect via the host.json watcher. No model calls.
//
// Usage: node bridge/test/host-e2e.mjs [--host <omp-desktop-host.exe>] [--keep]
// The host only lists host-owned PTYs and sessions whose bridge authenticates to this test host.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	argValue,
	bridgePath,
	check,
	cleanEnv,
	compareCost,
	costExtensionInstalled,
	costExtensionPath,
	elapsed,
	finish,
	keepSession,
	modelKey,
	note,
	repoRoot,
	sleep,
	snippetListProblems,
	TestSession,
	argv,
} from "./session-kit.mjs";

const hostExe = argValue("--host") ?? path.join(repoRoot, "target", "debug", "omp-desktop-host.exe");
const handoffEmitterPath = path.join(repoRoot, "bridge", "test", "fixtures", "usage-handoff-emitter.ts");
const expectUsage = argv.includes("--expect-usage");
const runDir = path.join(repoRoot, ".spike-tmp", `bridge-host-e2e-${process.pid}-${Date.now().toString(36)}`);
const dataDir = path.join(runDir, "data");
const hostFile = path.join(dataDir, "host.json");
const spawnDir = path.join(runDir, "spawn");

async function until(predicate, timeoutMs, stepMs = 25) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await predicate();
		if (value) return value;
		if (Date.now() > deadline) return undefined;
		await sleep(stepMs);
	}
}

class RealHost {
	#child;
	#ws;
	#next = 1;
	#pending = new Map();
	#waiters = [];
	events = [];
	publishedAt;

	static async start(label) {
		const host = new RealHost();
		host.label = label;
		host.#child = spawn(hostExe, ["--headless", "--test-only-own", "--test-spawn-dir", spawnDir], {
			env: { ...cleanEnv, OMP_DESKTOP_HOST_FILE: hostFile },
			stdio: ["pipe", "ignore", "ignore"],
			windowsHide: true,
		});
		const info = await until(() => {
			try {
				return JSON.parse(fs.readFileSync(hostFile, "utf8"));
			} catch {
				return undefined;
			}
		}, 20_000);
		if (!info) throw new Error(`${label}: host.json not written`);
		host.publishedAt = elapsed();
		host.pid = info.pid;
		host.pipe = info.bridgePipe;
		await host.#connect(info);
		return host;
	}

	#connect(info) {
		const { promise, resolve, reject } = Promise.withResolvers();
		const ws = new WebSocket(`ws://127.0.0.1:${info.port}/v1?token=${encodeURIComponent(info.token)}`);
		ws.onopen = () => resolve();
		ws.onerror = () => reject(new Error(`${this.label}: websocket error`));
		ws.onmessage = message => {
			if (typeof message.data !== "string") return;
			const frame = JSON.parse(message.data);
			if (frame.t === "res") {
				this.#pending.get(frame.id)?.(frame);
				this.#pending.delete(frame.id);
			} else if (frame.t === "evt") {
				frame.at = elapsed();
				this.events.push(frame);
				for (const waiter of [...this.#waiters]) waiter(frame);
			}
		};
		this.#ws = ws;
		return promise;
	}

	call(method, params = {}, timeoutMs = 35_000) {
		const id = this.#next++;
		this.#ws.send(JSON.stringify({ t: "req", id, m: method, p: params }));
		const { promise, resolve, reject } = Promise.withResolvers();
		const timer = setTimeout(() => {
			this.#pending.delete(id);
			reject(new Error(`${method} timed out`));
		}, timeoutMs);
		this.#pending.set(id, frame => {
			clearTimeout(timer);
			resolve(frame);
		});
		return promise;
	}

	waitEvent(predicate, timeoutMs, since = 0) {
		const hit = this.events.slice(since).find(predicate);
		if (hit) return Promise.resolve(hit);
		const { promise, resolve } = Promise.withResolvers();
		const waiter = frame => {
			if (!predicate(frame)) return;
			clearTimeout(timer);
			this.#waiters.splice(this.#waiters.indexOf(waiter), 1);
			resolve(frame);
		};
		const timer = setTimeout(() => {
			this.#waiters.splice(this.#waiters.indexOf(waiter), 1);
			resolve(undefined);
		}, timeoutMs);
		this.#waiters.push(waiter);
		return promise;
	}

	async liveRow(pid) {
		const res = await this.call("sessions.list");
		return res.ok ? res.r.live.find(row => row.pid === pid) : undefined;
	}

	async quit() {
		try {
			this.#ws?.close();
		} catch {
			// ignore
		}
		const exited = new Promise(resolve => this.#child.once("exit", resolve));
		this.#child.stdin.write("quit\n");
		const code = await Promise.race([exited, sleep(10_000).then(() => "timeout")]);
		if (code === "timeout") this.#child.kill();
		return code;
	}
}

/** The bridge of one session through the host: same request shape as the pipe harness's fake host. */
function bridgeOf(host, instanceId) {
	return {
		async request(method, params = {}) {
			const res = await host.call("bridge.call", { instanceId, method, params });
			note(`${host.label} bridge.call ${method} → ${res.ok ? "ok" : `error ${res.e?.code}`}`);
			return res.ok ? { ok: true, result: res.r } : { ok: false, error: res.e };
		},
	};
}

async function main() {
	fs.mkdirSync(dataDir, { recursive: true });
	fs.mkdirSync(spawnDir, { recursive: true });
	let host;
	let session;
	try {
		host = await RealHost.start("host-1");
		const extensions = [bridgePath, handoffEmitterPath];
		if (costExtensionInstalled) extensions.push(costExtensionPath);
		session = await TestSession.start({ name: "bridge-host-e2e", extensions, env: { OMP_DESKTOP_HOST_FILE: hostFile } });
		const ready = session.ready;
		const readyAt = elapsed();
		const row = await until(async () => {
			const live = await host.liveRow(ready.pid);
			return live?.bridge ? live : undefined;
		}, 20_000, 100);
		check("real host: test session row carries the authenticated bridge state", row && row.instanceId === ready.instanceId && row.bridge.sessionId === ready.sessionId && row.bridge.mode === "tui" && row.bridge.browser?.mode === "default", row && { bridgeAfterReadyMs: elapsed() - readyAt, profile: row.profile, keys: Object.keys(row.bridge) });
		if (!row) return;
		const bridge = bridgeOf(host, row.instanceId);

		// The post-welcome cost push precedes the session's registry row; the host holds it and replays it on join.
		const costEvent = await host.waitEvent(f => f.e === "bridge.event" && f.p.instanceId === row.instanceId && f.p.event?.name === "cost", 5_000);
		check("first cost event reaches the GUI (held by the host until the row joins)", costEvent && typeof costEvent.p.event.total === "number", costEvent?.p.event);
		const usageEvent = await host.waitEvent(f => f.e === "bridge.event" && f.p.instanceId === row.instanceId && f.p.event?.name === "usage", 5_000);
		check("first usage event reaches the GUI (active model's provider)", usageEvent && usageEvent.p.event.provider === ready.model?.provider, usageEvent?.p.event);
		const sinceCommand = host.events.length;
		const ping = await bridge.request("command.run", { text: "/desktop-bridge ping" });
		const commandEvent = await host.waitEvent(f => f.e === "bridge.event" && f.p.instanceId === row.instanceId && f.p.event?.name === "command", 5_000, sinceCommand);
		check("bridge.event reaches the GUI (command event from command.run)", ping.ok && commandEvent?.p.event.args === "ping", commandEvent?.p.event);

		// The bridge fetches usage reports itself; a model on a subscription with quota windows gets them in a later push.
		const windowed = await host.waitEvent(f => f.e === "bridge.event" && f.p.instanceId === row.instanceId && f.p.event?.name === "usage" && ["fiveHour", "daily", "sevenDay", "monthly"].some(k => f.p.event[k]), 20_000);
		if (expectUsage) check("usage event with quota windows reaches the GUI (--expect-usage)", !!windowed, windowed?.p.event ?? usageEvent?.p.event);
		else note(`usage windows: ${windowed ? JSON.stringify(windowed.p.event) : "none (model without subscription windows)"}`);

		// Usage-limit handoff relay: the fixture emits on `usage-handoff:status`; the host pushes `handoff.status` and keeps
		// it on the live row (`LiveSession.handoff`), without fields outside the contract.
		const sinceHandoff = host.events.length;
		const emit = await bridge.request("command.run", { text: "/usage-handoff-emit switched" });
		const handoffEvent = await host.waitEvent(f => f.e === "handoff.status" && f.p.instanceId === row.instanceId, 5_000, sinceHandoff);
		const status = handoffEvent?.p.status;
		check("handoff.status reaches the GUI (contract fields, token dropped)", emit.ok && status?.phase === "switched" && status.toAccount === "b@example.com" && status.soft === 0.8 && status.hard === 0.98 && status.worktrees?.length === 1 && !("token" in status), handoffEvent?.p);
		const handoffRow = await until(async () => (await host.liveRow(ready.pid))?.handoff, 5_000, 100);
		check("live row carries the latest handoff status", handoffRow?.phase === "switched" && handoffRow.ts === status?.ts, handoffRow);
		const sinceInvalid = host.events.length;
		await bridge.request("command.run", { text: "/usage-handoff-emit dancing" });
		const invalid = await host.waitEvent(f => f.e === "handoff.status" && f.p.instanceId === row.instanceId, 1_500, sinceInvalid);
		check("unknown handoff phase is not relayed", !invalid, invalid?.p);

		const state = await bridge.request("state.get");
		check("bridge.call state.get", state.ok && state.result.pid === ready.pid && modelKey(state.result.model) === modelKey(ready.model));
		const models = await bridge.request("model.list");
		check("bridge.call model.list", models.ok && models.result.models.length > 0 && Array.isArray(models.result.cycleOrder), models.ok ? { models: models.result.models.length, cycleOrder: models.result.cycleOrder } : models.error);
		const commands = await bridge.request("commands.list");
		check("bridge.call commands.list", commands.ok && commands.result.counts.builtin > 0, commands.result?.counts ?? commands.error);
		const snippets = await bridge.request("snippets.list");
		const snippetCheck = snippetListProblems(snippets.result, state.result?.agentDir);
		check(
			"bridge.call snippets.list (each from a valid .md in its folder, unique names, none if no files)",
			snippets.ok && snippetCheck.problems.length === 0,
			{ count: snippets.result?.snippets.length, ...snippetCheck },
		);
		const usage = await bridge.request("usage.get");
		check("bridge.call usage.get", usage.ok && usage.result.provider === ready.model?.provider && "fiveHour" in usage.result && "sevenDay" in usage.result, usage.result ?? usage.error);
		const subagents = await bridge.request("subagents.get");
		check(
			"bridge.call subagents.get (fresh session: empty cache)",
			subagents.ok && Array.isArray(subagents.result.progress) && subagents.result.progress.length === 0 && Array.isArray(subagents.result.lifecycle) && subagents.result.lifecycle.length === 0 && subagents.result.omitted === 0,
			subagents.result ?? subagents.error,
		);
		await compareCost(bridge, session, "real host");

		let since = host.events.length;
		const embedded = await bridge.request("browser.setTarget", { mode: "embedded", cdpUrl: "http://127.0.0.1:9333" });
		const pushed = await host.waitEvent(f => f.e === "bridge.state" && f.p.instanceId === row.instanceId && f.p.state.browser?.mode === "embedded", 3_000, since);
		check("browser.setTarget embedded via host → bridge.state browser pushed", embedded.ok && embedded.result.cdpUrl === "http://127.0.0.1:9333" && pushed);
		const relay = await bridge.request("browser.setTarget", { mode: "relay" });
		const reset = await bridge.request("browser.setTarget", { mode: "default" });
		check("browser.setTarget relay/default via host", relay.ok && relay.result.relay === true && reset.ok && reset.result.mode === "default" && reset.result.cdpUrl === null);

		since = host.events.length;
		const rename = await bridge.request("rename", { name: "Host E2E" });
		const renamed = await host.waitEvent(f => f.e === "sessions.changed" && f.p.live?.some(r => r.instanceId === row.instanceId && r.bridge?.title === "Host E2E"), 5_000, since);
		check("rename via host → sessions.changed carries the new bridge title", rename.ok && renamed);

		const before = state.result.thinking.configured;
		const cycled = await bridge.request("thinking.cycle");
		const restored = await bridge.request("thinking.set", { level: before });
		check("thinking.cycle / thinking.set via host", cycled.ok && cycled.result.changed && restored.ok && restored.result.state.thinking.configured === before);
		const compact = await bridge.request("compact");
		check("compact error code propagates (nothing_to_compact)", !compact.ok && compact.error?.code === "nothing_to_compact", compact.error);
		const unknown = await bridge.request("nope.method");
		check("unknown method error code propagates", !unknown.ok && unknown.error?.code === "unknown_method", unknown.error);

		// `/clear` fires no omp event: the bridge's 1 Hz check pushes resetBoundary, which the host forwards verbatim.
		since = host.events.length;
		const clear = await bridge.request("command.run", { text: "/clear" });
		const cleared = await host.waitEvent(f => f.e === "bridge.state" && f.p.instanceId === row.instanceId && f.p.state.resetBoundary?.id, 5_000, since);
		const boundary = cleared?.p.state.resetBoundary;
		check("/clear via host → bridge.state carries resetBoundary, same session", clear.ok && clear.result.via === "editor" && !!boundary && cleared.p.state.sessionId === state.result.sessionId, boundary ?? clear.error);

		// Host restart: host.json removed on quit; a new host (new pipe + secret) must be reached via the watcher.
		const oldPipe = host.pipe;
		await host.quit();
		host = undefined;
		check("host quit removed host.json", !fs.existsSync(hostFile));
		await sleep(1_000);
		host = await RealHost.start("host-2");
		const row2 = await until(async () => {
			const live = await host.liveRow(ready.pid);
			return live?.bridge ? live : undefined;
		}, 15_000, 50);
		const reconnectMs = row2 ? elapsed() - host.publishedAt : undefined;
		check("real host restart (new pipe/secret): bridge re-authenticates within ~1 s via watcher", row2 && host.pipe !== oldPipe && reconnectMs < 1_500, { reconnectMs });
		if (row2) {
			const state2 = await bridgeOf(host, row2.instanceId).request("state.get");
			check("after restart: bridge.call works, title and resetBoundary kept", state2.ok && state2.result.title === "Host E2E" && JSON.stringify(state2.result.resetBoundary) === JSON.stringify(boundary));

			// End session (GUI row menu): the reply arrives first, then omp exits on its own and its row leaves the list.
			const exited = session.exited(30_000);
			since = host.events.length;
			const shutdown = await bridgeOf(host, row2.instanceId).request("session.shutdown");
			const exit = await exited;
			const gone = await host.waitEvent(f => f.e === "sessions.changed" && !f.p.live?.some(r => r.instanceId === row2.instanceId), 10_000, since);
			check("session.shutdown via host: reply, then omp exits by itself (code 0) and leaves the live list", shutdown.ok && shutdown.result.wasBusy === false && exit?.reason === "child-exited" && exit.code === 0 && !!gone, { result: shutdown.result ?? shutdown.error, exit });
			if (exit) session = undefined;
		}
	} catch (error) {
		check("host e2e completed without exception", false, error instanceof Error ? `${error.message}\n${error.stack}` : String(error));
	} finally {
		if (session) {
			const exit = await session.quit().catch(error => ({ error: String(error) }));
			check("test session exited and cleaned up", exit?.event === "exit" && exit.alive !== true, { graceful: exit?.graceful, dirRemoved: exit?.dirRemoved });
		}
		if (host) await host.quit();
		if (!keepSession) try { fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
	}
	finish({ host: path.basename(hostExe) });
}

await main();
