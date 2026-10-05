/** Where a native browser pane (Browser or PR status tab) sits in the panel. */
import { useEffect, useLayoutEffect, useRef } from "react";
import { useOverlayActive } from "../../state";
import type { PaneBounds } from "../api";
import { placePane } from "./manager";

type Props = {
  paneId: string;
  /** The manager has the pane; until then the slot's first show calls `open`. */
  exists: boolean;
  visible: boolean;
  /** Creates the pane at `bounds` (memoize it: a new function re-measures). */
  open: (bounds: PaneBounds) => void;
  /** Placeholder until the pane exists. */
  opening: string;
};

export function PaneSlot({ paneId, exists, visible, open, opening }: Props) {
  const overlay = useOverlayActive();
  const slot = useRef<HTMLDivElement>(null);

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
        if (show && !exists) open(b);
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
  }, [visible, overlay, paneId, exists, open]);

  // Leaving the tab/session: park (never hide — hidden panes hang CDP screenshots).
  useEffect(() => () => placePane(paneId, null), [paneId]);

  return (
    <div ref={slot} className="rp-browser-slot">
      {exists ? null : <div className="rp-empty">{opening}</div>}
    </div>
  );
}
