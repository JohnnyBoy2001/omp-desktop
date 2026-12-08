/** Session inspector modal for `/context`, `/tools`, and `/jobs` (live bridge queries). */
import { RefreshCw, Square, Wrench, Cpu, Layers } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { bridgeCall } from "../host";
import type { InspectorSource, InspectorTab } from "../state";
import { closeModal, describeError, notify } from "../state";
import { Modal } from "./Modal";

type ContextInspect = {
  tokens: number | null;
  contextWindow: number | null;
  percent: number | null;
  messages: { total: number; user: number; assistant: number; toolResult: number };
  activeToolsCount: number;
  totalToolsCount: number;
};

type ToolsInspect = { active: string[]; all: string[] };

type JobRow = {
  id: string;
  label: string;
  status: string;
  startedAt: number | null;
  finishedAt: number | null;
};

type JobsInspect = { running: JobRow[]; recent: JobRow[] };

export function SessionInspectorDialog({ source }: { source: InspectorSource }) {
  const [tab, setTab] = useState<InspectorTab>(source.tab);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [contextData, setContextData] = useState<ContextInspect | null>(null);
  const [toolsData, setToolsData] = useState<ToolsInspect | null>(null);
  const [jobsData, setJobsData] = useState<JobsInspect | null>(null);
  const [toolFilter, setToolFilter] = useState("");
  const [busyAction, setBusyAction] = useState(false);

  const instanceId = source.session.instanceId;

  const load = useCallback(
    async (kind: InspectorTab) => {
      setLoading(true);
      setError(null);
      try {
        if (kind === "context") {
          setContextData(await bridgeCall<ContextInspect>(instanceId, "session.inspect", { kind: "context" }));
        } else if (kind === "tools") {
          setToolsData(await bridgeCall<ToolsInspect>(instanceId, "session.inspect", { kind: "tools" }));
        } else {
          setJobsData(await bridgeCall<JobsInspect>(instanceId, "session.inspect", { kind: "jobs" }));
        }
      } catch (err) {
        setError(describeError(err));
      } finally {
        setLoading(false);
      }
    },
    [instanceId],
  );

  useEffect(() => {
    void load(tab);
  }, [tab, load]);

  const filteredTools = useMemo(() => {
    if (!toolsData) return { active: [] as string[], inactive: [] as string[] };
    const needle = toolFilter.trim().toLowerCase();
    const activeSet = new Set(toolsData.active);
    const matches = (name: string) => !needle || name.toLowerCase().includes(needle);
    return {
      active: toolsData.active.filter(matches),
      inactive: toolsData.all.filter((name) => !activeSet.has(name) && matches(name)),
    };
  }, [toolsData, toolFilter]);

  const cancelJob = async (id: string) => {
    setBusyAction(true);
    try {
      const res = await bridgeCall<{ cancelled: number }>(instanceId, "session.cancelJob", { id });
      notify("info", "Background jobs", res.cancelled > 0 ? `Cancelled ${res.cancelled} job(s).` : "No running job matched.");
      await load("jobs");
    } catch (err) {
      notify("error", "Cancel job failed", describeError(err));
    } finally {
      setBusyAction(false);
    }
  };

  const runContextAction = async (method: "compact" | "session.shake") => {
    setBusyAction(true);
    try {
      await bridgeCall(instanceId, method, method === "session.shake" ? { mode: "elide" } : {});
      notify("info", method === "compact" ? "Context compacted" : "Context shaken", "Updated context usage.");
      await load("context");
    } catch (err) {
      notify("error", method === "compact" ? "Compact failed" : "Shake failed", describeError(err));
    } finally {
      setBusyAction(false);
    }
  };

  const title = tab === "context" ? "Context inspector" : tab === "tools" ? "Agent tools" : "Background jobs";

  return (
    <Modal
      title={title}
      onClose={closeModal}
      width={600}
      footer={
        <>
          <button type="button" className="btn" onClick={() => void load(tab)} disabled={loading || busyAction}>
            <RefreshCw size={13} /> Refresh
          </button>
          <button type="button" className="btn btn-primary" onClick={closeModal}>
            Close
          </button>
        </>
      }
    >
      <div className="ins-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === "context"} className={`ins-tab${tab === "context" ? " is-active" : ""}`} onClick={() => setTab("context")}>
          <Layers size={13} /> Context
        </button>
        <button type="button" role="tab" aria-selected={tab === "tools"} className={`ins-tab${tab === "tools" ? " is-active" : ""}`} onClick={() => setTab("tools")}>
          <Wrench size={13} /> Tools
        </button>
        <button type="button" role="tab" aria-selected={tab === "jobs"} className={`ins-tab${tab === "jobs" ? " is-active" : ""}`} onClick={() => setTab("jobs")}>
          <Cpu size={13} /> Jobs
        </button>
      </div>

      {error && <div className="ins-error">{error}</div>}
      {loading && !error && <div className="ins-empty">Loading…</div>}

      {!loading && !error && tab === "context" && contextData && (
        <div className="ins-body">
          <div className="ins-meter-head">
            <span>
              {contextData.tokens != null ? contextData.tokens.toLocaleString() : "—"} /{" "}
              {contextData.contextWindow != null ? contextData.contextWindow.toLocaleString() : "—"} tokens
            </span>
            <strong>{contextData.percent != null ? `${Math.round(contextData.percent)}%` : "—"}</strong>
          </div>
          <div className="ins-meter">
            <div className="ins-meter-fill" style={{ width: `${Math.min(100, Math.max(0, contextData.percent ?? 0))}%` }} />
          </div>
          <div className="ins-grid">
            <div className="ins-stat">
              <span className="ins-stat-label">Messages</span>
              <strong>{contextData.messages.total}</strong>
            </div>
            <div className="ins-stat">
              <span className="ins-stat-label">User</span>
              <strong>{contextData.messages.user}</strong>
            </div>
            <div className="ins-stat">
              <span className="ins-stat-label">Assistant</span>
              <strong>{contextData.messages.assistant}</strong>
            </div>
            <div className="ins-stat">
              <span className="ins-stat-label">Tool results</span>
              <strong>{contextData.messages.toolResult}</strong>
            </div>
            <div className="ins-stat">
              <span className="ins-stat-label">Active tools</span>
              <strong>
                {contextData.activeToolsCount} / {contextData.totalToolsCount}
              </strong>
            </div>
          </div>
          <div className="ins-actions">
            <button type="button" className="btn" disabled={busyAction} onClick={() => void runContextAction("session.shake")}>
              Shake heavy blocks
            </button>
            <button type="button" className="btn" disabled={busyAction} onClick={() => void runContextAction("compact")}>
              Compact context
            </button>
          </div>
        </div>
      )}

      {!loading && !error && tab === "tools" && toolsData && (
        <div className="ins-body">
          <div className="ins-toolbar">
            <input
              type="text"
              className="input ins-search"
              placeholder="Filter tools…"
              value={toolFilter}
              onChange={(e) => setToolFilter(e.target.value)}
            />
            <span className="faint">
              {toolsData.active.length} active / {toolsData.all.length} total
            </span>
          </div>
          <div className="ins-list">
            {filteredTools.active.map((name) => (
              <div key={`a:${name}`} className="ins-row">
                <code>{name}</code>
                <span className="ins-pill is-active">active</span>
              </div>
            ))}
            {filteredTools.inactive.map((name) => (
              <div key={`i:${name}`} className="ins-row is-muted">
                <code>{name}</code>
                <span className="ins-pill">available</span>
              </div>
            ))}
            {filteredTools.active.length === 0 && filteredTools.inactive.length === 0 && (
              <div className="ins-empty">No matching tools.</div>
            )}
          </div>
        </div>
      )}

      {!loading && !error && tab === "jobs" && jobsData && (
        <div className="ins-body">
          <div className="ins-toolbar">
            <span className="faint">
              {jobsData.running.length} running · {jobsData.recent.length} recent
            </span>
            {jobsData.running.length > 0 && (
              <button type="button" className="btn" disabled={busyAction} onClick={() => void cancelJob("all")}>
                <Square size={12} /> Cancel all
              </button>
            )}
          </div>
          <div className="ins-list">
            {jobsData.running.map((job) => (
              <div key={`r:${job.id}`} className="ins-row">
                <div className="ins-job-info">
                  <code>{job.id}</code>
                  <span className="ins-job-label" title={job.label}>
                    {job.label}
                  </span>
                </div>
                <button type="button" className="btn" disabled={busyAction} onClick={() => void cancelJob(job.id)}>
                  Cancel
                </button>
              </div>
            ))}
            {jobsData.recent.map((job) => (
              <div key={`d:${job.id}`} className="ins-row is-muted">
                <div className="ins-job-info">
                  <code>{job.id}</code>
                  <span className="ins-job-label" title={job.label}>
                    {job.label}
                  </span>
                </div>
                <span className="ins-pill">{job.status}</span>
              </div>
            ))}
            {jobsData.running.length === 0 && jobsData.recent.length === 0 && (
              <div className="ins-empty">No background jobs in this session.</div>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}
