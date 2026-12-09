/**
 * PR status tab: the session's open pull request in its own embedded pane. PR panes share one
 * persistent profile (sign in to GitHub / Azure DevOps once) and are never driven by OMP.
 */
import { useCallback, useEffect } from "react";
import { ArrowLeft, ArrowRight, Copy, ExternalLink, GitPullRequest, RefreshCw, X } from "lucide-react";
import type { LiveSession } from "../../host";
import { notify } from "../../state";
import { openExternal } from "../../session/links";
import { browserApi, errorMessage } from "../api";
import type { PaneBounds, PullRequest } from "../api";
import { ensurePrPane, followPr, prPaneIdFor, showPr, useBrowserPanes } from "./manager";
import { PaneSlot } from "./PaneSlot";

type Props = { session: LiveSession; pr: PullRequest; visible: boolean };

export function PrTab({ session, pr, visible }: Props) {
  const { panes, errors } = useBrowserPanes();
  const instanceId = session.instanceId;
  const paneId = prPaneIdFor(instanceId);
  const pane = panes[paneId] ?? null;
  const paneExists = pane !== null;
  const error = errors[paneId] ?? null;
  const open = useCallback((bounds: PaneBounds) => void ensurePrPane(instanceId, bounds, pr.url), [instanceId, pr.url]);

  // A different PR (branch switched, PR replaced) moves the pane; the same one keeps its page.
  useEffect(() => {
    if (paneExists) void followPr(instanceId, pr.url);
  }, [paneExists, instanceId, pr.url]);

  const go = (action: "back" | "forward" | "reload" | "stop") => {
    if (pane) browserApi.go(pane.paneId, action).catch((err) => notify("error", "PR status", errorMessage(err)));
  };

  // The page the pane shows (a PR file, a sign-in page…), else the PR itself.
  const external = pane && /^https?:/i.test(pane.url) ? pane.url : pr.url;

  return (
    <div className="rp-browser">
      <div className="rp-toolbar">
        <button type="button" className="icon-btn" title="Back" disabled={!pane} onClick={() => go("back")}>
          <ArrowLeft size={14} />
        </button>
        <button type="button" className="icon-btn" title="Forward" disabled={!pane} onClick={() => go("forward")}>
          <ArrowRight size={14} />
        </button>
        <span className="rp-toolbar-title" title={`PR #${pr.number}: ${pr.title} (${pr.headBranch} → ${pr.baseBranch})`}>
          PR #{pr.number} <span className="rp-pr-title">{pr.title}</span>
        </span>
        <button
          type="button"
          className="icon-btn"
          title="Back to the pull request"
          disabled={!pane}
          onClick={() => void showPr(instanceId, pr.url)}
        >
          <GitPullRequest size={14} />
        </button>
        <button
          type="button"
          className="icon-btn"
          title={pane?.loading ? "Stop" : "Refresh"}
          disabled={!pane}
          onClick={() => go(pane?.loading ? "stop" : "reload")}
        >
          {pane?.loading ? <X size={14} /> : <RefreshCw size={14} />}
        </button>
        <button type="button" className="icon-btn" title="Open in your browser" onClick={() => openExternal(external)}>
          <ExternalLink size={14} />
        </button>
        <button
          type="button"
          className="icon-btn"
          title="Copy the pull request link"
          onClick={() =>
            navigator.clipboard.writeText(pr.url).then(
              () => notify("info", "PR link copied", pr.url),
              (err) => notify("error", "Could not copy the PR link", errorMessage(err)),
            )
          }
        >
          <Copy size={14} />
        </button>
      </div>
      {error ? <div className="rp-banner rp-banner-error">{error}</div> : null}
      <PaneSlot paneId={paneId} exists={paneExists} visible={visible} open={open} opening="Opening pull request…" />
    </div>
  );
}
