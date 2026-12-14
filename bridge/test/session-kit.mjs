// Shared helpers for the omp-desktop-bridge live tests: throwaway omp TUI sessions via `omp-test-session`, the collab
// registry (metadata only, never links), process CPU, and a check/timeline report printed as one JSON summary.
import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

if (Number(process.versions.node.split(".")[0]) < 22) throw new Error(`the bridge tests need Node 22+ (Promise.withResolvers, global WebSocket); this is Node ${process.versions.node}`);

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, "..", "..");
export const bridgePath = path.join(repoRoot, "bridge", "omp-desktop-bridge.ts");
// omp's base config root (`crates/omp-registry/src/paths.rs`). The personal session-cost-report extension is optional.
// omp-test-session scrubs PI_* from its sessions, so they run on `<home>\.omp`: keep PI_CONFIG_DIR unset here unless
// that is the same directory.
const configRoot = path.resolve(os.homedir(), process.env.PI_CONFIG_DIR || ".omp");
export const costExtensionPath = path.join(configRoot, "extensions", "session-cost-report", "index.ts");
export const costExtensionInstalled = fs.existsSync(costExtensionPath);
export const COST_EXTENSION_ABSENT = "session-cost-report extension not installed";

export const argv = process.argv.slice(2);
export function argValue(name) {
	const index = argv.indexOf(name);
	return index === -1 ? undefined : argv[index + 1];
}
const launcher =
	argValue("--launcher") ?? process.env.OMP_TEST_SESSION ?? path.join(repoRoot, "target", "debug", "omp-test-session.exe");
// Match the isolated host and omp-test-session defaults. Prompt before switching to potentially expensive role models.
export const model = argValue("--model") ?? "github-copilot/gpt-6-luna";
export const keepSession = argv.includes("--keep");

// The tests may themselves run inside an omp session; never leak that session's profile/agent dir/config.
export const cleanEnv = { ...process.env };
for (const key of Object.keys(cleanEnv)) {
	if (/^(OMP|PI)_/i.test(key)) delete cleanEnv[key];
}

/** First `name` + PATHEXT extension (Windows) found on PATH. */
function onPath(name) {
	const extensions = process.platform === "win32" ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
	for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
		for (const extension of extensions) {
			const file = path.join(dir, name + extension);
			if (fs.existsSync(file)) return file;
		}
	}
	return undefined;
}
// Like omp-test-session: `OMP` override, else the installer's %LOCALAPPDATA%\omp\omp.exe, else PATH.
const installedOmp = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "omp", "omp.exe") : undefined;
const omp = process.env.OMP || (installedOmp && fs.existsSync(installedOmp) ? installedOmp : (onPath("omp") ?? "omp"));
const powershell = onPath("pwsh") ?? "powershell";

/** `arg` double-quoted for a `.cmd`/`.bat` launcher line, like `cmd_quote` in crates/omp-pty/src/launch.rs. */
function cmdQuote(arg) {
	if (/["\r\n\0]/.test(arg)) throw new Error(`${JSON.stringify(arg)} cannot be passed to a .cmd/.bat launcher (quote or line break)`);
	const trailing = arg.length - arg.replace(/\\+$/, "").length;
	return `"${arg}${"\\".repeat(trailing)}"`;
}
/**
 * Runs omp; `.cmd`/`.bat` shims (npm/bun installs) need cmd.exe, which execFile does not use. Like `omp_command` in
 * crates/omp-pty/src/launch.rs, the quoted line goes through one `%OMP_DESKTOP_LAUNCH_LINE%` reference: cmd.exe
 * expands it once and does not rescan the value, so `%`, `&`, `^` and spaces in the path and arguments arrive verbatim.
 */
function execOmp(args, options) {
	if (!/\.(cmd|bat)$/i.test(omp)) return execFileAsync(omp, args, options);
	const comspec = process.env.ComSpec || "cmd.exe";
	const env = { ...(options.env ?? process.env), OMP_DESKTOP_LAUNCH_LINE: [omp, ...args].map(cmdQuote).join(" ") };
	return execFileAsync(comspec, ["/d", "/v:off", "/c", "%OMP_DESKTOP_LAUNCH_LINE%"], { ...options, env, windowsVerbatimArguments: true });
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
/** A check that cannot run in this environment: a visible stderr line plus a timeline note. */
export function skip(reason, name) {
	process.stderr.write(`SKIP (${reason}) ${name}\n`);
	note(`SKIP (${reason}) ${name}`);
}
/** `.md` file names in `dir`; none when it is unset or missing. */
function snippetFiles(dir) {
	return dir && fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => name.toLowerCase().endsWith(".md")) : [];
}
/**
 * Checks a `snippets.list` result against the folders it reports (`dirs`; `dirs.user` must be `<agentDir>\snippets`).
 * The bridge skips `.md` files without frontmatter or with an empty body and merges equal names (builtin → default →
 * profile → project, later wins), so file counts are only an upper bound. Contract: every snippet comes from an existing `.md` in
 * the folder its `source` names, starts with frontmatter, has a body and a unique name; missing or `.md`-less folders
 * yield nothing. `files` counts the `.md` files across the reported folders; `problems` is empty when all holds.
 */
export function snippetListProblems(result, agentDir) {
	const dirs = result?.dirs ?? {};
	const byScope = { builtin: dirs.builtin, inherited: dirs.inheritedUser, user: dirs.user, project: dirs.project };
	const files = Object.values(byScope).reduce((sum, dir) => sum + snippetFiles(dir).length, 0);
	if (!Array.isArray(result?.snippets)) return { files, problems: ["no snippets array"] };
	const problems = [];
	if (typeof agentDir !== "string" || !samePath(dirs.user, path.join(agentDir, "snippets"))) problems.push(`dirs.user ${dirs.user} is not <agentDir ${agentDir}>\\snippets`);
	const names = new Set();
	for (const snippet of result.snippets) {
		const dir = byScope[snippet.source];
		const file = typeof snippet.path === "string" ? snippet.path : "";
		const label = `${snippet.source}:${snippet.name} (${file})`;
		if (!dir || !samePath(path.dirname(file), dir) || !snippetFiles(dir).some(name => samePath(path.join(dir, name), file))) problems.push(`${label}: not a .md file in its source folder`);
		// Bun.file().text() drops a UTF-8 BOM before the bridge's `^---` test.
		else if (!/^---\r?\n/.test(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""))) problems.push(`${label}: file has no frontmatter`);
		const expectedScope = snippet.source === "builtin" ? "builtin" : snippet.source === "project" ? "project" : "user";
		if (snippet.scope !== expectedScope) problems.push(`${label}: scope ${snippet.scope}`);
		if (typeof snippet.body !== "string" || !snippet.body.trim()) problems.push(`${label}: empty body`);
		if (names.has(snippet.name)) problems.push(`${label}: duplicate name`);
		names.add(snippet.name);
	}
	return { files, problems };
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
		if (process.env.OMP) args.push("--omp", omp);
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
	const { stdout } = await execOmp(["collab", "list", "--json"], { env: cleanEnv, timeout: 60_000, windowsHide: true });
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
	const { stdout } = await execFileAsync(powershell, ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).CPU`], {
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
 * `cost.get` through `host.request` vs the session-cost-report widget on the TUI screen. Without that extension the
 * bridge falls back to the native usage index and there is no widget to compare against.
 * @param {{ request(method: string, params?: object): Promise<{ ok: boolean, result?: any, error?: any }> }} host
 */
export async function compareCost(host, session, label) {
	await sleep(2_500); // widget and bridge both refresh at 1 Hz
	const response = await host.request("cost.get");
	const cost = response.result;
	const shape =
		response.ok &&
		["main", "agents", "total", "premiumRequests", "unknownCount"].every(key => typeof cost[key] === "number") &&
		typeof cost.incomplete === "boolean" &&
		Math.abs(cost.main + cost.agents - cost.total) < 1e-9;
	check(`cost.get (${label}) shape: main + agents = total, flags present`, shape, cost ?? response.error);
	if (!costExtensionInstalled) {
		skip(COST_EXTENSION_ABSENT, `cost.get (${label}) vs the TUI cost widget`);
		check(`cost.get (${label}) uses the native usage index`, cost?.source === "native", cost?.source);
		return cost;
	}
	const widget = costFromScreen(await session.render());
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
