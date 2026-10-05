/** Browser tab: the session's embedded browser pane (default target of its OMP browser tool). */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Globe, RotateCw, X } from "lucide-react";
import type { LiveSession } from "../../host";
import { notify, useOverlayActive } from "../../state";
import { browserApi, errorMessage } from "../api";
import { ensurePane, navigatePane, paneIdFor, placePane, setRelay, useBrowserPanes } from "./manager";

type Props = { session: LiveSession; visible: boolean };

const TARGET_LABEL: Record<string, string> = {
  embedded: "this pane",
  relay: "your Chrome (relay)",
  default: "OMP's default browser",
};

export function BrowserTab({ session, visible }: Props) {
  const { panes, errors } = useBrowserPanes();
  const overlay = useOverlayActive();
  const slot = useRef<HTMLDivElement>(null);
  const paneId = paneIdFor(session.instanceId);
  const pane = panes[paneId] ?? null;
  const [address, setAddress] = useState("");
  const [editing, setEditing] = useState(false);
  const target = session.bridge?.browser ?? null;
  const relayOn = target?.mode === "relay";
  const error = errors[session.instanceId] ?? null;

  const paneExists = pane !== null;

  // Create lazily on first show; afterwards follow the slot, or park offscreen while the tab is
  // hidden, the panel collapsed, or a palette/dialog overlay would be covered by the native pane.
  useLayoutEffect(() => {
    const el = slot.current;
    if (!el) return;
    let frame = 0;
    const sync = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const r = el.getBoundingClientRect();
        const b = { x: r.left, y: r.top, width: r.width, height: r.height };
        const show = visible && !overlay && b.width > 1 && b.height > 1;
        if (show && !paneExists) void ensurePane(session.instanceId, b);
        else placePane(paneId, show ? b : null);
      });
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    window.addEventListener("resize", sync);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", sync);
    };
  }, [visible, overlay, paneId, session.instanceId, paneExists]);

  // Leaving the tab/session: park (never hide — hidden panes hang CDP screenshots).
  useEffect(() => () => placePane(paneId, null), [paneId]);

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
      <div ref={slot} className="rp-browser-slot">
        {pane ? null : <div className="rp-empty">Opening browser…</div>}
      </div>
    </div>
  );
}
