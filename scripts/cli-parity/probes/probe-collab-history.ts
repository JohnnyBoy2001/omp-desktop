// Tier-1 live probe: Collab v3 guest join through Desktop's local relay (`packages/collab-client`)
// + `omp-history` replay (`history.list` / `history.transcript`) of a candidate-written `.jsonl` journal.
// Zero model calls. Secrets/links stay in memory and are never printed.
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { connect, type GuestClient, type GuestSnapshot } from "../../../packages/collab-client/src/index.ts";
import { Client, report, results, sleep, until } from "../../../crates/omp-desktop-host/smoke/lib.mjs";

interface WsResponse {
	ok: boolean;
	r?: Record<string, unknown>;
	e?: { code?: string; message?: string };
}
interface HostClient {
	ws: WebSocket;
	call(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<WsResponse>;
}
interface BridgeSummary {
	mode?: string;
	sessionFile?: string;
}
interface SessionRow {
	ptyId?: number;
	status?: string;
	instanceId: string;
	sessionId?: string;
	relayConnected?: boolean;
	bridge?: BridgeSummary | null;
}
interface HistoryRow {
	id?: string;
	sessionId?: string;
	path: string;
	title?: string;
}
interface CheckResult {
	ok: boolean;
}

async function main(): Promise<void> {
	const here = path.dirname(fileURLToPath(import.meta.url));
	const repoRoot = path.resolve(here, "..", "..", "..");
	const hostExe = process.env.HOST_EXE || path.join(repoRoot, "target", "debug", "omp-desktop-host.exe");
	const ompExe = process.env.OMP || (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "omp", "omp.exe") : "omp");
	const testModel = process.env.OMP_TEST_MODEL || "github-copilot/gpt-6-luna";
	const runDir = fs.mkdtempSync(path.join(repoRoot, ".spike-tmp", "parity-collab-history-"));
	const dataDir = path.join(runDir, "data");
	const hostFile = path.join(dataDir, "host.json");
	const spawnDir = path.join(runDir, "spawn");
	const histBucket = path.join(spawnDir, "-parity");
	const workDir = path.join(runDir, "work");
	for (const d of [dataDir, spawnDir, histBucket, workDir]) fs.mkdirSync(d, { recursive: true });

	const seedId = "01a24a00-0000-7000-8000-000000000001";
	const seedFile = path.join(histBucket, `2026-01-01T00-00-00-000Z_${seedId}.jsonl`);
	const seedLines = [
		JSON.stringify({ type: "session", version: 3, id: seedId, timestamp: "2026-01-01T00:00:00.000Z", cwd: workDir }),
		JSON.stringify({
			type: "message",
			id: "msg-seed-1",
			parentId: null,
			timestamp: "2026-01-01T00:00:01.000Z",
			message: { role: "user", content: [{ type: "text", text: "parity seed message" }], timestamp: 1767225601000 },
		}),
	];
	fs.writeFileSync(seedFile, seedLines.join("\n") + "\n", "utf8");

	const cleanEnv = { ...process.env };
	for (const k of Object.keys(cleanEnv)) {
		if (/^(OMP|PI)_/i.test(k)) delete cleanEnv[k];
	}

	let hostProc: ChildProcess | null = null;
	let client: HostClient | null = null;
	let guest: GuestClient | null = null;
	let ptyId: number | null = null;

	async function req(method: string, params: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<Record<string, unknown>> {
		const res = await client!.call(method, params, timeoutMs);
		if (!res?.ok) throw new Error(`${method} failed: ${res?.e?.code ?? "error"} ${res?.e?.message ?? ""}`);
		return res.r ?? {};
	}

	try {
		const hostArgs = [
			"--headless",
			"--test-only-own",
			"--test-spawn-dir",
			spawnDir,
			"--test-history-dir",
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
		const info = (await until(
			() => fs.existsSync(hostFile) && JSON.parse(fs.readFileSync(hostFile, "utf8")),
			20_000,
		)) as { port?: number; token?: string; relayPort?: number } | null;
		report("isolated host with local relay started", !!info && typeof info.relayPort === "number", {
			relayPort: info?.relayPort,
		});
		if (!info?.port || !info?.token) throw new Error("host.json not written");

		client = (await Client.open(
			`ws://127.0.0.1:${info.port}/v1?token=${encodeURIComponent(info.token)}`,
		)) as unknown as HostClient;
		const spawned = await req("pty.spawnOmp", { cwd: workDir, profile: "default", resume: seedFile, cols: 120, rows: 36 });
		ptyId = typeof spawned.ptyId === "number" ? spawned.ptyId : null;
		report("host spawned candidate omp via pty.spawnOmp (--resume)", typeof ptyId === "number", { ptyId });

		const live = (await until(async () => {
			const resp = await req("sessions.list");
			const sessions = (Array.isArray(resp.live) ? resp.live : []) as SessionRow[];
			return sessions.find(s => s.ptyId === ptyId && s.status === "live" && !!s.bridge);
		}, 90_000, 300)) as SessionRow | undefined;
		report("candidate session discovered in registry v1 and bridged", !!live, live ? {
			instanceId: live.instanceId,
			sessionId: live.sessionId,
			relayConnected: live.relayConnected,
		} : undefined);
		if (!live) throw new Error("candidate session did not reach live + bridged state");

		const linkRes = await req("session.link", { instanceId: live.instanceId, access: "control" });
		const linkUrl = typeof linkRes.url === "string" ? linkRes.url : "";
		report("session.link issued control link", linkUrl.length > 16, {
			access: linkRes.access,
			generation: linkRes.generation,
		});
		if (!linkUrl) throw new Error("session.link returned no url");

		// Join via @omp-desktop/collab-client over Desktop's local relay (no model call).
		guest = connect(linkUrl, { displayName: "parity-guest" });
		const liveSnap: GuestSnapshot = await guest.whenLive();
		report("Collab v3 guest reached live phase over local relay", liveSnap.phase === "live", {
			phase: liveSnap.phase,
			readOnly: liveSnap.readOnly,
			hasHeader: !!liveSnap.header,
			hasState: !!liveSnap.state,
			agentCount: liveSnap.agents?.length ?? 0,
		});
		report("Collab v3 guest has writable control access", liveSnap.readOnly === false);
		report("Collab v3 welcome header matches sessionId", liveSnap.header?.id === live.sessionId, {
			headerId: liveSnap.header?.id,
			sessionId: live.sessionId,
		});

		// Persist non-model entries (thinking.cycle + /clear + rename) so the candidate writes its .jsonl journal.
		await req("bridge.call", {
			instanceId: live.instanceId,
			method: "thinking.cycle",
			params: {},
		});
		await req("bridge.call", {
			instanceId: live.instanceId,
			method: "command.run",
			params: { text: "/clear" },
		});
		const title = "parity-collab-history-title";
		const renamed = await req("bridge.call", {
			instanceId: live.instanceId,
			method: "rename",
			params: { name: title },
		});
		report("bridge rename wrote session title", renamed.title === title, { title: renamed.title });
		const sessionFile = live.bridge?.sessionFile;
		report("bridge reported absolute sessionFile", typeof sessionFile === "string" && path.isAbsolute(sessionFile));

		guest.close();
		guest = null;

		await req("bridge.call", {
			instanceId: live.instanceId,
			method: "session.shutdown",
			params: {},
		});
		await until(async () => {
			const resp = await req("sessions.list");
			const sessions = (Array.isArray(resp.live) ? resp.live : []) as SessionRow[];
			return !sessions.some(s => s.instanceId === live.instanceId);
		}, 20_000, 250);

		// Replay the candidate-written `.jsonl` journal through Desktop's `omp-history` RPCs.
		const histList = await req("history.list", { query: title, offset: 0, limit: 20 }, 60_000);
		const histSessions = (Array.isArray(histList.items) ? histList.items : []) as HistoryRow[];
		const entry = histSessions.find(s => s.sessionId === live.sessionId || s.id === live.sessionId || s.path === sessionFile);
		report("omp-history indexed candidate-written journal", !!entry, entry ? {
			sessionId: entry.sessionId ?? entry.id,
			title: entry.title,
		} : { listedCount: histSessions.length });

		const transcriptPath = entry?.path ?? sessionFile;
		if (transcriptPath) {
			const tx = await req("history.transcript", { path: transcriptPath, limit: 50 }, 60_000);
			const header = tx.header as { id?: string } | undefined;
			const entries = Array.isArray(tx.entries) ? tx.entries : [];
			report("omp-history.transcript parsed candidate journal", !!tx && header?.id === live.sessionId, {
				headerId: header?.id,
				entryCount: entries.length,
			});
		}
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : String(err);
		report("probe-collab-history fatal error", false, { error: message });
	} finally {
		if (guest) {
			try { guest.close(); } catch {}
		}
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
		const failed = (results as CheckResult[]).filter(r => !r.ok);
		console.log(JSON.stringify({ probe: "probe-collab-history", total: results.length, failed: failed.length, checks: results }));
		process.exit(failed.length ? 1 : 0);
	}
}

void main();
