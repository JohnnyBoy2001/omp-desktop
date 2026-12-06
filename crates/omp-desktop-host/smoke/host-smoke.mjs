// Live smoke test for omp-desktop-host (isolated test host; never touches the real host.json).
//
//   cargo build -p omp-desktop-host
//   node crates/omp-desktop-host/smoke/host-smoke.mjs [--omp-session [--prompt]] [--toast] [--idle-seconds N]
//
// Starts `target/debug/omp-desktop-host.exe --headless --test-spawn-dir <tmp>/spawn` with
// OMP_DESKTOP_HOST_FILE=<tmp>/host.json, drives the WebSocket + bridge pipe APIs, prints one JSON
// line per check, and quits the host. Registry/history access is read-only; the user's real
// sessions are only listed (never linked, joined, or called). Secrets are never printed.
//   --omp-session  also spawn a throwaway omp (test flags: --no-extensions, GPT-6 Luna, private
//                  session dir) via pty.spawnOmp: starting→live, bridge auth, model.cycle, link
//   --prompt       with --omp-session: one cheap prompt; the row stays listed through the turn
//   --toast        with --omp-session: (with --prompt: the turn's completion/error toast) fake-bridge `ask` / `agent_end`
//                  events → toasts (aborted or viewed turn: none) → protocol activation; an externally killed omp →
//                  unexpected-exit toast → activation shows the GUI
//   --idle-seconds measure host CPU/RAM while idle (default 0 = skip)

import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, bridgeClient, report, results, sleep, until } from "./lib.mjs";

if (Number(process.versions.node.split(".")[0]) < 22) throw new Error(`host-smoke needs Node 22+ (global WebSocket); this is Node ${process.versions.node}`);

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..", "..", "..");
const exe = process.env.HOST_EXE || path.join(repo, "target", "debug", "omp-desktop-host.exe");
const argv = process.argv.slice(2);
const flag = name => argv.includes(name);
const idleSeconds = Number(argv[argv.indexOf("--idle-seconds") + 1] ?? 0) || 0;
// omp's base config root (`crates/omp-registry/src/paths.rs`).
const ompRoot = path.resolve(os.homedir(), process.env.PI_CONFIG_DIR || ".omp");

fs.mkdirSync(path.join(repo, ".spike-tmp"), { recursive: true });
const tmp = fs.mkdtempSync(path.join(repo, ".spike-tmp", "host-smoke-"));
const hostFile = path.join(tmp, "host.json");
const spawnDir = path.join(tmp, "spawn");
const workDir = path.join(tmp, "work");
fs.mkdirSync(spawnDir, { recursive: true });
fs.mkdirSync(workDir, { recursive: true });

// ── host process ─────────────────────────────────────────────────────────────────────────
const env = { ...process.env, OMP_DESKTOP_HOST_FILE: hostFile, OMP_DESKTOP_LOG: "info" };
const hostArgs = [
	"--headless",
	"--test-spawn-dir",
	spawnDir,
	...(process.env.OMP ? ["--omp", process.env.OMP] : []),
	...(process.env.OMP_TEST_MODEL ? ["--test-model", process.env.OMP_TEST_MODEL] : []),
];
const host = spawn(exe, hostArgs, { env, stdio: ["pipe", "ignore", "pipe"] });
let hostLog = "";
host.stderr.on("data", d => (hostLog += d));
const hostStart = Date.now();
const info = await until(() => fs.existsSync(hostFile) && JSON.parse(fs.readFileSync(hostFile, "utf8")), 15000);
report("host.json written", !!info, { ms: Date.now() - hostStart, keys: info ? Object.keys(info) : [] });
if (!info) {
	console.error(hostLog);
	process.exit(1);
}

function rawUpgrade(query, origin) {
	return new Promise(resolve => {
		const headers = {
			Connection: "Upgrade",
			Upgrade: "websocket",
			"Sec-WebSocket-Version": "13",
			"Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"),
		};
		if (origin) headers.Origin = origin;
		const req = http.request({ host: "127.0.0.1", port: info.port, path: `/v1${query}`, headers });
		req.on("upgrade", (res, socket) => {
			socket.destroy();
			resolve(101);
		});
		req.on("response", res => {
			res.resume();
			resolve(res.statusCode);
		});
		req.on("error", () => resolve(-1));
		req.end();
	});
}

const url = `ws://127.0.0.1:${info.port}/v1?token=${info.token}`;
const c = await Client.open(url);
report("ws connect (token, no Origin)", true);
report("ws bad token rejected", (await rawUpgrade("?token=nope")) === 401);
report("ws bad origin rejected", (await rawUpgrade(`?token=${info.token}`, "https://evil.example")) === 403);
// The host also accepts the Vite origin of a non-default OMP_DESKTOP_DEV_PORT it inherits from `env`, in the form a
// browser sends it (no `:80`).
const devOrigin = new URL(`http://localhost:${process.env.OMP_DESKTOP_DEV_PORT || 1420}`).origin;
report("ws dev origin accepted", (await rawUpgrade(`?token=${info.token}`, devOrigin)) === 101, { origin: devOrigin });

const hinfo = await c.call("host.info");
report("host.info", hinfo.ok, { r: hinfo.r });

const list0 = await c.call("sessions.list");
await until(() => c.events.some(e => e.e === "sessions.changed"), 3000);
const live0 = (await c.call("sessions.list")).r.live;
report("sessions.list (real sessions, read-only)", list0.ok, {
	live: live0.length,
	bridged: live0.filter(s => s.bridge).length,
	busy: live0.filter(s => s.busy).length,
	statuses: [...new Set(live0.map(s => s.status))],
});

// settings
const s1 = await c.call("settings.set", { settings: { v: 1, toasts: { ask: true, completion: true }, smoke: 1 } });
const s2 = await c.call("settings.get");
report("settings.set/get", s1.ok && s2.r.smoke === 1);

// history (read-only)
const t0 = Date.now();
const h1 = await c.call("history.list", { offset: 0, limit: 5 }, 120000);
const coldMs = Date.now() - t0;
const t1 = Date.now();
const h2 = await c.call("history.list", { offset: 5, limit: 5 }, 120000);
const warmMs = Date.now() - t1;
const liveIds = new Set(live0.map(s => s.sessionId));
report("history.list", h1.ok && h2.ok, {
	total: h1.r?.total,
	page: h1.r?.items.length,
	coldMs,
	warmMs,
	profiles: [...new Set((h1.r?.items ?? []).map(i => i.profile))],
	excludesLive: (h1.r?.items ?? []).every(i => !liveIds.has(i.sessionId)),
	newestFirst: (h1.r?.items ?? []).every((it, i, a) => i === 0 || a[i - 1].mtime >= it.mtime),
});
const q = await c.call("history.list", { query: "omp", offset: 0, limit: 3 }, 120000);
report("history.list query", q.ok, { total: q.r?.total });
if (h1.r?.items?.length) {
	const tt = Date.now();
	const tr = await c.call("history.transcript", { path: h1.r.items[0].path }, 120000);
	report("history.transcript", tr.ok, {
		ms: Date.now() - tt,
		headerType: tr.r?.header?.type,
		entries: tr.r?.entries?.length,
		error: tr.e,
	});
}
const bad = await c.call("history.transcript", { path: path.join(os.homedir(), ".ssh", "x.jsonl") });
report("history.transcript rejects outside stores", !bad.ok, { code: bad.e?.code });

// ── shell PTY ────────────────────────────────────────────────────────────────────────────
const sh = await c.call("pty.spawnShell", { cwd: workDir, cols: 100, rows: 30 });
const shellId = sh.r?.ptyId;
report("pty.spawnShell", sh.ok, { ptyId: shellId });
const att = await c.call("pty.attach", { ptyId: shellId, cols: 100, rows: 30 });
const marker = `smoke${Date.now() % 100000}`;
await sleep(1500);
c.input(shellId, `echo ${marker}-ok\r`);
const echoed = await until(() => c.output(shellId).includes(`${marker}-ok`), 15000);
report("pty attach + input/output", att.ok && !!echoed);
await c.call("pty.detach", { ptyId: shellId });
const before = (c.binary.get(shellId) ?? []).length;
c.binary.set(shellId, []);
const att2 = await c.call("pty.attach", { ptyId: shellId });
const replay = c.output(shellId);
report("pty reattach replays scrollback before res", att2.ok && replay.includes(`${marker}-ok`), {
	framesBefore: before,
	replayBytes: replay.length,
});
const plist = await c.call("pty.list");
report("pty.list", plist.ok, { ptys: plist.r?.map(p => ({ ptyId: p.ptyId, kind: p.kind, exited: p.exited })) });
await c.call("pty.kill", { ptyId: shellId });
const shExit = await c.waitEvent(e => e.e === "pty.exit" && e.p.ptyId === shellId, 10000);
await sleep(200);
const plist2 = await c.call("pty.list");
report("pty.kill → pty.exit + removed", !!shExit && !plist2.r.some(p => p.ptyId === shellId), { code: shExit?.p?.code });

// ── bridge pipe auth ─────────────────────────────────────────────────────────────────────
const bridge = opts => bridgeClient(info, { cwd: workDir, ...opts });
const badBridge = await bridge({ macOverride: "00".repeat(32), pid: 4242, sessionId: "fake" });
await sleep(200);
report("bridge bad HMAC rejected", !badBridge.welcomed && badBridge.closed, {
	got: badBridge.lines.map(l => l.type),
});
const goodBridge = await bridge({ pid: 4243, sessionId: "fake-ok" });
report("bridge good HMAC → welcome with valid host MAC", goodBridge.welcomed);
goodBridge.sock.destroy();

// ── throwaway omp session ────────────────────────────────────────────────────────────────
if (flag("--omp-session")) {
	const regDir = path.join(ompRoot, "run", "collab-hosts");
	const sp = await c.call("pty.spawnOmp", { cwd: workDir, profile: "default", cols: 120, rows: 32 });
	const ompId = sp.r?.ptyId;
	report("pty.spawnOmp", sp.ok, { ptyId: ompId, error: sp.e });
	const ptyInfo = (await c.call("pty.list")).r.find(p => p.ptyId === ompId);
	const starting = await c.waitEvent(
		e => e.e === "sessions.changed" && e.p.live.some(s => s.ptyId === ompId && s.status === "starting"),
		5000,
	);
	report("starting row", !!starting, {
		row: starting && (({ instanceId, status, sessionId, profile }) => ({ instanceId, status, sessionId, profile }))(
			starting.p.live.find(s => s.ptyId === ompId),
		),
	});
	// Registry publication time: first metadata file naming the child pid. With a launcher `ompPath` (.cmd/.ps1
	// shim) the spawn pid is the launcher's; omp's own pid is known once this ptyId's row turns live.
	const ompPids = () =>
		new Set([
			ptyInfo.pid,
			...c.events.flatMap(e => (e.e === "sessions.changed" ? e.p.live.filter(s => s.ptyId === ompId && s.status === "live").map(s => s.pid) : [])),
		]);
	let publishedAt = null;
	const pubWatch = (async () => {
		await until(
			() => {
				// The registry dir appears with the first omp that ever publishes on this machine.
				if (!fs.existsSync(regDir)) return false;
				const pids = ompPids();
				for (const f of fs.readdirSync(regDir).filter(n => n.endsWith(".json"))) {
					try {
						const m = JSON.parse(fs.readFileSync(path.join(regDir, f), "utf8"));
						if (pids.has(m.pid)) {
							publishedAt = fs.statSync(path.join(regDir, f)).mtimeMs;
							return true;
						}
					} catch {}
				}
				return false;
			},
			90000,
			20,
		);
	})();
	const liveEvt = await c.waitEvent(
		e => e.e === "sessions.changed" && e.p.live.some(s => s.ptyId === ompId && s.status === "live"),
		90000,
	);
	await pubWatch;
	const row = liveEvt?.p.live.find(s => s.ptyId === ompId);
	report("starting → live (same ptyId)", !!row, {
		instanceIdChanged: row ? !row.instanceId.startsWith("pty:") : null,
		profile: row?.profile,
		spawnToLiveMs: liveEvt ? liveEvt.at - (starting?.at ?? 0) : null,
		publishToListedMs: liveEvt && publishedAt ? Math.round(liveEvt.at - publishedAt) : null,
	});
	if (row) {
		const bridged = await until(async () => {
			const s = (await c.call("sessions.list")).r.live.find(x => x.instanceId === row.instanceId);
			return s?.bridge ? s : null;
		}, 45000, 250);
		report("bridge authenticated + enriches row", !!bridged, {
			bridgeModel: bridged?.bridge?.model?.id,
			role: bridged?.bridge?.role,
			mode: bridged?.bridge?.mode,
		});
		const pty = (await c.call("pty.list")).r.find(p => p.ptyId === ompId);
		report("pty.list instanceId mapped", pty?.instanceId === row.instanceId);
		if (bridged) {
			const m0 = bridged.bridge.model?.id;
			const rowModel = async () =>
				(await c.call("sessions.list")).r.live.find(x => x.instanceId === row.instanceId)?.bridge?.model?.id;
			const sentFwd = Date.now();
			const fwd = await c.call("bridge.call", { instanceId: row.instanceId, method: "model.cycle", params: { direction: "forward" } }, 40000);
			const stateEvt = await c.waitEvent(
				e => e.e === "bridge.state" && e.p.instanceId === row.instanceId && e.at >= sentFwd && e.p.state?.model?.id === fwd.r?.state?.model?.id,
				3000,
			);
			const m1 = await until(async () => {
				const id = await rowModel();
				return id === fwd.r?.state?.model?.id ? id : null;
			}, 3000, 50);
			const propagatedMs = stateEvt ? stateEvt.at - sentFwd : null;
			const back = await c.call("bridge.call", { instanceId: row.instanceId, method: "model.cycle", params: { direction: "backward" } }, 40000);
			const m2 = await until(async () => {
				const id = await rowModel();
				return id === back.r?.state?.model?.id ? id : null;
			}, 3000, 50);
			report("bridge.call model.cycle", fwd.ok && back.ok && !!m1 && !!m2 && m1 !== m0 && m2 === m0, {
				before: m0,
				afterForward: m1,
				afterBackward: m2,
				roles: [fwd.r?.state?.role, back.r?.state?.role],
				via: fwd.r?.via,
				bridgeStateEventMs: propagatedMs,
				stateEvent: !!stateEvt,
				error: fwd.e ?? back.e,
			});
			const unk = await c.call("bridge.call", { instanceId: row.instanceId, method: "no.such", params: {} });
			report("bridge.call error code propagates", !unk.ok, { code: unk.e?.code });
		}
		// The prompt turn's agent_end: its completion toast starts the host's 5 s per-category cooldown.
		let promptEnd = null;
		if (flag("--prompt") && bridged) {
			// One cheap prompt; watch the row stay listed through the whole turn.
			const sentAt = Date.now();
			const pr = await c.call(
				"bridge.call",
				{ instanceId: row.instanceId, method: "prompt", params: { text: "Reply with exactly: OK", streamingBehavior: "steer" } },
				60000,
			);
			const end = await c.waitEvent(
				e => e.e === "bridge.event" && e.p.instanceId === row.instanceId && e.p.event?.name === "agent_end" && e.at >= sentAt,
				90000,
			);
			promptEnd = end;
			await sleep(2000);
			const changes = c.events.filter(e => e.e === "sessions.changed" && e.at >= sentAt);
			const absent = changes.filter(e => !e.p.live.some(s => s.instanceId === row.instanceId)).length;
			const busySeq = changes
				.map(e => e.p.live.find(s => s.instanceId === row.instanceId)?.busy)
				.filter((v, i, a) => i === 0 || v !== a[i - 1]);
			report("prompt turn keeps row listed", pr.ok && !!end && absent === 0, {
				delivery: pr.r?.delivery,
				agentEndMs: end ? end.at - sentAt : null,
				sessionsChanged: changes.length,
				absentEvents: absent,
				busySeq,
				error: pr.e,
			});
		}
		const link = await c.call("session.link", { instanceId: row.instanceId });
		report("session.link (test session only)", link.ok, {
			access: link.r?.access,
			generation: link.r?.generation,
			urlScheme: link.r?.url?.split(":")[0],
			urlHasFragment: link.r?.url?.includes("#"),
		});
		// Raw TUI scrollback via attach.
		const a = await c.call("pty.attach", { ptyId: ompId, cols: 120, rows: 32 });
		report("omp pty attach streams scrollback", a.ok && (c.binary.get(ompId)?.length ?? 0) > 0, {
			bytes: c.output(ompId).length,
		});
		await c.call("pty.detach", { ptyId: ompId });

		if (flag("--toast")) {
			// Notification Center history for our AUMID: tag (the session instanceId), group (category), click URI.
			const toastHistory = () => {
				try {
					return execFileSync(
						"powershell.exe",
						[
							"-NoProfile",
							"-Command",
							"[Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime] > $null; foreach ($t in [Windows.UI.Notifications.ToastNotificationManager]::History.GetHistory('OmpDesktop.Host')) { $t.Tag + '|' + $t.Group + '|' + $t.Content.DocumentElement.GetAttribute('launch') }",
						],
						{ encoding: "utf8" },
					)
						.split(/\r?\n/)
						.filter(Boolean)
						.map(line => {
							const [tag, group, launch] = line.split("|");
							return { tag, group, launch };
						});
				} catch (e) {
					return [{ tag: `error: ${e.message}` }];
				}
			};
			const hasToast = (entries, tag, group) => entries.find(t => t.tag === tag && t.group === group);
			// Do not leave test toasts in Notification Center; only this session's tags are removed (the user's real host
			// shares the AUMID).
			const clearToasts = () =>
				execFileSync("powershell.exe", [
					"-NoProfile",
					"-Command",
					`[Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime] > $null; foreach ($tag in '${row.instanceId}', 'pty:${ompId}') { foreach ($group in 'needs-input', 'error', 'completion') { [Windows.UI.Notifications.ToastNotificationManager]::History.Remove($tag, $group, 'OmpDesktop.Host') } }`,
				]);
			// Protocol activation exactly as a toast click launches it (via the HKCU handler).
			const activate = async (uri, name) => {
				const seen = c.events.length;
				execFileSync("powershell.exe", ["-NoProfile", "-Command", `Start-Process '${uri}'`]);
				return c.waitEvent(e => e.e === name && c.events.indexOf(e) >= seen, 15000);
			};

			// The prompt turn (--prompt) already toasted its outcome (completion, or error when the model call failed);
			// Notification Center keeps it, so check it, then clear this session's toasts before the absence checks below.
			if (promptEnd) {
				const history = toastHistory();
				const ev = promptEnd.p.event;
				const failed = ev.error != null || ev.stopReason === "error";
				report("prompt turn → toast for its outcome", !!hasToast(history, row.instanceId, failed ? "error" : "completion"), {
					stopReason: ev.stopReason,
					willContinue: ev.willContinue,
					error: failed ? String(ev.error?.message ?? ev.error ?? "").slice(0, 160) : undefined,
					groups: history.filter(t => t.tag === row.instanceId).map(t => t.group),
				});
			}
			clearToasts();
			const fake = await bridge({ pid: row.pid, sessionId: row.sessionId });
			await sleep(300);
			const send = event => fake.sock.write(`${JSON.stringify({ type: "event", ...event })}\n`);
			send({ name: "ask", title: "Host smoke test question" });
			const ev = await c.waitEvent(e => e.e === "bridge.event" && e.p.event?.name === "ask", 5000);
			report("bridge.event ask forwarded", !!ev);
			// A turn the user aborted does not toast; nor does one finishing while a focused GUI shows the session.
			send({ name: "agent_end", willContinue: false, stopReason: "aborted" });
			await sleep(1500);
			const afterAbort = toastHistory();
			report("toast present in Notification Center", !!hasToast(afterAbort, row.instanceId, "needs-input"), {
				historyEntries: afterAbort.length,
			});
			report("aborted agent_end → no completion toast", !hasToast(afterAbort, row.instanceId, "completion"));
			await c.call("ui.viewing", { instanceId: row.instanceId, focused: true });
			send({ name: "agent_end", willContinue: false, stopReason: "stop" });
			await sleep(1500);
			report("agent_end while viewed → no completion toast", !hasToast(toastHistory(), row.instanceId, "completion"));
			// Not viewed any more: a finished turn toasts (once the prompt toast's cooldown is over).
			await c.call("ui.viewing", { instanceId: row.instanceId, focused: false });
			if (promptEnd) await sleep(Math.max(0, promptEnd.at + 5500 - Date.now()));
			send({ name: "agent_end", willContinue: false, stopReason: "stop" });
			await sleep(1500);
			const done = hasToast(toastHistory(), row.instanceId, "completion");
			report("final agent_end → completion toast", !!done, { launchHasInstance: done?.launch?.includes(encodeURIComponent(row.instanceId)) });
			fake.sock.destroy();
			clearToasts();
			const uri = done?.launch ?? `omp-desktop-host:open?instanceId=${encodeURIComponent(row.instanceId)}&hostFile=${encodeURIComponent(hostFile)}`;
			const actAt = Date.now();
			const open = await activate(uri, "ui.openSession");
			report("toast activation (protocol handler) → ui.openSession", open?.p?.instanceId === row.instanceId, {
				ms: open ? open.at - actAt : null,
				fromToast: !!done,
			});

			// omp dying on its own (here: killed from outside the host) → error toast; the row is gone, so a click only
			// shows the GUI.
			process.kill(row.pid);
			const exitEvt = await c.waitEvent(e => e.e === "pty.exit" && e.p.ptyId === ompId, 15000);
			await sleep(1500);
			// Tagged with the listed row, or its `pty:<id>` starting row if the registry dropped the dead pid first.
			const crashed = toastHistory().find(t => t.group === "error" && [row.instanceId, `pty:${ompId}`].includes(t.tag));
			report("unexpected omp exit → error toast", !!crashed && exitEvt?.p?.code !== 0, { code: exitEvt?.p?.code, tag: crashed?.tag });
			clearToasts();
			await c.call("pty.kill", { ptyId: ompId }); // already exited: just forgets it
			const gone = await until(async () => !(await c.call("sessions.list")).r.live.some(s => s.ptyId === ompId || s.instanceId === row.instanceId), 15000, 100);
			report("exited omp → row gone", !!gone);
			const shown = crashed ? await activate(crashed.launch, "ui.show") : null;
			report("exited session's toast activation → ui.show", !!shown);
		} else {
			await c.call("pty.kill", { ptyId: ompId });
			const gone = await c.waitEvent(
				e => e.e === "sessions.changed" && !e.p.live.some(s => s.ptyId === ompId) && e.at > Date.now() - 1000,
				15000,
			);
			report("pty.kill omp → row gone", !!gone);
		}
	}
}

if (idleSeconds > 0) {
	const ps = cmd => execFileSync("powershell.exe", ["-NoProfile", "-Command", cmd], { encoding: "utf8" }).trim();
	const sample = () => JSON.parse(ps(`$p=Get-Process -Id ${host.pid}; @{cpu=$p.TotalProcessorTime.TotalMilliseconds; ws=$p.WorkingSet64; priv=$p.PrivateMemorySize64; threads=$p.Threads.Count} | ConvertTo-Json -Compress`));
	const liveNow = (await c.call("sessions.list")).r.live.length;
	const a = sample();
	await sleep(idleSeconds * 1000);
	const b = sample();
	report("idle cost", true, {
		seconds: idleSeconds,
		liveSessions: liveNow,
		cpuMs: Math.round(b.cpu - a.cpu),
		cpuPct: +(((b.cpu - a.cpu) / (idleSeconds * 1000)) * 100).toFixed(3),
		workingSetMB: +(b.ws / 1048576).toFixed(1),
		privateMB: +(b.priv / 1048576).toFixed(1),
		threads: b.threads,
	});
}

// Second instance with --open: exits immediately and forwards "show GUI" to the running host.
{
	const at = Date.now();
	// Only events after this point (an earlier activation's `ui.show` can carry the same millisecond).
	const seen = c.events.length;
	const second = spawn(exe, ["--open"], { env, stdio: "ignore" });
	const code = await new Promise(r => second.on("exit", r));
	const shown = await c.waitEvent(e => e.e === "ui.show" && c.events.indexOf(e) >= seen, 5000);
	report("second instance --open → exits + ui.show", code === 0 && !!shown, { exitCode: code, ms: shown ? shown.at - at : null });
}

// Activation with no GUI connected launches the GUI exe, with --open-session only for a listed session (none is
// listed any more, so a stale toast's id is dropped).
if (flag("--toast")) {
	const recorder = path.join(tmp, "record-args.cmd");
	const argsFile = path.join(tmp, "gui-args.txt");
	fs.writeFileSync(recorder, `@echo [%*] > "${argsFile}"\r\n`);
	await c.call("settings.set", { settings: { v: 1, guiPath: recorder } });
	c.ws.close();
	await sleep(300);
	const uri = `omp-desktop-host:open?instanceId=abc123def4567890&hostFile=${encodeURIComponent(hostFile)}`;
	execFileSync("powershell.exe", ["-NoProfile", "-Command", `Start-Process '${uri}'`]);
	const launched = await until(() => fs.existsSync(argsFile) && fs.readFileSync(argsFile, "utf8").trim(), 15000);
	report("activation without GUI launches GUI exe (unlisted id dropped)", launched === "[]", { args: launched });
}

// ── shutdown ─────────────────────────────────────────────────────────────────────────────
if (c.ws.readyState === WebSocket.OPEN) c.ws.close();
host.stdin.write("quit\n");
const exited = await until(() => host.exitCode !== null, 10000);
report("clean quit removes host.json", exited !== null && !fs.existsSync(hostFile), { exitCode: host.exitCode });
try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
const failed = results.filter(r => !r.ok);
console.log(JSON.stringify({ summary: { checks: results.length, failed: failed.map(f => f.check) } }));
process.exit(failed.length ? 1 : 0);
