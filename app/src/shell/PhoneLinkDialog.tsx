/**
 * Open on phone: a QR code for the clicked live session's public Collab link (`https://my.omp.sh/#<roomId>.<key>`),
 * view-only by default. Sessions on the host's local relay are reachable from a phone through the relay's upstream
 * bridge (`host.info` `localRelay`); sessions already on my.omp.sh use their link as is. The link is a capability: it
 * lives only in this dialog's state (gone on close, and on a room/session rotation), never logged or persisted; only
 * view links may be copied (Windows clipboard history and cloud clipboard keep copies). Logic: `phoneLinkView.ts`.
 */
import { Check, Copy, LoaderCircle, TriangleAlert } from "lucide-react";
import { encodeQR } from "qr";
import { useEffect, useMemo, useRef, useState } from "react";
import { host } from "../host";
import type { LiveSession } from "../host";
import type { SessionLink } from "../session/runtimeCore";
import {
  closeModal,
  describeError,
  openModal,
  refreshHostInfo,
  useHostInfo,
  useHostStatus,
  useLiveSession,
  useSessions,
  useUi,
} from "../state";
import { Modal } from "./Modal";
import { type CollabIdentity, collabIdentity, identityKey, linkIsCurrent, phoneLinkView } from "./phoneLinkView";

type Access = SessionLink["access"];
/** One `session.link` answer, tagged with the room identity and access it was requested for. */
type Fetched = { identity: CollabIdentity; key: string; requested: Access } & ({ link: SessionLink } | { error: string });

const COPIED_MS = 2000;

/** The QR code as SVG modules (dark on white whatever the theme, with the standard 4-module quiet zone). */
function QrCode({ text }: { text: string }) {
  const { d, size } = useMemo(() => {
    const rows = encodeQR(text, "raw", { ecc: "medium", border: 4 });
    let path = "";
    for (let y = 0; y < rows.length; y++) {
      const row = rows[y]!;
      for (let x = 0; x < row.length; x++) if (row[x]) path += `M${x} ${y}h1v1h-1z`;
    }
    return { d: path, size: rows.length };
  }, [text]);
  return (
    <svg className="ph-qr" viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges" role="img" aria-label="QR code">
      <rect width={size} height={size} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  );
}

/** The row's current room identity while it is live, else null (read outside React at resolve/copy time). */
function liveIdentity(instanceId: string): CollabIdentity | null {
  const row = useSessions.getState().live.find((r) => r.instanceId === instanceId);
  return row?.status === "live" ? collabIdentity(row) : null;
}

export function PhoneLinkDialog({ source }: { source: LiveSession }) {
  const current = useLiveSession(source.instanceId);
  const hostStatus = useHostStatus();
  const { info } = useHostInfo();
  const [access, setAccess] = useState<Access>("view");
  const [fetched, setFetched] = useState<Fetched | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const connected = hostStatus.state === "connected";
  const identity = current?.status === "live" ? collabIdentity(current) : null;
  const key = identity ? identityKey(identity) : null;
  // The effect reads the identity through a ref so it depends on `key` alone (a fresh object every render).
  const identityRef = useRef(identity);
  identityRef.current = identity;

  // Fresh relay/bridge status for the explanation below.
  useEffect(() => {
    if (connected) void refreshHostInfo();
  }, [connected]);

  // One request per room identity and access; a rotation, access change or close cancels it and drops the old link.
  useEffect(() => {
    setFetched(null);
    setCopied(false);
    setCopyError(null);
    const requestedFor = identityRef.current;
    if (!connected || !requestedFor || key === null) return;
    let cancelled = false;
    host
      .call<SessionLink>("session.link", { instanceId: requestedFor.instanceId, access })
      .then(
        (link) => {
          if (cancelled || !linkIsCurrent(requestedFor, liveIdentity(requestedFor.instanceId), link)) return;
          setFetched({ identity: requestedFor, key, requested: access, link });
        },
        (err) => {
          if (!cancelled) setFetched({ identity: requestedFor, key, requested: access, error: describeError(err) });
        },
      );
    return () => {
      cancelled = true;
    };
  }, [key, access, connected]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), COPIED_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);

  // Render only an answer for the room and access shown now (effects clear stale ones one render later).
  const shown = fetched && fetched.key === key && fetched.requested === access ? fetched : null;
  const link = shown && "link" in shown ? shown.link : null;
  // `localRelay` is absent from hosts that predate it and null when the relay is not running.
  const relay = info?.localRelay ?? null;
  const view = useMemo(() => (link ? phoneLinkView(link, relay) : null), [link, relay]);
  const phone = view?.kind === "phone" ? view : null;

  const ownsModal = () => {
    const ui = useUi.getState();
    return ui.modal === "phoneLink" && ui.phoneSource === source;
  };
  const close = () => {
    if (ownsModal()) closeModal();
  };
  const copy = () => {
    // Re-check at click time: a rotation since the last render must not put an obsolete capability on the clipboard.
    if (!shown || !link || !phone?.copyable || !linkIsCurrent(shown.identity, liveIdentity(shown.identity.instanceId), link)) return;
    navigator.clipboard.writeText(phone.phone).then(
      () => {
        setCopyError(null);
        setCopied(true);
      },
      (err) => setCopyError(`Could not copy: ${describeError(err)}`),
    );
  };

  const unavailable = !connected ? "The OMP Desktop host is disconnected." : !identity ? "This session is no longer live." : null;
  const error = shown && "error" in shown ? shown.error : null;
  const loading = !unavailable && !shown;
  const linkAccess = link?.access ?? access;
  const upstream = relay?.upstreamOrigin.replace(/^wss:\/\//i, "") ?? "my.omp.sh";

  return (
    <Modal
      title="Open on phone"
      onClose={close}
      width={440}
      footer={
        <>
          <button
            type="button"
            className="btn"
            disabled={!phone?.copyable}
            title={phone && !phone.copyable ? "Control links are shown as a QR code only, never copied" : undefined}
            onClick={copy}
          >
            {copied ? <Check size={14} /> : <Copy size={14} />}
            {copied ? "Copied" : "Copy link"}
          </button>
          <button type="button" className="btn btn-primary" onClick={close}>
            Done
          </button>
        </>
      }
    >
      <div className="ns-form">
        <div className="ph-access" role="radiogroup" aria-label="Access">
          {(["view", "control"] as const).map((value) => (
            <label key={value} className={`ph-access-opt${access === value ? " is-selected" : ""}`}>
              <input
                type="radio"
                name="phone-access"
                value={value}
                checked={access === value}
                onChange={() => setAccess(value)}
              />
              {value === "view" ? "View only" : "Control"}
            </label>
          ))}
        </div>
        {linkAccess === "control" && (
          <div className="ph-warn" role="note">
            <TriangleAlert size={14} aria-hidden />
            <span>
              A control link lets whoever scans it send prompts, abort turns and answer questions in this session. Scan it
              only with your own phone. It is shown as a QR code only and never copied, so it cannot end up in clipboard
              history.
            </span>
          </div>
        )}
        {link && link.access !== shown?.requested && (
          <div className="wt-hint">The host returned a {link.access} link (it decides the access level).</div>
        )}
        {loading && (
          <div className="ph-center">
            <LoaderCircle size={16} className="spin" /> Getting the link…
          </div>
        )}
        {phone && (
          <div className="ph-center">
            <QrCode text={phone.phone} />
          </div>
        )}
        {phone && (
          <div className="wt-hint">
            {phone.local
              ? `Bridged from the relay on this PC to ${upstream} (${relay?.upstreamConnected ?? 0} of ${relay?.rooms ?? 0} session${relay?.rooms === 1 ? "" : "s"} connected). If the phone keeps waiting, this session's bridge is still connecting.`
              : "This session shares directly through my.omp.sh."}
          </div>
        )}
        {view?.kind === "upstream-off" && (
          <div className="wt-hint">
            Phone access is off: this session runs on the relay on this PC, which is not bridged to my.omp.sh. Turn on{" "}
            <button type="button" className="ph-linkbtn" onClick={() => openModal("settings")}>
              Settings → General → Allow phone access via my.omp.sh
            </button>
            .
          </div>
        )}
        {view?.kind === "unbridged" && (
          <div className="wt-hint">
            This session shares through a relay on this PC that OMP Desktop does not bridge, so phones cannot reach it.
          </div>
        )}
        {view?.kind === "other-relay" && (
          <div className="wt-hint">This session shares through a relay phones cannot open (not my.omp.sh).</div>
        )}
        {(unavailable || error || copyError) && (
          <div className="ns-error" role="alert">
            {unavailable ?? error ?? copyError}
          </div>
        )}
      </div>
    </Modal>
  );
}
