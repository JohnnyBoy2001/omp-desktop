/** Settings: theme + toast preferences, keybinding editor, host status. */
import { RotateCcw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { host } from "../host";
import type { HostInfo } from "../host";
import {
  allActions,
  closeModal,
  comboFromEvent,
  describeError,
  formatCombo,
  resetAllKeybindings,
  setKeybinding,
  updateSettings,
  useHostStatus,
  useKeybindings,
  useSettings,
} from "../state";
import type { ActionDef, ThemePref, ToastPrefs } from "../state";
import { Modal } from "./Modal";
import { relativeTime } from "./format";

type Tab = "general" | "keys" | "host";

const TOAST_LABELS: Array<[keyof ToastPrefs, string, string]> = [
  ["ask", "Needs input", "A session asks a question or waits for input"],
  ["approval", "Approvals", "A tool call waits for approval"],
  ["error", "Errors", "A turn fails or a prompt errors"],
  ["completion", "Completion", "A session finishes its turn"],
];

function GeneralTab() {
  const settings = useSettings();
  return (
    <div className="st-section">
      <div className="st-row">
        <div>
          <div className="st-label">Theme</div>
          <div className="st-hint">System follows Windows light/dark mode.</div>
        </div>
        <select
          className="field"
          value={settings.theme}
          onChange={(e) => updateSettings((s) => ({ ...s, theme: e.target.value as ThemePref }))}
        >
          <option value="system">System</option>
          <option value="dark">Dark</option>
          <option value="light">Light</option>
        </select>
      </div>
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
    </div>
  );
}

function KeyRecorder({ def, combo, conflict }: { def: ActionDef; combo: string | null; conflict: string | null }) {
  const [recording, setRecording] = useState(false);
  return (
    <div className="kb-row">
      <div className="kb-title">
        <span>{def.title}</span>
        <span className="faint kb-id">{def.id}</span>
      </div>
      <button
        type="button"
        className={`kb-combo${recording ? " is-recording" : ""}${conflict ? " is-conflict" : ""}`}
        data-keyscope="record"
        title={conflict ? `Also bound to: ${conflict}` : "Click, then press a key combination (Backspace unbinds)"}
        onClick={() => setRecording(true)}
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
          const next = comboFromEvent(e.nativeEvent);
          if (!next) return;
          setKeybinding(def.id, next);
          setRecording(false);
        }}
      >
        {recording ? "Press keys…" : combo ? formatCombo(combo) : <span className="faint">Unbound</span>}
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
  );
}

function KeysTab() {
  const keys = useKeybindings();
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
              return <KeyRecorder key={d.id} def={d} combo={combo} conflict={others.length ? others.join(", ") : null} />;
            })}
        </div>
      ))}
    </div>
  );
}

function HostTab() {
  const status = useHostStatus();
  const [info, setInfo] = useState<HostInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (status.state !== "connected") return;
    host
      .call<HostInfo>("host.info")
      .then(setInfo)
      .catch((err) => setError(describeError(err)));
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

export function SettingsDialog() {
  const [tab, setTab] = useState<Tab>("general");
  return (
    <Modal title="Settings" onClose={closeModal} width={680} className="st-modal">
      <div className="st-tabs" role="tablist">
        {(
          [
            ["general", "General"],
            ["keys", "Keyboard shortcuts"],
            ["host", "Host"],
          ] as Array<[Tab, string]>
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
          </button>
        ))}
      </div>
      <div className="st-content">
        {tab === "general" && <GeneralTab />}
        {tab === "keys" && <KeysTab />}
        {tab === "host" && <HostTab />}
      </div>
    </Modal>
  );
}
