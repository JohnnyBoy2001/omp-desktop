/** Browser tab: the session's embedded browser pane (default target of its OMP browser tool). */
import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, ArrowRight, Globe, RotateCw, X } from "lucide-react";
import type { LiveSession } from "../../host";
import { notify } from "../../state";
import { browserApi, errorMessage } from "../api";
import type { PaneBounds } from "../api";
import { ensurePane, navigatePane, paneIdFor, setRelay, useBrowserPanes } from "./manager";
import { PaneSlot } from "./PaneSlot";

type Props = { session: LiveSession; visible: boolean };

const TARGET_LABEL: Record<string, string> = {
  embedded: "this pane",
  relay: "your Chrome (relay)",
  default: "OMP's default browser",
};

export function BrowserTab({ session, visible }: Props) {
  const { panes, errors } = useBrowserPanes();
  const paneId = paneIdFor(session.instanceId);
  const pane = panes[paneId] ?? null;
  const [address, setAddress] = useState("");
  const [editing, setEditing] = useState(false);
  const target = session.bridge?.browser ?? null;
  const relayOn = target?.mode === "relay";
  const error = errors[paneId] ?? null;
  const instanceId = session.instanceId;
  const open = useCallback((bounds: PaneBounds) => void ensurePane(instanceId, bounds), [instanceId]);

  useEffect(() => {
    if (!editing) setAddress(pane?.url && pane.url !== "about:blank" ? pane.url : "");
  }, [pane?.url, editing]);

  const go = (action: "back" | "forward" | "reload" | "stop") => {
    if (pane) browserApi.go(pane.paneId, action).catch((err) => notify("error", "Browser", errorMessage(err)));
  };

  const submit = () => {
    if (!pane || !address.trim()) return;
    setEditing(false);
    navigatePane(pane.paneId, address).catch((err) => notify("error", "Could not open the address", errorMessage(err)));
  };

  return (
    <div className="rp-browser">
      <div className="rp-toolbar">
        <button type="button" className="icon-btn" title="Back" disabled={!pane} onClick={() => go("back")}>
          <ArrowLeft size={14} />
        </button>
        <button type="button" className="icon-btn" title="Forward" disabled={!pane} onClick={() => go("forward")}>
          <ArrowRight size={14} />
        </button>
        <button
          type="button"
          className="icon-btn"
          title={pane?.loading ? "Stop" : "Reload"}
          disabled={!pane}
          onClick={() => go(pane?.loading ? "stop" : "reload")}
        >
          {pane?.loading ? <X size={14} /> : <RotateCw size={14} />}
        </button>
        <form
          className="rp-address"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <Globe size={13} className="faint" />
          <input
            className="field"
            value={address}
            placeholder="Search or enter address"
            spellCheck={false}
            disabled={!pane}
            onFocus={(e) => {
              setEditing(true);
              e.currentTarget.select();
            }}
            onBlur={() => setEditing(false)}
            onChange={(e) => setAddress(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setEditing(false);
                e.currentTarget.blur();
              }
            }}
          />
        </form>
        <label
          className="rp-toggle"
          title={
            session.bridge
              ? "Let OMP drive your real Chrome through the OMP browser relay extension instead of this pane"
              : "Needs the OMP Desktop bridge in this session"
          }
        >
          <input
            type="checkbox"
            checked={relayOn}
            disabled={!session.bridge}
            onChange={(e) => void setRelay(session.instanceId, e.target.checked)}
          />
          Your Chrome (relay)
        </label>
      </div>
      <div className="rp-browser-status faint">
        {session.bridge
          ? target
            ? `OMP browser → ${TARGET_LABEL[target.mode] ?? target.mode}${target.relay && target.mode !== "relay" ? " (relay forced by environment)" : ""}`
            : "OMP browser target unknown (bridge too old to report it)"
          : "No OMP Desktop bridge in this session — OMP will not use this pane."}
        {pane?.title ? <span className="rp-browser-title"> · {pane.title}</span> : null}
      </div>
      {error ? <div className="rp-banner rp-banner-error">{error}</div> : null}
      <PaneSlot paneId={paneId} exists={pane !== null} visible={visible} open={open} opening="Opening browser…" />
    </div>
  );
}
