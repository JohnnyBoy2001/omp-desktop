/** App shell: resizable left/middle/right panes (right collapsible), GuiShell modals and notifications. */
import { PanelRightOpen } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Group, Panel, Separator, useDefaultLayout, usePanelRef } from "react-resizable-panels";
import type { PanelSize } from "react-resizable-panels";
import type { SessionRef } from "../host";
import { inTauri } from "../host/platform";
import { RightPanel, RightPanelEmpty } from "../panes";
import { SessionView } from "../session";
import {
  describeError,
  formatCombo,
  notify,
  resumePrevious,
  setRightCollapsed,
  toggleRightPanel,
  maybeAutoStartWalkthrough,
  useHostInfo,
  useKeybindings,
  useRightPanelCollapsed,
  useSelectedSession,
  useUi,
} from "../state";
import { CommandPalette } from "./CommandPalette";
import { EmptyState } from "./EmptyState";
import { EndSessionDialog } from "./EndSessionDialog";
import { FeedbackDialog } from "./FeedbackDialog";
import { LeftPane } from "./LeftPane";
import { LoginDialog } from "./LoginDialog";
import { LogoutDialog } from "./LogoutDialog";
import { McpDialog } from "./McpDialog";
import { NewSessionDialog } from "./NewSessionDialog";
import { NewWorktreeDialog } from "./NewWorktreeDialog";
import { Notices } from "./Notices";
import { OmpCliSetup } from "./OmpCliSetupDialog";
import { PhoneLinkDialog } from "./PhoneLinkDialog";
import { RemoveWorktreeDialog } from "./RemoveWorktreeDialog";
import { RenameFolderAbbrevDialog } from "./RenameFolderAbbrevDialog";
import { RenameSessionDialog } from "./RenameSessionDialog";
import { SessionInspectorDialog } from "./SessionInspectorDialog";
import { SettingsDialog } from "./SettingsDialog";
import { SpeechSetupDialog } from "./SpeechSetup";
import { SwapProfileDialog } from "./SwapProfileDialog";
import { useApplyTheme } from "./theme";
import { VisibilityReview } from "./VisibilityReviewDialog";
import { WalkthroughOverlay } from "./WalkthroughOverlay";

const onResume = (ref: { path: string; profile: string }) => {
  resumePrevious(ref).catch((err) => notify("error", "Could not resume session", describeError(err)));
};

export function Shell() {
  useApplyTheme();
  const selected = useSelectedSession();
  // The session slots stay mounted with the last selection (SessionView keeps its own LRU of joined sessions).
  const [shown, setShown] = useState<SessionRef | null>(selected);
  useEffect(() => {
    if (selected) setShown(selected);
  }, [selected]);

  const modal = useUi((s) => s.modal);
  const worktreeSource = useUi((s) => s.worktreeSource);
  const removeWorktreePath = useUi((s) => s.removeWorktreePath);
  const renameSource = useUi((s) => s.renameSource);
  const folderAbbrevSource = useUi((s) => s.folderAbbrevSource);
  const endSource = useUi((s) => s.endSource);
  const swapProfileSource = useUi((s) => s.swapProfileSource);
  const phoneSource = useUi((s) => s.phoneSource);
  const inspectorSource = useUi((s) => s.inspectorSource);
  const loginSource = useUi((s) => s.loginSource);
  const logoutSource = useUi((s) => s.logoutSource);
  const mcpSource = useUi((s) => s.mcpSource);
  const rightCollapsed = useRightPanelCollapsed();
  const { info: hostInfo } = useHostInfo();
  const cliSetupBlocking = inTauri && (hostInfo === null || hostInfo.ompPath === null);
  useEffect(() => {
    maybeAutoStartWalkthrough(cliSetupBlocking);
  }, [cliSetupBlocking]);
  const keys = useKeybindings();
  const rightRef = usePanelRef();
  const { defaultLayout, onLayoutChanged } = useDefaultLayout({ id: "omp-shell", storage: localStorage });

  useEffect(() => {
    const panel = rightRef.current;
    if (!panel) return;
    if (rightCollapsed && !panel.isCollapsed()) panel.collapse();
    else if (!rightCollapsed && panel.isCollapsed()) panel.expand();
  }, [rightCollapsed, rightRef]);

  // Dragging the right panel closed/open keeps the store in sync (ignores the initial mount size).
  const onRightResize = useCallback((size: PanelSize, _id: string | number | undefined, prev: PanelSize | undefined) => {
    if (!prev) return;
    const collapsed = size.inPixels < 1;
    if (collapsed !== (prev.inPixels < 1)) setRightCollapsed(collapsed);
  }, []);

  const toggleHint = keys["layout.toggleRight"] ? ` (${formatCombo(keys["layout.toggleRight"]!)})` : "";

  return (
    <div className="shell">
      <Group orientation="horizontal" className="shell-group" defaultLayout={defaultLayout} onLayoutChanged={onLayoutChanged}>
        <Panel id="left" defaultSize={332} minSize={260} maxSize={520} className="shell-left">
          <LeftPane />
        </Panel>
        <Separator className="shell-sep" />
        <Panel id="middle" minSize={340} className="shell-middle">
          {shown && (
            <div className="shell-slot" hidden={!selected}>
              <SessionView sessionRef={shown} onResume={onResume} />
            </div>
          )}
          {!selected && <EmptyState />}
        </Panel>
        <Separator className={`shell-sep${rightCollapsed ? " is-collapsed" : ""}`} disabled={rightCollapsed} />
        <Panel
          id="right"
          panelRef={rightRef}
          defaultSize="38%"
          minSize={300}
          collapsible
          collapsedSize={0}
          className="shell-right"
          onResize={onRightResize}
        >
          {shown && (
            <div className="shell-slot" hidden={!selected}>
              <RightPanel sessionRef={shown} />
            </div>
          )}
          {!selected && <RightPanelEmpty />}
        </Panel>
      </Group>
      {rightCollapsed && (
        <div className="shell-rail">
          <button type="button" className="icon-btn" title={`Show right panel${toggleHint}`} onClick={toggleRightPanel}>
            <PanelRightOpen size={16} />
          </button>
        </div>
      )}
      {modal === "palette" && <CommandPalette />}
      {modal === "newSession" && <NewSessionDialog />}
      {modal === "settings" && <SettingsDialog />}
      {modal === "feedback" && <FeedbackDialog />}
      {modal === "speechSetup" && <SpeechSetupDialog />}
      {modal === "newWorktree" && worktreeSource && <NewWorktreeDialog source={worktreeSource} />}
      {modal === "removeWorktree" && removeWorktreePath && <RemoveWorktreeDialog path={removeWorktreePath} />}
      {modal === "renameSession" && renameSource && (
        <RenameSessionDialog
          key={`${renameSource.instanceId}:${renameSource.bridge?.sessionId ?? renameSource.sessionId}`}
          source={renameSource}
        />
      )}
      {modal === "renameFolderAbbrev" && folderAbbrevSource && (
        <RenameFolderAbbrevDialog key={folderAbbrevSource.key} source={folderAbbrevSource} />
      )}
      {modal === "endSession" && endSource && <EndSessionDialog key={endSource.instanceId} source={endSource} />}
      {modal === "swapProfile" && swapProfileSource && (
        <SwapProfileDialog
          key={`${swapProfileSource.session.instanceId}:${swapProfileSource.targetProfile}`}
          source={swapProfileSource}
        />
      )}
      {modal === "phoneLink" && phoneSource && <PhoneLinkDialog key={phoneSource.instanceId} source={phoneSource} />}
      {modal === "sessionInspector" && inspectorSource && (
        <SessionInspectorDialog key={`${inspectorSource.session.instanceId}:${inspectorSource.tab}`} source={inspectorSource} />
      )}
      {modal === "login" && loginSource && (
        <LoginDialog
          key={`${loginSource.session.instanceId}:${loginSource.initialProvider ?? ""}`}
          source={loginSource}
        />
      )}
      {modal === "logout" && logoutSource && (
        <LogoutDialog
          key={`${logoutSource.session.instanceId}:${logoutSource.initialProvider ?? ""}`}
          source={logoutSource}
        />
      )}
      {modal === "mcp" && mcpSource && <McpDialog key={mcpSource.instanceId} session={mcpSource} />}
      {/* Above any open dialog: a model visibility proposal never replaces the dialog the user is in. */}
      <VisibilityReview />
      <OmpCliSetup />
      <WalkthroughOverlay />
      <Notices />
    </div>
  );
}
