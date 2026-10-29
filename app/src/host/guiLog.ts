/**
 * GUI diagnostics log: one line per event, appended by the `gui_log` Tauri command to `<gui data dir>\logs\gui.log`
 * (docs/gui.md#gui-log). Fire-and-forget: callers never await, nothing throws. Lines are written one at a time in call
 * order; outside the desktop app, on a write failure, or while the backlog is full, the line goes to `console.info`.
 *
 * Never pass secrets or user content: no link URL, room id/key, write token, host token, transcript text or notices.
 */
import { invoke } from "@tauri-apps/api/core";
import { inTauri } from "./platform";

export type GuiLogValue = string | number | boolean | null | undefined;

/** Lines waiting for the in-flight `gui_log` call; beyond this, lines go to the console instead of piling up. */
const MAX_QUEUED = 500;

const queue: string[] = [];
let draining = false;

/** `k=v` value: bare when unambiguous, JSON-quoted when empty or containing whitespace, quotes or `=`. */
function formatValue(value: Exclude<GuiLogValue, undefined>): string {
  if (typeof value !== "string") return String(value);
  return value === "" || /[\s"=\\]/.test(value) ? JSON.stringify(value) : value;
}

function formatLine(event: string, fields: Record<string, GuiLogValue> | undefined): string {
  let line = `${new Date().toISOString()} ${event}`;
  if (fields) {
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined) line += ` ${key}=${formatValue(value)}`;
    }
  }
  return line.replace(/[\r\n]/g, "");
}

async function drain(): Promise<void> {
  draining = true;
  for (let line = queue.shift(); line !== undefined; line = queue.shift()) {
    try {
      await invoke("gui_log", { line });
    } catch {
      console.info(line);
    }
  }
  draining = false;
}

/** Logs `<ISO-8601 UTC> <event> k=v …` (undefined fields omitted). */
export function guiLog(event: string, fields?: Record<string, GuiLogValue>): void {
  try {
    const line = formatLine(event, fields);
    if (!inTauri || queue.length >= MAX_QUEUED) {
      console.info(line);
      return;
    }
    queue.push(line);
    if (!draining) void drain();
  } catch {
    // diagnostics must never break the caller
  }
}
