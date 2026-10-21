/**
 * Relay loopback self-test for the guest client (no omp session, no LLM).
 *
 * A scripted mock host opens a throwaway room on the relay with a random key, a real
 * `GuestClient` joins it through a control link, and the pair walks the whole v3 grammar:
 * hello/write token → welcome + chunked snapshot → prompt(+image) → streamed message_update/
 * message_end/entry/state → ui-request/ui-response → abort → agent-cmd → fetch-transcript →
 * subagent seed precedence (live beats seeded, re-welcome clears and re-seeds) → error notice → bye.
 * Uses only web-platform globals, so the same module runs in Node 24
 * (`scripts/loopback-cli.ts`) and bundled into a Chromium/WebView2 page. Nothing secret is
 * returned or logged (key, token and room id are random and discarded).
 */

import { connect, type GuestClient, type GuestSnapshot } from "../src/client.ts";
import { importRoomKey, open, seal } from "../src/codec.ts";
import { encodeBase64Url, packEnvelope, unpackEnvelope } from "../src/link.ts";
import { decideTranscriptPoll } from "../src/transcript-poll.ts";
import {
	COLLAB_PROTO,
	DEFAULT_RELAY_URL,
	type GuestFrame,
	type HostFrame,
	type SessionEntry,
	type SessionState,
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
} from "../src/wire.ts";

export interface LoopbackCheck {
	name: string;
	ok: boolean;
	detail?: string;
}

export interface LoopbackResult {
	passed: boolean;
	checks: LoopbackCheck[];
	elapsedMs: number;
}

type GuestFrameOf<T extends GuestFrame["t"]> = Extract<GuestFrame, { t: T }>;

const USAGE = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } };
// 1×1 transparent PNG.
const PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

function assistantEntry(id: string, text: string): SessionEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: new Date().toISOString(),
		message: { role: "assistant", content: [{ type: "text", text }], model: "mock", usage: USAGE, stopReason: "stop", timestamp: Date.now() },
	};
}

function hostState(isStreaming: boolean): SessionState {
	return {
		isStreaming,
		queuedMessageCount: 0,
		cwd: "C:\\mock",
		model: { id: "mock-1", name: "Mock 1", provider: "mock", contextWindow: 1000 },
		thinkingLevel: "off",
		participants: [{ name: "mock-host", role: "host" }, { name: "OMP Desktop", role: "guest" }],
	};
}

/** Resolve once `done(snapshot)` holds; reject after `timeoutMs`. */
function until(client: GuestClient, label: string, done: (snap: GuestSnapshot) => boolean, timeoutMs = 10_000): Promise<GuestSnapshot> {
	const { promise, resolve, reject } = Promise.withResolvers<GuestSnapshot>();
	const timer = setTimeout(() => {
		off();
		reject(new Error(`guest: timed out waiting for ${label}`));
	}, timeoutMs);
	const off = client.onChange(() => {
		const snap = client.getSnapshot();
		if (!done(snap)) return;
		clearTimeout(timer);
		off();
		resolve(snap);
	});
	if (done(client.getSnapshot())) {
		clearTimeout(timer);
		off();
		resolve(client.getSnapshot());
	}
	return promise;
}

export async function runLoopback(relayUrl: string = DEFAULT_RELAY_URL): Promise<LoopbackResult> {
	const started = Date.now();
	const checks: LoopbackCheck[] = [];
	const check = (name: string, ok: boolean, detail?: string): void => {
		checks.push({ name, ok, detail });
	};

	const keyBytes = crypto.getRandomValues(new Uint8Array(32));
	const writeToken = crypto.getRandomValues(new Uint8Array(16));
	const secret = new Uint8Array(48);
	secret.set(keyBytes, 0);
	secret.set(writeToken, 32);
	const roomId = encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)));
	const relay = relayUrl.replace(/\/+$/, "");
	const link = relay === DEFAULT_RELAY_URL ? `${roomId}.${encodeBase64Url(secret)}` : `${relay}/r/${roomId}.${encodeBase64Url(secret)}`;
	const key = await importRoomKey(keyBytes);

	// ── Mock host socket ──────────────────────────────────────────────────
	const host = new WebSocket(`${relay}/r/${roomId}?role=host`);
	host.binaryType = "arraybuffer";
	const inbox: { peer: number; frame: GuestFrame }[] = [];
	let wakeHost: (() => void) | null = null;
	let recvChain = Promise.resolve();
	host.onmessage = (event: MessageEvent) => {
		if (typeof event.data === "string") return; // peer-joined / peer-left control
		const envelope = unpackEnvelope(new Uint8Array(event.data as ArrayBuffer));
		if (!envelope) return;
		recvChain = recvChain.then(async () => {
			inbox.push({ peer: envelope.peerId, frame: (await open(key, envelope.payload)) as GuestFrame });
			wakeHost?.();
		});
	};
	const hostOpen = Promise.withResolvers<void>();
	host.onopen = () => hostOpen.resolve();
	host.onerror = () => hostOpen.reject(new Error("mock host could not reach the relay"));
	await hostOpen.promise;

	const expectGuest = async <T extends GuestFrame["t"]>(t: T, timeoutMs = 10_000): Promise<{ peer: number; frame: GuestFrameOf<T> }> => {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const index = inbox.findIndex(item => item.frame.t === t);
			if (index >= 0) {
				const [item] = inbox.splice(index, 1);
				return item as { peer: number; frame: GuestFrameOf<T> };
			}
			if (Date.now() > deadline) throw new Error(`host: timed out waiting for guest ${t}`);
			const wake = Promise.withResolvers<void>();
			wakeHost = wake.resolve;
			const timer = setTimeout(wake.resolve, 200);
			await wake.promise;
			clearTimeout(timer);
		}
	};
	const sendHost = async (peer: number, frame: HostFrame): Promise<void> => {
		host.send(packEnvelope(peer, await seal(key, frame)));
	};

	let client: GuestClient | null = null;
	try {
		// ── Join: hello → welcome + chunked snapshot ─────────────────────
		client = connect(link, { displayName: "OMP Desktop" });
		const hello = await expectGuest("hello");
		const peer = hello.peer;
		check(
			"hello proto/name/writeToken",
			hello.frame.proto === COLLAB_PROTO && hello.frame.name === "OMP Desktop" && hello.frame.writeToken === encodeBase64Url(writeToken),
			`proto=${hello.frame.proto} peer=${peer}`,
		);
		const snapshotEntries: SessionEntry[] = [
			{
				type: "message",
				id: "e1",
				parentId: null,
				timestamp: new Date().toISOString(),
				message: { role: "user", content: "earlier question", timestamp: Date.now() },
			},
			assistantEntry("e2", "earlier answer"),
			{
				type: "custom_message",
				id: "e3",
				parentId: "e2",
				timestamp: new Date().toISOString(),
				customType: "collab-prompt",
				content: "guest prompt",
				details: { from: "someone" },
				display: true,
			},
		];
		await sendHost(peer, {
			t: "welcome",
			proto: COLLAB_PROTO,
			header: { type: "session", id: "mock-session", timestamp: new Date().toISOString(), cwd: "C:\\mock" },
			state: hostState(false),
			agents: [{ id: "main", displayName: "main", kind: "main", status: "idle", hasSessionFile: true, createdAt: 0, lastActivity: 0 }],
			entryCount: snapshotEntries.length,
		});
		await sendHost(peer, { t: "snapshot-chunk", entries: snapshotEntries.slice(0, 2), final: false });
		await sendHost(peer, { t: "snapshot-chunk", entries: snapshotEntries.slice(2), final: true });
		const live = await client.whenLive();
		check(
			"snapshot applied",
			live.entries.length === 3 && live.messages.length === 2 && live.state?.model?.id === "mock-1" && !live.readOnly && live.agents.length === 1,
			`entries=${live.entries.length} messages=${live.messages.length} readOnly=${live.readOnly}`,
		);

		// ── Prompt with image → streamed reply ───────────────────────────
		client.prompt("hello", [{ type: "image", data: PIXEL_PNG, mimeType: "image/png" }]);
		const prompt = await expectGuest("prompt");
		check("prompt text+image", prompt.frame.text === "hello" && prompt.frame.images?.length === 1);
		const streamed: string[] = [];
		const offStream = client.onChange(() => {
			const stream = client?.getSnapshot().stream;
			const block = stream?.content[0];
			const text = block?.type === "text" ? block.text : "";
			if (text && streamed.at(-1) !== text) streamed.push(text);
		});
		await sendHost(peer, { t: "event", event: { type: "agent_start" } });
		await sendHost(peer, { t: "state", state: hostState(true) });
		for (const text of ["He", "Hello", "Hello wor"]) {
			const message = (assistantEntry("x", text) as Extract<SessionEntry, { type: "message" }>).message;
			await sendHost(peer, { t: "event", event: { type: "message_update", message } });
		}
		const finalEntry = assistantEntry("e4", "Hello world");
		const finalMessage = (finalEntry as Extract<SessionEntry, { type: "message" }>).message;
		await sendHost(peer, { t: "event", event: { type: "message_end", message: finalMessage } });
		await sendHost(peer, { t: "entry", entry: finalEntry });
		await sendHost(peer, { t: "event", event: { type: "agent_end" } });
		await sendHost(peer, { t: "state", state: hostState(false) });
		const idle = await until(client, "reply committed", s => s.entries.length === 4 && !s.working && s.state?.isStreaming === false);
		offStream();
		check(
			"stream → entry",
			streamed.join("|") === "He|Hello|Hello wor|Hello world" && idle.stream === null && idle.messages.length === 3,
			`streamed=${streamed.join("|")}`,
		);

		// ── ui-request → ui-response ──────────────────────────────────────
		await sendHost(peer, { t: "ui-request", request: { kind: "select", reqId: 7, title: "Pick a color", options: ["Red", { label: "Blue" }] } });
		const asked = await until(client, "ui-request", s => s.uiRequests.length === 1);
		client.answerUiRequest(asked.uiRequests[0]?.reqId ?? -1, "Blue");
		const response = await expectGuest("ui-response");
		check("ui-request/ui-response", response.frame.reqId === 7 && response.frame.value === "Blue" && client.getSnapshot().uiRequests.length === 0);
		await sendHost(peer, { t: "ui-request-end", reqId: 7 });

		// ── abort, agent-cmd ─────────────────────────────────────────────
		client.abort();
		await expectGuest("abort");
		check("abort frame", true);
		client.agentCmd("chat", "sub-1", "ping");
		const agentCmd = await expectGuest("agent-cmd");
		check("agent-cmd", agentCmd.frame.cmd === "chat" && agentCmd.frame.agentId === "sub-1" && agentCmd.frame.text === "ping");

		// ── fetch-transcript round trip ───────────────────────────────────
		const pending = client.fetchTranscript("sub-1", 0);
		const fetch = await expectGuest("fetch-transcript");
		const jsonl = `${JSON.stringify({ type: "session", id: "sub" })}\n${JSON.stringify(assistantEntry("s1", "sub reply"))}\n{"type":"mess`;
		await sendHost(peer, { t: "transcript", reqId: fetch.frame.reqId, text: jsonl, newSize: jsonl.length });
		const transcript = await pending;
		const decision = decideTranscriptPoll(transcript, "");
		check(
			"fetch-transcript",
			fetch.frame.agentId === "sub-1" && decision.action === "advance" && decision.fresh.length === 1 && decision.carry === '{"type":"mess',
			`action=${decision.action}`,
		);

		// ── subagent seed (bridge `subagents.get`): live beats seeded, re-seed after welcome ──
		const progressFrame = (id: string, tokens: number): SubagentProgressPayload => ({
			index: 0,
			agent: "task",
			task: "t",
			progress: {
				index: 0,
				id,
				agent: "task",
				status: "running",
				task: "t",
				recentTools: [],
				recentOutput: [],
				toolCount: 0,
				requests: 0,
				tokens,
				cost: 0,
				durationMs: 0,
			},
		});
		const lifecycleFrame = (id: string, status: SubagentLifecyclePayload["status"]): SubagentLifecyclePayload => ({ id, agent: "task", status, index: 0 });
		const tokensOf = (snap: GuestSnapshot, id: string): number | undefined => snap.progress.get(id)?.progress.tokens;
		await sendHost(peer, { t: "bus", channel: "task:subagent:progress", data: progressFrame("live-first", 2) });
		await until(client, "live progress", s => tokensOf(s, "live-first") === 2);
		const firstWelcome = client.welcomeCount;
		client.seedSubagents(
			firstWelcome,
			[progressFrame("live-first", 1), progressFrame("seed-first", 1)],
			[lifecycleFrame("seed-first", "completed")],
		);
		let snap = client.getSnapshot();
		check(
			"seed fills only missing ids",
			tokensOf(snap, "live-first") === 2 && tokensOf(snap, "seed-first") === 1 && snap.lifecycle.get("seed-first")?.status === "completed",
			`live-first=${tokensOf(snap, "live-first")} seed-first=${tokensOf(snap, "seed-first")}`,
		);
		await sendHost(peer, { t: "bus", channel: "task:subagent:progress", data: progressFrame("seed-first", 3) });
		await sendHost(peer, { t: "bus", channel: "task:subagent:lifecycle", data: lifecycleFrame("seed-first", "failed") });
		snap = await until(client, "live replaces seed", s => s.lifecycle.get("seed-first")?.status === "failed");
		check("live frame replaces seeded entry", tokensOf(snap, "seed-first") === 3, `seed-first=${tokensOf(snap, "seed-first")}`);
		await sendHost(peer, {
			t: "welcome",
			proto: COLLAB_PROTO,
			header: { type: "session", id: "mock-session", timestamp: new Date().toISOString(), cwd: "C:\\mock" },
			state: hostState(false),
			agents: [],
			entryCount: 0,
		});
		snap = await until(client, "re-welcome", () => client?.welcomeCount === firstWelcome + 1);
		client.seedSubagents(firstWelcome, [progressFrame("stale", 1)], []);
		const afterStale = client.getSnapshot();
		client.seedSubagents(client.welcomeCount, [progressFrame("seed-first", 1)], [lifecycleFrame("seed-first", "completed")]);
		const reseeded = client.getSnapshot();
		check(
			"welcome clears maps; stale seed dropped; re-seed applies",
			snap.progress.size === 0 &&
				snap.lifecycle.size === 0 &&
				afterStale.progress.size === 0 &&
				tokensOf(reseeded, "seed-first") === 1 &&
				reseeded.lifecycle.get("seed-first")?.status === "completed",
			`afterWelcome=${snap.progress.size} afterStale=${afterStale.progress.size} reseeded=${tokensOf(reseeded, "seed-first")}`,
		);

		// ── error notice, bye ─────────────────────────────────────────────
		await sendHost(peer, { t: "error", message: "mock failure" });
		await until(client, "error notice", s => s.notices.some(n => n.level === "error" && n.message === "mock failure"));
		check("error → notice", true);
		await sendHost(peer, { t: "bye", reason: "host ended the session" });
		const ended = await until(client, "bye", s => s.phase === "ended");
		check("bye → ended", ended.endedReason === "host ended the session");
	} catch (err) {
		check("exception", false, err instanceof Error ? err.message : String(err));
	} finally {
		client?.close();
		host.close(1000);
	}
	return { passed: checks.every(c => c.ok), checks, elapsedMs: Date.now() - started };
}
