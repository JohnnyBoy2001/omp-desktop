/**
 * S1 live smoke: join a running omp session as a Collab guest, prompt, stream, answer an ask, abort.
 *
 *   npx tsx scripts/smoke.ts --instance <instanceId|pid> [--skip-ok] [--abort tool|stream|none] [--ask]
 *
 * Steps (each is one prompt unless noted):
 * - ok:            prompt "Reply with exactly: OK", echo the streamed text, check the committed reply.
 * - --abort tool:  (default) prompt the agent to run `sleep 60` via its bash tool and abort() while the
 *                  tool runs; with --ask the same prompt first calls the ask tool, which the guest answers
 *                  (one prompt covers ui-request/ui-response + interrupt).
 * - --abort stream: prompt a long streamed answer and abort() mid-stream. NOTE: at ~175 tok/s omp
 *                  v18.6.1's host send queue overflows ("collab send backlog exceeded") and the room dies.
 * - --ask with --abort stream|none: standalone ask prompt answered by the guest.
 *
 * The control link comes from `omp collab link <instance> --json` and stays in memory:
 * it is never printed (all external text passes through `redact`). Exit code 0 only when
 * every exercised step passed. Use ONLY against a throwaway session you started.
 */

import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { connect, type GuestClient, type GuestSnapshot } from "../src/index.ts";
import type { AssistantMessage, CollabUiRequest, MessageEntry, ToolResultMessage, WireMessage } from "../src/wire.ts";

const USAGE = "usage: npx tsx scripts/smoke.ts --instance <instanceId|pid> [--skip-ok] [--abort tool|stream|none] [--ask]";
const { values: args } = parseArgs({
	options: {
		instance: { type: "string" },
		"skip-ok": { type: "boolean", default: false },
		abort: { type: "string", default: "tool" },
		ask: { type: "boolean", default: false },
	},
});
if (!args.instance || !["tool", "stream", "none"].includes(args.abort)) {
	console.error(USAGE);
	process.exit(2);
}
const instance = args.instance;
const OMP_BIN = process.env.OMP_BIN ?? "omp";
const t0 = Date.now();

/** Long base64url runs (room keys, write tokens, bearer tokens) never reach stdout. */
function redact(text: string): string {
	return text.replace(/[A-Za-z0-9_-]{32,}/g, "<redacted>");
}

function log(message: string): void {
	console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${message}`);
}

function assistantText(message: AssistantMessage): string {
	let text = "";
	for (const block of message.content) if (block.type === "text") text += block.text;
	return text;
}

interface LinkJson {
	version: number;
	instanceId: string;
	generation: number;
	access: "view" | "control";
	url: string;
}

function fetchControlLink(): Promise<LinkJson> {
	const { promise, resolve, reject } = Promise.withResolvers<LinkJson>();
	execFile(OMP_BIN, ["collab", "link", instance, "--json"], { windowsHide: true }, (err, stdout, stderr) => {
		if (err) {
			reject(new Error(`omp collab link failed (exit ${err.code ?? "?"}): ${redact(stderr.trim())}`));
			return;
		}
		try {
			resolve(JSON.parse(stdout) as LinkJson);
		} catch {
			reject(new Error("omp collab link --json returned non-JSON output"));
		}
	});
	return promise;
}

/** Resolve when `done(snapshot)` is true; reject on timeout, session end, or a new error notice. */
function waitFor(client: GuestClient, label: string, timeoutMs: number, done: (snap: GuestSnapshot) => boolean): Promise<GuestSnapshot> {
	const lastNoticeId = client.getSnapshot().notices.at(-1)?.id ?? 0;
	const { promise, resolve, reject } = Promise.withResolvers<GuestSnapshot>();
	const check = (): void => {
		const snap = client.getSnapshot();
		if (done(snap)) return finish(() => resolve(snap));
		if (snap.phase === "ended" || snap.phase === "reconnecting") {
			return finish(() => reject(new Error(`${label}: connection ${snap.phase} (${redact(snap.endedReason ?? "relay dropped")})`)));
		}
		const error = snap.notices.find(notice => notice.id > lastNoticeId && notice.level === "error");
		if (error) finish(() => reject(new Error(`${label}: host error: ${redact(error.message)}`)));
	};
	const finish = (settle: () => void): void => {
		clearTimeout(timer);
		off();
		settle();
	};
	const timer = setTimeout(() => finish(() => reject(new Error(`${label}: timed out after ${timeoutMs} ms`))), timeoutMs);
	const off = client.onChange(check);
	check();
	return promise;
}

/** Wire messages committed at or after entry index `fromIndex`. */
function messagesAfter(snap: GuestSnapshot, fromIndex: number): WireMessage[] {
	return snap.entries
		.slice(fromIndex)
		.filter((entry): entry is MessageEntry => entry.type === "message")
		.map(entry => entry.message);
}

/** Last committed assistant message after `fromIndex` that ended its turn (not a tool call). */
function finalAssistantAfter(snap: GuestSnapshot, fromIndex: number): AssistantMessage | null {
	const done = messagesAfter(snap, fromIndex).filter(
		(message): message is AssistantMessage => message.role === "assistant" && message.stopReason !== "toolUse",
	);
	return done.at(-1) ?? null;
}

function isIdle(snap: GuestSnapshot): boolean {
	return !snap.working && snap.state?.isStreaming === false && snap.activeTools.size === 0;
}

function turnFinished(snap: GuestSnapshot, fromIndex: number): boolean {
	return isIdle(snap) && finalAssistantAfter(snap, fromIndex) !== null;
}

function toolResultText(message: ToolResultMessage): string {
	const text = message.content.map(block => (block.type === "text" ? block.text : `[${block.type}]`)).join(" ");
	return redact(text.replace(/\s+/g, " ").trim()).slice(0, 160);
}

/** Echo stream deltas, phase changes, and notices as they arrive; returns a "turn ended" line breaker. */
function attachPrinters(client: GuestClient): () => void {
	let lastPhase = "";
	let lastNoticeId = 0;
	let printed = "";
	let lastStream: AssistantMessage | null = null;
	const seenTools = new Set<string>();
	client.onChange(() => {
		const snap = client.getSnapshot();
		if (snap.phase !== lastPhase) {
			lastPhase = snap.phase;
			log(`phase=${snap.phase}${snap.endedReason ? ` reason=${redact(snap.endedReason)}` : ""}`);
		}
		for (const notice of snap.notices) {
			if (notice.id <= lastNoticeId) continue;
			lastNoticeId = notice.id;
			log(`notice[${notice.level}] ${redact(notice.message)}`);
		}
		for (const tool of snap.activeTools.values()) {
			if (seenTools.has(tool.toolCallId)) continue;
			seenTools.add(tool.toolCallId);
			log(`tool start: ${tool.toolName} ${redact(JSON.stringify(tool.args)).slice(0, 120)}`);
		}
		if (snap.stream && snap.stream !== lastStream) {
			lastStream = snap.stream;
			const text = assistantText(snap.stream);
			if (text.startsWith(printed)) {
				if (text.length > printed.length) process.stdout.write(text.slice(printed.length));
			} else {
				process.stdout.write(`\n[new stream]\n${text}`);
			}
			printed = text;
		}
	});
	return () => {
		if (printed) process.stdout.write("\n");
		printed = "";
	};
}

/** Answer the oldest pending ask with "Blue" (or the first option). */
function answerAsk(client: GuestClient, request: CollabUiRequest): void {
	const options = request.kind === "select" ? request.options.map(o => (typeof o === "string" ? o : o.label)) : [];
	log(`ui-request #${request.reqId} kind=${request.kind} title=${JSON.stringify(request.title)} options=${JSON.stringify(options)}`);
	const answer = request.kind === "select" ? (options.find(o => o.includes("Blue")) ?? options[0]) : "Blue";
	log(`answerUiRequest(${request.reqId}, ${JSON.stringify(answer)})`);
	client.answerUiRequest(request.reqId, answer);
}

async function stepOk(client: GuestClient, endStreamLine: () => void): Promise<boolean> {
	const base = client.getSnapshot().entries.length;
	log('prompt: "Reply with exactly: OK"');
	client.prompt("Reply with exactly: OK");
	const snap = await waitFor(client, "ok", 120_000, s => turnFinished(s, base));
	endStreamLine();
	const reply = finalAssistantAfter(snap, base);
	const text = reply ? assistantText(reply).trim() : "";
	log(`ok final: stopReason=${reply?.stopReason} text=${JSON.stringify(text)} entries=${snap.entries.length}`);
	log(text === "OK" ? "PASS: streamed + committed reply OK" : "FAIL: expected final text OK");
	return text === "OK";
}

async function stepAbortStream(client: GuestClient, endStreamLine: () => void): Promise<boolean> {
	const base = client.getSnapshot().entries.length;
	log("prompt: long streamed answer (abort mid-stream)");
	client.prompt("Write the numbers from one to three hundred as English words, one per line, with no other text. Do not use tools.");
	let snap = await waitFor(client, "abort-stream streaming", 120_000, s => s.stream !== null && assistantText(s.stream).length >= 40);
	const charsAtAbort = assistantText(snap.stream as AssistantMessage).length;
	const abortAt = Date.now();
	log(`\nabort() at ${charsAtAbort} streamed chars`);
	client.abort();
	snap = await waitFor(client, "abort-stream", 60_000, s => turnFinished(s, base));
	endStreamLine();
	const reply = finalAssistantAfter(snap, base);
	log(
		`after abort: idle in ${Date.now() - abortAt} ms, stopReason=${reply?.stopReason}` +
			` committedChars=${reply ? assistantText(reply).length : 0} (at abort ${charsAtAbort})`,
	);
	const ok = reply?.stopReason === "aborted";
	log(ok ? "PASS: agent stopped with stopReason=aborted" : "FAIL: expected stopReason=aborted");
	return ok;
}

/** One prompt: [ask → guest answers] → bash `sleep 60` → abort() while the tool runs. */
async function stepAbortTool(client: GuestClient, endStreamLine: () => void, withAsk: boolean): Promise<boolean> {
	const base = client.getSnapshot().entries.length;
	const sleepStep = "run the shell command `sleep 60` with your bash tool";
	log(`prompt: ${withAsk ? "ask tool, then " : ""}bash sleep 60 (abort while the tool runs)`);
	client.prompt(
		withAsk
			? `Do these steps in order. 1) Call the ask tool once with the question 'Pick a color' and the options 'Red' and 'Blue'. 2) Then ${sleepStep}. 3) Then reply with exactly the color I picked.`
			: `First ${sleepStep}, then reply with exactly: DONE`,
	);
	let passed = true;
	if (withAsk) {
		const snap = await waitFor(client, "ui-request", 120_000, s => s.uiRequests.length > 0);
		answerAsk(client, snap.uiRequests[0] as CollabUiRequest);
	}
	const running = await waitFor(client, "bash start", 120_000, s => [...s.activeTools.values()].some(t => t.toolName === "bash"));
	const bash = [...running.activeTools.values()].find(t => t.toolName === "bash");
	await sleep(1_500);
	const abortAt = Date.now();
	log(`abort() while ${bash?.toolName} has run ${abortAt - (bash?.startedAt ?? abortAt)} ms (busy=${client.getSnapshot().state?.isStreaming})`);
	client.abort();
	const snap = await waitFor(client, "abort-tool", 30_000, s => isIdle(s));
	endStreamLine();
	const idleMs = Date.now() - abortAt;
	const messages = messagesAfter(snap, base);
	const toolResults = messages.filter((m): m is ToolResultMessage => m.role === "toolResult");
	for (const result of toolResults) log(`toolResult ${result.toolName} isError=${result.isError}: ${toolResultText(result)}`);
	const stopReasons = messages.filter((m): m is AssistantMessage => m.role === "assistant").map(m => m.stopReason);
	log(`after abort: idle in ${idleMs} ms; assistant stopReasons=${JSON.stringify(stopReasons)} busy=${snap.state?.isStreaming}`);
	const bashResult = toolResults.find(r => r.toolName === "bash");
	const aborted = idleMs < 30_000 && (bashResult?.isError === true || stopReasons.includes("aborted"));
	log(aborted ? "PASS: abort interrupted the running tool turn" : "FAIL: no abort evidence");
	passed &&= aborted;
	if (withAsk) {
		const askResult = toolResults.find(r => r.toolName === "ask");
		const answered = askResult !== undefined && toolResultText(askResult).includes("Blue");
		log(answered ? "PASS: guest answered the host ask (ask tool result contains Blue)" : "FAIL: ask result missing Blue");
		passed &&= answered;
	}
	return passed;
}

async function stepAsk(client: GuestClient, endStreamLine: () => void): Promise<boolean> {
	const base = client.getSnapshot().entries.length;
	log("prompt: ask tool round trip");
	client.prompt(
		"Call the ask tool exactly once with the question 'Pick a color' and the options 'Red' and 'Blue'. After I answer, reply with exactly the option I picked and nothing else.",
	);
	let snap = await waitFor(client, "ui-request", 120_000, s => s.uiRequests.length > 0);
	answerAsk(client, snap.uiRequests[0] as CollabUiRequest);
	snap = await waitFor(client, "ask", 120_000, s => turnFinished(s, base));
	endStreamLine();
	const reply = finalAssistantAfter(snap, base);
	const text = reply ? assistantText(reply).trim() : "";
	log(`ask final: stopReason=${reply?.stopReason} text=${JSON.stringify(text)} pendingUi=${snap.uiRequests.length}`);
	log(text.includes("Blue") ? "PASS: ask answered by guest" : "FAIL: expected the reply to contain Blue");
	return text.includes("Blue");
}

async function main(): Promise<number> {
	log(`resolving control link for instance ${instance} (URL kept in memory only)`);
	const link = await fetchControlLink();
	log(`link: access=${link.access} instanceId=${link.instanceId} generation=${link.generation} (url redacted)`);

	const client = connect(link.url, { displayName: "OMP Desktop" });
	const endStreamLine = attachPrinters(client);
	let failures = 0;
	try {
		const joined = Date.now();
		const live = await client.whenLive();
		const state = live.state;
		log(
			`snapshot complete in ${Date.now() - joined} ms: entries=${live.entries.length} messages=${live.messages.length}` +
				` model=${state?.model ? `${state.model.provider}/${state.model.id}` : "none"}` +
				` thinking=${state?.thinkingLevel ?? "?"} busy=${state?.isStreaming} readOnly=${live.readOnly}` +
				` participants=${state?.participants.map(p => `${p.role}${p.readOnly ? "(ro)" : ""}`).join(",")}` +
				` agents=${live.agents.length} pendingUi=${live.uiRequests.length}`,
		);
		if (live.readOnly) throw new Error("joined read-only; a control link is required");

		const steps: (() => Promise<boolean>)[] = [];
		if (!args["skip-ok"]) steps.push(() => stepOk(client, endStreamLine));
		if (args.abort === "tool") steps.push(() => stepAbortTool(client, endStreamLine, args.ask === true));
		if (args.abort === "stream") steps.push(() => stepAbortStream(client, endStreamLine));
		if (args.ask && args.abort !== "tool") steps.push(() => stepAsk(client, endStreamLine));
		for (const step of steps) if (!(await step())) failures++;
	} catch (err) {
		failures++;
		log(`ERROR: ${redact(err instanceof Error ? err.message : String(err))}`);
	} finally {
		client.close();
		log(`closed; phase=${client.getSnapshot().phase}`);
	}
	log(failures === 0 ? "SMOKE PASS" : `SMOKE FAIL (${failures})`);
	return failures === 0 ? 0 : 1;
}

main().then(
	code => setTimeout(() => process.exit(code), 250),
	err => {
		console.error(redact(err instanceof Error ? err.message : String(err)));
		process.exit(1);
	},
);
