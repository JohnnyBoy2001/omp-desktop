// Shared helpers for the host smoke scripts (host-smoke.mjs, restore-smoke.mjs): check reporting,
// polling, a WebSocket client for the host API, and a fake bridge-pipe client. Secrets from
// host.json are used to authenticate but never printed.

import crypto from "node:crypto";
import net from "node:net";

export const results = [];

/** Print one JSON line per check and remember it for the summary. */
export function report(check, ok, detail = {}) {
	const line = { check, ok, ...detail };
	results.push(line);
	console.log(JSON.stringify(line));
}

export const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Poll `pred` until it returns a truthy value (returned) or `timeoutMs` passes (null). */
export async function until(pred, timeoutMs, stepMs = 25) {
	const start = Date.now();
	for (;;) {
		const v = await pred();
		if (v) return v;
		if (Date.now() - start > timeoutMs) return null;
		await sleep(stepMs);
	}
}

/** Host WebSocket client: requests, events, and per-PTY binary output. */
export class Client {
	constructor(ws) {
		this.ws = ws;
		this.next = 1;
		this.pending = new Map();
		this.events = [];
		this.waiters = [];
		this.binary = new Map(); // ptyId → Buffer[]
		this.replaying = new Set(); // ptyIds whose attach snapshot is still arriving
		ws.binaryType = "arraybuffer";
		ws.onmessage = ev => {
			if (typeof ev.data !== "string") {
				const b = Buffer.from(ev.data);
				const id = b.readUInt32BE(1);
				if (!this.binary.has(id)) this.binary.set(id, []);
				this.binary.get(id).push({ kind: b[0], data: b.subarray(5), at: Date.now() });
				// Attached clients are the terminal emulator: answer the cursor-position query
				// (the host stops answering while an emulator is attached). Queries in a replayed
				// snapshot were answered when live; a second report would reach the shell as input
				// (like the GUI, PtyTerminal.ts).
				if (!this.replaying.has(id) && b.subarray(5).includes("\x1b[6n")) this.input(id, "\x1b[1;1R");
				return;
			}
			const m = JSON.parse(ev.data);
			if (m.t === "res") {
				this.pending.get(m.id)?.(m);
				this.pending.delete(m.id);
			} else if (m.t === "evt") {
				m.at = Date.now();
				this.events.push(m);
				for (const w of [...this.waiters]) w(m);
			}
		};
	}
	static open(url) {
		return new Promise((resolve, reject) => {
			const ws = new WebSocket(url);
			ws.onopen = () => resolve(new Client(ws));
			ws.onerror = e => reject(new Error(String(e.message ?? "ws error")));
		});
	}
	call(m, p = {}, timeoutMs = 15000) {
		const id = this.next++;
		// Snapshot frames precede the attach response on the socket.
		const replaying = m === "pty.attach" ? p.ptyId : undefined;
		if (replaying !== undefined) this.replaying.add(replaying);
		this.ws.send(JSON.stringify({ t: "req", id, m, p }));
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`${m} timed out`)), timeoutMs);
			this.pending.set(id, res => {
				clearTimeout(timer);
				if (replaying !== undefined) this.replaying.delete(replaying);
				resolve(res);
			});
		});
	}
	waitEvent(pred, timeoutMs) {
		const hit = this.events.find(pred);
		if (hit) return Promise.resolve(hit);
		return new Promise(resolve => {
			const timer = setTimeout(() => {
				this.waiters = this.waiters.filter(w => w !== waiter);
				resolve(null);
			}, timeoutMs);
			const waiter = m => {
				if (!pred(m)) return;
				clearTimeout(timer);
				this.waiters = this.waiters.filter(w => w !== waiter);
				resolve(m);
			};
			this.waiters.push(waiter);
		});
	}
	output(ptyId) {
		return Buffer.concat((this.binary.get(ptyId) ?? []).map(f => f.data)).toString("utf8");
	}
	input(ptyId, text) {
		const payload = Buffer.from(text, "utf8");
		const b = Buffer.alloc(5 + payload.length);
		b[0] = 2;
		b.writeUInt32BE(ptyId, 1);
		payload.copy(b, 5);
		this.ws.send(b);
	}
}

/**
 * Fake omp-desktop-bridge on the host's pipe (`info` = parsed host.json). `state` fields override
 * the hello's bridge state (e.g. `busy`, `sessionFile`). Resolves once welcomed or closed.
 */
export function bridgeClient(info, { macOverride, pid, sessionId, cwd, state = {} }) {
	const key = Buffer.from(info.bridgeSecret, "base64url");
	const hmac = msg => crypto.createHmac("sha256", key).update(msg).digest("hex");
	return new Promise(resolve => {
		const sock = net.connect(`\\\\.\\pipe\\${info.bridgePipe}`);
		let buf = "";
		const lines = [];
		const nonce = crypto.randomBytes(32).toString("base64url");
		const out = { sock, lines, welcomed: false, closed: false, nonce };
		sock.on("data", d => {
			buf += d;
			let i;
			while ((i = buf.indexOf("\n")) >= 0) {
				const m = JSON.parse(buf.slice(0, i));
				buf = buf.slice(i + 1);
				lines.push(m);
				if (m.type === "challenge") {
					const mac = macOverride ?? hmac(`bridge|${m.nonce}`);
					const hello = {
						mode: "tui",
						profile: null,
						agentId: "Main",
						cwd,
						title: null,
						model: null,
						role: null,
						thinking: { effective: "off", configured: "off", available: [] },
						busy: false,
						queue: { steering: [], followUp: [] },
						live: true,
						sessionFile: null,
						agentDir: "x",
						...state,
						type: "hello",
						v: 1,
						pid,
						sessionId,
						bridge: { editor: "none", pipe: info.bridgePipe },
						auth: { mac, nonce },
					};
					sock.write(`${JSON.stringify(hello)}\n`);
				} else if (m.type === "welcome") {
					out.welcomed = m.mac === hmac(`host|${nonce}`);
					resolve(out);
				} else if (m.id !== undefined) {
					sock.write(`${JSON.stringify({ type: "response", id: m.id, ok: true, result: { fake: true } })}\n`);
				}
			}
		});
		sock.on("close", () => {
			out.closed = true;
			resolve(out);
		});
		sock.on("error", () => {});
		setTimeout(() => resolve(out), 5000);
	});
}
