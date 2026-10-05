import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import "./App.css";

type PaneInfo = { paneId: string; cdpUrl: string; dataDir: string };
type PaneEvent = { paneId: string; url?: string; title?: string };
type Bounds = { x: number; y: number; width: number; height: number };
type SecureContextReport = {
  origin: string;
  isSecureContext: boolean;
  subtle: string;
  aesGcmRoundTrip: boolean;
  error: string | null;
};

const PANE_ID = "spike";

function boundsOf(el: HTMLElement): Bounds {
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

/** Collab needs AES-256-GCM via WebCrypto, which only exists in a secure context. */
async function probeSecureContext(): Promise<SecureContextReport> {
  const report: SecureContextReport = {
    origin: location.origin,
    isSecureContext: window.isSecureContext,
    subtle: typeof globalThis.crypto?.subtle,
    aesGcmRoundTrip: false,
    error: null,
  };
  try {
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode("omp-desktop"));
    const opened = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, sealed);
    report.aesGcmRoundTrip = new TextDecoder().decode(opened) === "omp-desktop";
  } catch (err) {
    report.error = String(err);
  }
  return report;
}

export default function App() {
  const hostRef = useRef<HTMLDivElement>(null);
  const [pane, setPane] = useState<PaneInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState<{ url?: string; title?: string }>({});
  const [diag, setDiag] = useState<SecureContextReport | null>(null);
  const [paneVisible, setPaneVisible] = useState(true);

  useEffect(() => {
    void probeSecureContext().then((report) => {
      setDiag(report);
      void invoke("log_ui_diagnostics", { report });
    });
    // Panes outlive UI reloads; reattach to one that is still open.
    void invoke<PaneInfo[]>("list_browser_panes").then((open) => {
      const existing = open.find((p) => p.paneId === PANE_ID);
      if (existing) setPane(existing);
    });
  }, []);

  useEffect(() => {
    const unlisten = [
      listen<PaneEvent>("browser-pane:load", ({ payload }) => setPage((p) => ({ ...p, url: payload.url }))),
      listen<PaneEvent>("browser-pane:title", ({ payload }) => setPage((p) => ({ ...p, title: payload.title }))),
    ];
    return () => unlisten.forEach((u) => void u.then((fn) => fn()));
  }, []);

  // Keep the native child webview glued to the placeholder through window/layout resizes.
  useEffect(() => {
    const host = hostRef.current;
    if (!pane || !host) return;
    let frame = 0;
    const sync = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        void invoke("set_browser_pane_bounds", { paneId: pane.paneId, bounds: boundsOf(host) }).catch((e) =>
          setError(String(e)),
        );
      });
    };
    const observer = new ResizeObserver(sync);
    observer.observe(host);
    window.addEventListener("resize", sync);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", sync);
    };
  }, [pane]);

  const openPane = useCallback(async () => {
    if (!hostRef.current) return;
    setBusy(true);
    setError(null);
    try {
      const info = await invoke<PaneInfo>("open_browser_pane", { paneId: PANE_ID, bounds: boundsOf(hostRef.current) });
      setPane(info);
      setPaneVisible(true);
      setPage({});
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }, []);

  const closePane = useCallback(async () => {
    if (!pane) return;
    setBusy(true);
    try {
      await invoke("close_browser_pane", { paneId: pane.paneId });
      setPane(null);
      setPage({});
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }, [pane]);

  const togglePaneVisible = useCallback(async () => {
    if (!pane) return;
    try {
      await invoke("set_browser_pane_visible", { paneId: pane.paneId, visible: !paneVisible });
      setPaneVisible(!paneVisible);
    } catch (e) {
      setError(String(e));
    }
  }, [pane, paneVisible]);

  // Spike experiment: keep the pane "visible" to WebView2 but outside the window client area.
  const parkPane = useCallback(async () => {
    if (!pane || !hostRef.current) return;
    const { width, height } = boundsOf(hostRef.current);
    await invoke("set_browser_pane_bounds", { paneId: pane.paneId, bounds: { x: -20000, y: 0, width, height } }).catch(
      (e) => setError(String(e)),
    );
  }, [pane]);

  return (
    <div className="shell">
      <section className="controls">
        <h1>OMP Desktop</h1>
        <p className="muted">S3 spike: per-session browser pane (child WebView2 with its own CDP port).</p>
        {pane ? (
          <div className="actions">
            <button onClick={closePane} disabled={busy}>
              Close browser pane
            </button>
            <button onClick={togglePaneVisible} disabled={busy}>
              {paneVisible ? "Hide browser pane" : "Show browser pane"}
            </button>
            <button onClick={parkPane} disabled={busy}>
              Park pane offscreen
            </button>
          </div>
        ) : (
          <button onClick={openPane} disabled={busy}>
            Open browser pane
          </button>
        )}
        {error && <p className="error">{error}</p>}
        <dl>
          <dt>Pane</dt>
          <dd>{pane ? pane.paneId : "closed"}</dd>
          <dt>CDP</dt>
          <dd>{pane?.cdpUrl ?? "-"}</dd>
          <dt>Profile</dt>
          <dd className="wrap">{pane?.dataDir ?? "-"}</dd>
          <dt>Page</dt>
          <dd className="wrap">{page.url ?? "-"}</dd>
          <dt>Title</dt>
          <dd>{page.title ?? "-"}</dd>
        </dl>
        <h2>App webview</h2>
        <dl>
          <dt>Origin</dt>
          <dd>{diag?.origin ?? "…"}</dd>
          <dt>Secure</dt>
          <dd>{diag ? String(diag.isSecureContext) : "…"}</dd>
          <dt>subtle</dt>
          <dd>{diag?.subtle ?? "…"}</dd>
          <dt>AES-GCM</dt>
          <dd>{diag ? (diag.aesGcmRoundTrip ? "ok" : `failed ${diag.error ?? ""}`) : "…"}</dd>
        </dl>
      </section>
      <section className="pane-host" ref={hostRef}>
        {!pane && <span className="muted">Browser pane</span>}
      </section>
    </div>
  );
}
