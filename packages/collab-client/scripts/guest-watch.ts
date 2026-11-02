/**
 * Collab guest watcher: joins one room as a {@link GuestClient} (the "phone" in E2E runs) and logs every
 * relay socket open/close, phase change and welcome with ISO timestamps until Ctrl+C or `--duration`.
 *
 *   $env:COLLAB_LINK = "<link>"; npm run guest-watch -- [--duration <minutes>] [--name <display name>]
 *
 * The link comes only from the `COLLAB_LINK` env var (never argv, which shows in process lists). The link, room id,
 * key and write token are never printed: lines carry only the relay origin, access level and event fields; anything
 * else the relay or host sends (close reasons, end reasons) is scrubbed of the link, room id, key, write token,
 * combined control secret and any other base64url run of 32+ characters.
 */

import { parseArgs } from "node:util";
import { type ConnectionEvent, type ConnectionPhase, GuestClient } from "../src/index.ts";
import { encodeBase64Url, parseCollabLink } from "../src/link.ts";

const { values: args } = parseArgs({
	options: {
		duration: { type: "string" },
		name: { type: "string", default: "guest-watch" },
	},
});

const durationMin = args.duration === undefined ? null : Number(args.duration);
if (durationMin !== null && !(durationMin > 0)) {
	console.error(`--duration must be a positive number of minutes, got ${args.duration}`);
	process.exit(2);
}
const link = process.env.COLLAB_LINK?.trim();
if (!link) {
	console.error("set COLLAB_LINK to the Collab link to join (it is never printed)");
	process.exit(2);
}
const parsed = parseCollabLink(link);
if ("error" in parsed) {
	console.error(`COLLAB_LINK: ${parsed.error}`);
	process.exit(2);
}
const relayOrigin = new URL(parsed.wsUrl).origin;

/**
 * Every secret representation of the parsed link, longest first: the link itself, the combined control secret
 * (key ∥ write token), the room key, the standalone write token (22 chars) and the room id.
 */
const secrets: Array<[string, string]> = [
	[link, "<redacted>"],
	...(parsed.writeToken
		? ([
				[encodeBase64Url(new Uint8Array([...parsed.key, ...parsed.writeToken])), "<redacted>"],
				[encodeBase64Url(parsed.writeToken), "<redacted>"],
			] as Array<[string, string]>)
		: []),
	[encodeBase64Url(parsed.key), "<redacted>"],
	[parsed.roomId, "<room>"],
];
secrets.sort((a, b) => b[0].length - a[0].length);

/** The parsed link's room id, key, write token and combined secret, plus any other long base64url run, never reach stdout. */
function scrub(text: string): string {
	let out = text;
	for (const [secret, mark] of secrets) out = out.replaceAll(secret, mark);
	return out.replace(/[A-Za-z0-9_-]{32,}/g, "<redacted>");
}

function log(event: string, fields: Record<string, unknown> = {}): void {
	const parts = Object.entries(fields)
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) => `${key}=${typeof value === "string" ? JSON.stringify(scrub(value)) : String(value)}`);
	console.log([new Date().toISOString(), event, ...parts].join(" "));
}

const startedAt = Date.now();
let opens = 0;
let closes = 0;
const closeCodes = new Map<number, number>();
let liveSince: number | null = null;
let liveMs = 0;
let phase: ConnectionPhase | null = null;
let welcomes = 0;

const client = new GuestClient(link, {
	displayName: args.name,
	onConnection(event: ConnectionEvent) {
		if (event.kind === "open") {
			opens++;
			log("open", { attempt: event.attempt });
			return;
		}
		closes++;
		closeCodes.set(event.code, (closeCodes.get(event.code) ?? 0) + 1);
		log("close", {
			code: event.code,
			reason: event.reason,
			clean: event.wasClean,
			retry: event.willRetry,
			delayMs: event.delayMs ?? undefined,
			attempt: event.attempt,
		});
	},
});

client.onChange(() => {
	const snap = client.getSnapshot();
	if (client.welcomeCount !== welcomes) {
		welcomes = client.welcomeCount;
		log("welcome", { n: welcomes, readOnly: snap.readOnly });
	}
	if (snap.phase === phase) return;
	const now = Date.now();
	if (phase === "live" && liveSince !== null) liveMs += now - liveSince;
	liveSince = snap.phase === "live" ? now : null;
	phase = snap.phase;
	log("phase", {
		phase: snap.phase,
		entries: snap.phase === "live" ? snap.entries.length : undefined,
		reason: snap.phase === "ended" ? (snap.endedReason ?? "") : undefined,
	});
	if (snap.phase === "ended") stop("ended");
});

let stopping = false;
let durationTimer: NodeJS.Timeout | undefined;

function stop(why: string): void {
	if (stopping) return;
	stopping = true;
	clearTimeout(durationTimer);
	const now = Date.now();
	// Close the live interval here, once: `client.close()` below ends the phase synchronously, and the phase listener
	// must not add the same interval again.
	if (liveSince !== null) {
		liveMs += now - liveSince;
		liveSince = null;
	}
	const elapsed = now - startedAt;
	client.close();
	log("summary", {
		why,
		elapsedS: Math.round(elapsed / 1000),
		livePct: elapsed > 0 ? Math.round((liveMs / elapsed) * 1000) / 10 : 0,
		opens,
		closes,
		codes: [...closeCodes].map(([code, count]) => `${code}x${count}`).join(",") || "-",
		welcomes,
	});
	setTimeout(() => process.exit(why === "ended" ? 1 : 0), 100);
}

process.on("SIGINT", () => {
	if (stopping) process.exit(130);
	stop("interrupt");
});
process.on("SIGTERM", () => stop("terminate"));

log("start", { relay: relayOrigin, access: parsed.writeToken ? "control" : "view", durationMin: durationMin ?? undefined });
client.connect();
if (durationMin !== null) durationTimer = setTimeout(() => stop("duration"), durationMin * 60_000);
