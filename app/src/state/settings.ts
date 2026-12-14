/**
 * GUI settings persisted through host `settings.get/set` (the host also reads `toasts`, `terminalShell` and the
 * `authBroker*` keys; unknown keys are preserved), plus the host's `host.info`, refreshed on connect and after each
 * save (it reports resolved values such as the effective terminal shell).
 */
import { create } from "zustand";
import { host } from "../host";
import type { HostInfo } from "../host";
import type { LspServerConfig } from "../panes/api";
import { describeError, notify } from "./notify";
import { sanitizeFolderAbbreviations, setFolderAbbreviationInMap } from "./folderFocusCore";

export type ToastPrefs = { ask: boolean; approval: boolean; error: boolean; completion: boolean };
export type ThemePref = "system" | "dark" | "light";
const THEME_PREFS: readonly ThemePref[] = ["system", "dark", "light"];
/**
 * Whole-app colour theme (sidebar, chrome, panels, transcript, tool cards, diagrams); see
 * collab-ui/transcript/palettes.css.
 */
export type ChatPalette = "black" | "omp-titanium" | "primer" | "catppuccin" | "primer-hc" | "okabe-ito" | "ocean";
export const CHAT_PALETTES: readonly ChatPalette[] = [
  "black",
  "omp-titanium",
  "primer",
  "catppuccin",
  "primer-hc",
  "okabe-ito",
  "ocean",
];
/** Gap multiplier of the transcript's Markdown blocks: 0.7 / 1 / 1.45 (`--tr-space`). */
export type Spacing = "compact" | "comfortable" | "relaxed";
export const SPACINGS: readonly Spacing[] = ["compact", "comfortable", "relaxed"];
/** Interface font: bundled Inter Variable, or the Windows Segoe UI Variable stack. Code keeps the mono stack. */
export type UiFont = "inter" | "system";
export const UI_FONTS: readonly UiFont[] = ["inter", "system"];
/** Bold text colour in agent replies: by meaning, all in the label colour, or the palette's single bold colour. */
export type BoldColors = "semantic" | "accent" | "off";
export const BOLD_COLORS: readonly BoldColors[] = ["semantic", "accent", "off"];
/** Text size = root font size in px (T3 Code's "interface font size"): prose 0.875×, chrome 0.8125×. */
export const TEXT_SIZE_MIN = 12;
export const TEXT_SIZE_MAX = 20;

export type Settings = {
  v: 1;
  theme: ThemePref;
  /** Chat-area palette; unknown persisted values load as the default. */
  chatPalette: ChatPalette;
  /**
   * The default palette this settings file has received. `loadSettings()` overwrites `chatPalette` with the current
   * default once, when this differs from it (so an update that changes the default applies it to existing installs);
   * a palette chosen afterwards sticks.
   */
  chatPaletteDefault: ChatPalette;
  /** Integer TEXT_SIZE_MIN..TEXT_SIZE_MAX; anything else loads as the default. */
  textSize: number;
  spacing: Spacing;
  font: UiFont;
  boldColors: BoldColors;
  /**
   * true = the bridge appends Markdown reply-formatting guidance to each Desktop session's system prompt, reading this
   * key from settings.json at every prompt (Settings → "Format replies for the desktop"); absent = off.
   */
  replyFormatting?: boolean;
  /** Overrides of default bindings by action id; null = unbound. */
  keybindings: Record<string, string | null>;
  toasts: ToastPrefs;
  /** Shell exe for new terminals (absolute path or a name on PATH); absent/empty = automatic PowerShell. Read by the host. */
  terminalShell?: string;
  /** `searchUrl`: browser-pane search template with `%s` for the encoded query; absent = Bing. */
  browser?: { searchUrl?: string };
  /** Model hub favorites, `provider/id` keys (GUI-only; app-wide). */
  modelFavorites?: string[];
  /** Recently sent composer slash commands, canonical names, most recent first (GUI-only; app-wide; capped at 50). */
  slashCommandRecent?: string[];
  /** Auth broker the status indicator watches; absent/empty = `DEFAULT_BROKER_URL`. Read by the host. */
  authBrokerUrl?: string;
  /** false = the host stops probing the broker and the indicator is hidden; absent = true. Read by the host. */
  authBrokerMonitor?: boolean;
  /**
   * Local Collab relay, read by the host. `enabled`: false = the host runs no local relay and sessions use their own
   * relay (applies at host restart). `upstream`: false = local rooms are not bridged to my.omp.sh, so phone links do not
   * work (applies live). Each absent = true.
   */
  localRelay?: { enabled?: boolean; upstream?: boolean };
  /** Files tab code navigation: language servers overriding (same `id`) or adding to the built-ins. GUI-only. */
  lsp?: { servers?: LspServerConfig[] };
  /**
   * Dictation. `enabled`: false = speech-to-text is off (no mic button, dictation shortcuts inert); absent = true.
   * `micId` = capture device id from `stt_list_mics`; absent/null = the Windows default device. GUI-only.
   */
  speech?: { enabled?: boolean; micId?: string | null };
  /** Custom 1–3 character workspace rail labels, keyed by normalized folder path (`cwdKey`). GUI-only. */
  folderAbbreviations?: Record<string, string>;
  /** true = swap profile immediately without showing the context-loss confirmation dialog. GUI-only. */
  skipSwapProfileConfirm?: boolean;
  /** true = hide bundled built-in starter snippets in the Alt+S Prompt Snippets picker. GUI-only. */
  disableDefaultSnippets?: boolean;
  [key: string]: unknown;
};

export const DEFAULT_SETTINGS: Settings = {
  v: 1,
  theme: "system",
  chatPalette: "black",
  chatPaletteDefault: "black",
  textSize: 17,
  spacing: "comfortable",
  font: "inter",
  boldColors: "semantic",
  keybindings: {},
  toasts: { ask: true, approval: true, error: true, completion: true },
};

type SettingsState = { settings: Settings; loaded: boolean; hostInfo: HostInfo | null; hostInfoError: string | null };

const SAVE_DEBOUNCE_MS = 300;
let saveTimer: number | undefined;

export const useSettingsStore = create<SettingsState>(() => ({
  settings: DEFAULT_SETTINGS,
  loaded: false,
  hostInfo: null,
  hostInfoError: null,
}));

export async function loadSettings(): Promise<void> {
  const stored = (await host.call<Partial<Settings> | null>("settings.get")) ?? {};
  const textSize = stored.textSize;
  useSettingsStore.setState({
    loaded: true,
    settings: {
      ...DEFAULT_SETTINGS,
      ...stored,
      v: 1,
      theme: oneOf(stored.theme, THEME_PREFS, DEFAULT_SETTINGS.theme),
      chatPalette:
        stored.chatPaletteDefault === DEFAULT_SETTINGS.chatPaletteDefault
          ? oneOf(stored.chatPalette, CHAT_PALETTES, DEFAULT_SETTINGS.chatPalette)
          : DEFAULT_SETTINGS.chatPalette,
      chatPaletteDefault: DEFAULT_SETTINGS.chatPaletteDefault,
      textSize:
        Number.isInteger(textSize) && textSize! >= TEXT_SIZE_MIN && textSize! <= TEXT_SIZE_MAX
          ? textSize!
          : DEFAULT_SETTINGS.textSize,
      spacing: oneOf(stored.spacing, SPACINGS, DEFAULT_SETTINGS.spacing),
      font: oneOf(stored.font, UI_FONTS, DEFAULT_SETTINGS.font),
      boldColors: oneOf(stored.boldColors, BOLD_COLORS, DEFAULT_SETTINGS.boldColors),
      // Only `true` turns it on (the bridge checks `=== true`); anything else loads as absent.
      replyFormatting: stored.replyFormatting === true ? true : undefined,
      keybindings: { ...(stored.keybindings ?? {}) },
      toasts: { ...DEFAULT_SETTINGS.toasts, ...(stored.toasts ?? {}) },
      folderAbbreviations: (() => {
        const sanitized = sanitizeFolderAbbreviations(stored.folderAbbreviations);
        return Object.keys(sanitized).length > 0 ? sanitized : undefined;
      })(),
      skipSwapProfileConfirm: stored.skipSwapProfileConfirm === true ? true : undefined,
      disableDefaultSnippets: stored.disableDefaultSnippets === true ? true : undefined,
    },
  });
  void refreshHostInfo();
}

/** `value` when it is one of `allowed`, else `fallback` (stored settings are untyped JSON). */
function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

/** Re-reads `host.info` into the store (never rejects; a failure is kept as `hostInfoError`). */
export function refreshHostInfo(): Promise<HostInfo | null> {
  return host
    .call<HostInfo>("host.info")
    .then((hostInfo) => {
      useSettingsStore.setState({ hostInfo, hostInfoError: null });
      return hostInfo;
    })
    .catch((err) => {
      useSettingsStore.setState({ hostInfoError: describeError(err) });
      return null;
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
      // Settings the host reads (e.g. the terminal shell) change what `host.info` reports.
      .then(refreshHostInfo)
      .catch((err) => notify("error", "Could not save settings", err instanceof Error ? err.message : String(err)));
  }, SAVE_DEBOUNCE_MS);
}

/** Sets or clears (when blank) the custom 1–3 character workspace rail abbreviation for `key` (`cwdKey`). */
export function setFolderAbbreviation(key: string, value: string): void {
  updateSettings((s) => {
    const next = setFolderAbbreviationInMap(s.folderAbbreviations, key, value);
    if (!next) {
      const { folderAbbreviations: _, ...rest } = s;
      return rest;
    }
    return { ...s, folderAbbreviations: next };
  });
}

/** Persists whether the Swap profile context-loss confirmation dialog should be skipped. */
export function setSkipSwapProfileConfirm(skip: boolean): void {
  updateSettings((s) => {
    if (!skip) {
      const { skipSwapProfileConfirm: _, ...rest } = s;
      return rest;
    }
    return { ...s, skipSwapProfileConfirm: true };
  });
}

/** Persists whether built-in starter snippets are hidden in the Prompt Snippets picker. */
export function setDisableDefaultSnippets(disable: boolean): void {
  updateSettings((s) => {
    if (!disable) {
      const { disableDefaultSnippets: _, ...rest } = s;
      return rest;
    }
    return { ...s, disableDefaultSnippets: true };
  });
}

export function useSettings(): Settings {
  return useSettingsStore((s) => s.settings);
}

/** Whether speech-to-text (dictation) is on: `speech.enabled` is not `false`. */
export function speechEnabled(settings: Settings): boolean {
  return settings.speech?.enabled !== false;
}

export function useHostInfo(): { info: HostInfo | null; error: string | null } {
  const info = useSettingsStore((s) => s.hostInfo);
  const error = useSettingsStore((s) => s.hostInfoError);
  return { info, error };
}

/** Display name of a shell exe path: its file name without `.exe` (`pwsh`, `cmd`, …). */
export function shellName(exePath: string): string {
  return exePath.split(/[\\/]/).pop()!.replace(/\.exe$/i, "");
}

/** Display name of the shell new terminals start, from `host.info`; null when unknown. */
export function useShellName(): string | null {
  const shellPath = useSettingsStore((s) => s.hostInfo?.shellPath);
  return shellPath ? shellName(shellPath) || null : null;
}

/** Bing search; also used when `browser.searchUrl` is not an http(s) URL containing `%s`. */
export const DEFAULT_SEARCH_URL = "https://www.bing.com/search?q=%s";

/** Whether `template` is a usable search URL template: http(s) and containing `%s`. */
export function isSearchUrlTemplate(template: string): boolean {
  if (!template.includes("%s")) return false;
  try {
    const { protocol } = new URL(template.replaceAll("%s", "q"));
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/** The search URL for `query` under the current `browser.searchUrl` setting. */
export function searchUrl(query: string): string {
  const template = useSettingsStore.getState().settings.browser?.searchUrl?.trim() ?? "";
  return (isSearchUrlTemplate(template) ? template : DEFAULT_SEARCH_URL).replaceAll("%s", encodeURIComponent(query));
}

/** The local broker OMP Desktop's scheduled task runs; the host watches it unless `authBrokerUrl` says otherwise. */
export const DEFAULT_BROKER_URL = "http://127.0.0.1:8765";
