#!/usr/bin/env node
// Tier-2 E2E probe: starts a throwaway candidate omp session via `omp-test-session` and runs
// `packages/collab-client/scripts/smoke.ts --instance <id> --ask` to exercise live Collab v3
// streaming, ask ui-request/ui-response, and tool abort against the candidate CLI.
import { spawn } from "node:child_process";
import * as path from "node:path";
import { check, cleanEnv, finish, repoRoot, TestSession } from "../../../bridge/test/session-kit.mjs";

const ompExe = process.env.OMP || (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "omp", "omp.exe") : "omp");
const collabDir = path.join(repoRoot, "packages", "collab-client");
const tsxCli = path.join(collabDir, "node_modules", "tsx", "dist", "cli.mjs");

function runSmoke(instanceId) {
	return new Promise(resolve => {
		const env = { ...cleanEnv, OMP_BIN: ompExe };
		const child = spawn(process.execPath, [tsxCli, "scripts/smoke.ts", "--instance", instanceId, "--ask"], {
			cwd: collabDir,
			env,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		let out = "";
		let err = "";
		child.stdout.on("data", d => (out += d.toString("utf8")));
		child.stderr.on("data", d => (err += d.toString("utf8")));
		const timer = setTimeout(() => {
			try { child.kill(); } catch {}
		}, 180_000);
		child.on("close", code => {
			clearTimeout(timer);
			resolve({ code, out, err });
		});
	});
}

let session = null;
try {
	session = await TestSession.start({
		name: "parity-collab-e2e",
		extensions: [],
		env: {},
	});
	const { instanceId, pid } = session.ready;
	check("throwaway session ready for collab-client smoke", !!instanceId, { pid, instanceId });

	const res = await runSmoke(instanceId);
	check("packages/collab-client smoke.ts (--ask + abort) passed", res.code === 0, {
		exitCode: res.code,
		tail: (res.out + "\n" + res.err).trim().slice(-600),
	});
} catch (err) {
	check("probe-collab-e2e fatal error", false, { error: String(err?.message ?? err) });
} finally {
	if (session) {
		try { await session.quit(); } catch {}
	}
	finish({ probe: "probe-collab-e2e" });
}
