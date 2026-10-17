/** Wire types shared by every frontend slice (see docs/protocol.md). */

/** Without a live session `configured`/`autoResolved` are null and `available` is empty. */
export type ThinkingState = {
  effective: string | null;
  configured: string | null;
  autoResolved: string | null;
  available: string[];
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
};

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

/** A bridge `event` line without its `type` field (docs/protocol.md "Bridge events"). */
export type BridgeEvent =
  | { name: "agent_start" }
  | { name: "agent_end"; willContinue: boolean; stopReason?: string; error?: string }
  | { name: "user_message"; text: string }
  | { name: "command"; command: string; args: string }
  | { name: "prompt_error"; message: string }
  | { name: "ask"; title: string; toolCallId: string; agentId: string }
  | { name: "approval"; tool: string; toolCallId: string; agentId: string; reason?: string }
  | ({ name: "cost" } & CostInfo)
  | ({ name: "usage" } & UsageInfo);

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

/** One entry of bridge `commands.list`. `name` has no leading slash. */
export type BridgeCommand = {
  name: string;
  aliases: string[];
  description: string | null;
  allowArgs: boolean;
  source: string;
  location?: string;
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
};
