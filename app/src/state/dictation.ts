/**
 * Dictation controller: one dictation app-wide, into the composer of the session it started in. Audio capture and
 * recognition run in the GUI process (`host/stt.ts`); the lifecycle (serialized starts, generations, Send flush) is
 * `dictationCore.ts`. This module wires it to Tauri, the stores and the `dictation.hold` / `dictation.toggle` actions.
 */
import { create } from "zustand";
import { onSttEvents, stt } from "../host/stt";
import type { SttDownloadEvent } from "../host/stt";
import { DictationCore } from "./dictationCore";
import type { DictationSnapshot, DictationTarget } from "./dictationCore";
import { registerAction, registerHoldAction } from "./keys";
import { describeError, notify } from "./notify";
import { useSessions } from "./sessions";
import { speechEnabled, useSettingsStore } from "./settings";
import { openModal } from "./ui";

/** Short message under a composer (silence timeout, error, start failure, Send that could not finish dictation). */
export type DictationNote = { id: number; sessionId: string; tone: "info" | "error"; text: string };

type DictationState = DictationSnapshot & {
  note: DictationNote | null;
  /** Last model download progress event; null before the first. */
  download: SttDownloadEvent | null;
};

/** How long Send waits for a stopped dictation's last segment before giving up (the message is then not sent). */
const FINISH_TIMEOUT_MS = 15_000;
const NOTE_MS = { info: 5000, error: 12_000 };

const core = new DictationCore({
  backend: stt,
  publish: (state) => useDictation.setState(state),
  micId: () => useSettingsStore.getState().settings.speech?.micId ?? null,
  openSetup: () => openModal("speechSetup"),
  note: setNote,
  fail: (title, message) => notify("error", title, message),
  errorText: describeError,
});

export const useDictation = create<DictationState>(() => ({ ...core.state, note: null, download: null }));

let nextNoteId = 1;

function setNote(sessionId: string, tone: DictationNote["tone"], text: string): void {
  const id = nextNoteId++;
  useDictation.setState({ note: { id, sessionId, tone, text } });
  setTimeout(() => {
    if (useDictation.getState().note?.id === id) useDictation.setState({ note: null });
  }, NOTE_MS[tone]);
}

/**
 * Registers the composer of `sessionId` while it is shown. Its cleanup stops a dictation into it; the target keeps
 * receiving that dictation's last segment until `stt://stopped`.
 */
export function registerDictationTarget(sessionId: string, target: DictationTarget): () => void {
  return core.registerTarget(sessionId, target);
}

/** Mic button / toggle action: stops a dictation into `sessionId`, else starts one (60 s idle timeout). */
export function toggleDictation(sessionId: string): void {
  core.toggle(sessionId);
}

/**
 * Send: stops dictation into `sessionId` and resolves true once its last segment is in the draft (at once when none
 * runs). False after {@link FINISH_TIMEOUT_MS}: the composer then shows an error and Send must not go ahead.
 */
export async function finishDictation(sessionId: string): Promise<boolean> {
  const finished = await core.finish(sessionId, FINISH_TIMEOUT_MS);
  if (!finished) setNote(sessionId, "error", "Dictation did not finish within 15 s, so the message was not sent.");
  return finished;
}

let initialized = false;

/** Subscribes to the `stt://*` events and registers the dictation actions. Idempotent. */
export function initDictation(): void {
  if (initialized) return;
  initialized = true;
  onSttEvents({
    download: (download) => useDictation.setState({ download }),
    partial: (e) => core.onPartial(e.sessionId, e.text),
    final: (e) => core.onFinal(e.sessionId, e.text),
    level: (e) => core.onLevel(e.sessionId, e.level),
    stopped: (e) => core.onStopped(e.sessionId, e.reason, e.error),
  });
  const selectedTarget = () => {
    const { selected } = useSessions.getState();
    return core.shownTarget(selected?.kind === "live" ? selected.instanceId : null);
  };
  registerAction("dictation.toggle", () => {
    const sessionId = selectedTarget();
    if (!sessionId) return false;
    core.toggle(sessionId);
  });
  registerHoldAction("dictation.hold", {
    press: () => {
      const sessionId = selectedTarget();
      if (sessionId) void core.start(sessionId, "hold");
    },
    // Releasing the hold shortcut always stops, also a dictation started by the button (and after a short tap).
    release: () => core.stop(),
  });
  // Switching to another session (or a previous-session transcript) stops dictation.
  useSessions.subscribe(({ selected }) => core.selectionChanged(selected?.kind === "live" ? selected.instanceId : null));
  // Settings → Speech "Enable speech-to-text": turning it off stops a running dictation and blocks new ones.
  core.setEnabled(speechEnabled(useSettingsStore.getState().settings));
  useSettingsStore.subscribe(({ settings }) => core.setEnabled(speechEnabled(settings)));
}
