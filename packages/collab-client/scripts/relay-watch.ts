/**
 * Relay connection watcher (no omp session, no LLM): keeps one throwaway host room plus a raw
 * guest open on the Collab relay next to four control WebSockets (two behind Cloudflare, two
 * not), reconnects every link after a drop, and times TCP connects to every host every 30 s.
 * Each drop is written to JSONL; on exit a summary correlates relay-host drops with the other
 * targets and prints a verdict (local-network / cloudflare-edge / relay-side / inconclusive).
 *
 *   npm run watch-relay -- [--duration <minutes>] [--out <file>] [--relay wss://my.omp.sh] [--relay-idle]
 *
 * Exactly one host room per run (a new one only after the relay refused the old one for 150 s).
 * The room id and key never leave memory; logs carry only the relay origin and a room ordinal.
 */

import { lookup } from "node:dns/promises";
import { createWriteStream, mkdirSync } from "node:fs";
import { connect as tcpConnect } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { importRoomKey, seal } from "../src/codec.ts";
import { encodeBase64Url, packEnvelope } from "../src/link.ts";
import { DEFAULT_RELAY_URL, type HostFrame } from "../src/wire.ts";

const { values: args } = parseArgs({
	options: {
		duration: { type: "string" },
		out: { type: "string" },
		relay: { type: "string", default: DEFAULT_RELAY_URL },
		"relay-idle": { type: "boolean", default: false },
	},
});

const KEEPALIVE_MS = 15_000;
/** A target that answers keepalives is "silent" after two missed rounds plus slack. */
const GAP_MS = 2 * KEEPALIVE_MS + 5_000;
/** An open that survives this long counts as a successful (re)connect; resets the backoff. */
const STABLE_MS = 2_000;
const TCP_EVERY_MS = 30_000;
const TCP_TIMEOUT_MS = 10_000;
const CORRELATE_MS = 5_000;
/** Guest room-closed/close events are attributed to the last host drop only within this window. */
const GUEST_ATTRIBUTION_MS = 120_000;
/** omp-like host policy: retry the same room while the relay answers 4009, then take a new room. */
const HOST_REFUSAL_LIMIT_MS = 150_000;
const BACKOFF_BASE_MS = 1_000;
const RELAY_BACKOFF_MAX_MS = 5_000;
const CONTROL_BACKOFF_MAX_MS = 30_000;

const durationMin = args.duration === undefined ? null : Number(args.duration);
if (durationMin !== null && !(durationMin > 0)) {
	console.error(`--duration must be a positive number of minutes, got ${args.duration}`);
	process.exit(2);
}
const relayBase = args.relay.replace(/\/+$/, "");
const relayUrl = new URL(relayBase);
if (relayUrl.protocol !== "wss:" && relayUrl.protocol !== "ws:") {
	console.error(`--relay must be a ws:// or wss:// URL, got ${relayUrl.protocol}`);
	process.exit(2);
}
const relayOrigin = `${relayUrl.protocol}//${relayUrl.host}`;
const relayIdle = args["relay-idle"];
const wsProto: object = WebSocket.prototype;
const wsPingAvailable = "ping" in wsProto && typeof wsProto.ping === "function";

const startedAt = Date.now();
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const outPath = resolve(
	args.out ??
		join(repoRoot, ".spike-tmp", "relay-watch", `${new Date(startedAt).toISOString().replaceAll(":", "-")}.jsonl`),
);
mkdirSync(dirname(outPath), { recursive: true });
const out = createWriteStream(outPath, { flags: "a" });

// ---------------------------------------------------------------------------------------------
// Output. Every line is scrubbed of room ids and `/r/<id>` paths before it is written or printed.

type Fields = Record<string, unknown>;
type Timer = NodeJS.Timeout;

const roomIds: string[] = [];

function scrub(text: string): string {
	let result = text;
	for (const id of roomIds) result = result.replaceAll(id, "<room>");
	return result.replace(/\/r\/[A-Za-z0-9_-]+/g, "/r/<room>");
}

function consoleLine(ts: string, target: string, event: string, fields: Fields): string {
	const parts = [ts.slice(11, 23), target.padEnd(14), event];
	for (const [key, value] of Object.entries(fields)) {
		if (value === undefined || value === null || typeof value === "object") continue;
		const text = String(value);
		parts.push(`${key}=${/[\s"=]/.test(text) ? JSON.stringify(text) : text}`);
	}
	return parts.join(" ");
}

function record(target: string, event: string, fields: Fields = {}, quiet = false): void {
	const ts = new Date().toISOString();
	out.write(`${scrub(JSON.stringify({ ts, target, event, ...fields }))}\n`);
	if (!quiet) console.log(scrub(consoleLine(ts, target, event, fields)));
}

function median(values: number[]): number | null {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? (sorted[mid] ?? null) : Math.round(((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2);
}

// ---------------------------------------------------------------------------------------------
// Watched sockets.

type Group = "relay" | "cloudflare" | "non-cloudflare";
/** drop: a live link closed; kicked: closed as a consequence of another link (guest 4001);
 * refused: closed with a refusal code (host 4009, guest 4004); failed: never opened, or a reconnect
 * that closed again before it was stable (part of the ongoing outage, not a new drop). */
type CloseKind = "drop" | "kicked" | "refused" | "failed" | "shutdown";

interface DropRecord {
	target: string;
	group: Group;
	at: number;
}

interface Reconnect {
	downMs: number;
	refusedCount: number;
	refusedForMs: number | null;
}

interface TargetSpec {
	name: string;
	group: Group;
	url(): string;
	backoffMaxMs: number;
	/** Whether the target answers keepalives (or receives the host's), so silence means something. */
	expectReplies: boolean;
	refusedCodes?: Record<number, true>;
	kickedCodes?: Record<number, true>;
	keepalive?(ws: WebSocket): void | Promise<void>;
	onText?(text: string): void;
	onOpen?(): void;
	onStable?(reconnect: Reconnect | null): void;
	/** Returns a delay override (ms) for the next attempt, or undefined for the normal backoff. */
	onClosed?(kind: CloseKind, code: number, reason: string, uptimeMs: number | null): number | undefined;
}

const drops: DropRecord[] = [];
let stopping = false;

class Watched {
	readonly spec: TargetSpec;
	ws: WebSocket | null = null;
	started = false;
	opens = 0;
	failed = 0;
	refused = 0;
	kicked = 0;
	gaps = 0;
	dropUptimes: number[] = [];
	#attempt = 0;
	#connectAt = 0;
	#openAt: number | null = null;
	#lastRecvAt = 0;
	#gapOpen = false;
	#downSince: number | null = null;
	#downAttempts = 0;
	#refusedSinceDown = 0;
	#firstRefusedAt: number | null = null;
	#retryTimer: Timer | undefined;
	#stableTimer: Timer | undefined;
	#keepaliveSeq = 0;

	constructor(spec: TargetSpec) {
		this.spec = spec;
	}

	get name(): string {
		return this.spec.name;
	}

	get openSinceMs(): number | null {
		return this.#openAt === null ? null : Date.now() - this.#openAt;
	}

	/** Refusal tracking for the current outage (host 4009 window). */
	get refusal(): { count: number; firstAt: number | null } {
		return { count: this.#refusedSinceDown, firstAt: this.#firstRefusedAt };
	}

	resetRefusalWindow(): void {
		this.#firstRefusedAt = null;
	}

	start(): void {
		if (this.started) return;
		this.started = true;
		this.#connect();
	}

	#connect(): void {
		if (stopping) return;
		this.#connectAt = Date.now();
		this.#openAt = null;
		let ws: WebSocket;
		try {
			ws = new WebSocket(this.spec.url());
		} catch (error) {
			const errorName = error instanceof Error ? error.name : "error";
			record(this.name, "close", { kind: "failed", drop: false, error: errorName, attempt: this.#attempt });
			this.#scheduleRetry(undefined);
			return;
		}
		ws.binaryType = "arraybuffer";
		this.ws = ws;
		ws.onopen = () => {
			if (this.ws !== ws) return;
			const now = Date.now();
			this.#openAt = now;
			this.#lastRecvAt = now;
			this.#gapOpen = false;
			this.opens++;
			record(this.name, "open", { connectMs: now - this.#connectAt, attempt: this.#attempt });
			this.spec.onOpen?.();
			this.#stableTimer = setTimeout(() => this.#onStable(ws), STABLE_MS);
		};
		ws.onmessage = event => {
			if (this.ws !== ws) return;
			const now = Date.now();
			if (this.#gapOpen) {
				this.#gapOpen = false;
				record(this.name, "msg-resume", { silentMs: now - this.#lastRecvAt });
			}
			this.#lastRecvAt = now;
			if (typeof event.data === "string") this.spec.onText?.(event.data);
		};
		ws.onclose = event => {
			if (this.ws !== ws) return;
			this.#onClose(event.code, event.reason, event.wasClean);
		};
	}

	#onStable(ws: WebSocket): void {
		this.#stableTimer = undefined;
		if (this.ws !== ws || this.#openAt === null) return;
		this.#attempt = 0;
		let reconnect: Reconnect | null = null;
		if (this.#downSince !== null) {
			reconnect = {
				downMs: this.#openAt - this.#downSince,
				refusedCount: this.#refusedSinceDown,
				refusedForMs: this.#firstRefusedAt === null ? null : this.#openAt - this.#firstRefusedAt,
			};
			record(this.name, "reconnect", { ...reconnect, attempts: this.#downAttempts });
		}
		this.#downSince = null;
		this.#downAttempts = 0;
		this.#refusedSinceDown = 0;
		this.#firstRefusedAt = null;
		this.spec.onStable?.(reconnect);
	}

	#onClose(code: number, reason: string, wasClean: boolean): void {
		const now = Date.now();
		const opened = this.#openAt !== null;
		const uptimeMs = this.#openAt === null ? null : now - this.#openAt;
		const unstableReconnect = this.#stableTimer !== undefined && this.#downSince !== null;
		this.ws = null;
		this.#openAt = null;
		clearTimeout(this.#stableTimer);
		this.#stableTimer = undefined;
		let kind: CloseKind;
		if (this.spec.refusedCodes?.[code]) kind = "refused";
		else if (this.spec.kickedCodes?.[code]) kind = "kicked";
		else if (!opened || unstableReconnect) kind = "failed";
		else kind = "drop";
		if (kind === "refused") {
			this.refused++;
			this.#refusedSinceDown++;
			this.#firstRefusedAt ??= now;
		} else if (kind === "kicked") this.kicked++;
		else if (kind === "failed") this.failed++;
		else {
			this.dropUptimes.push(uptimeMs ?? 0);
			drops.push({ target: this.name, group: this.spec.group, at: now });
		}
		this.#downSince ??= now;
		this.#downAttempts++;
		const fields: Fields = {
			kind,
			drop: kind === "drop",
			code,
			reason,
			wasClean,
			uptimeMs,
			attempt: this.#attempt,
			refusedCount: kind === "refused" ? this.#refusedSinceDown : undefined,
			refusedForMs: kind === "refused" && this.#firstRefusedAt !== null ? now - this.#firstRefusedAt : undefined,
		};
		const override = this.spec.onClosed?.(kind, code, reason, uptimeMs);
		const delayMs = this.#scheduleRetry(override);
		record(this.name, kind === "refused" ? "refused" : "close", { ...fields, delayMs });
	}

	#scheduleRetry(override: number | undefined): number {
		const delayMs = override ?? Math.min(BACKOFF_BASE_MS * 2 ** this.#attempt, this.spec.backoffMaxMs);
		this.#attempt++;
		this.#retryTimer = setTimeout(() => {
			this.#retryTimer = undefined;
			this.#connect();
		}, delayMs);
		return delayMs;
	}

	/** Keepalive tick: send, then flag a silent target once per gap. */
	tick(): void {
		const ws = this.ws;
		if (!ws || ws.readyState !== WebSocket.OPEN) return;
		if ("ping" in ws && typeof ws.ping === "function") ws.ping();
		this.#keepaliveSeq++;
		try {
			const sent = this.spec.keepalive?.(ws);
			if (sent instanceof Promise) sent.catch(() => {});
		} catch {
			// socket closing; the close handler reports it
		}
		const silentMs = Date.now() - this.#lastRecvAt;
		if (this.spec.expectReplies && !this.#gapOpen && silentMs > GAP_MS) {
			this.#gapOpen = true;
			this.gaps++;
			record(this.name, "msg-gap", { silentMs, uptimeMs: this.openSinceMs });
		}
	}

	get keepaliveSeq(): number {
		return this.#keepaliveSeq;
	}

	stop(): void {
		clearTimeout(this.#retryTimer);
		clearTimeout(this.#stableTimer);
		this.#retryTimer = undefined;
		this.#stableTimer = undefined;
		const ws = this.ws;
		this.ws = null;
		if (!ws) return;
		record(this.name, "close", { kind: "shutdown", drop: false, uptimeMs: this.openSinceMs }, true);
		ws.onopen = ws.onmessage = ws.onclose = null;
		try {
			ws.close(1000);
		} catch {
			// already closing
		}
	}
}

// ---------------------------------------------------------------------------------------------
// Relay host + guest (one throwaway room, random key).

const key = await importRoomKey(crypto.getRandomValues(new Uint8Array(32)));
let roomId = "";
let roomOrdinal = 0;
function newRoom(): void {
	roomId = encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)));
	roomIds.push(roomId);
	roomOrdinal++;
}
newRoom();

interface HostDrop {
	at: number;
	room: number;
	uptimeMs: number | null;
	code: number;
	reason: string;
	downMs: number | null;
	refusedCount: number;
	refusedForMs: number | null;
	rotated: boolean;
	guestRoomClosedMs: number | null;
	guestClosedMs: number | null;
	guestCloseCode: number | null;
}
const hostDrops: HostDrop[] = [];
const KEEPALIVE_FRAME: HostFrame = { t: "agents", agents: [] };

const host: Watched = new Watched({
	name: "relay-host",
	group: "relay",
	url: () => `${relayBase}/r/${roomId}?role=host`,
	backoffMaxMs: RELAY_BACKOFF_MAX_MS,
	expectReplies: false,
	refusedCodes: { 4009: true },
	keepalive: relayIdle
		? undefined
		: async ws => {
				// Broadcast (peer 0) a sealed, harmless frame so the guest sees host→relay→guest traffic.
				const envelope = packEnvelope(0, await seal(key, KEEPALIVE_FRAME));
				if (ws.readyState === WebSocket.OPEN) ws.send(envelope);
			},
	onText: text => {
		const message = parseControl(text);
		if (message) record("relay-host", "msg", { msg: message.t, peer: message.peer, room: roomOrdinal });
	},
	onOpen: () => {
		if (!guest.started) setTimeout(() => guest.start(), 500);
	},
	onStable: reconnect => {
		const last = hostDrops.at(-1);
		if (last && last.downMs === null && reconnect !== null) {
			last.downMs = reconnect.downMs;
			last.refusedCount = reconnect.refusedCount;
			last.refusedForMs = reconnect.refusedForMs ?? last.refusedForMs;
		}
	},
	onClosed: (kind, code, reason, uptimeMs) => {
		if (kind === "drop") {
			hostDrops.push({
				at: Date.now(),
				room: roomOrdinal,
				uptimeMs,
				code,
				reason,
				downMs: null,
				refusedCount: 0,
				refusedForMs: null,
				rotated: false,
				guestRoomClosedMs: null,
				guestClosedMs: null,
				guestCloseCode: null,
			});
			return undefined;
		}
		if (kind !== "refused") return undefined;
		const refusal = host.refusal;
		if (refusal.firstAt === null || Date.now() - refusal.firstAt < HOST_REFUSAL_LIMIT_MS) return undefined;
		const last = hostDrops.at(-1);
		if (last) {
			last.rotated = true;
			last.refusedForMs = Date.now() - refusal.firstAt;
		}
		const fromRoom = roomOrdinal;
		newRoom();
		host.resetRefusalWindow();
		record("relay-host", "rotate", { fromRoom, toRoom: roomOrdinal, refusedCount: refusal.count });
		return BACKOFF_BASE_MS;
	},
});

const guest: Watched = new Watched({
	name: "relay-guest",
	group: "relay",
	url: () => `${relayBase}/r/${roomId}?role=guest`,
	backoffMaxMs: RELAY_BACKOFF_MAX_MS,
	expectReplies: !relayIdle,
	refusedCodes: { 4004: true },
	kickedCodes: { 4001: true },
	onText: text => {
		const message = parseControl(text);
		if (!message) return;
		const last = hostDrops.at(-1);
		const since = last ? Date.now() - last.at : null;
		if (message.t === "room-closed" && last && last.guestRoomClosedMs === null && since !== null && since <= GUEST_ATTRIBUTION_MS) {
			last.guestRoomClosedMs = since;
		}
		record("relay-guest", "msg", {
			msg: message.t,
			sinceHostDropMs: since,
			hostOpen: host.openSinceMs !== null,
			room: roomOrdinal,
		});
	},
	onClosed: (kind, code) => {
		const last = hostDrops.at(-1);
		const since = last ? Date.now() - last.at : null;
		if (last && last.guestClosedMs === null && since !== null && since <= GUEST_ATTRIBUTION_MS && (kind === "drop" || kind === "kicked")) {
			last.guestClosedMs = since;
			last.guestCloseCode = code;
		}
		if (since !== null && (kind === "drop" || kind === "kicked")) record("relay-guest", "host-drop-lag", { sinceHostDropMs: since, code }, true);
		return undefined;
	},
});

function parseControl(text: string): { t: string; peer?: number } | null {
	try {
		const parsed: unknown = JSON.parse(text);
		if (parsed && typeof parsed === "object" && "t" in parsed && typeof parsed.t === "string") {
			const peer = "peer" in parsed && typeof parsed.peer === "number" ? parsed.peer : undefined;
			return { t: parsed.t, peer };
		}
	} catch {
		// not JSON
	}
	return null;
}

// ---------------------------------------------------------------------------------------------
// Controls.

function control(name: string, group: Group, url: string, keepalive: (ws: WebSocket, seq: number) => void): Watched {
	const watched: Watched = new Watched({
		name,
		group,
		url: () => url,
		backoffMaxMs: CONTROL_BACKOFF_MAX_MS,
		expectReplies: true,
		keepalive: ws => keepalive(ws, watched.keepaliveSeq),
	});
	return watched;
}

const echo = (ws: WebSocket, seq: number): void => ws.send(`relay-watch ${seq}`);
const controls = [
	control("cf-kraken", "cloudflare", "wss://ws.kraken.com/v2", (ws, seq) =>
		ws.send(JSON.stringify({ method: "ping", req_id: seq })),
	),
	control("cf-blockchain", "cloudflare", "wss://ws.blockchain.info/inv", ws => ws.send('{"op":"ping"}')),
	control("fly-echo", "non-cloudflare", "wss://echo.websocket.org", echo),
	control("aws-postman", "non-cloudflare", "wss://ws.postman-echo.com/raw", echo),
];
const targets = [host, guest, ...controls];

// ---------------------------------------------------------------------------------------------
// TCP baseline.

const tcpHosts: { name: string; port: number }[] = [
	{ name: relayUrl.hostname, port: Number(relayUrl.port) || (relayUrl.protocol === "wss:" ? 443 : 80) },
	{ name: "ws.kraken.com", port: 443 },
	{ name: "ws.blockchain.info", port: 443 },
	{ name: "echo.websocket.org", port: 443 },
	{ name: "ws.postman-echo.com", port: 443 },
];

type TcpResult = { ip?: string; port: number; dnsMs?: number; connectMs?: number; error?: string };

async function tcpTime(hostName: string, port: number): Promise<TcpResult> {
	const dnsStart = performance.now();
	let address: string;
	try {
		({ address } = await lookup(hostName));
	} catch (error) {
		const code = error instanceof Error && "code" in error ? String(error.code) : "failed";
		return { port, error: `dns:${code}` };
	}
	const dnsMs = Math.round(performance.now() - dnsStart);
	const { promise, resolve: settle } = Promise.withResolvers<TcpResult>();
	const connectStart = performance.now();
	const socket = tcpConnect({ host: address, port });
	const timer = setTimeout(() => settle({ ip: address, port, dnsMs, error: "timeout" }), TCP_TIMEOUT_MS);
	socket.once("connect", () => settle({ ip: address, port, dnsMs, connectMs: Math.round(performance.now() - connectStart) }));
	socket.once("error", (error: NodeJS.ErrnoException) => settle({ ip: address, port, dnsMs, error: error.code ?? "error" }));
	try {
		return await promise;
	} finally {
		clearTimeout(timer);
		socket.destroy();
	}
}

async function tcpRound(): Promise<void> {
	const results = await Promise.all(tcpHosts.map(async target => ({ target, fields: await tcpTime(target.name, target.port) })));
	if (stopping) return;
	const parts: string[] = [];
	for (const { target, fields } of results) {
		record(`tcp:${target.name}`, "tcp", fields, true);
		parts.push(`${target.name}=${fields.error ?? `${fields.connectMs}ms`}`);
	}
	console.log(`${new Date().toISOString().slice(11, 23)} tcp            ${parts.join(" ")}`);
}

// ---------------------------------------------------------------------------------------------
// Summary + verdict.

type DropClass = "local-network" | "cloudflare-edge" | "relay-side" | "inconclusive";

function classify(cloudflare: boolean, nonCloudflare: boolean): DropClass {
	if (cloudflare && nonCloudflare) return "local-network";
	if (cloudflare) return "cloudflare-edge";
	if (nonCloudflare) return "inconclusive";
	return "relay-side";
}

type TargetSummary = {
	target: string;
	group: Group;
	opens: number;
	drops: number;
	medianUptimeMs: number | null;
	refused: number;
	kicked: number;
	failedConnects: number;
	msgGaps: number;
	openNowMs: number | null;
};

type RelayDropSummary = {
	at: string;
	room: number;
	uptimeMs: number | null;
	code: number;
	reason: string;
	downMs: number | null;
	refusedCount: number;
	refusedForMs: number | null;
	rotated: boolean;
	guestRoomClosedMs: number | null;
	guestClosedMs: number | null;
	guestCloseCode: number | null;
	alsoDropped: { target: string; group: Group; offsetMs: number }[];
	class: DropClass;
};

type Summary = {
	why: string;
	runMs: number;
	rooms: number;
	perTarget: TargetSummary[];
	relayDrops: RelayDropSummary[];
	classCounts: Partial<Record<DropClass, number>>;
	verdict: DropClass | "no-relay-drops";
};

function buildSummary(why: string): Summary {
	const perTarget = targets.map(target => ({
		target: target.name,
		group: target.spec.group,
		opens: target.opens,
		drops: target.dropUptimes.length,
		medianUptimeMs: median(target.dropUptimes),
		refused: target.refused,
		kicked: target.kicked,
		failedConnects: target.failed,
		msgGaps: target.gaps,
		openNowMs: target.openSinceMs,
	}));
	const relayDrops = hostDrops.map(drop => {
		const alsoDropped = drops
			.filter(other => other.target !== "relay-host" && Math.abs(other.at - drop.at) <= CORRELATE_MS)
			.map(other => ({ target: other.target, group: other.group, offsetMs: other.at - drop.at }));
		const dropClass = classify(
			alsoDropped.some(other => other.group === "cloudflare"),
			alsoDropped.some(other => other.group === "non-cloudflare"),
		);
		return {
			at: new Date(drop.at).toISOString(),
			room: drop.room,
			uptimeMs: drop.uptimeMs,
			code: drop.code,
			reason: drop.reason,
			downMs: drop.downMs,
			refusedCount: drop.refusedCount,
			refusedForMs: drop.refusedForMs,
			rotated: drop.rotated,
			guestRoomClosedMs: drop.guestRoomClosedMs,
			guestClosedMs: drop.guestClosedMs,
			guestCloseCode: drop.guestCloseCode,
			alsoDropped,
			class: dropClass,
		};
	});
	const classCounts: Partial<Record<DropClass, number>> = {};
	for (const drop of relayDrops) classCounts[drop.class] = (classCounts[drop.class] ?? 0) + 1;
	const classes = new Set(relayDrops.map(drop => drop.class));
	const [onlyClass] = classes;
	const verdict = onlyClass === undefined ? "no-relay-drops" : classes.size === 1 ? onlyClass : "inconclusive";
	return { why, runMs: Date.now() - startedAt, rooms: roomOrdinal, perTarget, relayDrops, classCounts, verdict };
}

function printSummary(summary: Summary): void {
	const seconds = (ms: number | null): string => (ms === null ? "-" : `${(ms / 1000).toFixed(0)}s`);
	const minutes = (summary.runMs / 60_000).toFixed(1);
	console.log(`\n=== relay-watch summary (${minutes} min, ${relayOrigin}, rooms used: ${summary.rooms}) ===`);
	for (const row of summary.perTarget) {
		console.log(
			`${row.target.padEnd(14)} drops=${row.drops} medianUptime=${seconds(row.medianUptimeMs)}` +
				` refused=${row.refused} kicked=${row.kicked} failed=${row.failedConnects} msgGaps=${row.msgGaps} openNow=${seconds(row.openNowMs)}`,
		);
	}
	for (const drop of summary.relayDrops) {
		const others =
			drop.alsoDropped.map(other => `${other.target}(${other.offsetMs >= 0 ? "+" : ""}${other.offsetMs}ms)`).join(" ") ||
			"none";
		console.log(
			`host drop ${drop.at.slice(11, 23)} code=${drop.code}${drop.reason ? ` reason=${JSON.stringify(scrub(drop.reason))}` : ""}` +
				` up=${seconds(drop.uptimeMs)}` +
				` down=${drop.downMs ?? "-"}ms 4009x${drop.refusedCount}${drop.refusedForMs === null ? "" : `/${drop.refusedForMs}ms`}` +
				`${drop.rotated ? " rotated" : ""} guest room-closed=+${drop.guestRoomClosedMs ?? "-"}ms` +
				` closed=+${drop.guestClosedMs ?? "-"}ms(${drop.guestCloseCode ?? "-"}) within±5s: ${others} → ${drop.class}`,
		);
	}
	console.log(`verdict: ${summary.verdict} ${JSON.stringify(summary.classCounts)}`);
	console.log(`log: ${outPath}`);
}

// ---------------------------------------------------------------------------------------------
// Run.

const timers: Timer[] = [];
let durationTimer: Timer | undefined;

async function stop(why: string): Promise<void> {
	if (stopping) return;
	const summary = buildSummary(why);
	stopping = true;
	for (const timer of timers) clearInterval(timer);
	clearTimeout(durationTimer);
	for (const target of targets) target.stop();
	record("watch", "summary", summary, true);
	printSummary(summary);
	const flushed = Promise.withResolvers<void>();
	out.end(() => flushed.resolve());
	await flushed.promise;
	process.exit(0);
}

process.on("SIGINT", () => {
	if (stopping) process.exit(130);
	void stop("interrupt");
});
process.on("SIGTERM", () => void stop("terminate"));

record("watch", "start", {
	relay: relayOrigin,
	relayKeepalive: !relayIdle,
	keepaliveMs: KEEPALIVE_MS,
	wsPing: wsPingAvailable,
	durationMin,
	node: process.version,
	out: outPath,
	targets: targets.map(target => ({ target: target.name, group: target.spec.group })),
});
host.start();
for (const target of controls) target.start();
timers.push(setInterval(() => {
	for (const target of targets) target.tick();
}, KEEPALIVE_MS));
void tcpRound();
timers.push(setInterval(() => void tcpRound(), TCP_EVERY_MS));
if (durationMin !== null) durationTimer = setTimeout(() => void stop("duration"), durationMin * 60_000);
