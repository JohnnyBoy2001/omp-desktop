// Live smoke test for upgrade-time session restore (isolated test hosts; never the real host).
//
//   cargo build -p omp-desktop-host
//   node crates/omp-desktop-host/smoke/restore-smoke.mjs [--prompt]
//
// Runs `target/debug/omp-desktop-host.exe --headless --test-only-own --test-spawn-dir <tmp>/spawn
// --test-history-dir <tmp>/hist` with OMP_DESKTOP_HOST_FILE=<tmp>/host.json, several times:
//   A  two shells + two throwaway omp sessions (one resumed from a fixture journal); the busy wait
//      aborts with exit 3; a blocked save exits 4 with the host left running; then
//      `--quit --restore --wait-idle 30` saves them
//   B  restores them (`host.restore` report, shell scrollback seed, omp resume); plain `--quit`
//   C  nothing to restore after a plain quit
//   D  stale (8 days) and E foreign-hostFile manifests are discarded
// Prints one JSON line per check. Secrets are never printed. No model call unless --prompt (one
// cheap prompt creates the fixture journal instead of a synthetic one).

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, bridgeClient, report, results, sleep, until } from "./lib.mjs";

if (Number(process.versions.node.split(".")[0]) < 22) throw new Error(`restore-smoke needs Node 22+ (global WebSocket); this is Node ${process.versions.node}`);

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..", "..", "..");
const exe = process.env.HOST_EXE || path.join(repo, "target", "debug", "omp-desktop-host.exe");
const usePrompt = process.argv.slice(2).includes("--prompt");

fs.mkdirSync(path.join(repo, ".spike-tmp"), { recursive: true });
const tmp = fs.mkdtempSync(path.join(repo, ".spike-tmp", "restore-smoke-"));
const hostFile = path.join(tmp, "host.json");
const restoreDir = path.join(tmp, "restore");
const spawnDir = path.join(tmp, "spawn");
const work1 = path.join(tmp, "work1");
const work2 = path.join(tmp, "work2");
const histDir = path.join(tmp, "hist");
for (const d of [spawnDir, work1, work2, path.join(histDir, "-smoke")]) fs.mkdirSync(d, { recursive: true });

const env = { ...process.env, OMP_DESKTOP_HOST_FILE: hostFile, OMP_DESKTOP_LOG: "info" };
const hostArgs = [
	"--headless",
	"--test-only-own",
	"--test-spawn-dir",
	spawnDir,
	"--test-history-dir",
	histDir,
	...(process.env.OMP ? ["--omp", process.env.OMP] : []),
	...(process.env.OMP_TEST_MODEL ? ["--test-model", process.env.OMP_TEST_MODEL] : []),
];
const VERSION_RE = /^omp-desktop-host \S+ commit=([0-9a-f]{40}|unknown) dirty=(true|false|unknown)\s*$/;
const SEPARATOR = "OMP Desktop was updated";
const samePath = (a, b) => !!a && !!b && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const alive = pid => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

const hosts = new Set(); // every test host from spawn on, so cleanup stops even one that never started
let current = null; // the host the checks are driving (its log goes into a failure report)
const exited = proc => proc.exitCode !== null || proc.signalCode !== null;

async function startHost(tag) {
	const proc = spawn(exe, hostArgs, { env, stdio: ["pipe", "ignore", "pipe"] });
	let log = "";
	const h = { tag, proc, info: null, c: null, log: () => log };
	hosts.add(h);
	current = h;
	proc.on("error", err => (log += `\nspawn failed: ${err.message}`));
	proc.stdin.on("error", () => {}); // EPIPE once the host is gone
	proc.stderr.on("data", d => (log += d));
	const info = await until(() => {
		try {
			const j = JSON.parse(fs.readFileSync(hostFile, "utf8"));
			return j.pid === proc.pid ? j : null;
		} catch {
			return null;
		}
	}, 15000);
	if (!info) {
		report(`host ${tag} started`, false, { log: log.slice(-2000) });
		throw new Error(`host ${tag} did not start`);
	}
	h.info = info;
	h.c = await Client.open(`ws://127.0.0.1:${info.port}/v1?token=${info.token}`);
	return h;
}

/** `omp-desktop-host --quit …` against the test host; returns { status, stdout }. */
function quitCli(...args) {
	const r = spawnSync(exe, ["--quit", ...args], { env, encoding: "utf8", timeout: 180000 });
	return { status: r.status, stdout: (r.stdout ?? "").trim(), stderr: (r.stderr ?? "").trim() };
}

/** Clean stop through the headless stdin `quit`; a host that ignores it (e.g. stuck in startup) is killed. */
async function stopByStdin(h) {
	h.c?.ws.close();
	if (!exited(h.proc)) {
		h.proc.stdin.write("quit\n");
		if (!(await until(() => exited(h.proc), 15000))) {
			h.proc.kill();
			await until(() => exited(h.proc), 5000);
		}
	}
	hosts.delete(h);
	if (current === h) current = null;
}

/** Synthetic v3 journal: header (cwd work1) + one user and one assistant message. */
function writeFixture() {
	const file = path.join(histDir, "-smoke", "fixture.jsonl");
	const id = crypto.randomUUID();
	const ts = new Date().toISOString();
	const lines = [
		{ type: "session", version: 3, id, timestamp: ts, cwd: work1 },
		{ type: "message", id: "u1", parentId: null, timestamp: ts, message: { role: "user", content: [{ type: "text", text: "restore smoke fixture" }], timestamp: Date.now() } },
		{
			type: "message",
			id: "a1",
			parentId: "u1",
			timestamp: ts,
			message: { role: "assistant", content: [{ type: "text", text: "OK" }], api: "openai-completions", provider: "github-copilot", model: "gpt-5-mini", stopReason: "stop", timestamp: Date.now() },
		},
	];
	fs.writeFileSync(file, lines.map(l => JSON.stringify(l)).join("\n") + "\n");
	return file;
}

/** --prompt: one cheap prompt on a fresh test session; its journal becomes the fixture. */
async function promptFixture(c) {
	const sp = await c.call("pty.spawnOmp", { cwd: work1, profile: "default", cols: 120, rows: 32 });
	const ptyId = sp.r?.ptyId;
	const row = await until(async () => (await c.call("sessions.list")).r.live.find(s => s.ptyId === ptyId && s.status === "live" && s.bridge), 90000, 250);
	if (!row) return null;
	const sentAt = Date.now();
	await c.call("bridge.call", { instanceId: row.instanceId, method: "prompt", params: { text: "Reply with exactly: OK", streamingBehavior: "steer" } }, 60000);
	await c.waitEvent(e => e.e === "bridge.event" && e.p.instanceId === row.instanceId && e.p.event?.name === "agent_end" && e.at >= sentAt, 120000);
	const file = (await c.call("sessions.list")).r.live.find(s => s.instanceId === row.instanceId)?.bridge?.sessionFile;
	await c.call("pty.kill", { ptyId });
	await c.waitEvent(e => e.e === "pty.exit" && e.p.ptyId === ptyId, 15000);
	return file;
}

async function liveRow(c, pred, timeoutMs) {
	return until(async () => (await c.call("sessions.list")).r.live.find(pred), timeoutMs, 250);
}

async function main() {
	// ── --version: pure print, no host interaction ───────────────────────────────────────
	const version = () => spawnSync(exe, ["--version"], { env, encoding: "utf8" });
	const v0 = version();
	report("--version", v0.status === 0 && VERSION_RE.test(v0.stdout), { stdout: v0.stdout.trim() });

	// ── host A ───────────────────────────────────────────────────────────────────────────
	const A = await startHost("A");
	const v1 = version();
	report("--version while host A runs leaves it alone", v1.status === 0 && alive(A.proc.pid) && JSON.parse(fs.readFileSync(hostFile, "utf8")).pid === A.proc.pid);

	const fixture = usePrompt ? await promptFixture(A.c) : writeFixture();
	report("fixture journal", !!fixture && fs.existsSync(fixture), { prompt: usePrompt });

	const s1 = (await A.c.call("pty.spawnShell", { cwd: work1, cols: 100, rows: 30 })).r?.ptyId;
	await A.c.call("pty.attach", { ptyId: s1, cols: 100, rows: 30 });
	const mark = `restore-mark-${Date.now() % 100000}`;
	await sleep(1500);
	A.c.input(s1, `echo ${mark}\r`);
	const echoed = await until(() => A.c.output(s1).split(mark).length > 2, 15000);
	await A.c.call("pty.detach", { ptyId: s1 });
	const s2 = (await A.c.call("pty.spawnShell", { cwd: work2 })).r?.ptyId;
	report("A: shells", !!echoed && s2 !== undefined, { s1, s2 });

	const o1Pty = (await A.c.call("pty.spawnOmp", { cwd: work1, profile: "default", resume: fixture })).r?.ptyId;
	const o2Pty = (await A.c.call("pty.spawnOmp", { cwd: work2 })).r?.ptyId;
	const o1 = await liveRow(A.c, s => s.ptyId === o1Pty && s.status === "live" && samePath(s.bridge?.sessionFile, fixture), 90000);
	report("A: omp O1 resumed the fixture and is live", !!o1, { o1Pty, o2Pty, instanceId: o1?.instanceId });
	if (!o1) throw new Error("O1 never went live");
	await A.c.call("ui.viewing", { instanceId: o1.instanceId, focused: true });

	// ── busy wait: --if-busy abort leaves the host untouched ─────────────────────────────
	const fake = await bridgeClient(A.info, { pid: o1.pid, sessionId: o1.sessionId, cwd: work1, state: { ...o1.bridge, busy: true } });
	const busy = await liveRow(A.c, s => s.instanceId === o1.instanceId && s.busy === true, 5000);
	const t0 = Date.now();
	const aborted = quitCli("--restore", "--wait-idle", "3", "--if-busy", "abort");
	report("busy session: --if-busy abort exits 3, host untouched", !!busy && aborted.status === 3 && alive(A.proc.pid) && !fs.existsSync(restoreDir), {
		status: aborted.status,
		ms: Date.now() - t0,
		stdout: aborted.stdout,
		hostAlive: alive(A.proc.pid),
		restoreDirExists: fs.existsSync(restoreDir),
	});
	fake.sock.destroy();
	const idle = await liveRow(A.c, s => s.instanceId === o1.instanceId && s.busy === false, 10000);
	report("fake bridge gone → O1 idle again", !!idle);

	// ── failed save: exit 4, the host and its PTYs keep running ──────────────────────────
	const ptysBefore = (await A.c.call("pty.list")).r.filter(p => !p.exited);
	fs.writeFileSync(restoreDir, "blocks the save"); // a file where the restore directory goes
	const notSaved = quitCli("--restore");
	await sleep(500); // a host that (wrongly) quit would be gone by now
	const ptysAfter = (await A.c.call("pty.list")).r.filter(p => !p.exited);
	report(
		"failed save: --quit --restore exits 4, host, PTYs and GUI untouched",
		notSaved.status === 4 &&
			/^restore NOT saved: .+; host left running$/.test(notSaved.stdout) &&
			alive(A.proc.pid) &&
			ptysAfter.length === ptysBefore.length &&
			ptysBefore.every(p => alive(p.pid)) &&
			!A.c.events.some(e => e.e === "ui.quit") &&
			fs.statSync(restoreDir).isFile(),
		{ status: notSaved.status, stdout: notSaved.stdout, stderr: notSaved.stderr, ptys: ptysAfter.length },
	);
	fs.rmSync(restoreDir);

	// ── restore quit ─────────────────────────────────────────────────────────────────────
	const ptysA = (await A.c.call("pty.list")).r.filter(p => !p.exited);
	const quit = quitCli("--restore", "--wait-idle", "30");
	report("--quit --restore exits 0 and reports the save", quit.status === 0 && quit.stdout.includes("restore saved: 2 sessions, 2 terminals"), {
		status: quit.status,
		stdout: quit.stdout,
		stderr: quit.stderr,
	});
	await until(() => A.proc.exitCode !== null, 10000);
	current = null;
	const manifestPath = path.join(restoreDir, "manifest.json");
	const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, "utf8")) : null;
	const maxId = Math.max(...ptysA.map(p => p.ptyId));
	report("manifest written", !!manifest && manifest.ptys.length === 4 && manifest.selected === o1.instanceId && manifest.nextPtyId > maxId, {
		files: fs.existsSync(restoreDir) ? fs.readdirSync(restoreDir).sort() : null,
		entries: manifest?.ptys.map(p =>
			p.kind === "omp"
				? { kind: p.kind, ptyId: p.ptyId, cwd: path.basename(p.cwd), sessionFile: p.sessionFile && path.basename(p.sessionFile), busy: p.busy }
				: { kind: p.kind, ptyId: p.ptyId, cwd: path.basename(p.cwd), cols: p.cols, rows: p.rows, scrollback: p.scrollback, truncated: p.truncated },
		),
		selectedMatches: manifest?.selected === o1.instanceId,
		nextPtyId: manifest?.nextPtyId,
		idle: manifest?.idle,
		testMode: manifest?.testMode,
	});
	const bin = path.join(restoreDir, `shell-${s1}.bin`);
	report("shell scrollback saved", fs.existsSync(bin) && fs.readFileSync(bin, "utf8").includes(mark), { mark });
	report("host A gone with its PTYs", !fs.existsSync(hostFile) && ptysA.every(p => !alive(p.pid)));
	// Deterministic no-journal case: an omp entry whose sessionFile and sessionId exist nowhere.
	const ghost = {
		kind: "omp",
		ptyId: manifest.nextPtyId,
		cwd: work1,
		cols: 80,
		rows: 24,
		profile: "default",
		instanceId: "0000ghost0000000",
		sessionId: `never-written-${crypto.randomUUID()}`,
		sessionFile: path.join(spawnDir, "never-written.jsonl"),
		title: "ghost",
		busy: false,
		inputRequired: false,
	};
	fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, nextPtyId: manifest.nextPtyId + 1, ptys: [...manifest.ptys, ghost] }));
	report("synthetic no-journal omp entry added to the manifest", true, { ghostPtyId: ghost.ptyId });

	// ── host B restores ──────────────────────────────────────────────────────────────────
	const B = await startHost("B");
	const rep = (await B.c.call("host.restore", {}, 30000)).r;
	const byOld = id => rep?.entries.find(e => e.oldPtyId === id);
	report(
		"host.restore report",
		!!rep &&
			rep.id === manifest.id &&
			byOld(s1)?.outcome === "reopened" &&
			byOld(s2)?.outcome === "reopened" &&
			byOld(o1Pty)?.outcome === "resumed" &&
			["resumed", "skipped"].includes(byOld(o2Pty)?.outcome) &&
			rep.entries.every(e => e.newPtyId === null || e.newPtyId >= rep.firstPtyId) &&
			rep.selected === o1.instanceId,
		{
			firstPtyId: rep?.firstPtyId,
			selectedMatches: rep?.selected === o1.instanceId,
			entries: rep?.entries.map(e => ({
				kind: e.kind,
				oldPtyId: e.oldPtyId,
				outcome: e.outcome,
				newPtyId: e.newPtyId,
				reason: e.reason,
				sessionFile: e.sessionFile && path.basename(e.sessionFile),
				wasBusy: e.wasBusy,
			})),
		},
	);
	const g = byOld(ghost.ptyId);
	report("no-journal omp entry skipped", g?.outcome === "skipped" && g.reason === "no_journal" && g.newPtyId === null && g.sessionFile === null, { entry: g });
	report("restore dir consumed", !fs.existsSync(restoreDir));
	const ptysB = (await B.c.call("pty.list")).r.filter(p => !p.exited);
	const expected = rep?.entries.filter(e => e.newPtyId !== null) ?? [];
	report(
		"pty.list has the restored PTYs in their cwds",
		expected.every(e => {
			const p = ptysB.find(x => x.ptyId === e.newPtyId);
			const old = ptysA.find(x => x.ptyId === e.oldPtyId);
			return p && old && p.kind === e.kind && samePath(p.cwd, old.cwd);
		}),
		{
			ptys: expected.map(e => ({
				kind: e.kind,
				old: e.oldPtyId,
				new: e.newPtyId,
				oldCwd: path.basename(ptysA.find(x => x.ptyId === e.oldPtyId)?.cwd ?? ""),
				newCwd: path.basename(ptysB.find(x => x.ptyId === e.newPtyId)?.cwd ?? ""),
			})),
		},
	);
	const newS1 = byOld(s1)?.newPtyId;
	await B.c.call("pty.attach", { ptyId: newS1, cols: 100, rows: 30 });
	// The seed is replayed at once; the new shell's prompt follows the separator.
	const replay = await until(() => {
		const out = B.c.output(newS1);
		const sep = out.indexOf(SEPARATOR);
		return sep >= 0 && /PS [^\r\n]*>/.test(out.slice(sep)) ? out : null;
	}, 15000);
	await sleep(1500);
	const after = `after-${Date.now() % 100000}`;
	B.c.input(newS1, `echo ${after}\r`);
	const typed = await until(() => B.c.output(newS1).split(after).length > 2, 15000);
	const plainText = s =>
		s.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b[()][0-9A-Za-z]|\x1b[=>c]/g, "").replace(/\r/g, "");
	const lines = plainText(B.c.output(newS1))
		.split("\n")
		.map(l => l.trimEnd())
		.filter(Boolean);
	const at = needle => lines.findIndex(l => l.includes(needle));
	report("reopened shell: saved output, separator, then a working prompt", !!replay && replay.indexOf(mark) < replay.indexOf(SEPARATOR) && !!typed, {
		attachTranscript: lines.slice(Math.max(0, at(mark) - 1), at(after) + 2),
	});
	const newO1 = byOld(o1Pty)?.newPtyId;
	const o1b = await liveRow(B.c, s => s.ptyId === newO1 && s.status === "live" && s.sessionId === o1.sessionId && samePath(s.bridge?.sessionFile, fixture), 90000);
	report("resumed omp goes live with the same session", !!o1b, {
		sameSessionId: o1b?.sessionId === o1.sessionId,
		sessionFileBefore: path.relative(tmp, o1.bridge.sessionFile),
		sessionFileAfter: o1b && path.relative(tmp, o1b.bridge.sessionFile),
		cwd: o1b && path.basename(o1b.cwd),
	});

	// ── plain quit: nothing saved ────────────────────────────────────────────────────────
	B.c.ws.close();
	const plain = quitCli();
	await until(() => B.proc.exitCode !== null, 10000);
	current = null;
	report("plain --quit saves nothing", plain.status === 0 && !fs.existsSync(restoreDir), {
		status: plain.status,
		stdout: plain.stdout,
		restoreDirExists: fs.existsSync(restoreDir),
	});
	const C = await startHost("C");
	const repC = await C.c.call("host.restore", {}, 30000);
	const ptysC = (await C.c.call("pty.list")).r;
	report("host C: no restore, no PTYs", repC.ok && repC.r === null && ptysC.length === 0);
	await stopByStdin(C);

	// ── guards ───────────────────────────────────────────────────────────────────────────
	const guard = async (tag, mutate) => {
		fs.mkdirSync(restoreDir, { recursive: true });
		fs.writeFileSync(path.join(restoreDir, "manifest.json"), JSON.stringify(mutate({ ...manifest })));
		const H = await startHost(tag);
		const r = await H.c.call("host.restore", {}, 30000);
		const ptys = (await H.c.call("pty.list")).r;
		report(`host ${tag}: ${tag === "D" ? "8-day-old" : "foreign hostFile"} manifest discarded`, r.ok && r.r === null && ptys.length === 0 && !fs.existsSync(restoreDir));
		await stopByStdin(H);
	};
	await guard("D", m => ({ ...m, savedAt: Date.now() - 8 * 24 * 3600 * 1000 }));
	await guard("E", m => ({ ...m, hostFile: path.join(tmp, "other", "host.json") }));
	report("last host quit removes host.json", !fs.existsSync(hostFile));
}

try {
	await main();
} catch (err) {
	report("smoke aborted", false, { error: String(err?.message ?? err), log: current?.log().slice(-2000) });
} finally {
	for (const h of hosts) await stopByStdin(h).catch(() => {});
	try {
		fs.rmSync(tmp, { recursive: true, force: true });
	} catch (err) {
		console.error(`cannot delete ${tmp}: ${err.message}`);
	}
}
const failed = results.filter(r => !r.ok);
console.log(JSON.stringify({ summary: { checks: results.length, failed: failed.map(f => f.check) } }));
process.exit(failed.length ? 1 : 0);
