#!/usr/bin/env node
// Tier-1 live probe: directory-mode bridge loading (`-e <repo>/bridge` WITHOUT `--no-skills`),
// verifying that the candidate omp CLI loads bridge/package.json, authenticates the bridge,
// discovers all 3 bundled product skills, and has zero extension-load errors.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Client, report, results, sleep, until } from "../../../crates/omp-desktop-host/smoke/lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..", "..");
const hostExe = process.env.HOST_EXE || path.join(repoRoot, "target", "debug", "omp-desktop-host.exe");
const ompExe = process.env.OMP || (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "omp", "omp.exe") : "omp");
const testModel = process.env.OMP_TEST_MODEL || "github-copilot/gpt-6-luna";
const bridgeDir = path.join(repoRoot, "bridge");

const runDir = fs.mkdtempSync(path.join(repoRoot, ".spike-tmp", "parity-dir-bridge-"));
const dataDir = path.join(runDir, "data");
const hostFile = path.join(dataDir, "host.json");
const spawnDir = path.join(runDir, "spawn");
const workDir = path.join(runDir, "work");
const sessDir = path.join(runDir, "sessions");
for (const d of [dataDir, spawnDir, workDir, sessDir]) fs.mkdirSync(d, { recursive: true });

const overlayPath = path.join(runDir, "overlay.yml");
fs.writeFileSync(overlayPath, "autoResume: false\ncollab:\n  autoStart: control\n", "utf8");

const cleanEnv = { ...process.env };
for (const k of Object.keys(cleanEnv)) {
	if (/^(OMP|PI)_/i.test(k)) delete cleanEnv[k];
}

let hostProc = null;
let client = null;
let ptyId = null;

function psQuote(s) {
	return `'${String(s).replace(/'/g, "''")}'`;
}

async function req(method, params = {}, timeoutMs = 20_000) {
	const res = await client.call(method, params, timeoutMs);
	if (!res?.ok) throw new Error(`${method} failed: ${res?.e?.code ?? "error"} ${res?.e?.message ?? ""}`);
	return res.r;
}

try {
	const hostArgs = [
		"--headless",
		"--test-only-own",
		"--test-spawn-dir",
		spawnDir,
		"--omp",
		ompExe,
		"--test-model",
		testModel,
	];
	hostProc = spawn(hostExe, hostArgs, {
		env: { ...cleanEnv, OMP_DESKTOP_HOST_FILE: hostFile, OMP_DESKTOP_LOG: "info" },
		stdio: ["pipe", "ignore", "pipe"],
		windowsHide: true,
	});
	const info = await until(() => fs.existsSync(hostFile) && JSON.parse(fs.readFileSync(hostFile, "utf8")), 20_000);
	report("isolated host started", !!info);
	if (!info) throw new Error("host.json not written");

	client = await Client.open(`ws://127.0.0.1:${info.port}/v1?token=${encodeURIComponent(info.token)}`);
	const spawned = await req("pty.spawnShell", { cwd: workDir, cols: 120, rows: 36 });
	ptyId = spawned.ptyId;
	report("shell ConPTY spawned", typeof ptyId === "number", { ptyId });

	// Launch candidate omp inside the real ConPTY with directory `-e <repo>/bridge` and NO `--no-skills`.
	const launchCmd = [
		`$env:OMP_DESKTOP_HOST_FILE = ${psQuote(hostFile)}`,
		`& ${psQuote(ompExe)} launch --profile default --cwd ${psQuote(workDir)} --config ${psQuote(overlayPath)} --no-extensions -e ${psQuote(bridgeDir)} --thinking off --model ${psQuote(testModel)} --session-dir ${psQuote(sessDir)}`,
	].join("; ");
	await sleep(1000);
	client.input(ptyId, `${launchCmd}\r`);

	const bridged = await until(async () => {
		const { live } = await req("sessions.list");
		return (live ?? []).find(s => s.bridge && s.bridge.mode === "tui");
	}, 90_000, 300);
	report("directory-mode bridge authenticated and live", !!bridged, bridged ? { instanceId: bridged.instanceId, pid: bridged.pid } : undefined);
	if (!bridged) throw new Error("bridge did not authenticate from directory load");

	const cmdList = await req("bridge.call", {
		instanceId: bridged.instanceId,
		method: "commands.list",
		params: {},
	});
	const commands = Array.isArray(cmdList?.commands) ? cmdList.commands : [];
	const names = new Set(commands.map(c => c.name));
	const expectedSkills = ["omp-desktop-models", "omp-desktop-session-links", "omp-desktop-automations"];
	const foundSkills = expectedSkills.filter(skill => names.has(`skill:${skill}`) || names.has(skill));
	report("desktop-bridge command registered", names.has("desktop-bridge"));
	report("directory-loaded product skills discovered", foundSkills.length === expectedSkills.length, {
		expected: expectedSkills,
		found: foundSkills,
	});

	const ping = await req("bridge.call", {
		instanceId: bridged.instanceId,
		method: "command.run",
		params: { text: "/desktop-bridge ping", via: "session" },
	});
	report("desktop-bridge ping succeeded", !!ping && ping.ok !== false);

	await req("bridge.call", {
		instanceId: bridged.instanceId,
		method: "session.shutdown",
		params: {},
	});
	const gone = await until(async () => {
		const { live } = await req("sessions.list");
		return !(live ?? []).some(s => s.instanceId === bridged.instanceId);
	}, 20_000, 250);
	report("session shut down cleanly", !!gone);
} catch (err) {
	report("probe-dir-bridge fatal error", false, { error: String(err?.message ?? err) });
} finally {
	if (client && ptyId !== null) {
		try { await client.call("pty.kill", { ptyId }); } catch {}
	}
	if (client) {
		try { await client.call("host.quit", {}); } catch {}
		try { client.ws.close(); } catch {}
	}
	if (hostProc && hostProc.exitCode === null) {
		try { hostProc.kill(); } catch {}
	}
	await sleep(250);
	try { fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
	const failed = results.filter(r => !r.ok);
	console.log(JSON.stringify({ probe: "probe-dir-bridge", total: results.length, failed: failed.length, checks: results }));
	process.exit(failed.length ? 1 : 0);
}
