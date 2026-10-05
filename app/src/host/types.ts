/** Wire types shared by every frontend slice (see CONTRACTS.md "Host ⇄ GUI WebSocket"). */

export type ThinkingState = {
  effective: string;
  configured: string;
  autoResolved?: string | null;
  available: string[];
};

/** Exactly what the bridge pushes (hello/state). */
export type BridgeState = {
  pid: number;
  agentId: string;
  mode: string;
  profile: string | null;
  agentDir: string;
  sessionId: string;
  sessionFile: string | null;
  cwd: string;
  title: string | null;
  model: { provider: string; id: string; name?: string } | null;
  role: string | null;
  thinking: ThinkingState;
  busy: boolean;
  queue: { steering: string[]; followUp: string[] };
  live: boolean;
  bridge: { editor: string; pipe: string };
  /** Browser target override (newer bridges only). */
  browser?: { mode: "default" | "embedded" | "relay"; cdpUrl: string | null; relay: boolean };
};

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
  cwd: string;
  profile: string | null;
  startedAt: number;
  exited: boolean;
  exitCode: number | null;
  instanceId: string | null;
};

export type HostInfo = { version: string; pid: number; ompPath: string; bridgePath: string; dataDir: string };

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
  "bridge.event": { instanceId: string; event: { name: string; [key: string]: unknown } };
  "pty.exit": { ptyId: number; code: number | null };
  "pty.list": { ptys: PtyInfo[] };
  "ui.openSession": { instanceId: string };
  "ui.show": Record<string, never>;
  /** Tray Quit: the host is exiting and the GUI exits with it. */
  "ui.quit": Record<string, never>;
};
