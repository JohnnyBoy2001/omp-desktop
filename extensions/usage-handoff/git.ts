/**
 * Read-only git facts for handoff documents, plus the one write this extension makes to a repository's metadata:
 * an idempotent `.omp/handoff*` line in `info/exclude`.
 */
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export interface GitResult {
	ok: boolean;
	stdout: string;
	stderr: string;
}

const MAX_BUFFER = 64 * 1024 * 1024;

export function git(cwd: string, args: string[], timeoutMs = 20_000): Promise<GitResult> {
	const { promise, resolve } = Promise.withResolvers<GitResult>();
	execFile(
		"git",
		["-c", "core.quotepath=off", "-c", "color.ui=never", ...args],
		{ cwd, timeout: timeoutMs, maxBuffer: MAX_BUFFER, windowsHide: true, encoding: "utf8" },
		(error, stdout, stderr) => resolve({ ok: !error, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") }),
	);
	return promise;
}

/** Comparison key for a filesystem path (Windows paths are case-insensitive). */
export function pathKey(p: string): string {
	const resolved = path.resolve(p);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** Nearest existing directory for a path that may name a file or something not created yet. */
export function existingDir(p: string): string | undefined {
	let current = path.resolve(p);
	for (;;) {
		try {
			if (fs.statSync(current).isDirectory()) return current;
		} catch {
			// Walk up.
		}
		const parent = path.dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

const toplevelCache = new Map<string, string | null>();

/** Worktree root containing `dir`, or null outside git. Cached per directory. */
export async function worktreeRoot(dir: string): Promise<string | null> {
	const key = pathKey(dir);
	const cached = toplevelCache.get(key);
	if (cached !== undefined) return cached;
	const result = await git(dir, ["rev-parse", "--show-toplevel"], 10_000);
	const root = result.ok && result.stdout.trim() ? path.resolve(result.stdout.trim()) : null;
	toplevelCache.set(key, root);
	return root;
}

export function truncate(text: string, maxBytes: number): { text: string; truncated: boolean; bytes: number } {
	const bytes = Buffer.byteLength(text, "utf8");
	if (bytes <= maxBytes) return { text, truncated: false, bytes };
	const cut = Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8");
	return { text: `${cut}\n… [truncated: ${bytes - maxBytes} more bytes]`, truncated: true, bytes };
}

function capLines(text: string, maxLines: number): string {
	const lines = text.replace(/\s+$/, "").split(/\r?\n/);
	if (lines.length <= maxLines) return lines.join("\n");
	return `${lines.slice(0, maxLines).join("\n")}\n… [${lines.length - maxLines} more lines]`;
}

export interface WorktreeSnapshot {
	root: string;
	isGit: boolean;
	branch?: string;
	head?: string;
	headSubject?: string;
	upstream?: string;
	aheadBehind?: string;
	linkedWorktree: boolean;
	/** Main working tree of the repository, when `root` is a linked worktree. */
	mainWorktree?: string;
	status: string;
	diffStat: string;
	/** `git diff HEAD` plus synthesized diffs for small untracked text files. */
	diff: string;
	untracked: string[];
	recentCommits: string;
	error?: string;
}

const UNTRACKED_PATCH_MAX_FILES = 20;
const UNTRACKED_PATCH_MAX_FILE_BYTES = 64 * 1024;

function untrackedFileDiff(root: string, relative: string): string | undefined {
	const file = path.join(root, relative);
	let content: Buffer;
	try {
		const stat = fs.statSync(file);
		if (!stat.isFile() || stat.size > UNTRACKED_PATCH_MAX_FILE_BYTES) return undefined;
		content = fs.readFileSync(file);
	} catch {
		return undefined;
	}
	if (content.includes(0)) return undefined;
	const text = content.toString("utf8");
	const lines = text.split(/\r?\n/);
	if (lines.at(-1) === "") lines.pop();
	const name = relative.replace(/\\/g, "/");
	return [
		`diff --git a/${name} b/${name}`,
		"new file mode 100644",
		"--- /dev/null",
		`+++ b/${name}`,
		`@@ -0,0 +1,${lines.length} @@`,
		...lines.map(line => `+${line}`),
	].join("\n");
}

export async function snapshotWorktree(root: string): Promise<WorktreeSnapshot> {
	const snapshot: WorktreeSnapshot = {
		root,
		isGit: false,
		linkedWorktree: false,
		status: "",
		diffStat: "",
		diff: "",
		untracked: [],
		recentCommits: "",
	};
	const inside = await git(root, ["rev-parse", "--is-inside-work-tree"]);
	if (!inside.ok || inside.stdout.trim() !== "true") return snapshot;
	snapshot.isGit = true;
	const [branch, head, upstream, aheadBehind, gitDir, commonDir, status, diffStat, diff, untracked, log] = await Promise.all([
		git(root, ["rev-parse", "--abbrev-ref", "HEAD"]),
		git(root, ["log", "-1", "--format=%H%x09%s"]),
		git(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]),
		git(root, ["rev-list", "--left-right", "--count", "@{u}...HEAD"]),
		git(root, ["rev-parse", "--absolute-git-dir"]),
		git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
		git(root, ["status", "--porcelain=v1", "--branch", "--untracked-files=all"]),
		git(root, ["diff", "HEAD", "--stat=200", "--stat-count=200"]),
		git(root, ["diff", "HEAD", "--no-ext-diff", "--binary"]),
		git(root, ["ls-files", "--others", "--exclude-standard"]),
		git(root, ["log", "--oneline", "--decorate", "-15"]),
	]);
	snapshot.branch = branch.ok ? branch.stdout.trim() : undefined;
	if (head.ok && head.stdout.trim()) {
		const [sha, ...subject] = head.stdout.trim().split("\t");
		snapshot.head = sha;
		snapshot.headSubject = subject.join("\t");
	}
	snapshot.upstream = upstream.ok ? upstream.stdout.trim() || undefined : undefined;
	if (aheadBehind.ok) {
		const [behind, ahead] = aheadBehind.stdout.trim().split(/\s+/);
		snapshot.aheadBehind = `ahead ${ahead ?? "?"}, behind ${behind ?? "?"}`;
	}
	if (gitDir.ok && commonDir.ok) {
		const gd = pathKey(gitDir.stdout.trim());
		const cd = pathKey(commonDir.stdout.trim());
		snapshot.linkedWorktree = gd !== cd;
		if (snapshot.linkedWorktree) snapshot.mainWorktree = path.dirname(path.resolve(commonDir.stdout.trim()));
	}
	snapshot.status = capLines(status.stdout, 300);
	snapshot.diffStat = capLines(diffStat.stdout, 220);
	snapshot.untracked = untracked.stdout
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(Boolean)
		.filter(file => !/^\.omp\/handoff/.test(file.replace(/\\/g, "/")));
	const untrackedDiffs = snapshot.untracked
		.slice(0, UNTRACKED_PATCH_MAX_FILES)
		.map(file => untrackedFileDiff(root, file))
		.filter((entry): entry is string => entry !== undefined);
	snapshot.diff = [diff.stdout.replace(/\s+$/, ""), ...untrackedDiffs].filter(Boolean).join("\n");
	snapshot.recentCommits = capLines(log.stdout, 15);
	if (!status.ok) snapshot.error = status.stderr.trim() || "git status failed";
	return snapshot;
}

export const EXCLUDE_PATTERN = ".omp/handoff*";

/** Adds {@link EXCLUDE_PATTERN} to the repository's `info/exclude` once; linked worktrees share it with the main one. */
export async function ensureExcluded(root: string): Promise<{ file: string; added: boolean } | undefined> {
	const result = await git(root, ["rev-parse", "--git-path", "info/exclude"]);
	if (!result.ok || !result.stdout.trim()) return undefined;
	const file = path.resolve(root, result.stdout.trim());
	let current = "";
	try {
		current = fs.readFileSync(file, "utf8");
	} catch {
		// Created below.
	}
	if (current.split(/\r?\n/).some(line => line.trim() === EXCLUDE_PATTERN)) return { file, added: false };
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const prefix = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
	fs.appendFileSync(file, `${prefix}# OMP usage-limit handoff documents\n${EXCLUDE_PATTERN}\n`);
	return { file, added: true };
}
