/** GUI settings persisted through host `settings.get/set` (host reads only `toasts`; unknown keys are preserved). */
import { create } from "zustand";
import { host } from "../host";
import { notify } from "./notify";

export type ToastPrefs = { ask: boolean; approval: boolean; error: boolean; completion: boolean };
export type ThemePref = "system" | "dark" | "light";

export type Settings = {
  v: 1;
  theme: ThemePref;
  /** Overrides of default bindings by action id; null = unbound. */
  keybindings: Record<string, string | null>;
  toasts: ToastPrefs;
  [key: string]: unknown;
};

export const DEFAULT_SETTINGS: Settings = {
  v: 1,
  theme: "system",
  keybindings: {},
  toasts: { ask: true, approval: true, error: true, completion: false },
};

type SettingsState = { settings: Settings; loaded: boolean };

const SAVE_DEBOUNCE_MS = 300;
let saveTimer: number | undefined;

export const useSettingsStore = create<SettingsState>(() => ({ settings: DEFAULT_SETTINGS, loaded: false }));

export async function loadSettings(): Promise<void> {
  const stored = (await host.call<Partial<Settings> | null>("settings.get")) ?? {};
  useSettingsStore.setState({
    loaded: true,
    settings: {
      ...DEFAULT_SETTINGS,
      ...stored,
      v: 1,
      keybindings: { ...(stored.keybindings ?? {}) },
      toasts: { ...DEFAULT_SETTINGS.toasts, ...(stored.toasts ?? {}) },
    },
  });
}

/** Applies a change locally and persists it (debounced). Not persisted until the stored settings were loaded. */
export function updateSettings(change: (current: Settings) => Settings): void {
  useSettingsStore.setState((s) => ({ settings: change(s.settings) }));
  if (!useSettingsStore.getState().loaded) return;
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    host
      .call("settings.set", { settings: useSettingsStore.getState().settings })
      .catch((err) => notify("error", "Could not save settings", err instanceof Error ? err.message : String(err)));
  }, SAVE_DEBOUNCE_MS);
}

export function useSettings(): Settings {
  return useSettingsStore((s) => s.settings);
}
