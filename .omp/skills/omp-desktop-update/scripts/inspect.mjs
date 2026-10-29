#!/usr/bin/env node
// Read-only OMP Desktop update inspector: captures a safe pre-update snapshot and verifies host/API, inventory,
// restore, settings, journal and artifact health afterwards. It never updates, stops or starts anything.
//
//   node inspect.mjs capture --out ABS_BEFORE_JSON [--host-file ABS_HOST_JSON] [--install-dir ABS]
//   node inspect.mjs verify --before ABS_BEFORE_JSON --mode GuiOnly|Full --expected-commit FULL_HASH
//                           --expected-dirty true|false --out ABS_HEALTH_JSON [--host-file ABS_HOST_JSON]
//                           [--install-dir ABS] [--timeout-sec 90]
//
// Exit codes: 0 capture ok / verify passed; 1 capture failed / verify failed (a safe JSON is still written to --out
// when possible); 2 usage error.
//
// Safety:
// - Only the read-only WebSocket methods in READ_ONLY_METHODS are ever sent (wire reference: docs/protocol.md). No
//   pty.attach/input/kill/spawn, bridge.call, session.link or settings.set. Binary frames are ignored.
// - host.json is read only for pid/port/token; nothing from it is printed or persisted. Host errors keep only a
//   whitelisted error code; WebSocket errors become fixed strings (never the URL).
// - Persisted JSON holds whitelisted metadata and hashes only: no titles, prompts, transcripts, raw settings, bridge
//   state dumps or raw API responses.
// - Checks cover the host API, session/PTY inventory, restore report, settings hash, journal presence and installed
//   artifacts. They never claim GUI visual verification.

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SCRIPT_FILE = fileURLToPath(import.meta.url);
// <repo>/.omp/skills/omp-desktop-update/scripts/inspect.mjs: scripts -> omp-desktop-update -> skills -> .omp -> repo.
const REPO = path.resolve(path.dirname(SCRIPT_FILE), "..", "..", "..", "..");
const UNINSTALL_KEY = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\OMP Desktop";

const SNAPSHOT_KIND = "omp-desktop-update-snapshot";
const SNAPSHOT_ERROR_KIND = "omp-desktop-update-snapshot-error";
const HEALTH_KIND = "omp-desktop-update-health";
const SCOPE_NOTE =
	"Host API, session/PTY inventory, restore report, settings hash, journal presence and installed artifact checks only. GUI visual state was not verified.";

const READ_ONLY_METHODS = new Set(["host.info", "pty.list", "sessions.list", "settings.get", "host.restore"]);
const CONNECT_TIMEOUT_MS = 5_000;
const CALL_TIMEOUT_MS = 10_000;
const CAPTURE_RESTORE_TIMEOUT_MS = 10_000; // the GUI's own host.restore deadline
const PROCESS_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 2_000;
const SAVED_AT_SKEW_MS = 60_000;
const DEFAULT_TIMEOUT_SEC = 90;

const RESTORE_OUTCOMES = new Set(["resumed", "reopened", "alreadyLive", "skipped", "failed"]);
const RESTORE_REASONS = ["no_journal", "duplicate_journal", "cwd_missing", "omp_not_found", "spawn_failed", "cwd_fallback_home"];
const HOST_STAMP_RE = /^omp-desktop-host (\S+) commit=([0-9a-f]{40}|unknown) dirty=(true|false|unknown)$/;
// Tauri's bundler rewrites this one marker in the bundled GUI (NSS = NSIS); a --no-bundle build keeps UNK.
const TAURI_MARKER = Buffer.from("__TAURI_BUNDLE_TYPE_VAR_", "latin1");
const TAURI_MARKER_SUFFIXES = new Set(["NSS", "UNK"]);
const RUST_TRIPLES = { x64: "x86_64-pc-windows-msvc", arm64: "aarch64-pc-windows-msvc", ia32: "i686-pc-windows-msvc" };

/** An error whose message is written by this script only, so it is safe to print and persist. */
class SafeError extends Error {}
class UsageError extends Error {}
/** A host `ok:false` reply, reduced to a whitelisted error code. */
class HostCallError extends SafeError {
	constructor(method, code) {
		super(`${method} returned error ${code}`);
		this.code = code;
	}
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha256 = data => crypto.createHash("sha256").update(data).digest("hex");
const str = v => (typeof v === "string" ? v : null);
const int = v => (Number.isSafeInteger(v) ? v : null);
const short = commit => (typeof commit === "string" ? commit.slice(0, 7) : "unknown");
const fmtStamp = s => `commit=${short(s?.commit)} dirty=${s?.dirty ?? "unknown"}`;
const normProfile = p => (typeof p === "string" && p.trim() ? p.trim().toLowerCase() : "default");
const logicalId = s => s?.sessionId ?? s?.bridgeSessionId ?? null;

function samePath(a, b) {
	if (typeof a !== "string" || typeof b !== "string") return false;
	const norm = p => path.resolve(p).replace(/[\\/]+$/, "").toLowerCase();
	return norm(a) === norm(b);
}

function isFile(p) {
	try {
		return fs.statSync(p).isFile();
	} catch {
		return false;
	}
}

/** A safe description of an unexpected error: our own messages, else only the error type and our line number. */
function safeMessage(err) {
	if (err instanceof SafeError || err instanceof UsageError) return err.message;
	const name = typeof err?.name === "string" && /^[A-Za-z]{1,40}$/.test(err.name) ? err.name : "Error";
	const stack = typeof err?.stack === "string" ? err.stack : "";
	const base = path.basename(SCRIPT_FILE).replace(/\./g, "\\.");
	const line = new RegExp(`${base}:(\\d+)`).exec(stack)?.[1];
	return `internal ${name}${line ? ` at inspect.mjs:${line}` : ""}`;
}

// ── CLI ──────────────────────────────────────────────────────────────────────────────────────────────────────────

const OPTIONS = {
	capture: { required: ["out"], optional: ["host-file", "install-dir"] },
	verify: {
		required: ["before", "mode", "expected-commit", "expected-dirty", "out"],
		optional: ["host-file", "install-dir", "timeout-sec"],
	},
};

function parseCli(argv) {
	const [command, ...rest] = argv;
	const spec = OPTIONS[command];
	if (!spec) throw new UsageError("first argument must be capture or verify");
	const opts = {};
	for (let i = 0; i < rest.length; i += 2) {
		const flag = rest[i];
		const key = flag.startsWith("--") ? flag.slice(2) : null;
		if (!key || !(spec.required.includes(key) || spec.optional.includes(key))) {
			throw new UsageError(`unknown argument for ${command}`);
		}
		if (key in opts) throw new UsageError(`--${key} given twice`);
		const value = rest[i + 1];
		if (value === undefined || value.startsWith("--")) throw new UsageError(`--${key} needs a value`);
		opts[key] = value;
	}
	for (const key of spec.required) if (!(key in opts)) throw new UsageError(`--${key} is required`);
	for (const key of ["out", "before", "host-file", "install-dir"]) {
		if (key in opts && !path.isAbsolute(opts[key])) throw new UsageError(`--${key} must be an absolute path`);
	}
	const cli = {
		command,
		out: path.resolve(opts.out),
		hostFileOverride: opts["host-file"] ? path.resolve(opts["host-file"]) : null,
		installDirOverride: opts["install-dir"] ? path.resolve(opts["install-dir"]).replace(/[\\/]+$/, "") : null,
	};
	if (command === "verify") {
		if (opts.mode !== "GuiOnly" && opts.mode !== "Full") throw new UsageError("--mode must be GuiOnly or Full");
		if (!/^[0-9a-f]{40}$/.test(opts["expected-commit"])) {
			throw new UsageError("--expected-commit must be a full 40-character lowercase commit hash");
		}
		if (opts["expected-dirty"] !== "true" && opts["expected-dirty"] !== "false") {
			throw new UsageError("--expected-dirty must be true or false");
		}
		const timeout = opts["timeout-sec"] === undefined ? DEFAULT_TIMEOUT_SEC : Number(opts["timeout-sec"]);
		if (!Number.isInteger(timeout) || timeout < 1 || timeout > 3600) {
			throw new UsageError("--timeout-sec must be an integer 1..3600");
		}
		Object.assign(cli, {
			before: path.resolve(opts.before),
			mode: opts.mode,
			expectedCommit: opts["expected-commit"],
			expectedDirty: opts["expected-dirty"] === "true",
			timeoutMs: timeout * 1000,
		});
	}
	return cli;
}

// ── Output files ─────────────────────────────────────────────────────────────────────────────────────────────────

/** Current user's SID from `whoami /user /fo csv /nh` (`"domain\user","S-1-…"`). */
async function currentUserSid() {
	const { stdout } = await execFileAsync("whoami", ["/user", "/fo", "csv", "/nh"], {
		timeout: PROCESS_TIMEOUT_MS,
		windowsHide: true,
		encoding: "utf8",
	});
	const sid = /"(S-1-[0-9-]+)"\s*$/.exec(stdout.trim())?.[1];
	if (!sid) throw new SafeError("could not determine the current user's SID");
	return sid;
}

/** Creates a missing output directory with a current-user-only ACL (existing directories are left as they are). */
async function ensureOutputDir(file) {
	const dir = path.dirname(file);
	if (fs.existsSync(dir)) return;
	const created = fs.mkdirSync(dir, { recursive: true });
	if (process.platform !== "win32" || !created) return;
	try {
		const sid = await currentUserSid();
		await execFileAsync("icacls", [created, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`], {
			timeout: PROCESS_TIMEOUT_MS,
			windowsHide: true,
		});
	} catch {
		throw new SafeError("created the output directory but could not restrict its ACL to the current user");
	}
}

function writeJson(file, value) {
	fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

// ── Host endpoint and read-only WebSocket client ─────────────────────────────────────────────────────────────────

function pidAlive(pid) {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0); // signal 0: existence check only
		return true;
	} catch (err) {
		return err?.code === "EPERM";
	}
}

/** host.json reduced to its state and, when live, the connection fields. Contents are never returned otherwise. */
function readHostEndpoint(hostFile) {
	let text;
	try {
		text = fs.readFileSync(hostFile, "utf8");
	} catch (err) {
		return { state: err?.code === "ENOENT" ? "absent" : "unreadable" };
	}
	let doc;
	try {
		doc = JSON.parse(text.replace(/^\uFEFF/, ""));
	} catch {
		return { state: "malformed" };
	}
	if (doc?.v !== 1 || !Number.isSafeInteger(doc.pid) || !Number.isSafeInteger(doc.port) || typeof doc.token !== "string") {
		return { state: "malformed" };
	}
	if (!pidAlive(doc.pid)) return { state: "stale" };
	return { state: "live", pid: doc.pid, port: doc.port, token: doc.token };
}

const ENDPOINT_TEXT = {
	absent: "host.json is absent (no host running)",
	stale: "host.json names a process that is not running",
	malformed: "host.json is malformed or has an unexpected version",
	unreadable: "host.json is unreadable",
};

/** Opens an authenticated connection that can only send READ_ONLY_METHODS and ignores binary frames. */
function connectHost(endpoint, timeoutMs) {
	return new Promise((resolve, reject) => {
		const url = `ws://127.0.0.1:${endpoint.port}/v1?token=${encodeURIComponent(endpoint.token)}`;
		let ws;
		try {
			ws = new WebSocket(url);
		} catch {
			reject(new SafeError("could not open a WebSocket to the host"));
			return;
		}
		ws.binaryType = "arraybuffer";
		const pending = new Map();
		let nextId = 1;
		let opened = false;
		const conn = {
			closed: false,
			call(method, callTimeoutMs = CALL_TIMEOUT_MS) {
				if (!READ_ONLY_METHODS.has(method)) return Promise.reject(new SafeError(`refusing non-read-only method ${method}`));
				if (conn.closed) return Promise.reject(new SafeError("host connection closed"));
				const id = nextId++;
				return new Promise((res, rej) => {
					const timer = setTimeout(() => {
						pending.delete(id);
						rej(new SafeError(`${method} timed out after ${Math.round(callTimeoutMs / 1000)} s`));
					}, callTimeoutMs);
					pending.set(id, { method, timer, res, rej });
					try {
						ws.send(JSON.stringify({ t: "req", id, m: method, p: {} }));
					} catch {
						clearTimeout(timer);
						pending.delete(id);
						rej(new SafeError(`${method} could not be sent`));
					}
				});
			},
			close() {
				conn.closed = true;
				try {
					ws.close();
				} catch {}
			},
		};
		const connectTimer = setTimeout(() => {
			conn.close();
			reject(new SafeError("WebSocket connection timed out"));
		}, timeoutMs);
		ws.onopen = () => {
			opened = true;
			clearTimeout(connectTimer);
			resolve(conn);
		};
		ws.onerror = () => {
			if (opened) return; // close follows
			clearTimeout(connectTimer);
			conn.closed = true;
			reject(new SafeError("WebSocket connection failed"));
		};
		ws.onclose = () => {
			conn.closed = true;
			clearTimeout(connectTimer);
			if (!opened) reject(new SafeError("WebSocket connection was refused or closed"));
			for (const p of pending.values()) {
				clearTimeout(p.timer);
				p.rej(new SafeError(`${p.method}: host connection closed`));
			}
			pending.clear();
		};
		ws.onmessage = ev => {
			if (typeof ev.data !== "string") return;
			let msg;
			try {
				msg = JSON.parse(ev.data);
			} catch {
				return;
			}
			if (msg?.t !== "res") return;
			const p = pending.get(msg.id);
			if (!p) return;
			pending.delete(msg.id);
			clearTimeout(p.timer);
			if (msg.ok === true) p.res(msg.r);
			else {
				const code = typeof msg.e?.code === "string" && /^[a-z_]{1,40}$/.test(msg.e.code) ? msg.e.code : "unrecognized";
				p.rej(new HostCallError(p.method, code));
			}
		};
	});
}

// ── Whitelisted shapes ───────────────────────────────────────────────────────────────────────────────────────────

function safeHostInfo(info) {
	if (!info || typeof info !== "object") throw new SafeError("host.info returned an unexpected shape");
	const commit = typeof info.commit === "string" && /^[0-9a-f]{40}$/.test(info.commit) ? info.commit : null;
	const version = typeof info.version === "string" && /^[0-9A-Za-z.+-]{1,40}$/.test(info.version) ? info.version : null;
	return { pid: int(info.pid), version, commit, dirty: typeof info.dirty === "boolean" ? info.dirty : null };
}

function safePty(p) {
	return {
		ptyId: int(p?.ptyId),
		pid: int(p?.pid),
		kind: p?.kind === "omp" || p?.kind === "shell" ? p.kind : null,
		cwd: str(p?.cwd),
		profile: str(p?.profile),
		instanceId: str(p?.instanceId),
		exited: p?.exited === true,
	};
}

function safeSession(s) {
	const bridge = s?.bridge && typeof s.bridge === "object" ? s.bridge : null;
	return {
		instanceId: str(s?.instanceId),
		sessionId: str(s?.sessionId),
		bridgeSessionId: str(bridge?.sessionId),
		pid: int(s?.pid),
		ptyId: int(s?.ptyId),
		cwd: str(s?.cwd),
		profile: str(s?.profile),
		status: s?.status === "live" || s?.status === "starting" ? s.status : null,
		hadBridge: bridge !== null,
		bridgeLive: bridge?.live === true,
		relayConnected: s?.relayConnected === true,
		journalPath: str(bridge?.sessionFile),
	};
}

function safeReason(reason) {
	if (reason == null) return null;
	if (typeof reason !== "string") return "unrecognized";
	return RESTORE_REASONS.find(r => reason === r || reason.startsWith(`${r}:`)) ?? "unrecognized";
}

function safeReport(report) {
	if (report == null) return null;
	if (typeof report !== "object") throw new SafeError("host.restore returned an unexpected shape");
	const entries = Array.isArray(report.entries) ? report.entries : [];
	return {
		id: str(report.id),
		savedAt: int(report.savedAt),
		restoredAt: int(report.restoredAt),
		firstPtyId: int(report.firstPtyId),
		selected: str(report.selected),
		entries: entries.map(e => ({
			kind: e?.kind === "omp" || e?.kind === "shell" ? e.kind : null,
			oldPtyId: int(e?.oldPtyId),
			oldInstanceId: str(e?.oldInstanceId),
			sessionId: str(e?.sessionId),
			sessionFile: str(e?.sessionFile),
			profile: str(e?.profile),
			outcome: RESTORE_OUTCOMES.has(e?.outcome) ? e.outcome : "unrecognized",
			newPtyId: int(e?.newPtyId),
			instanceId: str(e?.instanceId),
			reason: safeReason(e?.reason),
		})),
	};
}

/** Report summary for the health file: stable identities and selection, without journal paths or titles. */
function reportSummary(report) {
	if (!report) return null;
	return {
		id: report.id,
		savedAt: report.savedAt,
		restoredAt: report.restoredAt,
		selected: report.selected,
		entries: report.entries.map(e => ({
			kind: e.kind,
			oldPtyId: e.oldPtyId,
			newPtyId: e.newPtyId,
			outcome: e.outcome,
			reason: e.reason,
			oldInstanceId: e.oldInstanceId,
			instanceId: e.instanceId,
			sessionId: e.sessionId,
			hasJournal: e.sessionFile !== null,
		})),
	};
}

// ── Settings, install dir, artifacts ─────────────────────────────────────────────────────────────────────────────

function canonicalJson(v) {
	if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
	if (v && typeof v === "object") {
		return `{${Object.keys(v)
			.sort()
			.map(k => `${JSON.stringify(k)}:${canonicalJson(v[k])}`)
			.join(",")}}`;
	}
	return JSON.stringify(v) ?? "null";
}

const isPlainObject = v => v !== null && typeof v === "object" && !Array.isArray(v);
const settingsHash = obj => sha256(canonicalJson(isPlainObject(obj) ? obj : {}));

/** Hash of settings.json as the host would load it (`{}` when missing, malformed or not an object), or null. */
function settingsFileHash(dataDir) {
	let text;
	try {
		text = fs.readFileSync(path.join(dataDir, "settings.json"), "utf8");
	} catch (err) {
		return err?.code === "ENOENT" ? settingsHash({}) : null;
	}
	try {
		return settingsHash(JSON.parse(text.replace(/^\uFEFF/, "")));
	} catch {
		return settingsHash({});
	}
}

function defaultHostFile() {
	const local = process.env.LOCALAPPDATA;
	if (!local || !path.isAbsolute(local)) throw new SafeError("LOCALAPPDATA is not an absolute path");
	return path.join(local, "OmpDesktop", "host.json");
}

/** Same resolution as scripts/update-plan.ps1 Get-InstallDir: HKCU uninstall InstallLocation, else %LOCALAPPDATA%\OMP Desktop. */
async function resolveInstallDir(override) {
	if (override) return { dir: override, source: "override" };
	const local = process.env.LOCALAPPDATA;
	if (!local || !path.isAbsolute(local)) throw new SafeError("LOCALAPPDATA is not an absolute path");
	const script =
		"$ErrorActionPreference = 'Stop'; " +
		"[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); " +
		`try { $i = Get-ItemProperty -LiteralPath '${UNINSTALL_KEY}' -Name InstallLocation -ErrorAction Stop; } ` +
		"catch [System.Management.Automation.ItemNotFoundException] { $i = $null }; " +
		"if ($i) { [string]$i.InstallLocation }; exit 0";
	let stdout;
	try {
		({ stdout } = await execFileAsync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script], {
			timeout: PROCESS_TIMEOUT_MS,
			windowsHide: true,
			encoding: "utf8",
		}));
	} catch {
		throw new SafeError("could not query the HKCU uninstall entry with pwsh");
	}
	const fromRegistry = stdout.trim().replace(/^"+|"+$/g, "");
	const dir = (fromRegistry || path.join(local, "OMP Desktop")).replace(/\\+$/, "");
	return { dir, source: fromRegistry ? "registry" : "default" };
}

const installedPaths = dir => ({
	gui: path.join(dir, "omp-desktop.exe"),
	host: path.join(dir, "omp-desktop-host.exe"),
	bridge: path.join(dir, "bridge", "omp-desktop-bridge.ts"),
});

function readFileOrNull(p) {
	try {
		return fs.readFileSync(p);
	} catch {
		return null;
	}
}

function fileFacts(p) {
	const buf = readFileOrNull(p);
	return buf ? { sha256: sha256(buf), size: buf.length } : null;
}

/** Installed host `--version` (a pure print: no host.json, log, mutex or WebSocket work). */
async function hostStamp(exe) {
	if (!isFile(exe)) return null;
	try {
		const { stdout } = await execFileAsync(exe, ["--version"], {
			timeout: PROCESS_TIMEOUT_MS,
			windowsHide: true,
			encoding: "utf8",
		});
		const m = HOST_STAMP_RE.exec(stdout.trim());
		if (!m) return { known: false, commit: null, dirty: null, detail: "unrecognized --version output" };
		return {
			known: m[2] !== "unknown",
			commit: m[2] === "unknown" ? null : m[2],
			dirty: m[3] === "unknown" ? null : m[3] === "true",
		};
	} catch (err) {
		const detail = Number.isInteger(err?.code) ? `--version exited ${err.code}` : "--version could not run";
		return { known: false, commit: null, dirty: null, detail };
	}
}

async function installedArtifacts(installDir) {
	const p = installedPaths(installDir);
	return { gui: fileFacts(p.gui), host: fileFacts(p.host), bridge: fileFacts(p.bridge), hostStamp: await hostStamp(p.host) };
}

function markerOffsets(buf) {
	const offsets = [];
	for (let i = buf.indexOf(TAURI_MARKER); i !== -1; i = buf.indexOf(TAURI_MARKER, i + 1)) offsets.push(i);
	return offsets;
}

/**
 * Installed GUI vs build: identical, or identical except the single Tauri bundle-type marker
 * `__TAURI_BUNDLE_TYPE_VAR_NSS` vs `__TAURI_BUNDLE_TYPE_VAR_UNK` at the same offset.
 */
function compareGui(installed, built) {
	if (installed.equals(built)) return { ok: true, detail: "byte-identical to the build" };
	if (installed.length !== built.length) return { ok: false, detail: "size differs from the build" };
	const a = markerOffsets(installed);
	const b = markerOffsets(built);
	if (a.length !== 1 || b.length !== 1 || a[0] !== b[0]) {
		return { ok: false, detail: "differs from the build and the Tauri bundle marker is not a single matching occurrence" };
	}
	const at = a[0] + TAURI_MARKER.length;
	const sa = installed.subarray(at, at + 3).toString("latin1");
	const sb = built.subarray(at, at + 3).toString("latin1");
	if (sa === sb || !TAURI_MARKER_SUFFIXES.has(sa) || !TAURI_MARKER_SUFFIXES.has(sb)) {
		return { ok: false, detail: "differs from the build outside the Tauri bundle marker" };
	}
	const rest = installed.subarray(0, at).equals(built.subarray(0, at)) && installed.subarray(at + 3).equals(built.subarray(at + 3));
	return rest
		? { ok: true, detail: `identical to the build except the Tauri bundle marker (installed ${sa}, build ${sb})` }
		: { ok: false, detail: "differs from the build outside the Tauri bundle marker" };
}

/** The staged host sidecar `app/src-tauri/binaries/omp-desktop-host-<triple>.exe`, else target/release host. */
function stagedHostPath() {
	const binDir = path.join(REPO, "app", "src-tauri", "binaries");
	const triple = RUST_TRIPLES[process.arch];
	const known = triple ? path.join(binDir, `omp-desktop-host-${triple}.exe`) : null;
	if (known && isFile(known)) return { file: known, label: `staged sidecar ${path.basename(known)}` };
	let listed = [];
	try {
		listed = fs.readdirSync(binDir).filter(n => /^omp-desktop-host-.+\.exe$/i.test(n));
	} catch {}
	if (listed.length === 1) return { file: path.join(binDir, listed[0]), label: `staged sidecar ${listed[0]}` };
	return { file: path.join(REPO, "target", "release", "omp-desktop-host.exe"), label: "target\\release\\omp-desktop-host.exe" };
}

/** A stale/missing real endpoint is not an empty inventory if an installed host is still running. */
async function requireNoUnreachableInstalledHost(installDir) {
	const exe = installedPaths(installDir).host.replaceAll("'", "''");
	const script = `@(Get-Process -Name 'omp-desktop-host' -ErrorAction SilentlyContinue | Where-Object { -not $_.Path -or $_.Path -ieq '${exe}' }).Count`;
	let stdout;
	try {
		({ stdout } = await execFileAsync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script], {
			timeout: PROCESS_TIMEOUT_MS,
			windowsHide: true,
			encoding: "utf8",
		}));
	} catch {
		throw new SafeError("could not determine whether an installed host is still running");
	}
	if (!/^\d+$/.test(stdout.trim())) throw new SafeError("could not determine the installed host process count");
	if (Number(stdout.trim()) > 0) {
		throw new SafeError("the real host endpoint is stale or missing while an installed host process is running; its session inventory cannot be captured safely");
	}
}

// ── Capture ──────────────────────────────────────────────────────────────────────────────────────────────────────

async function capture(cli) {
	const hostFile = cli.hostFileOverride ?? defaultHostFile();
	const install = await resolveInstallDir(cli.installDirOverride);
	const endpoint = readHostEndpoint(hostFile);
	if (endpoint.state === "malformed" || endpoint.state === "unreadable") throw new SafeError(ENDPOINT_TEXT[endpoint.state]);

	const snapshot = {
		v: 1,
		kind: SNAPSHOT_KIND,
		status: "ok",
		capturedAt: new Date().toISOString(),
		hostFile,
		installDir: install.dir,
		installDirSource: install.source,
		hostState: endpoint.state,
		host: null,
		restoreSupported: null,
		restoreId: null,
		ptys: [],
		sessions: [],
		settingsHash: null,
		settingsSource: null,
		artifacts: null,
	};

	if (endpoint.state === "live") {
		const conn = await connectHost(endpoint, CONNECT_TIMEOUT_MS);
		try {
			const [info, ptys, sessions, settings] = await Promise.all([
				conn.call("host.info"),
				conn.call("pty.list"),
				conn.call("sessions.list"),
				conn.call("settings.get"),
			]);
			snapshot.host = safeHostInfo(info);
			if (snapshot.host.pid !== endpoint.pid) throw new SafeError("host.info pid does not match host.json");
			if (!Array.isArray(ptys)) throw new SafeError("pty.list returned an unexpected shape");
			if (!Array.isArray(sessions?.live)) throw new SafeError("sessions.list returned an unexpected shape");
			snapshot.ptys = ptys
				.map(safePty)
				.filter(p => !p.exited)
				.map(({ exited, ...p }) => p);
			snapshot.sessions = sessions.live.map(safeSession);
			snapshot.settingsHash = settingsHash(settings);
			snapshot.settingsSource = "host";
			try {
				const report = safeReport(await conn.call("host.restore", CAPTURE_RESTORE_TIMEOUT_MS));
				snapshot.restoreSupported = true;
				snapshot.restoreId = report?.id ?? null;
			} catch (err) {
				if (!(err instanceof HostCallError && err.code === "unknown_method")) throw err;
				snapshot.restoreSupported = false;
			}
		} finally {
			conn.close();
		}
	} else {
		if (samePath(hostFile, defaultHostFile())) await requireNoUnreachableInstalledHost(install.dir);
		// No running host: settings as the next host would load them.
		snapshot.settingsHash = settingsFileHash(path.dirname(hostFile));
		snapshot.settingsSource = "file";
	}
	snapshot.artifacts = await installedArtifacts(install.dir);
	return snapshot;
}

function captureSummary(s) {
	const kinds = k => s.ptys.filter(p => p.kind === k).length;
	const external = s.sessions.filter(x => x.ptyId === null).length;
	const host = s.host
		? `host pid ${s.host.pid} ${fmtStamp(s.host)}; restore ${s.restoreSupported ? "supported" : "NOT supported"}`
		: `no live host (${s.hostState})`;
	return `capture ok: ${host}; ${s.ptys.length} host-owned PTY(s) (omp ${kinds("omp")}, shell ${kinds("shell")}); ${external} external session(s)`;
}

// ── Verify ───────────────────────────────────────────────────────────────────────────────────────────────────────

function loadBefore(file) {
	let doc;
	try {
		doc = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
	} catch {
		throw new SafeError("the --before snapshot is missing, unreadable or not JSON");
	}
	if (doc?.kind !== SNAPSHOT_KIND || doc.v !== 1 || doc.status !== "ok") {
		throw new SafeError("the --before file is not a successful inspect.mjs capture");
	}
	const capturedAtMs = Date.parse(doc.capturedAt);
	if (!Number.isFinite(capturedAtMs) || !Array.isArray(doc.ptys) || !Array.isArray(doc.sessions)) {
		throw new SafeError("the --before snapshot lacks capturedAt, ptys or sessions");
	}
	if (doc.host !== null && !Number.isSafeInteger(doc.host?.pid)) throw new SafeError("the --before snapshot has an invalid host");
	return { ...doc, capturedAtMs };
}

/** One read-only pass over the live host. The connection is reused across passes while host.json is unchanged. */
async function gatherLive(state, hostFile, remainingMs) {
	const endpoint = readHostEndpoint(hostFile);
	const live = { host: null, unavailable: null, ptys: [], sessions: [], settingsHash: null, restore: null };
	if (endpoint.state !== "live") {
		closeState(state);
		live.unavailable = ENDPOINT_TEXT[endpoint.state];
		live.settingsHash = settingsFileHash(path.dirname(hostFile));
		return live;
	}
	if (state.conn && (state.conn.closed || state.pid !== endpoint.pid || state.port !== endpoint.port)) closeState(state);
	try {
		if (!state.conn) {
			state.conn = await connectHost(endpoint, Math.max(1000, Math.min(CONNECT_TIMEOUT_MS, remainingMs)));
			state.pid = endpoint.pid;
			state.port = endpoint.port;
		}
		const conn = state.conn;
		const [info, ptys, sessions, settings] = await Promise.all([
			conn.call("host.info"),
			conn.call("pty.list"),
			conn.call("sessions.list"),
			conn.call("settings.get"),
		]);
		const host = safeHostInfo(info);
		if (host.pid !== endpoint.pid) throw new SafeError("host.info pid does not match host.json");
		if (!Array.isArray(ptys) || !Array.isArray(sessions?.live)) throw new SafeError("pty.list/sessions.list returned an unexpected shape");
		live.host = host;
		live.ptys = ptys.map(safePty);
		live.sessions = sessions.live.map(safeSession);
		live.settingsHash = settingsHash(settings);
		try {
			// Waits for this host's startup restore to finish (no server-side deadline).
			live.restore = { supported: true, report: safeReport(await conn.call("host.restore", Math.max(1000, remainingMs))) };
		} catch (err) {
			if (err instanceof HostCallError && err.code === "unknown_method") live.restore = { supported: false, report: null };
			else live.restore = { supported: null, report: null, error: safeMessage(err) };
		}
	} catch (err) {
		closeState(state);
		live.host = null;
		live.unavailable = `host not inspectable: ${safeMessage(err)}`;
		live.settingsHash = settingsFileHash(path.dirname(hostFile));
	}
	return live;
}

function closeState(state) {
	state.conn?.close();
	state.conn = null;
}

function baselineStamp(before) {
	if (before.host) return { commit: before.host.commit ?? null, dirty: before.host.dirty ?? null };
	const s = before.artifacts?.hostStamp;
	return s ? { commit: s.commit ?? null, dirty: s.dirty ?? null } : null;
}

/** Checks that depend on the live host and session inventory (re-evaluated until they pass or time runs out). */
function liveChecks(ctx, live) {
	const { before, mode } = ctx;
	const checks = [];
	const add = (check, ok, detail) => checks.push({ check, ok: !!ok, detail });
	const ownedBase = before.ptys;
	const externalBase = before.sessions.filter(s => s.ptyId === null);

	add(
		"baseline.hostFile",
		samePath(before.hostFile, ctx.hostFile),
		samePath(before.hostFile, ctx.hostFile) ? "same host file as the baseline" : "host file differs from the baseline capture",
	);
	add(
		"baseline.installDir",
		samePath(before.installDir, ctx.installDir),
		samePath(before.installDir, ctx.installDir) ? "same install dir as the baseline" : "install dir differs from the baseline capture",
	);

	// Settings and journals do not need the host.
	if (!before.settingsHash) add("settings.unchanged", false, "baseline settings hash is missing");
	else if (!live.settingsHash) add("settings.unchanged", false, "current settings could not be read");
	else add("settings.unchanged", live.settingsHash === before.settingsHash, live.settingsHash === before.settingsHash ? "canonical settings hash unchanged" : "canonical settings hash changed");
	const journals = before.sessions.filter(s => s.journalPath);
	const missingJournals = journals.filter(s => !isFile(s.journalPath));
	add(
		"journals.present",
		missingJournals.length === 0,
		missingJournals.length
			? `${missingJournals.length} of ${journals.length} baseline journal(s) missing (sessions ${missingJournals.map(s => s.instanceId).join(", ")})`
			: `${journals.length} baseline journal(s) present`,
	);

	if (!live.host) {
		add("host.reachable", false, live.unavailable ?? "no live host");
		if (ownedBase.length || externalBase.length) add("inventory", false, "not checked: host unavailable");
		return checks;
	}
	const host = live.host;
	add("host.reachable", true, `host pid ${host.pid} answered read-only calls`);

	const expected = { commit: ctx.expectedCommit, dirty: ctx.expectedDirty };
	const stampOk = host.commit === expected.commit && host.dirty === expected.dirty;
	add("host.stamp.expected", stampOk, `running ${fmtStamp(host)}; expected ${fmtStamp(expected)}`);

	const livePty = id => live.ptys.find(p => p.ptyId === id) ?? null;
	const rowByPty = id => live.sessions.find(s => s.ptyId === id) ?? null;
	const baseSessionByPty = id => before.sessions.find(s => s.ptyId === id) ?? null;

	if (mode === "GuiOnly") {
		if (before.host) add("host.pid", host.pid === before.host.pid, host.pid === before.host.pid ? `unchanged (${host.pid})` : `changed from ${before.host.pid} to ${host.pid}`);
		else add("host.pid", true, "no baseline host; pid continuity not applicable");
		const base = baselineStamp(before);
		if (!base?.commit) add("host.stamp.baseline", false, "baseline host stamp is unknown");
		else {
			const same = host.commit === base.commit && host.dirty === base.dirty;
			add("host.stamp.baseline", same, `running ${fmtStamp(host)}; baseline ${fmtStamp(base)}`);
		}
		if (before.restoreSupported === true && live.restore?.supported !== true) {
			add("restore.available", false, live.restore?.error ?? "host.restore is no longer available");
		}
		if (before.restoreSupported === true && live.restore?.supported === true) {
			const id = live.restore.report?.id ?? null;
			add("restore.unchanged", id === before.restoreId, id === before.restoreId ? "no new restore report" : "a different restore report appeared");
		}
		for (const b of ownedBase) {
			const p = livePty(b.ptyId);
			const why = [];
			if (!p) why.push("not in pty.list");
			else {
				if (p.exited) why.push("exited");
				if (p.pid !== b.pid) why.push(`child pid changed (${b.pid} -> ${p.pid})`);
				if (p.kind !== b.kind) why.push("kind changed");
				if (!samePath(p.cwd, b.cwd)) why.push("cwd changed");
			}
			add(`pty ${b.ptyId} preserved`, why.length === 0, why.length ? `${b.kind} PTY ${b.ptyId}: ${why.join("; ")}` : `${b.kind} PTY ${b.ptyId} alive with child pid ${b.pid}`);
		}
		for (const b of before.sessions.filter(s => s.ptyId !== null)) {
			const row = rowByPty(b.ptyId);
			const why = [];
			if (!row) why.push("no live row for its PTY");
			else {
				if (row.pid !== b.pid) why.push("process changed");
				if (logicalId(b) && logicalId(row) !== logicalId(b)) why.push("session id changed");
				if (b.status === "live" && row.status !== "live") why.push(`status ${row.status}`);
				if (b.hadBridge && !row.hadBridge) why.push("bridge not connected");
				if (b.relayConnected && !row.relayConnected) why.push("relay not connected");
			}
			add(`owned session ${b.instanceId}`, why.length === 0, why.length ? why.join("; ") : `same process and session on PTY ${b.ptyId}`);
		}
	} else {
		if (before.host) add("host.pid", host.pid !== before.host.pid, host.pid !== before.host.pid ? `new host pid ${host.pid} (was ${before.host.pid})` : `host pid ${host.pid} did not change`);
		else add("host.pid", true, `no baseline host; host pid ${host.pid}`);
		fullRestoreChecks(ctx, live, add, { livePty, rowByPty, baseSessionByPty });
	}

	for (const b of externalBase) {
		const row = live.sessions.find(s => s.instanceId === b.instanceId) ?? live.sessions.find(s => s.ptyId === null && s.pid === b.pid) ?? null;
		const why = [];
		if (!row) why.push("not in the live list");
		else {
			if (row.pid !== b.pid) why.push("process changed");
			if (logicalId(b) && logicalId(row) !== logicalId(b)) why.push("session id changed");
			if (b.status === "live" && row.status !== "live") why.push(`status ${row.status}`);
			if (b.hadBridge && !row.hadBridge) why.push("bridge not reconnected");
			if (b.relayConnected && !row.relayConnected) why.push("relay not reconnected");
		}
		add(`external session ${b.instanceId}`, why.length === 0, why.length ? why.join("; ") : `same process ${b.pid} and session`);
	}
	return checks;
}

function fullRestoreChecks(ctx, live, add, { livePty, rowByPty, baseSessionByPty }) {
	const { before } = ctx;
	const ownedBase = before.ptys;
	if (before.restoreSupported === false && ownedBase.length) {
		add("restore.baselineSupport", false, `baseline host did not implement host.restore; ${ownedBase.length} host-owned PTY(s) could not be saved`);
	}
	const rs = live.restore;
	let fresh = null;
	if (rs?.error) add("restore.report", false, `host.restore failed: ${rs.error}`);
	else if (!rs?.supported) add("restore.report", false, "the running host does not implement host.restore (unknown_method)");
	else if (!rs.report) {
		add(
			"restore.report",
			ownedBase.length === 0,
			ownedBase.length ? `no restore report although ${ownedBase.length} host-owned PTY(s) existed at baseline` : "no restore report; none expected (no baseline host-owned PTYs)",
		);
	} else {
		const r = rs.report;
		const isFresh = r.id !== null && r.id !== before.restoreId && r.savedAt !== null && r.savedAt >= before.capturedAtMs - SAVED_AT_SKEW_MS;
		if (isFresh) {
			fresh = r;
			add("restore.report", true, `fresh restore report with ${r.entries.length} entr${r.entries.length === 1 ? "y" : "ies"}`);
		} else {
			add(
				"restore.report",
				ownedBase.length === 0,
				`restore report is not from this update (same id as baseline or saved before the capture)${ownedBase.length ? "" : "; none expected"}`,
			);
		}
	}

	for (const b of ownedBase) {
		const name = `restore.pty ${b.kind} ${b.ptyId}`;
		if (!fresh) {
			add(name, false, "no outcome: no fresh restore report");
			continue;
		}
		const matches = fresh.entries.filter(e => e.oldPtyId === b.ptyId && e.kind === b.kind);
		if (matches.length === 0) add(name, false, "missing at cutover (no restore entry; may have exited before the restore capture)");
		else if (matches.length > 1) add(name, false, `${matches.length} restore entries for one baseline PTY`);
		else add(name, true, `restore outcome ${matches[0].outcome}`);
	}
	if (!fresh) return;

	for (const e of fresh.entries) {
		const base = ownedBase.find(b => b.ptyId === e.oldPtyId && b.kind === e.kind) ?? null;
		const baseSession = base ? baseSessionByPty(base.ptyId) : null;
		const name = `restore.entry ${e.kind} ${e.oldPtyId}${base ? "" : " (not in baseline)"}`;
		const why = [];
		const p = e.newPtyId !== null ? livePty(e.newPtyId) : null;
		switch (e.outcome) {
			case "skipped":
			case "failed":
				why.push(`${e.outcome}${e.reason ? `: ${e.reason}` : ""}`);
				break;
			case "reopened":
				if (e.kind !== "shell") why.push("reopened outcome for a non-shell entry");
				if (e.reason === "cwd_fallback_home") why.push("shell reopened in the home directory (cwd fallback)");
				if (!p) why.push("new PTY not in pty.list");
				else {
					if (p.exited) why.push("new PTY exited");
					if (p.kind !== "shell") why.push("new PTY is not a shell");
					if (base && !samePath(p.cwd, base.cwd)) why.push("cwd differs from baseline");
				}
				break;
			case "resumed": {
				if (e.kind !== "omp") why.push("resumed outcome for a non-omp entry");
				if (!p) why.push("new PTY not in pty.list");
				else {
					if (p.exited) why.push("new PTY exited");
					if (p.kind !== "omp") why.push("new PTY is not omp");
					if (normProfile(p.profile) !== normProfile(e.profile)) why.push("profile differs from the saved one");
					if (base && normProfile(base.profile) !== normProfile(e.profile)) why.push("saved profile differs from baseline");
					if (base && !samePath(p.cwd, base.cwd)) why.push("cwd differs from baseline");
				}
				if (!e.sessionFile) why.push("missing journal");
				else if (!isFile(e.sessionFile)) why.push("journal missing on disk");
				if (baseSession?.journalPath && e.sessionFile && !samePath(baseSession.journalPath, e.sessionFile)) why.push("journal differs from baseline");
				if (baseSession && logicalId(baseSession) && e.sessionId !== logicalId(baseSession)) why.push("saved session id differs from baseline");
				const row = e.newPtyId !== null ? rowByPty(e.newPtyId) : null;
				if (!row) why.push("no live session row for the new PTY");
				else {
					if (row.status !== "live") why.push(`session ${row.status ?? "not live"}`);
					if (!e.sessionId || logicalId(row) !== e.sessionId) why.push("live session id differs from the saved one");
					if (row.journalPath && e.sessionFile && !samePath(row.journalPath, e.sessionFile)) why.push("live journal differs from the saved one");
					if (baseSession?.hadBridge && !row.hadBridge) why.push("bridge not connected");
					if (baseSession?.relayConnected && !row.relayConnected) why.push("relay not connected");
				}
				break;
			}
			case "alreadyLive": {
				const row = live.sessions.find(s => s.instanceId === e.instanceId) ?? null;
				if (!row) why.push("no matching live session");
				else {
					if (row.status !== "live") why.push(`session ${row.status ?? "not live"}`);
					if (!e.sessionId || logicalId(row) !== e.sessionId) why.push("live session id differs from the saved one");
					if (normProfile(row.profile) !== normProfile(e.profile)) why.push("live profile differs from the saved one");
					if (baseSession?.hadBridge && !row.hadBridge) why.push("bridge not reconnected");
					if (baseSession?.relayConnected && !row.relayConnected) why.push("relay not reconnected");
				}
				break;
			}
			default:
				why.push("unrecognized restore outcome");
		}
		add(name, why.length === 0, why.length ? `${e.outcome}: ${why.join("; ")}` : `${e.outcome}${e.newPtyId !== null ? ` as PTY ${e.newPtyId}` : ""}`);
	}
}

/** Installed artifacts against the build (Full) or the baseline hashes (GuiOnly). Missing files fail. */
async function artifactChecks(ctx) {
	const checks = [];
	const add = (check, ok, detail) => checks.push({ check, ok: !!ok, detail });
	const inst = installedPaths(ctx.installDir);

	const installedGui = readFileOrNull(inst.gui);
	const builtGui = readFileOrNull(path.join(REPO, "target", "release", "omp-desktop.exe"));
	if (!installedGui) add("artifact.gui", false, "installed omp-desktop.exe is missing or unreadable");
	else if (!builtGui) add("artifact.gui", false, "target\\release\\omp-desktop.exe is missing or unreadable");
	else {
		const r = compareGui(installedGui, builtGui);
		add("artifact.gui", r.ok, r.detail);
	}

	const installedHost = fileFacts(inst.host);
	const installedBridge = fileFacts(inst.bridge);
	if (ctx.mode === "Full") {
		const staged = stagedHostPath();
		const stagedFacts = fileFacts(staged.file);
		if (!installedHost) add("artifact.host", false, "installed omp-desktop-host.exe is missing or unreadable");
		else if (!stagedFacts) add("artifact.host", false, `${staged.label} is missing or unreadable`);
		else add("artifact.host", installedHost.sha256 === stagedFacts.sha256, `installed host ${installedHost.sha256 === stagedFacts.sha256 ? "matches" : "differs from"} ${staged.label}`);

		const repoBridge = fileFacts(path.join(REPO, "bridge", "omp-desktop-bridge.ts"));
		if (!installedBridge) add("artifact.bridge", false, "installed bridge\\omp-desktop-bridge.ts is missing or unreadable");
		else if (!repoBridge) add("artifact.bridge", false, "repository bridge\\omp-desktop-bridge.ts is missing or unreadable");
		else add("artifact.bridge", installedBridge.sha256 === repoBridge.sha256, `installed bridge ${installedBridge.sha256 === repoBridge.sha256 ? "matches" : "differs from"} the repository bridge`);

		const stamp = await hostStamp(inst.host);
		const ok = stamp?.known === true && stamp.commit === ctx.expectedCommit && stamp.dirty === ctx.expectedDirty;
		add("artifact.hostStamp", ok, stamp ? `installed host --version ${stamp.known ? fmtStamp(stamp) : stamp.detail ?? "unknown"}; expected ${fmtStamp({ commit: ctx.expectedCommit, dirty: ctx.expectedDirty })}` : "installed host is missing");
	} else {
		const base = ctx.before.artifacts ?? {};
		for (const [key, now, label] of [
			["host", installedHost, "omp-desktop-host.exe"],
			["bridge", installedBridge, "bridge\\omp-desktop-bridge.ts"],
		]) {
			const was = base[key];
			if (!was?.sha256) add(`artifact.${key}`, false, `baseline hash for installed ${label} is missing`);
			else if (!now) add(`artifact.${key}`, false, `installed ${label} is missing or unreadable`);
			else add(`artifact.${key}`, now.sha256 === was.sha256, `installed ${label} ${now.sha256 === was.sha256 ? "unchanged since" : "changed since"} the baseline`);
		}
	}
	return checks;
}

async function verify(cli) {
	const started = Date.now();
	const hostFile = cli.hostFileOverride ?? defaultHostFile();
	const health = {
		v: 1,
		kind: HEALTH_KIND,
		status: "failed",
		mode: cli.mode,
		checkedAt: null,
		elapsedMs: 0,
		attempts: 0,
		visualVerification: "not-performed",
		scope: SCOPE_NOTE,
		expected: { commit: cli.expectedCommit, dirty: cli.expectedDirty },
		hostFile,
		installDir: null,
		baseline: null,
		host: null,
		restore: null,
		checks: [],
	};
	try {
		const before = loadBefore(cli.before);
		health.baseline = {
			capturedAt: before.capturedAt,
			hostPid: before.host?.pid ?? null,
			hostStamp: baselineStamp(before),
			restoreSupported: before.restoreSupported ?? null,
			restoreId: before.restoreId ?? null,
			ownedPtys: before.ptys.length,
			externalSessions: before.sessions.filter(s => s.ptyId === null).length,
		};
		const install = await resolveInstallDir(cli.installDirOverride);
		health.installDir = install.dir;
		const ctx = { ...cli, before, hostFile, installDir: install.dir };

		const deadline = started + cli.timeoutMs;
		const state = { conn: null };
		let live;
		let checks;
		try {
			for (;;) {
				health.attempts++;
				live = await gatherLive(state, hostFile, deadline - Date.now());
				checks = liveChecks(ctx, live);
				if (checks.every(c => c.ok) || Date.now() + POLL_INTERVAL_MS >= deadline) break;
				await sleep(POLL_INTERVAL_MS);
			}
		} finally {
			closeState(state);
		}
		health.host = live.host;
		health.restore = live.restore ? { supported: live.restore.supported, report: reportSummary(live.restore.report) } : null;
		health.checks = [...checks, ...(await artifactChecks(ctx))];
	} catch (err) {
		health.checks.push({ check: "inspector", ok: false, detail: safeMessage(err) });
	}
	health.status = health.checks.length && health.checks.every(c => c.ok) ? "passed" : "failed";
	health.checkedAt = new Date().toISOString();
	health.elapsedMs = Date.now() - started;
	return health;
}

// ── Main ─────────────────────────────────────────────────────────────────────────────────────────────────────────

async function main() {
	let cli;
	try {
		cli = parseCli(process.argv.slice(2));
	} catch (err) {
		console.error(`inspect.mjs: ${safeMessage(err)}`);
		console.error("usage: node inspect.mjs capture --out ABS [--host-file ABS] [--install-dir ABS]");
		console.error("       node inspect.mjs verify --before ABS --mode GuiOnly|Full --expected-commit HASH --expected-dirty true|false --out ABS [--host-file ABS] [--install-dir ABS] [--timeout-sec N]");
		return 2;
	}
	try {
		await ensureOutputDir(cli.out);
	} catch (err) {
		console.error(`inspect.mjs: ${safeMessage(err)}`);
		return 1;
	}

	if (cli.command === "capture") {
		try {
			const snapshot = await capture(cli);
			writeJson(cli.out, snapshot);
			console.log(captureSummary(snapshot));
			return 0;
		} catch (err) {
			const error = safeMessage(err);
			try {
				writeJson(cli.out, { v: 1, kind: SNAPSHOT_ERROR_KIND, status: "failed", capturedAt: new Date().toISOString(), error });
			} catch {}
			console.error(`capture failed: ${error}`);
			return 1;
		}
	}

	const health = await verify(cli);
	try {
		writeJson(cli.out, health);
	} catch {
		console.error("inspect.mjs: could not write the health file");
		health.status = "failed";
	}
	const failed = health.checks.filter(c => !c.ok);
	console.log(`verify ${health.status} (${cli.mode}): ${health.checks.length - failed.length}/${health.checks.length} checks ok; GUI visual state not verified`);
	for (const c of failed) console.log(`FAIL ${c.check}: ${c.detail}`);
	return health.status === "passed" ? 0 : 1;
}

process.exitCode = await main();
