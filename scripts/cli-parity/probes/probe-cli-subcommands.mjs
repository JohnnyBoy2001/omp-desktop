#!/usr/bin/env node
// Tier-1 live probe: machine-readable CLI subcommands used by OMP Desktop and its test tools:
//   1. `omp --version`
//   2. `omp --profile default usage --json --no-extensions` (contract: crates/omp-desktop-host/src/usage.rs)
//   3. `omp collab list --json` (contract: crates/omp-devtools/src/bin/omp-test-session.rs)
//   4. `omp collab link <instanceId> --json` (contract: packages/collab-client/scripts/smoke.ts)
// Secrets/links are validated in memory and never printed.
import { execFile } from "node:child_process";
import * as path from "node:path";
import { promisify } from "node:util";
import { check, cleanEnv, finish, TestSession } from "../../../bridge/test/session-kit.mjs";

const execFileAsync = promisify(execFile);
const ompExe = process.env.OMP || (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "omp", "omp.exe") : "omp");

async function runOmp(args, timeoutMs = 45_000) {
	const { stdout, stderr } = await execFileAsync(ompExe, args, {
		env: cleanEnv,
		timeout: timeoutMs,
		windowsHide: true,
		maxBuffer: 8 * 1024 * 1024,
	});
	return { stdout, stderr };
}

let session = null;

try {
	// 1. --version
	const ver = await runOmp(["--version"], 15_000);
	const verLine = ver.stdout.trim().split(/\r?\n/)[0] ?? "";
	check("omp --version returns semver", /\d+\.\d+\.\d+/.test(verLine), { raw: verLine });

	// 2. usage --json --no-extensions
	const usageRes = await runOmp(["--profile", "default", "usage", "--json", "--no-extensions"], 45_000);
	let usageJson = null;
	try {
		usageJson = JSON.parse(usageRes.stdout);
	} catch (e) {
		check("omp usage --json stdout is single valid JSON object", false, { error: String(e?.message ?? e) });
	}
	if (usageJson) {
		const isObj = typeof usageJson === "object" && usageJson !== null && !Array.isArray(usageJson);
		check("omp usage --json stdout is single valid JSON object", isObj);
		const hasReports = Array.isArray(usageJson.reports);
		const hasWithout = usageJson.accountsWithoutUsage === undefined || Array.isArray(usageJson.accountsWithoutUsage);
		const hasDisabled = usageJson.disabledCredentials === undefined || Array.isArray(usageJson.disabledCredentials);
		check("omp usage --json matches Desktop usage.rs top-level schema", hasReports && hasWithout && hasDisabled, {
			keys: Object.keys(usageJson),
			reports: Array.isArray(usageJson.reports) ? usageJson.reports.length : typeof usageJson.reports,
		});
	}

	// 3 & 4. collab list --json & collab link <instance> --json against a live throwaway session
	session = await TestSession.start({
		name: "parity-cli-subcommands",
		extensions: [],
		env: {},
	});
	const { pid, instanceId } = session.ready;
	check("throwaway session started for collab subcommand checks", !!instanceId && typeof pid === "number", { pid, instanceId });

	const listRes = await runOmp(["collab", "list", "--json"], 15_000);
	const listJson = JSON.parse(listRes.stdout);
	const hosts = Array.isArray(listJson?.hosts) ? listJson.hosts : [];
	const row = hosts.find(h => h.instanceId === instanceId || h.pid === pid);
	check("omp collab list --json lists throwaway session", !!row, row ? {
		pid: row.pid,
		instanceId: row.instanceId,
		generation: row.generation,
		access: row.access,
		relayConnected: row.relayConnected,
	} : { hostCount: hosts.length });

	const linkRes = await runOmp(["collab", "link", instanceId, "--json"], 15_000);
	const linkJson = JSON.parse(linkRes.stdout);
	const validLink =
		typeof linkJson?.version === "number" &&
		linkJson?.instanceId === instanceId &&
		typeof linkJson?.generation === "number" &&
		linkJson?.access === "control" &&
		typeof linkJson?.url === "string" &&
		linkJson.url.length > 16;
	// Never log linkJson.url.
	check("omp collab link --json returns valid control link schema", validLink, {
		version: linkJson?.version,
		instanceId: linkJson?.instanceId,
		generation: linkJson?.generation,
		access: linkJson?.access,
		hasUrl: typeof linkJson?.url === "string" && linkJson.url.length > 0,
	});
} catch (err) {
	check("probe-cli-subcommands fatal error", false, { error: String(err?.message ?? err) });
} finally {
	if (session) {
		try { await session.quit(); } catch {}
	}
	finish({ probe: "probe-cli-subcommands" });
}
