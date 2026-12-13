/** Wire types shared by every frontend slice (see docs/protocol.md). */

/** `session.imageBlob`: read-only lookup in a live session's host-authorized image store. */
export type ImageBlobResult =
  | { status: "resolved"; data: string }
  | { status: "missing" }
  | { status: "too_large"; size: number };

/** Without a live session `configured`/`autoResolved` are null and `available` is empty. */
export type ThinkingState = {
  effective: string | null;
  configured: string | null;
  autoResolved: string | null;
  available: string[];
};

export type BridgeModes = {
  /** Active non-default service tier ("priority", "ultrafast", "flex", etc.), or null when default. */
  serviceTier: string | null;
  /** Session-level skill listing in system prompt (`skillful` setting), or null when unavailable. */
  skillful: boolean | null;
  /** Extended context windows enabled (`extendedContext` setting), or null when unavailable. */
  extendedContext: boolean | null;
  /** Computer use enabled (`computer.enabled` setting), or null when unavailable. */
  computer: boolean | null;
};

/** Exactly what the bridge pushes (hello/state). */
export type BridgeState = {
  pid: number;
  agentId: string;
  mode: string;
  profile: string | null;
  agentDir: string | null;
  sessionId: string;
  sessionFile: string | null;
  cwd: string;
  title: string | null;
  /** `vendor`: omp `model.identity.class` (see `BridgeModel.vendor`); older bridges omit it. */
  model: { provider: string; id: string; name: string | null; vendor: string | null } | null;
  role: string | null;
  thinking: ThinkingState;
  busy: boolean;
  queue: { steering: string[]; followUp: string[] };
  live: boolean;
  /** `editor`: the native composer is captured; `pipe`: the host pipe name in use. */
  bridge: { editor: boolean; pipe: string | null };
  /** Browser target override (newer bridges only). */
  browser?: { mode: "default" | "embedded" | "relay"; cdpUrl: string | null; relay: boolean };
  /** Dialogs open in the omp terminal, oldest first (newer bridges only). */
  input?: TerminalInput[];
  /**
   * Latest `/clear` on the active branch: `id` of its `reset_boundary` entry and `lastHiddenId`, the last
   * Collab-replicated entry before it (null when none). null when the session was never cleared; older bridges omit it.
   */
  resetBoundary?: { id: string; lastHiddenId: string | null } | null;
  /** Active session-level mode flags (newer bridges only). */
  modes?: BridgeModes;
};

/** A dialog the omp terminal shows: an `ask` call, a tool approval (`title` = tool name), or the plan review. */
export type TerminalInput =
  | { kind: "ask" | "approval"; id: string; title: string }
  | {
      kind: "planReview";
      id: string;
      title: string;
      planFilePath: string;
      planContent: string;
      options: PlanReviewOption[];
      /** Execution tiers in slider order; empty when the review offers no choice. */
      tiers: { role: string; provider: string; model: string }[];
    };

export type PlanReviewChoice = "execute" | "compact" | "keep" | "refine" | "save";
export type PlanReviewOption = { id: PlanReviewChoice; label: string; disabled: boolean };

/** Bridge `cost.get` result and `cost` event fields. Amounts are recorded-dollar estimates (USD). */
export type CostInfo = {
  main: number;
  agents: number;
  total: number;
  premiumRequests: number;
  incomplete: boolean;
  unknownCount: number;
  sinceClear: boolean;
  source: "session-cost-report" | "native";
};

/** One subscription quota window: used percent (0–100, unrounded) and reset time (epoch ms) if known. */
export type UsageWindow = { percent: number; resetsAt: number | null };

/** Bridge `usage.get` result and `usage` event fields: the active model's account quota (omp status-line usage). */
export type UsageInfo = {
  provider: string | null;
  tier: string | null;
  fiveHour: UsageWindow | null;
  daily: UsageWindow | null;
  sevenDay: UsageWindow | null;
  monthly: UsageWindow | null;
  fetchedAt: number | null;
};

export type AuthLoginEvent =
  | {
      name: "auth_login";
      flowId: string;
      kind: "auth";
      url: string;
      launchUrl: string | null;
      instructions: string | null;
      deviceCode: string | null;
    }
  | { name: "auth_login"; flowId: string; kind: "progress"; message: string }
  | {
      name: "auth_login";
      flowId: string;
      kind: "prompt";
      promptId: string;
      message: string;
      placeholder: string | null;
      secret: boolean;
      manualInput: boolean;
      riskAcknowledgement?: boolean;
      retry?: boolean;
    }
  | { name: "auth_login"; flowId: string; kind: "prompt_closed"; promptId: string }
  | {
      name: "auth_login";
      flowId: string;
      kind: "complete";
      providerId: string;
      providerName: string;
      identity: string | null;
      accessOff: boolean;
    }
  | { name: "auth_login"; flowId: string; kind: "error"; cancelled: boolean; message: string };

/** A bridge `event` line without its `type` field (docs/protocol.md "Bridge events"). */
export type BridgeEvent =
  | { name: "agent_start" }
  | { name: "agent_end"; willContinue: boolean; stopReason?: string; error?: string }
  | { name: "user_message"; text: string }
  | { name: "command"; command: string; args: string }
  | { name: "prompt_error"; message: string; agentId?: string }
  | { name: "ask"; title: string; toolCallId: string; agentId: string }
  | { name: "approval"; tool: string; toolCallId: string; agentId: string; reason?: string }
  | ({ name: "cost" } & CostInfo)
  | ({ name: "usage" } & UsageInfo)
  | AuthLoginEvent;

export type LiveSession = {
  instanceId: string;
  generation: number;
  pid: number;
  /** null while `status === "starting"` (GUI-launched session not yet registered). */
  sessionId: string | null;
  name: string | null;
  cwd: string;
  model: { provider: string; id: string } | null;
  startedAt: number;
  participants: number;
  relayConnected: boolean;
  busy: boolean | null;
  inputRequired: boolean;
  access: "view" | "control";
  /** "default" when the bridge reports null or unknown. */
  profile: string;
  /** null when no bridge is connected. */
  bridge: BridgeState | null;
  /** Host-owned (GUI-started) session. */
  ptyId: number | null;
  status: "starting" | "live";
  /** The agent finished a response no window has shown yet (host-tracked; cleared once viewed). */
  unread: boolean;
  /** Latest usage-limit handoff status of this omp process, null when none (docs/protocol.md#handoffstatus). */
  handoff: HandoffStatus | null;
};

export type HandoffPhase =
  | "armed"
  | "reserve"
  | "triggered"
  | "freezing"
  | "writing"
  | "killing"
  | "switching"
  | "waiting"
  | "switched"
  | "cancelled"
  | "exhausted"
  | "failed";

/** Usage-limit handoff status (usage-handoff extension, contract v1), relayed by the bridge and host. */
export type HandoffStatus = {
  v: 1;
  phase: HandoffPhase;
  rootAgentId?: string;
  sessionId?: string;
  provider?: string;
  /** Window that triggered, e.g. `anthropic:5h`. */
  window?: string;
  /** Used fraction (0–1) of `window`. */
  usedFraction?: number;
  /** Current account's 5-hour used fraction (0–1) at emission. */
  shortUsed?: number;
  /** Current account's worst applicable 7-day used fraction (0–1). */
  longUsed?: number;
  /** Soft / hard limits as used fractions (0–1). */
  soft?: number;
  hard?: number;
  /** `reserve`: the account kept in use. */
  fromAccount?: string;
  /** `waiting`: the account whose reset is awaited. */
  toAccount?: string;
  /** `waiting` only: epoch ms of the scheduled resume. */
  resumeAt?: number;
  worktrees?: { root: string; doc: string }[];
  indexPath?: string;
  error?: string;
  ts: number;
};

/** `ui.viewing` params: the selected live session and whether this window is focused and visible. */
export type UiViewing = { instanceId: string | null; focused: boolean };

export type PreviousSession = {
  profile: string;
  path: string;
  sessionId: string;
  title: string | null;
  cwd: string;
  mtime: number;
  size: number;
};

export type PtyInfo = {
  ptyId: number;
  pid: number;
  kind: "omp" | "shell";
  /** Absolute path of the exe the PTY runs. Absent from hosts that predate it. */
  program?: string;
  cwd: string;
  profile: string | null;
  startedAt: number;
  exited: boolean;
  exitCode: number | null;
  instanceId: string | null;
};

export type HostInfo = {
  version: string;
  pid: number;
  /** null when not found. */
  ompPath: string | null;
  /** null when not found. */
  bridgePath: string | null;
  dataDir: string;
  /** Build stamp: 40-hex commit, null when unknown. Absent from hosts that predate it. */
  commit?: string | null;
  /** Build stamp: uncommitted changes at build time, null when unknown. Absent from hosts that predate it. */
  dirty?: boolean | null;
  /** Absolute path of the shell the next terminal starts (`terminalShell` setting or automatic PowerShell); null when
   * none resolves. Absent from hosts that predate it. */
  shellPath?: string | null;
  /** GUI WebSocket connections accepted since the host started (monotonic). Absent from hosts that predate it. */
  guiConnects?: number;
  /** The host's local Collab relay (docs/protocol.md host.info); null when it is not running (`localRelay.enabled`
   * false, or its port could not be bound). Absent from hosts that predate it. */
  localRelay?: LocalRelayStatus | null;
};

/** `host.info` `localRelay`: the loopback Collab relay and its upstream bridge to the public relay. */
export type LocalRelayStatus = {
  port: number;
  /** `localRelay.upstream` setting: rooms are bridged to `upstreamOrigin` so phones can join. */
  upstreamEnabled: boolean;
  /** Public relay the bridge connects to, e.g. `wss://my.omp.sh`. */
  upstreamOrigin: string;
  /** Local rooms (sessions hosted on the relay). */
  rooms: number;
  /** Rooms whose upstream connection is open and accepted: past the 1 s confirmation window without a close (a
   * connection the public relay refuses, e.g. 4009, never counts). */
  upstreamConnected: number;
};

/** A profile whose omp launches use an auth broker, and the URL it resolves to. */
export type ProfileBroker = { profile: string; url: string };

/** `broker.status` result and event: the watched auth broker (`authBrokerUrl` setting, default local broker). */
export type BrokerStatus = {
  /** `authBrokerMonitor` setting; false = not probed (indicator hidden). */
  enabled: boolean;
  url: string;
  /** null until the first probe and while disabled. */
  reachable: boolean | null;
  version: string | null;
  /** Epoch ms of the last probe. */
  checkedAt: number | null;
  error: string | null;
  profiles: ProfileBroker[];
};

/** `broker.warning` event: a launch's auth broker stayed down after the host tried to start it. */
export type BrokerWarning = { profile: string; url: string; message: string };

/** One `usage.accounts` quota window: used percent (unrounded; may exceed 100) and reset time (epoch ms) if known. */
export type UsageWindowValue = { usedPercent: number; resetsAt: number | null };

/** One account of a profile in `usage.accounts` (docs/protocol.md#usage-accounts). */
export type AccountUsage = {
  /** omp provider id (`anthropic`, `openai-codex`, `github-copilot`, …). */
  provider: string;
  /** Email, account id, org name or org id, whichever omp reports first; null when none. */
  label: string | null;
  /** The account's email as omp reports it; null when none. */
  email: string | null;
  /** The account's provider account id (for ChatGPT/Codex possibly a shared workspace id); null when none. */
  accountId: string | null;
  /** `<store>#<omp credential id>`, equal in every profile reading the same credential store (one auth broker); null when omp reports no id. */
  credential: string | null;
  /** When omp fetched the report (epoch ms; may be a stale last-good); null for accounts without a report. */
  fetchedAt: number | null;
  /** Disabled credential cause; null while active. */
  disabled: string | null;
  fiveHour: UsageWindowValue | null;
  sevenDay: UsageWindowValue | null;
  /** Account-wide prepaid balances (amount left without a limit, e.g. Venice USD / DIEM); [] when none. */
  balances: UsageBalance[];
};

/** One `usage.accounts` balance: what is left (`unit` as omp reports it, e.g. `usd`, `credits`). */
export type UsageBalance = { label: string; remaining: number; unit: string | null };

/** One profile's accounts in `usage.accounts`; `error` set (and `accounts` empty) when `omp usage` failed. */
export type ProfileUsage = { profile: string; error: string | null; accounts: AccountUsage[] };

/** `usage.accounts` result: every profile's accounts (`default` first), finished at `generatedAt` (epoch ms). */
export type UsageAccountsResult = { generatedAt: number; profiles: ProfileUsage[] };

/** One commit of `UpdateStatus.commits` (`installedCommit..origin/main`). */
export type UpdateCommit = { sha: string; subject: string };

/** One bullet inside a versioned release note section (`release-notes.json`). */
export type ReleaseNoteItem = { title: string; detail?: string | null };

/** One versioned release entry from `release-notes.json` (newest first). */
export type ReleaseNote = {
  version: string;
  date?: string | null;
  commit?: string | null;
  summary?: string | null;
  features: ReleaseNoteItem[];
  changes: ReleaseNoteItem[];
  fixes: ReleaseNoteItem[];
};

/** Tauri `update_check` result: the installed GUI build vs the source checkout's `origin/main` (after a fetch). */
export type UpdateStatus = {
  state: "unavailable" | "current" | "available" | "error";
  /** Human text for `unavailable`/`error`. */
  reason: string | null;
  /** Resolved main working tree of the source checkout. */
  checkout: string | null;
  /** GUI build stamp commit and dirty flag. */
  installedCommit: string | null;
  installedDirty: boolean | null;
  /** Consumer release version compiled into this GUI (from `release-notes.json`). */
  installedVersion: string | null;
  /** `origin/main` after the fetch. */
  latestCommit: string | null;
  /** Latest consumer release version from `release-notes.json` or `release-manifest.json`. */
  latestVersion: string | null;
  /** Commits in `installed..origin/main`; null when the installed commit is not in the checkout's object db. */
  behind: number | null;
  /** `installed..origin/main`, newest first, at most 20. */
  commits: UpdateCommit[];
  /** Structured versioned release notes, newest first. */
  releases: ReleaseNote[];
  /** Host paths changed between the host's commit and `origin/main` (true → Full update); null when unknown. */
  hostChanged: boolean | null;
  /** Epoch ms. */
  checkedAt: number;
};

/** What a staged update restarts: `WebOnly` reloads the UI in place; `GuiOnly` restarts only the GUI; `Full` restarts the host. */
export type UpdateMode = "WebOnly" | "GuiOnly" | "Full";

/**
 * Tauri `update_prepare_state`/`update_prepare` result: the background prepare (`<dataDir>\updates\prepare.json`) and
 * the staged update (`<dataDir>\updates\stage\manifest.json`).
 */
export type UpdatePrepareState = {
  /** `ready`: the stage holds `targetCommit` in `mode`; `failed` includes a prepare that died without reporting. */
  state: "none" | "preparing" | "ready" | "failed";
  targetCommit: string | null;
  /** Planned (`preparing`, may be null early on) or staged (`ready`) mode. */
  mode: UpdateMode | null;
  /** `ready`: `swap`, `installer`, or null (GUI-only). */
  via: "swap" | "installer" | null;
  /** ISO 8601. */
  startedAt: string | null;
  finishedAt: string | null;
  message: string | null;
  logFile: string | null;
  /** An applier holds `<dataDir>\updates\apply.lock`. */
  applying: boolean;
};

/** Tauri `update_apply` result; `logFile` is null when the applier had not reported yet. */
export type UpdateApplyResult = { statusFile: string; logFile: string | null };

/** `status.json` `timings` (ms): `readyMs`, `hostUpMs`, `guiConnectedMs`, `totalMs` from the applier's start. */
export type UpdateTimings = {
  readyMs: number | null;
  stopMs: number | null;
  swapMs: number | null;
  hostUpMs: number | null;
  guiConnectedMs: number | null;
  totalMs: number | null;
};

/** Tauri `update_status` result: `<dataDir>\updates\status.json`, written by the applier. */
export type UpdateRunStatus = {
  state: "running" | "succeeded" | "failed";
  mode: UpdateMode | null;
  fromCommit: string | null;
  toCommit: string | null;
  exitCode: number | null;
  message: string | null;
  logFile: string;
  /** ISO 8601. */
  startedAt: string;
  finishedAt: string | null;
  timings: UpdateTimings | null;
  /** A failed apply put the previous files back. */
  rolledBack: boolean;
};

/** One PTY of an upgrade restore (`host.restore`, docs/protocol.md#host-restore). */
export type RestoreEntry = {
  kind: "omp" | "shell";
  oldPtyId: number;
  /** omp: the instanceId at save (`pty:<oldPtyId>` if it was still starting). */
  oldInstanceId: string | null;
  sessionId: string | null;
  /** omp: the journal resumed, or the last known path. */
  sessionFile: string | null;
  profile: string | null;
  title: string | null;
  /** omp: busy or waiting for input at save (the turn was interrupted). */
  wasBusy: boolean;
  outcome: "resumed" | "reopened" | "alreadyLive" | "skipped" | "failed";
  /** resumed | reopened. */
  newPtyId: number | null;
  /** alreadyLive: the existing live row. */
  instanceId: string | null;
  reason: string | null;
};

/** `host.restore` result: what this host run restored from the previous run's restore manifest. */
export type RestoreReport = {
  id: string;
  savedAt: number;
  restoredAt: number;
  /** Every PTY id below it belongs to an earlier host run. */
  firstPtyId: number;
  /** Old instanceId the GUI showed at quit. */
  selected: string | null;
  entries: RestoreEntry[];
};

/** One entry of bridge `commands.list`. `name` has no leading slash; skills are `skill:<name>`. */
export type BridgeCommand = {
  name: string;
  aliases: string[];
  description: string | null;
  allowArgs: boolean;
  /** Argument hint (builtin inline hint, file command `argumentHint`). */
  inlineHint?: string;
  subcommands?: { name: string; description: string | null; usage: string | null }[];
  /** `builtin`, `extension`, `custom`, `mcp_prompt`, `skill`, `file` or `template`. */
  source: string;
  location?: string;
  path?: string;
  /** How `command.run` executes it: the native TUI editor or `AgentSession.prompt`. */
  route: "editor" | "session";
};

/** One entry of host `skills.classify` (`docs/protocol.md#skills-classify`). */
export type SkillGroupEntry = {
  category: string;
  quickFact: string;
  source: "llm" | "local";
};

/** Host `skills.classify` result. */
export type SkillClassifyResponse = {
  scope: string;
  entries: Record<string, SkillGroupEntry>;
  categories: string[];
  pending: boolean;
  llmAvailable: boolean;
};

export type SessionRef = { kind: "live"; instanceId: string } | { kind: "previous"; path: string; profile: string };

export type HostErrorShape = { code: string; message: string };

export type HostConnectionState = "connecting" | "connected" | "reconnecting" | "unavailable";

export type HostStatus = {
  state: HostConnectionState;
  /** Last connection error (e.g. host not running), null once connected. */
  error: string | null;
  endpoint: { pid: number; port: number; startedAt: number } | null;
  connectedAt: number | null;
  /** Consecutive failed connection attempts. */
  attempts: number;
};

/** Host → GUI events and their payloads. */
export type HostEvents = {
  "sessions.changed": { live: LiveSession[] };
  "bridge.state": { instanceId: string; state: BridgeState };
  "bridge.event": { instanceId: string; event: BridgeEvent };
  "pty.exit": { ptyId: number; code: number | null };
  "pty.list": { ptys: PtyInfo[] };
  "ui.openSession": { instanceId: string };
  "ui.show": Record<string, never>;
  /** Tray Quit: the host is exiting and the GUI exits with it. */
  "ui.quit": Record<string, never>;
  "broker.status": BrokerStatus;
  "broker.warning": BrokerWarning;
  /** A new usage-limit handoff status of a session's process (also on `LiveSession.handoff`). */
  "handoff.status": { instanceId: string; pid: number; status: HandoffStatus };
};
