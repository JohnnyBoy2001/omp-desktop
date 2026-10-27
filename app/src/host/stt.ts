/**
 * Speech-to-text Tauri commands and events (the GUI process captures audio and runs the model; nothing goes through
 * the host). Outside the desktop app every command rejects and no event fires.
 */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { inTauri } from "./platform";

export type SttModelState = "missing" | "downloading" | "ready";

export type SttStatus = {
  state: SttModelState;
  /** Install folder of the model (also when missing). */
  modelDir: string;
  /** Installed size; null unless ready. */
  sizeBytes: number | null;
  /** Expected total download size (consent dialog). */
  downloadBytes: number;
};

export type SttValidation = {
  /** Sample clip transcribed as expected AND a microphone is present. */
  ok: boolean;
  transcript: string;
  expected: string;
  micAvailable: boolean;
  error: string | null;
};

export type SttMic = { id: string; name: string; isDefault: boolean };

export type SttDownloadPhase = "download" | "extract" | "verify" | "done" | "error" | "cancelled";
export type SttDownloadEvent = { phase: SttDownloadPhase; received: number; total: number; error: string | null };
export type SttTextEvent = { sessionId: string; text: string };
export type SttLevelEvent = { sessionId: string; level: number };
export type SttStopReason = "user" | "silence" | "error";
export type SttStoppedEvent = { sessionId: string; reason: SttStopReason; error: string | null };

const NEEDS_APP = "Speech-to-text needs the desktop app.";

function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  return inTauri ? invoke<T>(command, args) : Promise.reject(new Error(NEEDS_APP));
}

export const stt = {
  status: () => call<SttStatus>("stt_status"),
  /** Resolves once the model is installed; rejects on error or cancel. Progress: {@link onSttEvents} `download`. */
  download: () => call<void>("stt_download"),
  cancelDownload: () => call<void>("stt_cancel_download"),
  validate: () => call<SttValidation>("stt_validate"),
  deleteModel: () => call<void>("stt_delete_model"),
  listMics: () => call<SttMic[]>("stt_list_mics"),
  /** Starts dictation for `sessionId` (stopping one running for another session); `idleTimeoutMs` null = no timeout. */
  start: (sessionId: string, micId: string | null, idleTimeoutMs: number | null) =>
    call<void>("stt_start", { sessionId, micId, idleTimeoutMs }),
  /** Idempotent; the in-progress segment arrives as a final before `stopped`. */
  stop: () => call<void>("stt_stop"),
  /** Changes the running dictation's idle timeout (null = none); a no-op when none runs. */
  setIdleTimeout: (idleTimeoutMs: number | null) => call<void>("stt_set_idle_timeout", { idleTimeoutMs }),
};

export type SttEventHandlers = {
  download(e: SttDownloadEvent): void;
  partial(e: SttTextEvent): void;
  final(e: SttTextEvent): void;
  level(e: SttLevelEvent): void;
  stopped(e: SttStoppedEvent): void;
};

/** Subscribes to every `stt://*` event; returns an unsubscribe function. No-op outside the desktop app. */
export function onSttEvents(handlers: SttEventHandlers): () => void {
  if (!inTauri) return () => {};
  const unlisten = [
    listen<SttDownloadEvent>("stt://download", (e) => handlers.download(e.payload)),
    listen<SttTextEvent>("stt://partial", (e) => handlers.partial(e.payload)),
    listen<SttTextEvent>("stt://final", (e) => handlers.final(e.payload)),
    listen<SttLevelEvent>("stt://level", (e) => handlers.level(e.payload)),
    listen<SttStoppedEvent>("stt://stopped", (e) => handlers.stopped(e.payload)),
  ];
  return () => {
    for (const p of unlisten) void p.then((fn) => fn());
  };
}
