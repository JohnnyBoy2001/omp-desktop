// Shared helpers for the omp-desktop-bridge live tests: throwaway omp TUI sessions via `omp-test-session`, the collab
// registry (metadata only, never links), process CPU, and a check/timeline report printed as one JSON summary.
import { execFile, spawn } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, "..", "..");
export const bridgePath = path.join(repoRoot, "bridge", "omp-desktop-bridge.ts");

export const argv = process.argv.slice(2);
export function argValue(name) {
	const index = argv.indexOf(name);
	return index === -1 ? undefined : argv[index + 1];
}
const launcher =
	argValue("--launcher") ?? process.env.OMP_TEST_SESSION ?? path.join(repoRoot, "target", "debug", "omp-test-session.exe");
// Reasoning-capable and cheap. Prompts run before any model switching (role models can be expensive).
export const model = argValue("--model") ?? "github-copilot/gpt-5-mini";
export const keepSession = argv.includes("--keep");

// The tests may themselves run inside an omp session; never leak that session's profile/agent dir/config.
export const cleanEnv = { ...process.env };
for (const key of Object.keys(cleanEnv)) {
	if (/^(OMP|PI)_/i.test(key)) delete cleanEnv[key];
}

const t0 = Date.now();
export const elapsed = () => Date.now() - t0;
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export const modelKey = value => (value ? `${value.provider}/${value.id}` : null);
export const samePath = (a, b) =>
	typeof a === "string" && typeof b === "string" && path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase();

const checks = [];
const timeline = [];
export function note(label, data) {
	timeline.push({ t: elapsed(), label, ...(data === undefined ? {} : { data }) });
}
export function check(name, ok, detail) {
	checks.push({ name, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) });
	note(`${ok ? "PASS" : "FAIL"} ${name}`);
	return Boolean(ok);
}
/** Print the JSON summary and set the exit code (1 when any check failed). */
export function finish(extra) {
	const failed = checks.filter(c => !c.ok);
	process.stdout.write(`${JSON.stringify({ ...extra, passed: checks.length - failed.length, failed: failed.length, checks, timeline }, null, 2)}\n`);
	process.exitCode = failed.length ? 1 : 0;
}

/** omp-test-session: long-lived child, JSON lines on stdout, line commands on stdin. */
export class TestSession {
	#child;
	#waiters = [];
	#stderr = "";
	ready;

	static async start({ name, extensions, env }) {
		const session = new TestSession();
		const args = ["--name", name, "--model", model];
		for (const extension of extensions) args.push("--extension", extension);
		for (const [key, value] of Object.entries(env)) args.push("--env", `${key}=${value}`);
		if (keepSession) args.push("--keep");
		session.#child = spawn(launcher, args, { env: cleanEnv, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
		let buffer = "";
		session.#child.stdout.setEncoding("utf8");
		session.#child.stdout.on("data", chunk => {
			buffer += chunk;
			let newline = buffer.indexOf("\n");
			while (newline !== -1) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				if (line) session.#onEvent(JSON.parse(line));
				newline = buffer.indexOf("\n");
			}
		});
		session.#child.stderr.setEncoding("utf8");
		session.#child.stderr.on("data", chunk => {
			session.#stderr += chunk;
		});
		const ready = await session.next(event => event.event === "ready" || event.event === "error", 150_000);
		if (!ready || ready.event !== "ready") {
			throw new Error(`omp-test-session failed: ${ready?.message ?? "no ready event"}; stderr=${session.#stderr.slice(-500)}`);
		}
		session.ready = ready;
		return session;
	}

	#onEvent(event) {
		for (const waiter of [...this.#waiters]) {
			if (waiter.predicate(event)) {
				this.#waiters.splice(this.#waiters.indexOf(waiter), 1);
				waiter.resolve(event);
			}
		}
	}

	next(predicate, timeoutMs) {
		const { promise, resolve } = Promise.withResolvers();
		const waiter = { predicate, resolve };
		this.#waiters.push(waiter);
		setTimeout(() => {
			const index = this.#waiters.indexOf(waiter);
			if (index !== -1) {
				this.#waiters.splice(index, 1);
				resolve(undefined);
			}
		}, timeoutMs);
		return promise;
	}

	send(line) {
		this.#child.stdin.write(`${line}\n`);
	}

	/** Resolves when omp exits on its own, then closes stdin: the launcher keeps reading it until EOF. */
	async exited(timeoutMs) {
		const exit = await this.next(event => event.event === "exit", timeoutMs);
		if (exit) this.#child.stdin.end();
		return exit;
	}

	async render() {
		const reply = this.next(event => event.event === "render" || event.event === "error", 15_000);
		this.send("render");
		return (await reply)?.lines ?? [];
	}

	async stats() {
		const reply = this.next(event => event.event === "stats" || event.event === "error", 15_000);
		this.send("stats");
		return reply;
	}

	async quit() {
		const reply = this.next(event => event.event === "exit", 40_000);
		this.send("quit");
		const exit = await reply;
		this.#child.stdin.end();
		return exit;
	}
}

export async function collabHost(pid) {
	const { stdout } = await execFileAsync("omp", ["collab", "list", "--json"], { env: cleanEnv, timeout: 60_000, windowsHide: true });
	return (JSON.parse(stdout).hosts ?? []).find(host => host.pid === pid);
}

export async function waitForCollab(pid, predicate, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	let last;
	while (Date.now() < deadline) {
		last = await collabHost(pid).catch(() => undefined);
		if (last && predicate(last)) return last;
		await sleep(500);
	}
	return last;
}

export async function cpuSeconds(pid) {
	const { stdout } = await execFileAsync("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).CPU`], {
		timeout: 30_000,
		windowsHide: true,
	});
	return Number(stdout.trim());
}

/** The session-cost-report widget line on screen: `Session cost (main + agents): $0.000 · premium 1 · incomplete`. */
function costFromScreen(lines) {
	for (const line of lines) {
		const match = /(Session cost|Cost since clear) \(main \+ agents\): \$(\d+\.\d{3})/.exec(line);
		if (match) {
			const premium = /premium ([\d.]+)/.exec(line);
			return { total: Number(match[2]), premium: premium ? Number(premium[1]) : 0, incomplete: / · incomplete/.test(line), line: line.trim() };
		}
	}
	return undefined;
}

/** prompt-snippets picker order: prepend before append, then order, name, path. */
export const SNIPPET_ORDER = (a, b) =>
	a.placement !== b.placement
		? a.placement === "prepend"
			? -1
			: 1
		: a.order - b.order || a.name.localeCompare(b.name) || a.path.localeCompare(b.path);

/**
 * `cost.get` through `host.request` vs the session-cost-report widget on the TUI screen.
 * @param {{ request(method: string, params?: object): Promise<{ ok: boolean, result?: any, error?: any }> }} host
 */
export async function compareCost(host, session, label) {
	await sleep(2_500); // widget and bridge both refresh at 1 Hz
	const response = await host.request("cost.get");
	const widget = costFromScreen(await session.render());
	const cost = response.result;
	const shape =
		response.ok &&
		["main", "agents", "total", "premiumRequests", "unknownCount"].every(key => typeof cost[key] === "number") &&
		typeof cost.incomplete === "boolean" &&
		Math.abs(cost.main + cost.agents - cost.total) < 1e-9;
	check(`cost.get (${label}) shape: main + agents = total, flags present`, shape, cost ?? response.error);
	check(`cost.get (${label}) uses the session-cost-report live window`, cost?.source === "session-cost-report", cost?.source);
	check(
		`cost.get (${label}) matches the TUI cost widget within rounding`,
		widget &&
			Math.abs(cost.total - widget.total) <= 0.0005 &&
			(cost.premiumRequests > 0 ? Number(cost.premiumRequests.toFixed(2)) === widget.premium : widget.premium === 0) &&
			(cost.incomplete || cost.unknownCount > 0) === widget.incomplete,
		{ bridge: cost, widget },
	);
	return cost;
}
