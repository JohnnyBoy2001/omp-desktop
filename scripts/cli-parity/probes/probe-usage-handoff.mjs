#!/usr/bin/env node
// Tier-1 live probe: loads `extensions/usage-handoff/index.ts` alongside `bridge/omp-desktop-bridge.ts`
// inside the candidate omp CLI to verify all `@oh-my-pi/*` internal imports and command registrations
// still load cleanly.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	bridgePath,
	check,
	cleanEnv,
	finish,
	repoRoot,
	sleep,
	TestSession,
} from "../../../bridge/test/session-kit.mjs";
import { Client, until } from "../../../crates/omp-desktop-host/smoke/lib.mjs";

const hostExe = process.env.HOST_EXE || path.join(repoRoot, "target", "debug", "omp-desktop-host.exe");
const ompExe = process.env.OMP || (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "omp", "omp.exe") : "omp");
const usageHandoffPath = path.join(repoRoot, "extensions", "usage-handoff", "index.ts");

const runDir = fs.mkdtempSync(path.join(repoRoot, ".spike-tmp", "parity-usage-handoff-"));
const dataDir = path.join(runDir, "data");
const hostFile = path.join(dataDir, "host.json");
const spawnDir = path.join(runDir, "spawn");
for (const d of [dataDir, spawnDir]) fs.mkdirSync(d, { recursive: true });

let hostProc = null;
let client = null;
let session = null;

async function req(method, params = {}, timeoutMs = 20_000) {
	const res = await client.call(method, params, timeoutMs);
	if (!res?.ok) throw new Error(`${method} failed: ${res?.e?.code ?? "error"} ${res?.e?.message ?? ""}`);
	return res.r;
}

try {
	check("usage-handoff extension exists", fs.existsSync(usageHandoffPath));
	hostProc = spawn(hostExe, ["--headless", "--test-only-own", "--test-spawn-dir", spawnDir, "--omp", ompExe], {
		env: { ...cleanEnv, OMP_DESKTOP_HOST_FILE: hostFile, OMP_DESKTOP_LOG: "info" },
		stdio: ["pipe", "ignore", "pipe"],
		windowsHide: true,
	});
	const info = await until(() => fs.existsSync(hostFile) && JSON.parse(fs.readFileSync(hostFile, "utf8")), 20_000);
	check("isolated host started", !!info);
	if (!info) throw new Error("host.json not written");
	client = await Client.open(`ws://127.0.0.1:${info.port}/v1?token=${encodeURIComponent(info.token)}`);

	session = await TestSession.start({
		name: "parity-usage-handoff",
		extensions: [bridgePath, usageHandoffPath],
		env: { OMP_DESKTOP_HOST_FILE: hostFile },
	});
	check("candidate omp started with usage-handoff extension", !!session?.ready?.instanceId, {
		pid: session.ready.pid,
	});

	const bridged = await until(async () => {
		const { live } = await req("sessions.list");
		return (live ?? []).find(s => s.pid === session.ready.pid && s.bridge);
	}, 30_000, 200);
	check("bridge connected for usage-handoff session", !!bridged);
	if (!bridged) throw new Error("bridge did not connect");

	const cmdList = await req("bridge.call", {
		instanceId: bridged.instanceId,
		method: "commands.list",
		params: {},
	});
	const names = new Set((cmdList?.commands ?? []).map(c => c.name));
	const expected = ["usage-handoff-run", "usage-handoff-now", "usage-handoff-status"];
	const found = expected.filter(n => names.has(n));
	check("usage-handoff commands registered (imports resolved cleanly)", found.length === expected.length, {
		expected,
		found,
	});
} catch (err) {
	check("probe-usage-handoff fatal error", false, { error: String(err?.message ?? err) });
} finally {
	if (session) {
		try { await session.quit(); } catch {}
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
	finish({ probe: "probe-usage-handoff" });
}
