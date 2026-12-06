/** Settings: appearance (theme, color theme, text size, spacing, font, bold colors), toast, terminal shell, browser search, auth broker and local Collab relay preferences, model visibility, keybinding editor, speech-to-text, host status, account usage limits, updates. */
import { ArrowRight, LoaderCircle, RefreshCw, RotateCcw, Sparkles, Wrench } from "lucide-react";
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
  TEXT_SIZE_MAX,
  TEXT_SIZE_MIN,
  updatedText,
  updateRunActive,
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
  ["ask", "Needs input", "A session asks a question or waits for input"],
  ["approval", "Approvals", "A tool call waits for approval"],
  ["error", "Errors", "A turn fails, a prompt errors, or a session exits unexpectedly"],
  ["completion", "Completion", "A session finishes its turn while you are not looking at it"],
];

const CHAT_PALETTE_LABELS: Array<[ChatPalette, string]> = [
  ["black", "Black (whole app)"],
  ["omp-titanium", "omp titanium"],
  ["primer", "GitHub Primer"],
  ["catppuccin", "Catppuccin"],
  ["primer-hc", "GitHub high contrast"],
  ["okabe-ito", "Okabe-Ito (colorblind-safe)"],
  ["ocean", "Ocean (whole app)"],
];

/** Default-on `localRelay` keys: off is stored as false, on removes the key (and the object once empty). */
function setLocalRelay(key: "enabled" | "upstream", on: boolean): void {
  updateSettings((s) => {
    const localRelay = { ...s.localRelay, [key]: on ? undefined : false };
    if (localRelay.enabled === undefined && localRelay.upstream === undefined) return { ...s, localRelay: undefined };
    return { ...s, localRelay };
  });
}

function GeneralTab() {
  const settings = useSettings();
  const { info } = useHostInfo();
  const broker = useBrokerStatus();
  const shell = settings.terminalShell ?? "";
  const search = settings.browser?.searchUrl ?? "";
  const searchInvalid = search.trim() !== "" && !isSearchUrlTemplate(search.trim());
  // `shellPath` is absent from hosts that predate it, null when the shell cannot be found.
  const shellHint =
    info?.shellPath === undefined
      ? null
      : info.shellPath
        ? `New terminals start ${info.shellPath}`
        : shell.trim()
          ? "Not found: new terminals fail to start until this is fixed."
          : "No PowerShell found: set a shell.";
  // `localRelay` is absent from hosts that predate it, null when the relay is not running.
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
    <div className="st-section">
      <div className="st-sub st-sub-first">Appearance</div>
      <div className="st-row">
        <div>
          <div className="st-label">Theme</div>
          <div className="st-hint">System follows Windows light/dark mode.</div>
        </div>
        <select
          className="field"
          value={settings.theme}
          aria-label="Theme"
          onChange={(e) => updateSettings((s) => ({ ...s, theme: e.target.value as ThemePref }))}
        >
          <option value="system">System</option>
          <option value="dark">Dark</option>
          <option value="light">Light</option>
        </select>
      </div>
      <div className="st-row">
        <div>
          <div className="st-label">Color theme</div>
          <div className="st-hint">Colors for the chat transcript, tool cards and diagrams; Black and Ocean recolor the whole app.</div>
        </div>
        <select
          className="field"
          value={settings.chatPalette}
          aria-label="Color theme"
          onChange={(e) => updateSettings((s) => ({ ...s, chatPalette: e.target.value as ChatPalette }))}
        >
          {CHAT_PALETTE_LABELS.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </div>
      <div className="st-row">
        <div>
          <div className="st-label">Text size</div>
          <div className="st-hint">
            {settings.textSize} px: chat text {+(settings.textSize * 0.875).toFixed(2)} px, interface{" "}
            {+(settings.textSize * 0.8125).toFixed(2)} px.
          </div>
        </div>
        <input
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
      <div className="st-row">
        <div>
          <div className="st-label">Spacing</div>
          <div className="st-hint">Space between paragraphs, lists and headings in the chat.</div>
        </div>
        <select
          className="field"
          value={settings.spacing}
          aria-label="Spacing"
          onChange={(e) => updateSettings((s) => ({ ...s, spacing: e.target.value as Spacing }))}
        >
          <option value="compact">Compact</option>
          <option value="comfortable">Comfortable</option>
          <option value="relaxed">Relaxed</option>
        </select>
      </div>
      <div className="st-row">
        <div>
          <div className="st-label">Font</div>
          <div className="st-hint">Interface and chat font; code keeps Cascadia.</div>
        </div>
        <select
          className="field"
          value={settings.font}
          aria-label="Font"
          onChange={(e) => updateSettings((s) => ({ ...s, font: e.target.value as UiFont }))}
        >
          <option value="inter">Inter</option>
          <option value="system">System (Segoe UI)</option>
        </select>
      </div>
      <div className="st-row">
        <div>
          <div className="st-label">Bold colors</div>
          <div className="st-hint">How bold text in agent replies is colored.</div>
        </div>
        <select
          className="field"
          value={settings.boldColors}
          aria-label="Bold colors"
          onChange={(e) => updateSettings((s) => ({ ...s, boldColors: e.target.value as BoldColors }))}
        >
          <option value="semantic">By meaning</option>
          <option value="accent">Accent</option>
          <option value="off">Off</option>
        </select>
      </div>
      <label className="st-row st-check">
        <div>
          <div className="st-label">Format replies for the desktop</div>
          <div className="st-hint">
            Asks agents to use short paragraphs, headings, bold labels and tables. Applies to the next prompt after the setting is saved.
          </div>
        </div>
        <input
          type="checkbox"
          checked={settings.replyFormatting === true}
          onChange={(e) => updateSettings((s) => ({ ...s, replyFormatting: e.target.checked ? true : undefined }))}
        />
      </label>
      <div className="st-sub">Windows notifications</div>
      {TOAST_LABELS.map(([key, label, hint]) => (
        <label key={key} className="st-row st-check">
          <div>
            <div className="st-label">{label}</div>
            <div className="st-hint">{hint}</div>
          </div>
          <input
            type="checkbox"
            checked={settings.toasts[key]}
            onChange={(e) => updateSettings((s) => ({ ...s, toasts: { ...s.toasts, [key]: e.target.checked } }))}
          />
        </label>
      ))}
      <div className="st-sub">Terminal</div>
      <div className="st-row">
        <div>
          <div className="st-label">Shell</div>
          <div className="st-hint">Path to a shell exe, or a name on PATH (e.g. cmd.exe). Empty uses PowerShell.</div>
          {shellHint && <div className={`st-hint${info?.shellPath ? "" : " st-invalid"}`}>{shellHint}</div>}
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
      <div className="st-sub">Browser</div>
      <div className="st-row">
        <div>
          <div className="st-label">Search URL</div>
          <div className="st-hint">Used for address bar text that is not a URL; %s is replaced by the search terms.</div>
          {searchInvalid && <div className="st-hint st-invalid">Needs an http(s) URL containing %s; Bing is used until fixed.</div>}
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
      <div className="st-sub">Auth broker</div>
      <label className="st-row st-check">
        <div>
          <div className="st-label">Monitor broker status</div>
          <div className="st-hint">
            Checks the shared OMP auth broker every 15 s and reports reachability here.
          </div>
        </div>
        <input
          type="checkbox"
          checked={settings.authBrokerMonitor !== false}
          onChange={(e) => updateSettings((s) => ({ ...s, authBrokerMonitor: e.target.checked ? undefined : false }))}
        />
      </label>
      <div className="st-row">
        <div>
          <div className="st-label">Broker URL</div>
          <div className="st-hint">The broker the status shows. Sessions use the broker their profile config names.</div>
          {broker?.enabled && broker.reachable !== null && (
            <div className={`st-hint${broker.reachable ? "" : " st-invalid"}`}>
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
      <div className="st-sub">Collab relay</div>
      <label className="st-row st-check">
        <div>
          <div className="st-label">Run local Collab relay</div>
          <div className="st-hint">
            Sessions the host starts share through a relay on this PC, so the app stays connected when my.omp.sh drops.
            Applies after a host restart.
          </div>
          {relayHint && <div className="st-hint">{relayHint}</div>}
        </div>
        <input
          type="checkbox"
          checked={settings.localRelay?.enabled !== false}
          onChange={(e) => setLocalRelay("enabled", e.target.checked)}
        />
      </label>
      <label className="st-row st-check">
        <div>
          <div className="st-label">Allow phone access via my.omp.sh</div>
          <div className="st-hint">
            Bridges every local relay room to my.omp.sh so "Open on phone" links work. Off keeps sessions on this PC.
          </div>
        </div>
        <input
          type="checkbox"
          checked={settings.localRelay?.upstream !== false}
          disabled={settings.localRelay?.enabled === false}
          onChange={(e) => setLocalRelay("upstream", e.target.checked)}
        />
      </label>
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
  /** Why the action is off (`ActionDef.disabledReason`); null when available. */
  disabledNote: string | null;
  /** Titles of the other actions whose binding collides with `next`. */
  usedBy: (next: string) => string[];
}) {
  const [recording, setRecording] = useState(false);
  const [pending, setPending] = useState<{ combo: string; titles: string[] } | null>(null);
  /** Hold actions: every modifier pressed during this recording (a bare pair is taken on the first release). */
  const modsSeen = useRef({ ctrl: false, alt: false, shift: false, meta: false });
  const commit = (next: string) => {
    setRecording(false);
    const titles = def.id.startsWith("dictation.") ? usedBy(next) : [];
    if (titles.length > 0) setPending({ combo: next, titles });
    else setKeybinding(def.id, next);
  };
  return (
    <div className={`kb-row${disabledNote ? " is-disabled" : ""}`}>
      <div className="kb-title">
        <span>{def.title}</span>
        <span className="faint kb-id">{def.id}</span>
        {disabledNote && <span className="st-hint">{disabledNote}</span>}
      </div>
      <button
        type="button"
        className={`kb-combo${recording ? " is-recording" : ""}${conflict ? " is-conflict" : ""}`}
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
            // A single modifier pressed and released: start over.
            modsSeen.current = { ctrl: false, alt: false, shift: false, meta: false };
          }
        }}
      >
        {recording ? (def.hold ? "Press keys or hold a modifier pair…" : "Press keys…") : combo ? formatCombo(combo) : <span className="faint">Unbound</span>}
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
      {/* Portaled: inside the Settings modal its styles (`.st-modal .modal-body`) would apply to this dialog too. */}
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

function KeysTab() {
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
    <div className="st-section">
      <div className="st-row">
        <div className="st-hint">
          Session keys mirror OMP. Esc and Shift+Tab act in the composer; terminals and editors keep their own keys
          (only the palette and session switching stay global).
        </div>
        <button type="button" className="btn" onClick={resetAllKeybindings}>
          Reset all
        </button>
      </div>
      {categories.map((cat) => (
        <div key={cat}>
          <div className="st-sub">{cat}</div>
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
                  usedBy={(next) => defs.filter((o) => o.id !== d.id && keys[o.id] && combosOverlap(next, keys[o.id]!)).map((o) => o.title)}
                />
              );
            })}
        </div>
      ))}
    </div>
  );
}

function HostTab() {
  const status = useHostStatus();
  const { info, error } = useHostInfo();
  useEffect(() => {
    if (status.state === "connected") void refreshHostInfo();
  }, [status.state]);
  const rows: Array<[string, string]> = [
    ["Status", status.state],
    ...(status.error ? ([["Last error", status.error]] as Array<[string, string]>) : []),
    ["Host PID", status.endpoint ? String(status.endpoint.pid) : "—"],
    ["Port", status.endpoint ? String(status.endpoint.port) : "—"],
    ["Host started", status.endpoint?.startedAt ? relativeTime(status.endpoint.startedAt) : "—"],
    ["Connected", status.connectedAt ? relativeTime(status.connectedAt) : "—"],
    ["Version", info?.version ?? "—"],
    ["omp", info ? (info.ompPath ?? "not found") : "—"],
    ["Bridge", info ? (info.bridgePath ?? "not found") : "—"],
    ["Terminal shell", info?.shellPath === undefined ? "—" : (info.shellPath ?? "not found")],
    ["Data dir", info?.dataDir ?? "—"],
  ];
  return (
    <div className="st-section">
      <dl className="st-dl">
        {rows.map(([k, v]) => (
          <div key={k} className="st-dl-row">
            <dt>{k}</dt>
            <dd className={k === "Status" ? `st-state is-${status.state}` : undefined}>{v}</dd>
          </div>
        ))}
      </dl>
      {error && <div className="ns-error">{error}</div>}
      <div className="st-row">
        <span />
        <button type="button" className="btn" onClick={() => host.reconnect()}>
          Reconnect
        </button>
      </div>
    </div>
  );
}

/** "1 terminal", "3 terminals". */
function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** Inline confirmation before applying `commit` in `mode` (the staged or planned mode, never guessed) and what that
 * stops, with live PTY counts (null when unknown). `ready` false: applied once its prepare finishes. */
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

/** What applying the staged update restarts. */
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

function UpdatesTab() {
  const { status, checking, prepare, prepareError, run, applying, applyError, pendingApply } = useUpdates();
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [counting, setCounting] = useState(false);
  const active = updateRunActive(run) || prepare?.applying === true;
  const latest = status?.state === "available" ? status.latestCommit : null;
  // The stage holds one commit: a prepare of an older commit is not offered for the available one. A prepare that
  // failed before naming its target counts as this one's (shown with Retry).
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
        ["Source", status.checkout ?? "—"],
        [
          "Installed",
          status.installedCommit
            ? `${shortSha(status.installedCommit)}${status.installedDirty ? " +dirty" : ""}`
            : "unknown",
        ],
        ["Latest", status.latestCommit ? shortSha(status.latestCommit) : "—"],
        ["Behind", status.behind === null ? (status.state === "available" ? "unknown" : "—") : String(status.behind)],
        ["Last checked", relativeTime(status.checkedAt)],
      ]
    : [];
  const unlisted = status?.behind != null ? status.behind - status.commits.length : 0;
  const preparingSince = prepare?.startedAt ? Date.parse(prepare.startedAt) : NaN;

  return (
    <div className="st-section up-tab">
      <div className="st-row">
        <div>
          <div className="st-label">OMP Desktop updates</div>
          <div className={`st-hint${status?.state === "error" ? " st-invalid" : ""}`}>{summary}</div>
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
        <>
          <div className="st-sub">What's in this update</div>
          <ReleaseLayers layers={notesView.pendingLayers} />
        </>
      )}
      {status?.state === "available" && !hasAnyLayeredItems(notesView.pendingLayers) && (
        <div className="st-hint">
          {status.behind != null && status.behind > 0
            ? `Includes ${plural(status.behind, "unreleased change")} since ${formatVersion(status.installedVersion)}. See Technical details below for commits.`
            : "Includes unreleased changes. See Technical details below for commits."}
        </div>
      )}
      {status?.state !== "available" && notesView.current && currentLayers && hasAnyLayeredItems(currentLayers) && (
        <>
          <div className="st-sub">
            What's in {formatVersion(notesView.current.version)}
            {notesView.current.date ? ` (${notesView.current.date})` : ""}
          </div>
          <ReleaseLayers layers={currentLayers} />
        </>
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
        <div className="st-row">
          <div className="ns-error">Can't prepare the update: {prepareError}</div>
          {/* A failed prepare's banner above already offers Retry. */}
          {target?.state !== "failed" && (
            <button type="button" className="btn" onClick={() => void prepareUpdate(latest, true)}>
              Retry
            </button>
          )}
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
            {/* Focus lands here: the clicked button unmounts, and the safe choice is the default. */}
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
          <div className="st-row">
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
        ))}
      {applyError && <div className="ns-error">{applyError}</div>}
      {rows.length > 0 && (
        <details className="up-details">
          <summary>Technical details</summary>
          <dl className="st-dl">
            {rows.map(([k, v]) => (
              <div key={k} className="st-dl-row">
                <dt>{k}</dt>
                <dd title={k === "Last checked" && status ? new Date(status.checkedAt).toLocaleString() : undefined}>{v}</dd>
              </div>
            ))}
          </dl>
          {status?.state === "available" && status.commits.length > 0 && (
            <>
              <div className="st-sub">Commits</div>
              <ul className="up-commits">
                {status.commits.map((c) => (
                  <li key={c.sha}>
                    <code className="faint">{shortSha(c.sha)}</code>
                    <span>{c.subject}</span>
                  </li>
                ))}
                {unlisted > 0 && <li className="faint">…and {plural(unlisted, "more commit")}</li>}
              </ul>
            </>
          )}
        </details>
      )}
    </div>
  );
}

export function SettingsDialog() {
  const updateAvailable = useUpdates((s) => s.status?.state === "available");
  const visibilityPending = useModelVisibility((s) => s.proposals.length > 0);
  const [tab, setTab] = useState<SettingsTab>(() => useUi.getState().settingsTab ?? "general");
  const tabsRef = useRef<HTMLDivElement>(null);
  // Modal focuses its first button (the General tab); this runs after it and moves focus to the selected tab.
  useEffect(() => {
    tabsRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus();
  }, []);
  return (
    <Modal title="Settings" onClose={closeModal} width={680} className="st-modal">
      <div className="st-tabs" role="tablist" ref={tabsRef}>
        {(
          [
            ["general", "General"],
            ["models", "Models"],
            ["keys", "Keyboard shortcuts"],
            ["speech", "Speech"],
            ["host", "Host"],
            ["usage", "Usage limits"],
            ["updates", "Updates"],
          ] as Array<[SettingsTab, string]>
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className={`st-tab${tab === id ? " is-active" : ""}`}
            onClick={() => setTab(id)}
          >
            {label}
            {id === "updates" && updateAvailable && <span className="st-tab-dot" aria-label="update available" />}
            {id === "models" && visibilityPending && (
              <span className="st-tab-dot" aria-label="model visibility change awaiting approval" />
            )}
          </button>
        ))}
      </div>
      <div className="st-content">
        {tab === "general" && <GeneralTab />}
        {tab === "models" && <ModelVisibilityTab />}
        {tab === "keys" && <KeysTab />}
        {tab === "speech" && <SpeechTab />}
        {tab === "host" && <HostTab />}
        {tab === "usage" && <UsageLimitsTab />}
        {tab === "updates" && <UpdatesTab />}
      </div>
    </Modal>
  );
}
