/**
 * Append-only JSON-lines log under `%LOCALAPPDATA%\OmpUsageHandoff\logs\` (one file per day). Callers pass only
 * account labels, paths and counts; tokens and credentials never reach this module.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const DATA_DIR = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "OmpUsageHandoff");
export const LOG_DIR = path.join(DATA_DIR, "logs");

export type LogLevel = "info" | "warn" | "error";

export function logFilePath(now = new Date()): string {
	const day = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
	return path.join(LOG_DIR, `usage-handoff-${day}.log`);
}

let dirReady = false;

/** Never throws: a broken log must not break a session. */
export function log(level: LogLevel, message: string, fields: Record<string, unknown> = {}): void {
	try {
		if (!dirReady) {
			fs.mkdirSync(LOG_DIR, { recursive: true });
			dirReady = true;
		}
		const line = JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, level, message, ...fields });
		fs.appendFileSync(logFilePath(), `${line}\n`);
	} catch {
		// Logging is best effort.
	}
}

export function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
