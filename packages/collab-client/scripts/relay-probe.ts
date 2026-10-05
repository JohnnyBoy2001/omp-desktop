/**
 * Relay throughput probe (no omp session, no LLM): hosts a throwaway room on the
 * relay with a random key, attaches a guest `CollabSocket`, and replays an omp-like
 * streaming burst — one `message_update` event per token, each carrying the FULL
 * accumulated message (O(n²) bytes) — through a host send queue that mirrors omp's
 * relay-client (64 KiB bufferedAmount backpressure, 256-frame queue limit).
 *
 *   npx tsx scripts/relay-probe.ts [--relay wss://my.omp.sh] [--rate 175] [--tokens 900] [--fixed 0] [--no-guest]
 *
 * --fixed N sends constant N-byte text instead of the growing message. Nothing secret is printed
 * (room key never leaves memory; room id is random and discarded).
 */

import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { importRoomKey, seal } from "../src/codec.ts";
import { encodeBase64Url, packEnvelope } from "../src/link.ts";
import { CollabSocket } from "../src/socket.ts";
import { DEFAULT_RELAY_URL, type HostFrame } from "../src/wire.ts";

const { values: args } = parseArgs({
	options: {
		relay: { type: "string", default: DEFAULT_RELAY_URL },
		rate: { type: "string", default: "175" },
		tokens: { type: "string", default: "900" },
		fixed: { type: "string", default: "0" },
		"no-guest": { type: "boolean", default: false },
	},
});
const RATE = Number(args.rate);
const TOKENS = Number(args.tokens);
const FIXED = Number(args.fixed);
const WS_BACKPRESSURE_THRESHOLD = 64 * 1024;
const MAX_PENDING_SENDS = 256;

const roomId = encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)));
const key = await importRoomKey(crypto.getRandomValues(new Uint8Array(32)));
const roomUrl = `${args.relay}/r/${roomId}`;
const t0 = performance.now();
const now = (): number => performance.now() - t0;

const host = new WebSocket(`${roomUrl}?role=host`);
host.binaryType = "arraybuffer";
const hostOpen = Promise.withResolvers<void>();
host.onopen = () => hostOpen.resolve();
host.onclose = event => console.log(`host closed code=${event.code} at ${now().toFixed(0)} ms`);
const peerJoined = Promise.withResolvers<void>();
host.onmessage = event => {
	if (typeof event.data === "string" && event.data.includes("peer-joined")) peerJoined.resolve();
};
await hostOpen.promise;
console.log(`host open in ${now().toFixed(0)} ms`);

const sentAt = new Map<number, number>();
const received: { seq: number; at: number; bytes: number }[] = [];
let guest: CollabSocket | null = null;
if (!args["no-guest"]) {
	guest = new CollabSocket({ wsUrl: roomUrl, key });
	guest.onFrame = (frame: HostFrame) => {
		if (frame.t !== "event" || frame.event.type !== "message_update") return;
		const seq = frame.event.message.timestamp;
		const content = frame.event.message.role === "assistant" ? frame.event.message.content[0] : undefined;
		received.push({ seq, at: now(), bytes: content?.type === "text" ? content.text.length : 0 });
	};
	guest.connect();
	await peerJoined.promise;
	console.log(`guest joined at ${now().toFixed(0)} ms`);
}

// Producer: TOKENS frames at RATE/s into an unbounded queue; record the depth omp would have hit.
const queue: { seq: number; frame: HostFrame }[] = [];
let produced = 0;
let maxQueue = 0;
let overflowAt: number | null = null;
const words = "lorem ipsum dolor sit amet consectetur adipiscing elit ".repeat(4000);
const produceStart = now();
const producer = setInterval(() => {
	const due = Math.min(TOKENS, Math.floor(((now() - produceStart) / 1000) * RATE));
	while (produced < due) {
		produced++;
		const text = FIXED > 0 ? "x".repeat(FIXED) : words.slice(0, produced * 4);
		queue.push({
			seq: produced,
			frame: {
				t: "event",
				event: {
					type: "message_update",
					message: {
						role: "assistant",
						content: [{ type: "text", text }],
						model: "probe",
						usage: { input: 0, output: produced, cacheRead: 0, cacheWrite: 0, totalTokens: produced, cost: { total: 0 } },
						stopReason: "stop",
						timestamp: produced,
					},
				},
			},
		});
	}
	maxQueue = Math.max(maxQueue, queue.length);
	if (overflowAt === null && queue.length >= MAX_PENDING_SENDS) overflowAt = now();
	if (produced >= TOKENS) clearInterval(producer);
}, 2);

// Pump: one frame at a time, only while bufferedAmount < 64 KiB (omp relay-client semantics).
let sentBytes = 0;
while (produced < TOKENS || queue.length > 0) {
	const next = queue[0];
	if (!next || host.bufferedAmount >= WS_BACKPRESSURE_THRESHOLD) {
		await sleep(2);
		continue;
	}
	queue.shift();
	const envelope = packEnvelope(0, await seal(key, next.frame));
	sentBytes += envelope.byteLength;
	sentAt.set(next.seq, now());
	host.send(envelope);
}
const lastSentAt = now();
while (host.bufferedAmount > 0) await sleep(5);
const drainedAt = now();
if (guest) {
	const deadline = now() + 60_000;
	while (received.length < TOKENS && now() < deadline) await sleep(20);
}
const doneAt = now();

const produceSecs = TOKENS / RATE;
console.log(
	`produced ${TOKENS} frames over ${produceSecs.toFixed(1)} s (${RATE}/s), ${(sentBytes / 1024).toFixed(0)} KiB sealed` +
		` (avg ${(sentBytes / TOKENS / 1024).toFixed(1)} KiB/frame)`,
);
console.log(
	`host: last ws.send at ${((lastSentAt - produceStart) / 1000).toFixed(2)} s, socket drained at ${((drainedAt - produceStart) / 1000).toFixed(2)} s;` +
		` max queue ${maxQueue} (omp limit ${MAX_PENDING_SENDS}) → ${overflowAt === null ? "NO overflow" : `omp would FAIL at ${((overflowAt - produceStart) / 1000).toFixed(2)} s`}`,
);
console.log(`host upload ≈ ${(sentBytes / 1024 / ((drainedAt - produceStart) / 1000)).toFixed(0)} KiB/s`);
if (guest) {
	const latencies = received.map(r => r.at - (sentAt.get(r.seq) ?? r.at)).sort((a, b) => a - b);
	const pct = (p: number): string => (latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))] ?? NaN).toFixed(0);
	const first = received[0]?.at ?? doneAt;
	const last = received.at(-1)?.at ?? doneAt;
	console.log(
		`guest: received ${received.length}/${TOKENS} in order=${received.every((r, i) => i === 0 || r.seq > (received[i - 1]?.seq ?? 0))}` +
			` span ${((last - first) / 1000).toFixed(2)} s (${(received.length / Math.max(0.001, (last - first) / 1000)).toFixed(0)} frames/s);` +
			` send→receive latency p50 ${pct(0.5)} ms p90 ${pct(0.9)} ms max ${pct(1)} ms`,
	);
	guest.close();
}
host.close(1000);
setTimeout(() => process.exit(0), 200);
