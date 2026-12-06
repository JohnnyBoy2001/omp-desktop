/**
 * Full-page Settings view (T3 Code-inspired layout): categorized sidebar with instant search, grouped cards,
 * visual palette library + live transcript preview, toggle switches, segmented controls, layered versioned
 * release notes, and dedicated sections for Appearance, Notifications, Speech, Keyboard shortcuts, Models,
 * Usage limits, Terminal & browser, Broker & relay, Host & diagnostics, and Updates.
 */
import {
  Activity,
  ArrowLeft,
  ArrowRight,
  ArrowUpCircle,
  Bell,
  Gauge,
  Keyboard,
  Link2,
  LoaderCircle,
  Mic,
  Palette,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import type { ComponentType, KeyboardEvent as ReactKeyboardEvent } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { host } from "../host";
import type { PtyInfo, UpdateMode, UpdatePrepareState, UpdateRunStatus } from "../host";
import { revealPath } from "../host/platform";
import {
  allActions,
  applyUpdate,
  bareModifierCombo,
  checkForUpdates,
  closeModal,
  comboFromEvent,
  combosOverlap,
  DEFAULT_BROKER_URL,
  DEFAULT_SEARCH_URL,
  formatCombo,
  fullUpdateRunning,
  isSearchUrlTemplate,
  prepareUpdate,
  refreshHostInfo,
  resetAllKeybindings,
  setKeybinding,
  setPendingApply,
  shortSha,
  speechEnabled,
  TEXT_SIZE_MAX,
  TEXT_SIZE_MIN,
  updatedText,
  updateRunActive,
  startWalkthrough,
  updateSettings,
  useBrokerStatus,
  useHostInfo,
  useHostStatus,
  useKeybindings,
  useModelVisibility,
  useSettings,
  useUi,
  useUpdates,
} from "../state";
import type { ActionDef, BoldColors, ChatPalette, SettingsTab, Spacing, ThemePref, ToastPrefs, UiFont } from "../state";
import { Modal } from "./Modal";
import { ModelVisibilityTab } from "./ModelVisibilityTab";
import { relativeTime } from "./format";
import { buildReleaseNotesView, formatVersion, hasAnyLayeredItems, mergeReleaseLayers } from "./releaseNotes";
import type { LayeredNotes } from "./releaseNotes";
import { SpeechTab } from "./SpeechTab";
import { UsageLimitsTab } from "./UsageLimitsTab";

const TOAST_LABELS: Array<[keyof ToastPrefs, string, string]> = [
  ["ask", "Needs input", "A session asks a question or waits for input."],
  ["approval", "Approvals", "A tool call waits for approval."],
  ["error", "Errors", "A turn fails, a prompt errors, or a session exits unexpectedly."],
  ["completion", "Completion", "A session finishes its turn while you are not looking at it."],
];

type PaletteCardMeta = {
  value: ChatPalette;
  label: string;
  scope: string;
  bg: string;
  sidebar: string;
  msg: string;
  accent: string;
};

const CHAT_PALETTES: PaletteCardMeta[] = [
  { value: "black", label: "Black", scope: "Whole app", bg: "#0a0a0a", sidebar: "#000000", msg: "#1b1b1b", accent: "#4983ff" },
  { value: "ocean", label: "Ocean", scope: "Whole app", bg: "#17212b", sidebar: "#1e2d3b", msg: "#283e50", accent: "#70b9ee" },
  { value: "omp-titanium", label: "omp titanium", scope: "Chat", bg: "#121314", sidebar: "#17181a", msg: "#222327", accent: "#2f81f7" },
  { value: "primer", label: "GitHub Primer", scope: "Chat", bg: "#0d1117", sidebar: "#161b22", msg: "#21262d", accent: "#58a6ff" },
  { value: "catppuccin", label: "Catppuccin", scope: "Chat", bg: "#1e1e2e", sidebar: "#181825", msg: "#313244", accent: "#cba6f7" },
  { value: "primer-hc", label: "High contrast", scope: "Chat", bg: "#0a0c10", sidebar: "#010409", msg: "#272b33", accent: "#71b7ff" },
  { value: "okabe-ito", label: "Okabe-Ito", scope: "Colorblind", bg: "#121314", sidebar: "#17181a", msg: "#222327", accent: "#e69f00" },
];

type NavGroupDef = {
  label: string;
  items: Array<{ id: SettingsTab; label: string; icon: ComponentType<{ size?: number }> }>;
};

const NAV_GROUPS: NavGroupDef[] = [
  {
    label: "Preferences",
    items: [
      { id: "appearance", label: "Appearance", icon: Palette },
      { id: "notifications", label: "Notifications", icon: Bell },
      { id: "speech", label: "Speech & voice", icon: Mic },
      { id: "keys", label: "Keyboard shortcuts", icon: Keyboard },
    ],
  },
  {
    label: "Workspace",
    items: [
      { id: "models", label: "Models", icon: Sparkles },
      { id: "usage", label: "Usage limits", icon: Gauge },
      { id: "tools", label: "Terminal & browser", icon: Terminal },
    ],
  },
  {
    label: "System",
    items: [
      { id: "network", label: "Broker & relay", icon: Link2 },
      { id: "host", label: "Host & diagnostics", icon: Activity },
      { id: "updates", label: "Updates", icon: ArrowUpCircle },
    ],
  },
];

type SearchEntry = {
  id: string;
  title: string;
  category: string;
  keywords: string;
  tab: SettingsTab;
  targetId?: string;
};

const SEARCH_INDEX: SearchEntry[] = [
  { id: "theme", title: "Theme (System / Dark / Light)", category: "Appearance", keywords: "dark light system mode", tab: "appearance", targetId: "st-set-theme" },
  { id: "palette", title: "Color theme & palette", category: "Appearance", keywords: "black ocean titanium primer catppuccin okabe contrast", tab: "appearance", targetId: "st-set-palette" },
  { id: "textSize", title: "Text size", category: "Appearance", keywords: "font size px zoom scale", tab: "appearance", targetId: "st-set-textsize" },
  { id: "spacing", title: "Chat spacing", category: "Appearance", keywords: "compact comfortable relaxed density", tab: "appearance", targetId: "st-set-spacing" },
  { id: "font", title: "Interface font", category: "Appearance", keywords: "inter segoe ui cascadia typeface", tab: "appearance", targetId: "st-set-font" },
  { id: "boldColors", title: "Bold colors", category: "Appearance", keywords: "semantic accent bold labels", tab: "appearance", targetId: "st-set-bold" },
  { id: "replyFormatting", title: "Format replies for the desktop", category: "Appearance", keywords: "markdown headings tables paragraphs", tab: "appearance", targetId: "st-set-replyfmt" },
  { id: "walkthrough", title: "Guided walkthrough & onboarding tour", category: "Appearance", keywords: "walkthrough tour onboarding guide tutorial first run help", tab: "appearance", targetId: "st-set-walkthrough" },
  { id: "toasts", title: "Windows notifications (toasts)", category: "Notifications", keywords: "needs input approvals errors completion alerts", tab: "notifications", targetId: "st-set-toasts" },
  { id: "speech", title: "Speech-to-text & microphone", category: "Speech & voice", keywords: "dictation moonshine sherpa vad mic audio", tab: "speech" },
  { id: "keys", title: "Keyboard shortcuts & bindings", category: "Keyboard shortcuts", keywords: "hotkeys keymap rebind dictation palette", tab: "keys" },
  { id: "models", title: "Model visibility rules & exceptions", category: "Models", keywords: "gpt claude hide keep generation catalog proposal", tab: "models" },
  { id: "usage", title: "Account usage limits & quotas", category: "Usage limits", keywords: "5 hour 7 day windows profiles accounts", tab: "usage" },
  { id: "shell", title: "Terminal shell", category: "Terminal & browser", keywords: "powershell pwsh cmd exe", tab: "tools", targetId: "st-set-shell" },
  { id: "searchUrl", title: "Browser search URL", category: "Terminal & browser", keywords: "bing google address bar %s", tab: "tools", targetId: "st-set-search" },
  { id: "broker", title: "Auth broker status & URL", category: "Broker & relay", keywords: "auth monitor reachable", tab: "network", targetId: "st-set-broker" },
  { id: "relay", title: "Local Collab relay & phone access", category: "Broker & relay", keywords: "my.omp.sh upstream phone qr rooms", tab: "network", targetId: "st-set-relay" },
  { id: "host", title: "Host status, PID, port & paths", category: "Host & diagnostics", keywords: "reconnect version omp bridge data dir", tab: "host" },
  { id: "updates", title: "OMP Desktop updates & release notes", category: "Updates", keywords: "origin main commits web-only gui-only full update changelog version", tab: "updates" },
];

/** Default-on `localRelay` keys: off is stored as false, on removes the key (and the object once empty). */
function setLocalRelay(key: "enabled" | "upstream", on: boolean): void {
  updateSettings((s) => {
    const localRelay = { ...s.localRelay, [key]: on ? undefined : false };
    if (localRelay.enabled === undefined && localRelay.upstream === undefined) return { ...s, localRelay: undefined };
    return { ...s, localRelay };
  });
}

function ToggleSwitch({
  checked,
  disabled,
  ariaLabel,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  ariaLabel?: string;
  onChange: (checked: boolean) => void;
}) {
  return (
    <span className={`st-switch${disabled ? " is-disabled" : ""}`}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        aria-label={ariaLabel}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="st-switch-track" aria-hidden />
    </span>
  );
}

function AppearanceSection() {
  const settings = useSettings();
  const previewLineHeight = settings.spacing === "compact" ? 1.38 : settings.spacing === "relaxed" ? 1.78 : 1.55;
  const previewBoldColor =
    settings.boldColors === "off"
      ? "var(--text)"
      : settings.boldColors === "accent"
        ? "var(--accent)"
        : "var(--info)";

  return (
    <div className="st-view">
      <div className="st-page-head" id="st-set-theme">
        <div>
          <h1 className="st-page-title">Appearance</h1>
          <p className="st-page-desc">Customize theme, color palette, typography, and chat readability.</p>
        </div>
        <div className="st-seg" role="radiogroup" aria-label="Theme">
          {(
            [
              ["system", "System"],
              ["dark", "Dark"],
              ["light", "Light"],
            ] as Array<[ThemePref, string]>
          ).map(([val, label]) => (
            <button
              key={val}
              type="button"
              role="radio"
              aria-checked={settings.theme === val}
              className={settings.theme === val ? "is-active" : ""}
              onClick={() => updateSettings((s) => ({ ...s, theme: val }))}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="st-block" id="st-set-palette">
        <div className="st-block-head">
          <div className="st-block-title">Color theme</div>
        </div>
        <div className="st-block-desc">
          Colors for the chat transcript, tool cards, and diagrams; Black and Ocean recolor the whole app.
        </div>
        <div className="st-theme-grid" role="radiogroup" aria-label="Color theme">
          {CHAT_PALETTES.map((p) => {
            const active = settings.chatPalette === p.value;
            return (
              <button
                key={p.value}
                type="button"
                role="radio"
                aria-checked={active}
                className={`st-theme-card${active ? " is-active" : ""}`}
                onClick={() => updateSettings((s) => ({ ...s, chatPalette: p.value }))}
              >
                <div className="st-theme-preview" style={{ background: p.bg }} aria-hidden>
                  <div className="st-tp-side" style={{ background: p.sidebar }}>
                    <div className="st-tp-bar" style={{ background: p.accent, width: "75%" }} />
                    <div className="st-tp-bar" style={{ background: "#fff", width: "55%", opacity: 0.24 }} />
                    <div className="st-tp-bar" style={{ background: "#fff", width: "65%", opacity: 0.16 }} />
                  </div>
                  <div className="st-tp-main">
                    <div className="st-tp-msg" style={{ background: p.msg }} />
                    <div className="st-tp-msg2" style={{ background: p.msg }} />
                    <div className="st-tp-pill" style={{ background: p.accent }} />
                  </div>
                </div>
                <div className="st-theme-foot">
                  <span className="st-theme-name">{p.label}</span>
                  <span className="st-theme-scope">{p.scope}</span>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      <div className="st-preview" aria-label="Live transcript preview">
        <div className="st-preview-tag">Live transcript preview</div>
        <div
          className="st-preview-msg"
          style={{
            fontSize: `${+(settings.textSize * 0.875).toFixed(2)}px`,
            lineHeight: previewLineHeight,
          }}
        >
          <strong style={{ color: previewBoldColor }}>Updated layout:</strong> Settings now scale cleanly with your
          chosen text size, spacing, font, and palette.
        </div>
        <div className="st-preview-code">omp-desktop-host · Cascadia Code stays fixed for code blocks</div>
      </div>

      <div className="st-block">
        <div className="st-block-head">
          <div className="st-block-title">Typography &amp; layout</div>
        </div>
        <div className="st-card">
          <div className="st-card-row" id="st-set-textsize">
            <div className="st-row-info">
              <div className="st-label">Text size</div>
              <div className="st-hint">
                {settings.textSize} px: chat text {+(settings.textSize * 0.875).toFixed(2)} px, interface{" "}
                {+(settings.textSize * 0.8125).toFixed(2)} px.
              </div>
            </div>
            <div className="st-slider-wrap">
              <output className="st-slider-val" htmlFor="st-text-size-input">
                {settings.textSize} px
              </output>
              <input
                id="st-text-size-input"
                type="range"
                className="st-range"
                min={TEXT_SIZE_MIN}
                max={TEXT_SIZE_MAX}
                step={1}
                value={settings.textSize}
                aria-label="Text size"
                aria-valuetext={`${settings.textSize} pixels`}
                onChange={(e) => updateSettings((s) => ({ ...s, textSize: Number(e.target.value) }))}
              />
            </div>
          </div>

          <div className="st-card-row" id="st-set-spacing">
            <div className="st-row-info">
              <div className="st-label">Spacing</div>
              <div className="st-hint">Space between paragraphs, lists, and headings in the chat.</div>
            </div>
            <div className="st-seg" role="radiogroup" aria-label="Spacing">
              {(
                [
                  ["compact", "Compact"],
                  ["comfortable", "Comfortable"],
                  ["relaxed", "Relaxed"],
                ] as Array<[Spacing, string]>
              ).map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  role="radio"
                  aria-checked={settings.spacing === val}
                  className={settings.spacing === val ? "is-active" : ""}
                  onClick={() => updateSettings((s) => ({ ...s, spacing: val }))}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="st-card-row" id="st-set-font">
            <div className="st-row-info">
              <div className="st-label">Font</div>
              <div className="st-hint">Interface and chat font; code keeps Cascadia.</div>
            </div>
            <div className="st-seg" role="radiogroup" aria-label="Font">
              {(
                [
                  ["inter", "Inter"],
                  ["system", "Segoe UI"],
                ] as Array<[UiFont, string]>
              ).map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  role="radio"
                  aria-checked={settings.font === val}
                  className={settings.font === val ? "is-active" : ""}
                  onClick={() => updateSettings((s) => ({ ...s, font: val }))}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="st-card-row" id="st-set-bold">
            <div className="st-row-info">
              <div className="st-label">Bold colors</div>
              <div className="st-hint">How bold text in agent replies is colored.</div>
            </div>
            <div className="st-seg" role="radiogroup" aria-label="Bold colors">
              {(
                [
                  ["semantic", "By meaning"],
                  ["accent", "Accent"],
                  ["off", "Off"],
                ] as Array<[BoldColors, string]>
              ).map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  role="radio"
                  aria-checked={settings.boldColors === val}
                  className={settings.boldColors === val ? "is-active" : ""}
                  onClick={() => updateSettings((s) => ({ ...s, boldColors: val }))}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <label className="st-card-row st-check" id="st-set-replyfmt">
            <div className="st-row-info">
              <div className="st-label">Format replies for the desktop</div>
              <div className="st-hint">
                Asks agents to use short paragraphs, headings, bold labels, and tables. Applies to the next prompt after
                the setting is saved.
              </div>
            </div>
            <ToggleSwitch
              checked={settings.replyFormatting === true}
              onChange={(checked) => updateSettings((s) => ({ ...s, replyFormatting: checked ? true : undefined }))}
            />
          </label>
        </div>
      </div>

      <div className="st-block">
        <div className="st-block-head">Onboarding &amp; help</div>
        <div className="st-card">
          <div className="st-card-row" id="st-set-walkthrough">
            <div className="st-row-info">
              <div className="st-label">Guided walkthrough</div>
              <div className="st-hint">
                Replay the interactive tour of the left pane, session composer, sub-agents, and right-panel tools using safe demo data.
              </div>
            </div>
            <button type="button" className="btn" onClick={() => startWalkthrough("manual")}>
              Start walkthrough
            </button>
          </div>
        </div>
       </div>
    </div>
  );
}

function NotificationsSection() {
  const settings = useSettings();
  return (
    <div className="st-view">
      <div className="st-page-head">
        <div>
          <h1 className="st-page-title">Windows notifications</h1>
          <p className="st-page-desc">Choose which background session events trigger native Windows toasts.</p>
        </div>
      </div>
      <div className="st-card" id="st-set-toasts">
        {TOAST_LABELS.map(([key, label, hint]) => (
          <label key={key} className="st-card-row st-check">
            <div className="st-row-info">
              <div className="st-label">{label}</div>
              <div className="st-hint">{hint}</div>
            </div>
            <ToggleSwitch
              checked={settings.toasts[key]}
              onChange={(checked) => updateSettings((s) => ({ ...s, toasts: { ...s.toasts, [key]: checked } }))}
            />
          </label>
        ))}
      </div>
    </div>
  );
}

function ToolsSection() {
  const settings = useSettings();
  const { info } = useHostInfo();
  const shell = settings.terminalShell ?? "";
  const search = settings.browser?.searchUrl ?? "";
  const searchInvalid = search.trim() !== "" && !isSearchUrlTemplate(search.trim());
  const shellHint =
    info?.shellPath === undefined
      ? null
      : info.shellPath
        ? `New terminals start ${info.shellPath}`
        : shell.trim()
          ? "Not found: new terminals fail to start until this is fixed."
          : "No PowerShell found: set a shell.";

  return (
    <div className="st-view">
      <div className="st-page-head">
        <div>
          <h1 className="st-page-title">Terminal &amp; browser</h1>
          <p className="st-page-desc">Default shell executable and integrated browser search engine.</p>
        </div>
      </div>
      <div className="st-card">
        <div className="st-card-row" id="st-set-shell">
          <div className="st-row-info">
            <div className="st-label">Terminal shell</div>
            <div className="st-hint">Path to a shell exe, or a name on PATH (e.g. cmd.exe). Empty uses PowerShell.</div>
            {shellHint && (
              <div className={`st-hint st-status-line${info?.shellPath ? " is-ok" : " st-invalid"}`}>{shellHint}</div>
            )}
          </div>
          <input
            className="field st-text"
            value={shell}
            spellCheck={false}
            placeholder="PowerShell (automatic)"
            aria-label="Terminal shell"
            onChange={(e) => updateSettings((s) => ({ ...s, terminalShell: e.target.value || undefined }))}
          />
        </div>
        <div className="st-card-row" id="st-set-search">
          <div className="st-row-info">
            <div className="st-label">Browser search URL</div>
            <div className="st-hint">Used for address bar text that is not a URL; %s is replaced by the search terms.</div>
            {searchInvalid && (
              <div className="st-hint st-invalid">Needs an http(s) URL containing %s; Bing is used until fixed.</div>
            )}
          </div>
          <input
            className="field st-text"
            value={search}
            spellCheck={false}
            placeholder={DEFAULT_SEARCH_URL}
            aria-label="Browser search URL"
            aria-invalid={searchInvalid}
            onChange={(e) =>
              updateSettings((s) => ({ ...s, browser: { ...s.browser, searchUrl: e.target.value || undefined } }))
            }
          />
        </div>
      </div>
    </div>
  );
}

function NetworkSection() {
  const settings = useSettings();
  const { info } = useHostInfo();
  const broker = useBrokerStatus();
  const relay = info?.localRelay;
  const relayHint =
    relay === undefined
      ? null
      : relay
        ? `Running on port ${relay.port}; ${relay.rooms} room${relay.rooms === 1 ? "" : "s"}${
            relay.upstreamEnabled ? `, ${relay.upstreamConnected} connected to ${relay.upstreamOrigin}` : ""
          }.`
        : "Not running: sessions use their own relay.";

  return (
    <div className="st-view">
      <div className="st-page-head">
        <div>
          <h1 className="st-page-title">Broker &amp; relay</h1>
          <p className="st-page-desc">Shared auth broker monitoring and local Collab relay bridging.</p>
        </div>
      </div>

      <div className="st-block" id="st-set-broker">
        <div className="st-block-head">
          <div className="st-block-title">Auth broker</div>
        </div>
        <div className="st-card">
          <label className="st-card-row st-check">
            <div className="st-row-info">
              <div className="st-label">Monitor broker status</div>
              <div className="st-hint">Checks the shared OMP auth broker every 15 s and reports reachability here.</div>
            </div>
            <ToggleSwitch
              checked={settings.authBrokerMonitor !== false}
              onChange={(checked) => updateSettings((s) => ({ ...s, authBrokerMonitor: checked ? undefined : false }))}
            />
          </label>
          <div className="st-card-row">
            <div className="st-row-info">
              <div className="st-label">Broker URL</div>
              <div className="st-hint">The broker the status shows. Sessions use the broker their profile config names.</div>
              {broker?.enabled && broker.reachable !== null && (
                <div className={`st-hint st-status-line${broker.reachable ? " is-ok" : " st-invalid"}`}>
                  {broker.reachable
                    ? `Reachable${broker.version ? ` (v${broker.version})` : ""}`
                    : `Unreachable${broker.error ? `: ${broker.error}` : ""}`}
                </div>
              )}
            </div>
            <input
              className="field st-text"
              value={settings.authBrokerUrl ?? ""}
              spellCheck={false}
              placeholder={DEFAULT_BROKER_URL}
              aria-label="Auth broker URL"
              disabled={settings.authBrokerMonitor === false}
              onChange={(e) => updateSettings((s) => ({ ...s, authBrokerUrl: e.target.value || undefined }))}
            />
          </div>
        </div>
      </div>

      <div className="st-block" id="st-set-relay">
        <div className="st-block-head">
          <div className="st-block-title">Collab relay</div>
        </div>
        <div className="st-card">
          <label className="st-card-row st-check">
            <div className="st-row-info">
              <div className="st-label">Run local Collab relay</div>
              <div className="st-hint">
                Sessions the host starts share through a relay on this PC, so the app stays connected when my.omp.sh
                drops. Applies after a host restart.
              </div>
              {relayHint && (
                <div className={`st-hint st-status-line${relay ? " is-ok" : ""}`}>{relayHint}</div>
              )}
            </div>
            <ToggleSwitch
              checked={settings.localRelay?.enabled !== false}
              onChange={(checked) => setLocalRelay("enabled", checked)}
            />
          </label>
          <label className="st-card-row st-check">
            <div className="st-row-info">
              <div className="st-label">Allow phone access via my.omp.sh</div>
              <div className="st-hint">
                Bridges every local relay room to my.omp.sh so "Open on phone" links work. Off keeps sessions on this PC.
              </div>
            </div>
            <ToggleSwitch
              checked={settings.localRelay?.upstream !== false}
              disabled={settings.localRelay?.enabled === false}
              onChange={(checked) => setLocalRelay("upstream", checked)}
            />
          </label>
        </div>
      </div>
    </div>
  );
}

/**
 * One action's binding. Hold actions (`def.hold`) also record a bare modifier pair: modifiers pressed and released
 * with no other key. Binding a dictation action to a combo another action uses (or overlaps, for a bare modifier
 * pair) asks first. An action that is off (`disabledNote`) is greyed with the note and can still be rebound.
 */
function KeyRecorder({
  def,
  combo,
  conflict,
  disabledNote,
  usedBy,
}: {
  def: ActionDef;
  combo: string | null;
  conflict: string | null;
  disabledNote: string | null;
  usedBy: (next: string) => string[];
}) {
  const [recording, setRecording] = useState(false);
  const [pending, setPending] = useState<{ combo: string; titles: string[] } | null>(null);
  const modsSeen = useRef({ ctrl: false, alt: false, shift: false, meta: false });
  const commit = (next: string) => {
    setRecording(false);
    const titles = def.id.startsWith("dictation.") ? usedBy(next) : [];
    if (titles.length > 0) setPending({ combo: next, titles });
    else setKeybinding(def.id, next);
  };
  return (
    <div className={`st-card-row kb-row${disabledNote ? " is-disabled" : ""}`}>
      <div className="kb-title">
        <div className="st-label kb-label">{def.title}</div>
        <div className="kb-id">{def.id}</div>
        {disabledNote && <div className="st-hint kb-note">{disabledNote}</div>}
        {conflict && <div className="st-hint kb-conflict-note">Also bound to: {conflict}</div>}
      </div>
      <div className="st-row-ctrl kb-ctrl">
        <button
          type="button"
          className={`kb-combo${recording ? " is-recording" : ""}${conflict ? " is-conflict" : ""}${!recording && !combo ? " is-unbound" : ""}`}
          data-keyscope="record"
          title={
            conflict
              ? `Also bound to: ${conflict}`
              : def.hold
                ? "Click, then press a key combination or hold a modifier pair such as Ctrl+Alt (Backspace unbinds)"
                : "Click, then press a key combination (Backspace unbinds)"
          }
          onClick={() => {
            modsSeen.current = { ctrl: false, alt: false, shift: false, meta: false };
            setRecording(true);
          }}
          onBlur={() => setRecording(false)}
          onKeyDown={(e) => {
            if (!recording) return;
            e.preventDefault();
            e.stopPropagation();
            if (e.key === "Escape" && !e.ctrlKey && !e.altKey && !e.shiftKey) {
              setRecording(false);
              return;
            }
            if (e.key === "Backspace" || e.key === "Delete") {
              setKeybinding(def.id, null);
              setRecording(false);
              return;
            }
            const seen = modsSeen.current;
            modsSeen.current = {
              ctrl: seen.ctrl || e.ctrlKey,
              alt: seen.alt || e.altKey,
              shift: seen.shift || e.shiftKey,
              meta: seen.meta || e.metaKey,
            };
            const next = comboFromEvent(e.nativeEvent);
            if (next) commit(next);
          }}
          onKeyUp={(e) => {
            if (!recording || !def.hold) return;
            e.preventDefault();
            e.stopPropagation();
            const bare = bareModifierCombo(modsSeen.current);
            if (bare) commit(bare);
            else if (!e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
              modsSeen.current = { ctrl: false, alt: false, shift: false, meta: false };
            }
          }}
        >
          {recording ? (
            def.hold ? "Press keys or hold modifiers…" : "Press keys…"
          ) : combo ? (
            formatCombo(combo)
          ) : (
            "Unbound"
          )}
        </button>
        <button
          type="button"
          className="icon-btn"
          title={`Reset to default (${def.defaultKey ? formatCombo(def.defaultKey) : "unbound"})`}
          disabled={combo === def.defaultKey}
          onClick={() => setKeybinding(def.id, def.defaultKey)}
        >
          <RotateCcw size={13} />
        </button>
      </div>
      {pending &&
        createPortal(
          <Modal
            title="Shortcut already in use"
            onClose={() => setPending(null)}
            width={440}
            footer={
              <>
                <button type="button" className="btn" onClick={() => setPending(null)}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => {
                    setKeybinding(def.id, pending.combo);
                    setPending(null);
                  }}
                >
                  Use it anyway
                </button>
              </>
            }
          >
            <p>
              {pending.titles.join(", ")} already {pending.titles.length === 1 ? "uses" : "use"} this
              {` (${formatCombo(pending.combo)})`}. Use it anyway?
            </p>
          </Modal>,
          document.body,
        )}
    </div>
  );
}

function KeysSection() {
  const keys = useKeybindings();
  const settings = useSettings();
  const defs = allActions();
  const conflicts = useMemo(() => {
    const byCombo = new Map<string, string[]>();
    for (const d of defs) {
      const combo = keys[d.id];
      if (combo) byCombo.set(combo, [...(byCombo.get(combo) ?? []), d.title]);
    }
    return byCombo;
  }, [defs, keys]);
  const categories = [...new Set(defs.map((d) => d.category))];
  return (
    <div className="st-view">
      <div className="st-page-head">
        <div>
          <h1 className="st-page-title">Keyboard shortcuts</h1>
          <p className="st-page-desc">
            Session keys mirror OMP. Esc and Shift+Tab act in the composer; terminals and editors keep their own keys
            (only the palette and session switching stay global).
          </p>
        </div>
        <button type="button" className="btn" onClick={resetAllKeybindings}>
          Reset all
        </button>
      </div>
      {categories.map((cat) => (
        <div key={cat} className="st-block">
          <div className="st-block-head">
            <div className="st-block-title">{cat}</div>
          </div>
          <div className="st-card">
            {defs
              .filter((d) => d.category === cat)
              .map((d) => {
                const combo = keys[d.id];
                const others = combo ? (conflicts.get(combo) ?? []).filter((t) => t !== d.title) : [];
                return (
                  <KeyRecorder
                    key={d.id}
                    def={d}
                    combo={combo}
                    conflict={others.length ? others.join(", ") : null}
                    disabledNote={d.disabledReason?.(settings) ?? null}
                    usedBy={(next) =>
                      defs
                        .filter((o) => o.id !== d.id && keys[o.id] && combosOverlap(next, keys[o.id]!))
                        .map((o) => o.title)
                    }
                  />
                );
              })}
          </div>
        </div>
      ))}
    </div>
  );
}

function HostSection() {
  const status = useHostStatus();
  const { info, error } = useHostInfo();
  useEffect(() => {
    if (status.state === "connected") void refreshHostInfo();
  }, [status.state]);
  const rows: Array<[string, string]> = [
    ["Status", status.state],
    ...(status.error ? ([["Last error", status.error]] as Array<[string, string]>) : []),
    ["Version", info?.version ?? "—"],
    ["Host PID", status.endpoint ? String(status.endpoint.pid) : "—"],
    ["Port", status.endpoint ? String(status.endpoint.port) : "—"],
    ["Host started", status.endpoint?.startedAt ? relativeTime(status.endpoint.startedAt) : "—"],
    ["Connected", status.connectedAt ? relativeTime(status.connectedAt) : "—"],
    ["omp", info ? (info.ompPath ?? "not found") : "—"],
    ["Bridge", info ? (info.bridgePath ?? "not found") : "—"],
    ["Terminal shell", info?.shellPath === undefined ? "—" : (info.shellPath ?? "not found")],
    ["Data dir", info?.dataDir ?? "—"],
  ];
  return (
    <div className="st-view">
      <div className="st-page-head">
        <div>
          <h1 className="st-page-title">Host &amp; diagnostics</h1>
          <p className="st-page-desc">Background Rust host process state, binary paths, and connection health.</p>
        </div>
        <button type="button" className="btn" onClick={() => host.reconnect()}>
          Reconnect
        </button>
      </div>
      {error && <div className="ns-error">{error}</div>}
      <div className="st-card">
        <dl className="st-kv-grid">
          {rows.map(([k, v]) => (
            <div key={k} className="st-kv-cell">
              <dt>{k}</dt>
              <dd className={k === "Status" ? `st-state is-${status.state}` : undefined}>{v}</dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  );
}

/** "1 terminal", "3 terminals". */
function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

type Confirm = { commit: string; mode: UpdateMode; ready: boolean; sessions: number | null; terminals: number | null };

function confirmText({ mode, sessions, terminals }: Confirm): string {
  if (mode === "WebOnly") return "Web-only update: reloads the UI in place (~1 s). Window, panes, and sessions stay running.";
  if (mode === "GuiOnly") return "GUI-only update: this window restarts; sessions keep running.";
  if (sessions === 0 && terminals === 0) {
    return (
      "Full update: the host restarts. No OMP sessions or terminals started by OMP Desktop are running. Unsaved " +
      "Files-tab edits are lost."
    );
  }
  const who =
    sessions === null || terminals === null
      ? "OMP sessions and terminals started by OMP Desktop"
      : `${plural(sessions, "OMP session")} and ${plural(terminals, "terminal")} started by OMP Desktop`;
  return (
    `Full update: the host restarts. ${who} will be closed and reopened from their saved state; it waits up to 10 ` +
    "minutes for busy sessions and postpones otherwise. Unsaved Files-tab edits are lost."
  );
}

function LogLine({ path }: { path: string }) {
  return (
    <div className="up-log">
      <span className="faint">Log</span>
      <code>{path}</code>
      <button type="button" className="btn btn-ghost" onClick={() => void revealPath(path)}>
        Show in folder
      </button>
    </div>
  );
}

function RunBanner({ run }: { run: UpdateRunStatus }) {
  const active = updateRunActive(run);
  const tone = run.state === "failed" ? " rp-banner-error" : run.state === "succeeded" ? " up-banner-ok" : "";
  const label =
    run.mode === "WebOnly" ? "Web-only update" : run.mode === "GuiOnly" ? "GUI-only update" : run.mode === "Full" ? "Full update" : "Update";
  const text = active
    ? `${label}: applying — ${run.mode === "WebOnly" ? "reloading UI in place." : "OMP Desktop restarts in a few seconds."}${fullUpdateRunning(run) ? " New sessions open in their own terminal window until it finishes." : ""}`
    : run.state === "succeeded"
      ? `${updatedText(run)}.`
      : `${label} failed${run.rolledBack ? " (the previous version was restored)" : ""}: ${run.message ?? `exit ${run.exitCode ?? "unknown"}; see log.`}`;
  const finished = run.finishedAt ? Date.parse(run.finishedAt) : NaN;
  return (
    <div className={`rp-banner${tone}`} role="status">
      {active && <LoaderCircle size={13} className="spin" />}
      <span>
        {text}
        {Number.isFinite(finished) && <span className="faint"> ({relativeTime(finished)})</span>}
      </span>
      {run.logFile && <LogLine path={run.logFile} />}
    </div>
  );
}

function modeHint(mode: UpdateMode, via: UpdatePrepareState["via"]): string {
  if (mode === "WebOnly") return "Only the UI reloads in place (Web-only update); window, panes, and sessions stay open.";
  if (mode === "GuiOnly") return "Only the GUI restarts (GUI-only update); sessions keep running.";
  return via === "installer"
    ? "The host restarts and the installer runs (Full update)."
    : "The host restarts too (Full update).";
}

function ReleaseLayers({ layers }: { layers: LayeredNotes }) {
  const showItemVersion = layers.versionCount > 1;
  const sections = [
    {
      key: "features",
      label: "New Features",
      cls: "up-layer-features",
      icon: <Sparkles size={13} />,
      items: layers.features,
    },
    {
      key: "changes",
      label: "Changes",
      cls: "up-layer-changes",
      icon: <RefreshCw size={13} />,
      items: layers.changes,
    },
    {
      key: "fixes",
      label: "Bug Fixes",
      cls: "up-layer-fixes",
      icon: <Wrench size={13} />,
      items: layers.fixes,
    },
  ].filter((s) => s.items.length > 0);

  if (sections.length === 0) return null;

  return (
    <div className="up-layers">
      {sections.map((section) => (
        <section key={section.key} className={`up-layer ${section.cls}`}>
          <div className="up-layer-head">
            {section.icon}
            <span>{section.label}</span>
          </div>
          <ul className="up-layer-list">
            {section.items.map(({ version, item }, idx) => (
              <li key={`${version}-${idx}-${item.title}`}>
                <span className="up-item-title">{item.title}</span>
                {showItemVersion && <span className="up-item-ver">{formatVersion(version)}</span>}
                {item.detail && <div className="up-item-detail">{item.detail}</div>}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function UpdatesSection() {
  const { status, checking, prepare, prepareError, run, applying, applyError, pendingApply } = useUpdates();
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [counting, setCounting] = useState(false);
  const active = updateRunActive(run) || prepare?.applying === true;
  const latest = status?.state === "available" ? status.latestCommit : null;
  const target =
    latest !== null &&
    (prepare?.targetCommit === latest || (prepare?.state === "failed" && prepare.targetCommit === null))
      ? prepare
      : null;

  const askConfirm = async (commit: string, mode: UpdateMode, ready: boolean) => {
    useUpdates.setState({ applyError: null });
    setCounting(true);
    const ptys = await host.call<PtyInfo[]>("pty.list").catch(() => null);
    const running = ptys?.filter((p) => !p.exited) ?? null;
    setConfirm({
      commit,
      mode,
      ready,
      sessions: running && running.filter((p) => p.kind === "omp").length,
      terminals: running && running.filter((p) => p.kind === "shell").length,
    });
    setCounting(false);
  };

  const notesView = useMemo(() => buildReleaseNotesView(status), [status]);
  const currentLayers = useMemo(
    () => (notesView.current ? mergeReleaseLayers([notesView.current]) : null),
    [notesView.current],
  );

  const summary = !status
    ? checking
      ? "Checking…"
      : "Not checked yet."
    : status.state === "available"
      ? status.latestVersion && status.latestVersion !== status.installedVersion
        ? `Version ${status.latestVersion} is available.`
        : status.behind === null
          ? "An update is available."
          : `${plural(status.behind, "unreleased change")} available.`
      : status.state === "current"
        ? status.installedVersion
          ? `You're up to date on ${formatVersion(status.installedVersion)}.`
          : "You're up to date."
        : status.state === "unavailable"
          ? `Can't check for updates: ${status.reason ?? "unknown reason"}`
          : `Update check failed: ${status.reason ?? "unknown error"}`;

  const rows: Array<[string, string]> = status
    ? [
        [
          "Installed",
          status.installedCommit
            ? `${shortSha(status.installedCommit)}${status.installedDirty ? " +dirty" : ""}`
            : "unknown",
        ],
        ["Latest", status.latestCommit ? shortSha(status.latestCommit) : "—"],
        ["Behind", status.behind === null ? (status.state === "available" ? "unknown" : "—") : String(status.behind)],
        ["Last checked", relativeTime(status.checkedAt)],
        ["Source", status.checkout ?? "—"],
      ]
    : [];
  const unlisted = status?.behind != null ? status.behind - status.commits.length : 0;
  const preparingSince = prepare?.startedAt ? Date.parse(prepare.startedAt) : NaN;

  return (
    <div className="st-view up-tab">
      <div className="st-page-head">
        <div>
          <h1 className="st-page-title">Updates</h1>
          <p className={`st-page-desc${status?.state === "error" ? " st-invalid" : ""}`}>{summary}</p>
        </div>
        <button type="button" className="btn" disabled={checking} onClick={() => void checkForUpdates()}>
          {checking && <LoaderCircle size={14} className="spin" />}
          Check now
        </button>
      </div>

      {status && (status.installedVersion || status.latestVersion) && (
        <div className="up-version-row">
          <span className="up-ver-pill">{formatVersion(status.installedVersion)}</span>
          {status.state === "available" && status.latestVersion && status.latestVersion !== status.installedVersion && (
            <>
              <ArrowRight size={13} className="faint" />
              <span className="up-ver-pill is-new">{formatVersion(status.latestVersion)}</span>
            </>
          )}
          <span className="faint">Checked {relativeTime(status.checkedAt)}</span>
        </div>
      )}

      {status?.state === "available" && hasAnyLayeredItems(notesView.pendingLayers) && (
        <div className="st-block">
          <div className="st-block-head">
            <div className="st-block-title">What's in this update</div>
          </div>
          <ReleaseLayers layers={notesView.pendingLayers} />
        </div>
      )}
      {status?.state === "available" && !hasAnyLayeredItems(notesView.pendingLayers) && (
        <div className="st-hint">
          {status.behind != null && status.behind > 0
            ? `Includes ${plural(status.behind, "unreleased change")} since ${formatVersion(status.installedVersion)}. See Technical details below for commits.`
            : "Includes unreleased changes. See Technical details below for commits."}
        </div>
      )}
      {status?.state !== "available" && notesView.current && currentLayers && hasAnyLayeredItems(currentLayers) && (
        <div className="st-block">
          <div className="st-block-head">
            <div className="st-block-title">
              What's in {formatVersion(notesView.current.version)}
              {notesView.current.date ? ` (${notesView.current.date})` : ""}
            </div>
          </div>
          <ReleaseLayers layers={currentLayers} />
        </div>
      )}
      {notesView.older.length > 0 && (
        <details className="up-details">
          <summary>Previous versions ({notesView.older.length})</summary>
          <div className="up-older-list">
            {notesView.older.map((rel) => (
              <div key={rel.version}>
                <div className="up-older-head">
                  <span>{formatVersion(rel.version)}</span>
                  {rel.date && <span className="faint">{rel.date}</span>}
                </div>
                <ReleaseLayers layers={mergeReleaseLayers([rel])} />
              </div>
            ))}
          </div>
        </details>
      )}

      {run && <RunBanner run={run} />}
      {latest !== null && !active && prepare?.state === "preparing" && (
        <div className="rp-banner" role="status">
          <LoaderCircle size={13} className="spin" />
          <span>
            Preparing update… (building in the background)
            {Number.isFinite(preparingSince) && <span className="faint"> (started {relativeTime(preparingSince)})</span>}
          </span>
          {prepare.logFile && <LogLine path={prepare.logFile} />}
        </div>
      )}
      {latest !== null && !active && target?.state === "ready" && (
        <div className="rp-banner up-banner-ok" role="status">
          <span>Update ready — applying takes a few seconds.</span>
        </div>
      )}
      {latest !== null && !active && target?.state === "failed" && (
        <div className="rp-banner rp-banner-error" role="status">
          <span>Preparing the update failed: {target.message ?? "see log."}</span>
          <button type="button" className="btn" onClick={() => void prepareUpdate(latest, true)}>
            Retry
          </button>
          {target.logFile && <LogLine path={target.logFile} />}
        </div>
      )}
      {latest !== null && !active && prepareError && (
        <div className="st-card">
          <div className="st-card-row">
            <div className="ns-error">Can't prepare the update: {prepareError}</div>
            {target?.state !== "failed" && (
              <button type="button" className="btn" onClick={() => void prepareUpdate(latest, true)}>
                Retry
              </button>
            )}
          </div>
        </div>
      )}
      {latest !== null &&
        !active &&
        target?.mode &&
        (target.state === "ready" || target.state === "preparing") &&
        (confirm ? (
          <div className="rp-banner rp-banner-warn">
            <span>{confirmText(confirm)}</span>
            <button
              type="button"
              className={`btn ${confirm.mode === "Full" ? "btn-danger" : "btn-primary"}`}
              disabled={applying}
              onClick={() => {
                if (!confirm.ready) {
                  setPendingApply({ commit: confirm.commit, mode: confirm.mode });
                  setConfirm(null);
                  return;
                }
                void applyUpdate(confirm.commit, confirm.mode).then((started) => {
                  if (started) setConfirm(null);
                });
              }}
            >
              {applying && <LoaderCircle size={14} className="spin" />}
              {confirm.ready ? "Update now" : "Update when ready"}
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              autoFocus
              disabled={applying}
              onClick={() => {
                useUpdates.setState({ applyError: null });
                setConfirm(null);
              }}
            >
              Cancel
            </button>
          </div>
        ) : (
          <div className="st-card">
            <div className="st-card-row">
              <div className="st-hint">
                {modeHint(target.mode, target.via)}
                {pendingApply && " Updates as soon as it is ready."}
              </div>
              {pendingApply ? (
                <button type="button" className="btn btn-ghost" onClick={() => setPendingApply(null)}>
                  Don't update when ready
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={counting}
                  onClick={() => void askConfirm(latest, target.mode ?? "Full", target.state === "ready")}
                >
                  {counting && <LoaderCircle size={14} className="spin" />}
                  {target.state === "ready" ? "Update now" : "Update when ready"}
                </button>
              )}
            </div>
          </div>
        ))}
      {applyError && <div className="ns-error">{applyError}</div>}

      {rows.length > 0 && (
        <details className="up-details">
          <summary>Technical details</summary>
          <div className="st-card">
            <dl className="st-kv-grid">
              {rows.map(([k, v]) => (
                <div key={k} className="st-kv-cell">
                  <dt>{k}</dt>
                  <dd title={k === "Last checked" && status ? new Date(status.checkedAt).toLocaleString() : undefined}>
                    {v}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
          {status?.state === "available" && status.commits.length > 0 && (
            <div className="st-block" style={{ marginTop: 12 }}>
              <div className="st-block-head">
                <div className="st-block-title">Commits</div>
              </div>
              <div className="st-card">
                <ul className="up-commits st-commits">
                  {status.commits.map((c) => (
                    <li key={c.sha}>
                      <code className="st-sha">{shortSha(c.sha)}</code>
                      <span>{c.subject}</span>
                    </li>
                  ))}
                  {unlisted > 0 && <li className="faint">…and {plural(unlisted, "more commit")}</li>}
                </ul>
              </div>
            </div>
          )}
        </details>
      )}
    </div>
  );
}

export function SettingsDialog() {
  const settings = useSettings();
  const hostStatus = useHostStatus();
  const { info } = useHostInfo();
  const updateStatus = useUpdates((s) => s.status);
  const updateAvailable = updateStatus?.state === "available";
  const behindCount = updateStatus?.state === "available" ? updateStatus.behind : null;
  const visibilityPending = useModelVisibility((s) => s.proposals.length);
  const speechOn = speechEnabled(settings);

  const [tab, setTab] = useState<SettingsTab>(() => useUi.getState().settingsTab ?? "appearance");

  const [query, setQuery] = useState("");
  const [activeHit, setActiveHit] = useState(0);
  const [pendingTarget, setPendingTarget] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  // Move focus into Settings on mount and restore previous focus on close.
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    navRef.current?.querySelector<HTMLElement>('[aria-current="page"]')?.focus();
    return () => previous?.focus?.();
  }, []);

  // Scroll & pulse a jumped-to search target after switching sections.
  useEffect(() => {
    if (!pendingTarget) return;
    const el = document.getElementById(pendingTarget);
    setPendingTarget(null);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.classList.remove("st-pulse");
    void el.offsetWidth;
    el.classList.add("st-pulse");
  }, [tab, pendingTarget]);

  const trimmed = query.trim().toLowerCase();
  const hits = useMemo(() => {
    if (!trimmed) return [];
    return SEARCH_INDEX.filter((item) =>
      `${item.title} ${item.category} ${item.keywords}`.toLowerCase().includes(trimmed),
    );
  }, [trimmed]);

  const jumpTo = (entry: SearchEntry) => {
    setQuery("");
    setActiveHit(0);
    setTab(entry.tab);
    if (entry.targetId) setPendingTarget(entry.targetId);
  };

  const onSearchKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      if (query) {
        e.preventDefault();
        e.stopPropagation();
        setQuery("");
        setActiveHit(0);
      }
      return;
    }
    if (!hits.length) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveHit((i) => (i + 1) % hits.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveHit((i) => (i - 1 + hits.length) % hits.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const chosen = hits[Math.min(activeHit, hits.length - 1)];
      if (chosen) jumpTo(chosen);
    }
  };

  return (
    <div
      ref={rootRef}
      className="st-page"
      role="dialog"
      aria-modal="true"
      aria-label="Settings"
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.defaultPrevented) return;
        const target = e.target as HTMLElement | null;
        if (target?.closest('[data-keyscope="record"]')) return;
        if (e.key === "Escape") {
          e.stopPropagation();
          closeModal();
          return;
        }
        const inInput = target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
        if (
          (e.key === "/" && !e.ctrlKey && !e.altKey && !e.metaKey && !inInput) ||
          (e.key.toLowerCase() === "f" && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey)
        ) {
          e.preventDefault();
          searchRef.current?.focus();
          searchRef.current?.select();
        }
      }}
    >
      <aside className="st-sidebar" ref={navRef} aria-label="Settings sections">
        <button type="button" className="st-back" onClick={closeModal}>
          <ArrowLeft size={15} />
          <span>Back to workspace</span>
        </button>

        <div className="st-search-box">
          <div className="st-search-wrap">
            <Search size={14} className="st-search-icon" aria-hidden />
            <input
              ref={searchRef}
              type="text"
              className="st-search-input"
              placeholder="Search settings…"
              aria-label="Search settings"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActiveHit(0);
              }}
              onKeyDown={onSearchKeyDown}
            />
            {query ? (
              <button
                type="button"
                className="st-search-clear"
                aria-label="Clear search"
                onClick={() => {
                  setQuery("");
                  setActiveHit(0);
                  searchRef.current?.focus();
                }}
              >
                <X size={13} />
              </button>
            ) : (
              <kbd className="st-search-kbd" aria-hidden>
                /
              </kbd>
            )}
          </div>
          {trimmed && (
            <div className="st-search-results" role="listbox" aria-label="Matching settings">
              {hits.length === 0 ? (
                <div className="st-search-empty">No matching settings</div>
              ) : (
                hits.map((entry, idx) => (
                  <button
                    key={entry.id}
                    type="button"
                    role="option"
                    aria-selected={idx === Math.min(activeHit, hits.length - 1)}
                    className={`st-search-hit${idx === Math.min(activeHit, hits.length - 1) ? " is-active" : ""}`}
                    onMouseEnter={() => setActiveHit(idx)}
                    onClick={() => jumpTo(entry)}
                  >
                    <span className="st-search-hit-title">{entry.title}</span>
                    <span className="st-search-hit-cat">{entry.category}</span>
                  </button>
                ))
              )}
            </div>
          )}
        </div>

        <nav className="st-nav">
          {NAV_GROUPS.map((group) => (
            <div key={group.label} className="st-nav-group">
              <div className="st-nav-label">{group.label}</div>
              {group.items.map(({ id, label, icon: Icon }) => {
                const active = tab === id;
                return (
                  <button
                    key={id}
                    type="button"
                    aria-current={active ? "page" : undefined}
                    className={`st-nav-item${active ? " is-active" : ""}`}
                    onClick={() => setTab(id)}
                  >
                    <span className="st-nav-item-left">
                      <Icon size={15} />
                      <span>{label}</span>
                    </span>
                    {id === "speech" && speechOn && <span className="st-nav-dot" aria-label="speech enabled" />}
                    {id === "models" && visibilityPending > 0 && (
                      <span className="st-nav-badge is-warn" aria-label="model visibility change awaiting approval">
                        {visibilityPending} pending
                      </span>
                    )}
                    {id === "updates" && updateAvailable && (
                      <span className="st-nav-badge" aria-label="update available">
                        {behindCount != null ? `${behindCount} new` : "Update"}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          ))}
        </nav>

        <div className="st-sidebar-foot">
          <div className="st-host-pill">
            <span className={`st-host-dot is-${hostStatus.state}`} aria-hidden />
            <span>Host {hostStatus.state}</span>
          </div>
          {info?.version && <span className="st-host-ver">{info.version}</span>}
        </div>
      </aside>

      <main className="st-main">
        <div className="st-main-inner">
          {tab === "appearance" && <AppearanceSection />}
          {tab === "notifications" && <NotificationsSection />}
          {tab === "speech" && <SpeechTab />}
          {tab === "keys" && <KeysSection />}
          {tab === "models" && <ModelVisibilityTab />}
          {tab === "usage" && <UsageLimitsTab />}
          {tab === "tools" && <ToolsSection />}
          {tab === "network" && <NetworkSection />}
          {tab === "host" && <HostSection />}
          {tab === "updates" && <UpdatesSection />}
        </div>
      </main>
    </div>
  );
}
