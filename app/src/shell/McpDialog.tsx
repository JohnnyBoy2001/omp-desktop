/** Native `/mcp` modal — list, test, enable/disable, add, and remove MCP servers via the bridge. */
import {
  CheckCircle2,
  Globe,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  Server,
  Terminal,
  Trash2,
  Wrench,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { bridgeCall } from "../host";
import type { LiveSession } from "../host";
import { closeModal, describeError, notify } from "../state";
import { Modal } from "./Modal";

type McpServerRow = {
  name: string;
  scope: "project" | "user";
  enabled: boolean;
  transport: "stdio" | "http" | "sse";
  target: string;
  toolCount: number;
  activeToolCount: number;
};

type McpTestResult = {
  ok: true;
  name: string;
  tools: { name: string; description: string | null }[];
  resourceCount: number;
};

export function McpDialog({ session }: { session: LiveSession }) {
  const instanceId = session.instanceId;
  const [servers, setServers] = useState<McpServerRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [busyServer, setBusyServer] = useState<string | null>(null);
  const [testingServer, setTestingServer] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, McpTestResult | { error: string }>>({});
  const [showAdd, setShowAdd] = useState(false);

  // Add server form state
  const [newName, setNewName] = useState("");
  const [newScope, setNewScope] = useState<"project" | "user">("project");
  const [newTransport, setNewTransport] = useState<"http" | "sse" | "stdio">("http");
  const [newUrl, setNewUrl] = useState("");
  const [newToken, setNewToken] = useState("");
  const [newCommand, setNewCommand] = useState("");
  const [adding, setAdding] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await bridgeCall<{ servers: McpServerRow[] }>(instanceId, "mcp.list", {});
      setServers(res.servers ?? []);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setLoading(false);
    }
  }, [instanceId]);

  useEffect(() => {
    void load();
  }, [load]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return servers;
    return servers.filter((s) => `${s.name} ${s.transport} ${s.target} ${s.scope}`.toLowerCase().includes(q));
  }, [servers, query]);

  const toggleServer = async (server: McpServerRow) => {
    setBusyServer(server.name);
    try {
      await bridgeCall(instanceId, "mcp.toggle", { name: server.name, enabled: !server.enabled });
      notify(
        "info",
        `MCP server ${!server.enabled ? "enabled" : "disabled"}`,
        `${server.name} (${server.scope}) — restart or reconnect session to apply tool changes.`,
      );
      await load();
    } catch (err) {
      notify("error", "MCP toggle failed", describeError(err));
    } finally {
      setBusyServer(null);
    }
  };

  const testServer = async (server: McpServerRow) => {
    setTestingServer(server.name);
    try {
      const res = await bridgeCall<McpTestResult>(instanceId, "mcp.test", { name: server.name });
      setTestResults((prev) => ({ ...prev, [server.name]: res }));
    } catch (err) {
      setTestResults((prev) => ({ ...prev, [server.name]: { error: describeError(err) } }));
    } finally {
      setTestingServer(null);
    }
  };

  const restartServer = async (name?: string) => {
    const key = name ?? "__all__";
    setBusyServer(key);
    try {
      const res = await bridgeCall<{
        restarted: boolean;
        scope: "server" | "all";
        name: string | null;
        connectedServers?: string[];
        error?: string | null;
        errors?: Record<string, string>;
      }>(instanceId, "mcp.restart", name ? { name } : {});
      setTestResults((prev) => {
        const next = { ...prev };
        if (name && !res.error) delete next[name];
        for (const connected of res.connectedServers ?? []) {
          if (next[connected] && "error" in next[connected]) delete next[connected];
        }
        if (res.error && name) next[name] = { error: res.error };
        for (const [srv, msg] of Object.entries(res.errors ?? {})) {
          next[srv] = { error: msg };
        }
        return next;
      });
      if (res.error && name) {
        notify("error", `MCP restart failed (${name})`, res.error);
      } else {
        const errCount = res.errors ? Object.keys(res.errors).length : 0;
        notify(
          errCount > 0 ? "error" : "info",
          name ? `Restarted ${name}` : "Reloaded MCP servers",
          errCount > 0
            ? `${errCount} server${errCount === 1 ? "" : "s"} reported connection errors.`
            : "MCP connections and live session tools refreshed.",
        );
      }
      await load();
    } catch (err) {
      if (name) setTestResults((prev) => ({ ...prev, [name]: { error: describeError(err) } }));
      notify("error", name ? `Restart ${name} failed` : "Reload MCP failed", describeError(err));
    } finally {
      setBusyServer(null);
    }
  };

  const removeServer = async (server: McpServerRow) => {
    setBusyServer(server.name);
    try {
      await bridgeCall(instanceId, "mcp.remove", { name: server.name, scope: server.scope });
      notify("info", "MCP server removed", `Removed ${server.name} from ${server.scope} config.`);
      await load();
    } catch (err) {
      notify("error", "MCP remove failed", describeError(err));
    } finally {
      setBusyServer(null);
    }
  };

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newName.trim();
    if (!name) return;
    setAdding(true);
    try {
      if (newTransport === "stdio") {
        const parts = newCommand.trim().split(/\s+/).filter(Boolean);
        const [command, ...args] = parts;
        if (!command) {
          notify("error", "Missing command", "Enter a command for stdio transport.");
          setAdding(false);
          return;
        }
        await bridgeCall(instanceId, "mcp.add", { name, scope: newScope, transport: "stdio", command, args });
      } else {
        const url = newUrl.trim();
        if (!url) {
          notify("error", "Missing URL", "Enter a server URL for HTTP/SSE transport.");
          setAdding(false);
          return;
        }
        await bridgeCall(instanceId, "mcp.add", {
          name,
          scope: newScope,
          transport: newTransport,
          url,
          ...(newToken.trim() ? { token: newToken.trim() } : {}),
        });
      }
      notify("info", "MCP server added", `Added ${name} (${newScope}).`);
      setNewName("");
      setNewUrl("");
      setNewToken("");
      setNewCommand("");
      setShowAdd(false);
      await load();
    } catch (err) {
      notify("error", "Failed to add MCP server", describeError(err));
    } finally {
      setAdding(false);
    }
  };

  const footer = (
    <div className="login-foot">
      <button type="button" className="btn" onClick={() => setShowAdd((v) => !v)}>
        <Plus size={13} /> {showAdd ? "Cancel add" : "Add server"}
      </button>
      <button type="button" className="btn" disabled={loading} onClick={() => void load()}>
        <RefreshCw size={13} className={loading ? "login-spin" : undefined} /> Refresh
      </button>
      <button
        type="button"
        className="btn"
        disabled={busyServer !== null}
        title="Reconnect all configured MCP servers in this session"
        onClick={() => void restartServer()}
      >
        <RotateCw size={13} className={busyServer === "__all__" ? "login-spin" : undefined} /> Reload all
      </button>
      <span className="login-foot-spacer" />
      <button type="button" className="btn btn-primary" onClick={closeModal}>
        Done
      </button>
    </div>
  );

  return (
    <Modal title="MCP Servers" onClose={closeModal} width={680} footer={footer} className="login-modal">
      <div className="mcp-body">
        {showAdd && (
          <form className="mcp-add-form" onSubmit={(e) => void handleAdd(e)}>
            <div className="mcp-add-row">
              <input
                type="text"
                className="login-prompt-input"
                placeholder="Server name (e.g. github)"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                required
                autoFocus
              />
              <select
                className="mcp-select"
                value={newScope}
                onChange={(e) => setNewScope(e.target.value as "project" | "user")}
              >
                <option value="project">Project scope</option>
                <option value="user">User scope</option>
              </select>
              <select
                className="mcp-select"
                value={newTransport}
                onChange={(e) => setNewTransport(e.target.value as "http" | "sse" | "stdio")}
              >
                <option value="http">HTTP</option>
                <option value="sse">SSE</option>
                <option value="stdio">stdio</option>
              </select>
            </div>
            {newTransport === "stdio" ? (
              <input
                type="text"
                className="login-prompt-input"
                placeholder="Command & args (e.g. npx -y @modelcontextprotocol/server-filesystem .)"
                value={newCommand}
                onChange={(e) => setNewCommand(e.target.value)}
                required
              />
            ) : (
              <div className="mcp-add-row">
                <input
                  type="text"
                  className="login-prompt-input"
                  placeholder="https://example.com/mcp"
                  value={newUrl}
                  onChange={(e) => setNewUrl(e.target.value)}
                  required
                />
                <input
                  type="password"
                  className="login-prompt-input"
                  placeholder="Bearer token (optional)"
                  value={newToken}
                  onChange={(e) => setNewToken(e.target.value)}
                />
              </div>
            )}
            <div className="mcp-add-actions">
              <button type="submit" className="btn btn-sm btn-primary" disabled={adding}>
                {adding ? <Loader2 size={12} className="login-spin" /> : <Plus size={12} />} Save server
              </button>
            </div>
          </form>
        )}

        <div className="login-search-wrap">
          <Search size={14} className="login-search-icon" />
          <input
            type="text"
            className="login-search"
            placeholder="Filter MCP servers…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        {loading && (
          <div className="login-loading">
            <Loader2 size={15} className="login-spin" />
            <span>Loading MCP servers…</span>
          </div>
        )}

        {error && <p className="login-error-text">{error}</p>}

        {!loading && !error && visible.length === 0 && (
          <p className="login-empty">
            {servers.length === 0
              ? "No MCP servers configured yet. Click Add server to connect one."
              : "No matching MCP servers."}
          </p>
        )}

        {!loading && !error && visible.length > 0 && (
          <div className="mcp-list">
            {visible.map((server) => {
              const reconnecting = server.enabled && (busyServer === server.name || busyServer === "__all__");
              const busy = busyServer === server.name || (busyServer === "__all__" && server.enabled);
              const testing = testingServer === server.name;
              const test = testResults[server.name];
              const hasError = Boolean(test && "error" in test);
              const dotClass =
                reconnecting || testing
                  ? " is-pending"
                  : hasError
                    ? " is-error"
                    : server.enabled
                      ? " is-auth"
                      : "";
              return (
                <div key={`${server.scope}:${server.name}`} className={`mcp-card${!server.enabled ? " is-disabled" : ""}`}>
                  <div className="mcp-card-top">
                    <span className="login-glyph" aria-hidden="true">
                      {server.transport === "stdio" ? <Terminal size={15} /> : server.transport === "http" ? <Globe size={15} /> : <Server size={15} />}
                    </span>
                    <div className="mcp-card-info">
                      <div className="mcp-card-title">
                        <span className={`login-dot${dotClass}`} />
                        <span className="mcp-card-name">{server.name}</span>
                        <span className="ins-pill">{server.scope}</span>
                        <span className="ins-pill">{server.transport}</span>
                        {reconnecting ? (
                          <span className="ins-pill is-pending">Reconnecting…</span>
                        ) : testing ? (
                          <span className="ins-pill is-pending">Testing…</span>
                        ) : server.toolCount > 0 ? (
                          <span className="ins-pill is-active">
                            <Wrench size={10} /> {server.activeToolCount}/{server.toolCount} tools
                          </span>
                        ) : null}
                      </div>
                      {server.target && <div className="mcp-card-target" title={server.target}>{server.target}</div>}
                    </div>
                    <div className="mcp-card-actions">
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={testing || busy}
                        title="Connect live and list tools"
                        onClick={() => void testServer(server)}
                      >
                        {testing ? <Loader2 size={12} className="login-spin" /> : <Play size={12} />}
                        Test
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busy || testing || !server.enabled}
                        title={`Restart ${server.name} in this session`}
                        onClick={() => void restartServer(server.name)}
                      >
                        <RotateCw size={12} className={busy ? "login-spin" : undefined} />
                        Restart
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busy}
                        onClick={() => void toggleServer(server)}
                      >
                        {server.enabled ? "Disable" : "Enable"}
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        disabled={busy}
                        title={`Remove ${server.name}`}
                        aria-label={`Remove ${server.name}`}
                        onClick={() => void removeServer(server)}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>

                  {test && (
                    <div className={`mcp-test-result${"error" in test ? " is-error" : " is-ok"}`}>
                      {"error" in test ? (
                        <>
                          <XCircle size={13} />
                          <span>{test.error}</span>
                        </>
                      ) : (
                        <div className="mcp-test-ok">
                          <div className="mcp-test-summary">
                            <CheckCircle2 size={13} />
                            <span>
                              Connected — {test.tools.length} {test.tools.length === 1 ? "tool" : "tools"}
                              {test.resourceCount > 0 ? `, ${test.resourceCount} resources` : ""}
                            </span>
                          </div>
                          {test.tools.length > 0 && (
                            <div className="mcp-tool-chips">
                              {test.tools.slice(0, 12).map((t) => (
                                <span key={t.name} className="ins-pill" title={t.description ?? t.name}>
                                  {t.name}
                                </span>
                              ))}
                              {test.tools.length > 12 && (
                                <span className="ins-pill">+{test.tools.length - 12} more</span>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </Modal>
  );
}
