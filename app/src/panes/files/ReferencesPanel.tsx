/**
 * Code navigation UI of the Files tab: the References panel (results grouped by file), the above-editor notice of a
 * failed Go to Definition, the status-bar server activity, and the confirmed one-click server install.
 */
import { useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Code2, Download, File, ListTree, LoaderCircle, RotateCw, TriangleAlert, X } from "lucide-react";
import { cwdKey, notify, useOverlay } from "../../state";
import { Modal } from "../../shell/Modal";
import { errorMessage, lspApi, openInVsCode } from "../api";
import type { LspLocation, LspServerInfo } from "../api";
import { relativeTo } from "../paths";
import { activityFor, closePanel, openNavTarget, runPanelQuery, serverKey, setNotice, useNav } from "./lsp";

function InstallDialog({ server, onClose, onInstalled }: { server: LspServerInfo; onClose: () => void; onInstalled: () => void }) {
  useOverlay(true);
  const [phase, setPhase] = useState<"confirm" | "running" | "failed">("confirm");
  const [output, setOutput] = useState("");

  const install = async () => {
    setPhase("running");
    try {
      const result = await lspApi.install(server.id);
      if (result.ok) {
        notify("info", `${server.name} installed`);
        onInstalled();
        return;
      }
      setOutput(result.output);
    } catch (err) {
      setOutput(errorMessage(err));
    }
    setPhase("failed");
  };

  return (
    <Modal
      title={`Install ${server.name}`}
      onClose={() => phase !== "running" && onClose()}
      width={560}
      footer={
        <>
          <button type="button" className="btn" disabled={phase === "running"} onClick={onClose}>
            {phase === "failed" ? "Close" : "Cancel"}
          </button>
          <button type="button" className="btn btn-primary" disabled={phase === "running"} onClick={() => void install()}>
            {phase === "running" ? <LoaderCircle size={14} className="spin" /> : <Download size={14} />}
            {phase === "failed" ? "Try again" : "Install"}
          </button>
        </>
      }
    >
      <div className="rp-install">
        <div>Code navigation needs {server.name}. OMP Desktop will run:</div>
        <pre className="rp-install-cmd">{server.installCommand}</pre>
        <div className="faint">It installs the server globally for your user account. It can take a minute.</div>
        {phase === "failed" && (
          <>
            <div className="rp-error">The install command failed:</div>
            <pre className="rp-install-output">{output.trim() || "(no output)"}</pre>
          </>
        )}
      </div>
    </Modal>
  );
}

/** "Install <name>…" with a confirmation dialog; `onInstalled` runs after a successful install. */
function InstallButton({ server, onInstalled }: { server: LspServerInfo; onInstalled: () => void }) {
  const [confirming, setConfirming] = useState(false);
  if (!server.installCommand) return null;
  return (
    <>
      <button type="button" className="btn btn-primary rp-install-btn" onClick={() => setConfirming(true)}>
        <Download size={13} /> Install {server.name}…
      </button>
      {confirming && (
        <InstallDialog
          server={server}
          onClose={() => setConfirming(false)}
          onInstalled={() => {
            setConfirming(false);
            onInstalled();
          }}
        />
      )}
    </>
  );
}

/** Text explaining a missing server: its install command, or that none is configured. */
function MissingText({ server }: { server: LspServerInfo }) {
  return (
    <span>
      {server.name} is not installed.{" "}
      {server.installCommand ? (
        <>
          Install command: <code className="rp-mono">{server.installCommand}</code>
        </>
      ) : (
        "Install it and make sure it is on PATH."
      )}
    </span>
  );
}

/** Above the editor: Go to Definition found the server missing or failed. */
export function NavNoticeBanner({ sessionKey }: { sessionKey: string }) {
  const notice = useNav((s) => s.notices[sessionKey]);
  if (!notice) return null;
  const dismiss = (
    <button type="button" className="btn btn-ghost" onClick={() => setNotice(sessionKey, undefined)}>
      Dismiss
    </button>
  );
  if (notice.kind === "error") {
    return (
      <div className="rp-banner rp-banner-error">
        <span>Go to Definition failed: {notice.message}</span>
        {dismiss}
      </div>
    );
  }
  return (
    <div className="rp-banner rp-banner-warn">
      <MissingText server={notice.server} />
      <InstallButton
        server={notice.server}
        onInstalled={() => {
          setNotice(sessionKey, undefined);
          notice.retry?.();
        }}
      />
      {dismiss}
    </div>
  );
}

/** Status-bar note while a server whose project contains `path` starts or after it failed. */
export function ServerActivityLabel({ path }: { path: string }) {
  const servers = useNav((s) => s.servers);
  const names = useNav((s) => s.names);
  const activity = activityFor(servers, path);
  if (!activity) return null;
  const name = names[activity.serverId] ?? activity.serverId;
  const starting = activity.state === "starting";
  // The backend's starting messages name the server ("Starting C# language server…", "…: loading projects…").
  const text = starting ? (activity.message ?? `Starting ${name}…`) : `${name}: ${activity.message ?? "failed"}`;
  return (
    <span className={`rp-status-lsp${starting ? "" : " rp-error"}`} title={`${text}\n${activity.root}`}>
      {starting ? <LoaderCircle size={12} className="spin" /> : <TriangleAlert size={12} />}
      <span>{text}</span>
    </span>
  );
}

type Group = { key: string; path: string; rel: string | null; locations: LspLocation[] };

function groupByFile(locations: LspLocation[], root: string): Group[] {
  const groups = new Map<string, Group>();
  for (const location of locations) {
    const key = cwdKey(location.path);
    let group = groups.get(key);
    if (!group) {
      const rel = location.inRoot ? relativeTo(root, location.path) : null;
      groups.set(key, (group = { key, path: location.path, rel, locations: [] }));
    }
    group.locations.push(location);
  }
  // Files under the root first (by relative path), then the others (by absolute path).
  return [...groups.values()].sort(
    (a, b) => Number(a.rel === null) - Number(b.rel === null) || (a.rel ?? a.path).localeCompare(b.rel ?? b.path),
  );
}

/** Results of the session's last navigation request, below the editor. */
export function ReferencesPanel({ sessionKey, editorName }: { sessionKey: string; editorName: string }) {
  const panel = useNav((s) => s.panels[sessionKey]);
  const activity = useNav((s) =>
    panel?.server && panel.projectRoot ? s.servers[serverKey(panel.server.id, panel.projectRoot)] : undefined,
  );
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const groups = useMemo(() => (panel ? groupByFile(panel.locations, panel.query.root) : []), [panel]);
  if (!panel) return null;
  const { query, status } = panel;
  const rerun = () => void runPanelQuery(sessionKey, query);

  const toggle = (key: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  return (
    <section className="rp-refs" aria-label={query.title}>
      <div className="rp-toolbar">
        <ListTree size={14} className="faint" />
        <span className="rp-toolbar-title" title={query.path}>{query.title}</span>
        {status === "ready" && panel.locations.length > 0 ? (
          <span className="faint rp-refs-count">
            {panel.locations.length} {panel.locations.length === 1 ? "result" : "results"} in {groups.length}{" "}
            {groups.length === 1 ? "file" : "files"}
          </span>
        ) : null}
        <button type="button" className="icon-btn" title="Search again" disabled={status === "loading"} onClick={rerun}>
          <RotateCw size={13} />
        </button>
        <button type="button" className="icon-btn" title="Close" onClick={() => closePanel(sessionKey)}>
          <X size={14} />
        </button>
      </div>
      <div className="rp-refs-body">
        {status === "loading" && (
          <div className="rp-refs-note faint">
            <LoaderCircle size={14} className="spin" />
            <span>
              {activity?.state === "starting"
                ? (activity.message ?? `Starting ${panel.server?.name ?? activity.serverId}…`)
                : "Searching…"}
            </span>
          </div>
        )}
        {status === "error" && (
          <div className="rp-refs-note">
            <span className="rp-error">{panel.error}</span>
            <button type="button" className="btn btn-ghost" onClick={rerun}>Retry</button>
          </div>
        )}
        {status === "missing" && panel.server && (
          <div className="rp-refs-note">
            <MissingText server={panel.server} />
            <InstallButton server={panel.server} onInstalled={rerun} />
          </div>
        )}
        {status === "ready" && panel.locations.length === 0 && <div className="rp-refs-note faint">No results.</div>}
        {status === "ready" &&
          groups.map((group) => {
            const open = !collapsed.has(group.key);
            const name = group.path.slice(group.path.lastIndexOf("\\") + 1);
            const where = group.rel === null ? group.path : group.rel;
            const dir = where.slice(0, Math.max(0, where.length - name.length - 1));
            return (
              <div key={group.key} className="rp-refs-group">
                <button
                  type="button"
                  className="rp-refs-file"
                  aria-expanded={open}
                  title={group.rel === null ? `${group.path}\nOutside the Files folder` : group.path}
                  onClick={() => toggle(group.key)}
                >
                  {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  <File size={14} />
                  <span className="rp-refs-name">{name}</span>
                  <span className="rp-refs-dir faint">{dir}</span>
                  {group.rel === null ? <span className="rp-refs-tag faint">outside folder</span> : null}
                  <span className="rp-refs-badge">{group.locations.length}</span>
                </button>
                {open &&
                  group.locations.map((l) => {
                    const label = (
                      <>
                        <span className="rp-refs-line faint">{l.line + 1}</span>
                        <span className="rp-refs-preview">{l.preview ?? `Line ${l.line + 1}, column ${l.character + 1}`}</span>
                      </>
                    );
                    const id = `${l.line}:${l.character}:${l.endLine}:${l.endCharacter}`;
                    if (group.rel === null) {
                      const cut = l.path.lastIndexOf("\\");
                      return (
                        <div key={id} className="rp-refs-row" aria-disabled="true" title={`${l.path}:${l.line + 1}:${l.character + 1}`}>
                          {label}
                          <button
                            type="button"
                            className="icon-btn"
                            title={`Open in ${editorName}`}
                            onClick={() =>
                              openInVsCode(l.path.slice(0, cut), l.path.slice(cut + 1), l.line + 1, l.character + 1).catch((err) =>
                                notify("error", `Could not open ${editorName}`, errorMessage(err)),
                              )
                            }
                          >
                            <Code2 size={12} />
                          </button>
                        </div>
                      );
                    }
                    return (
                      <button
                        key={id}
                        type="button"
                        className="rp-refs-row"
                        title={`${group.rel}:${l.line + 1}:${l.character + 1}`}
                        onClick={() =>
                          openNavTarget(sessionKey, query.root, l.path, {
                            line: l.line,
                            character: l.character,
                            endLine: l.endLine,
                            endCharacter: l.endCharacter,
                          })
                        }
                      >
                        {label}
                      </button>
                    );
                  })}
              </div>
            );
          })}
      </div>
    </section>
  );
}
