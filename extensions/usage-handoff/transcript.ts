/**
 * Reads OMP session transcripts (JSONL) for the working directory in their header and a short tail of the
 * conversation, used to seed handoff documents with what subagents did.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "@oh-my-pi/pi-coding-agent";

const HEAD_BYTES = 16 * 1024;
const TAIL_BYTES = 2 * 1024 * 1024;

const Header = z.object({ type: z.string(), cwd: z.string().optional() });
const Block = z.object({ type: z.string(), text: z.string().optional(), name: z.string().optional(), arguments: z.unknown().optional() });
const Entry = z.object({
	type: z.string(),
	message: z
		.object({
			role: z.string(),
			content: z.union([z.string(), z.array(Block)]).optional(),
		})
		.optional(),
});

function readSlice(file: string, fromEnd: boolean, bytes: number): string | undefined {
	let fd: number | undefined;
	try {
		fd = fs.openSync(file, "r");
		const size = fs.fstatSync(fd).size;
		const length = Math.min(size, bytes);
		const buffer = Buffer.alloc(length);
		fs.readSync(fd, buffer, 0, length, fromEnd ? size - length : 0);
		return buffer.toString("utf8");
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}

function parseLine(line: string): unknown {
	try {
		return JSON.parse(line);
	} catch {
		return undefined;
	}
}

/** `cwd` from a transcript's `session` header entry. */
export function transcriptCwd(file: string): string | undefined {
	const head = readSlice(file, false, HEAD_BYTES);
	if (!head) return undefined;
	for (const line of head.split("\n").slice(0, 8)) {
		const parsed = Header.safeParse(parseLine(line));
		if (parsed.success && parsed.data.type === "session" && parsed.data.cwd) return parsed.data.cwd;
	}
	return undefined;
}

function compact(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** Last user/assistant texts and tool calls of a transcript, newest last, bounded to roughly `maxChars`. */
export function transcriptExcerpt(file: string, maxChars = 6_000): string {
	const tail = readSlice(file, true, TAIL_BYTES);
	if (!tail) return "";
	const lines: string[] = [];
	for (const line of tail.split("\n")) {
		if (!line.trim()) continue;
		const parsed = Entry.safeParse(parseLine(line));
		if (!parsed.success || parsed.data.type !== "message" || !parsed.data.message) continue;
		const { role, content } = parsed.data.message;
		if (role !== "user" && role !== "assistant") continue;
		if (typeof content === "string") {
			if (content.trim()) lines.push(`${role}: ${compact(content, 1_200)}`);
			continue;
		}
		for (const block of content ?? []) {
			if (block.type === "text" && block.text?.trim()) lines.push(`${role}: ${compact(block.text, 1_200)}`);
			else if (block.type === "toolCall" && block.name) {
				let args = "";
				try {
					args = JSON.stringify(block.arguments ?? {});
				} catch {
					args = "";
				}
				lines.push(`${role} → ${block.name}(${compact(args, 240)})`);
			}
		}
	}
	const kept: string[] = [];
	let total = 0;
	for (let i = lines.length - 1; i >= 0; i--) {
		total += lines[i].length + 1;
		if (total > maxChars) break;
		kept.unshift(lines[i]);
	}
	return kept.join("\n");
}

/** Every `*.jsonl` under a session's artifacts directory (its subagent transcripts, nested). */
export function subTranscripts(sessionFile: string | undefined): string[] {
	if (!sessionFile?.endsWith(".jsonl")) return [];
	const out: string[] = [];
	const walk = (dir: string, depth: number): void => {
		if (depth > 6) return;
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(full, depth + 1);
			else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(full);
		}
	};
	walk(sessionFile.slice(0, -".jsonl".length), 0);
	return out;
}
