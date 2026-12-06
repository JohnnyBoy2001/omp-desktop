/**
 * Static typed demo data for OMP Desktop's 1:1 interactive guided walkthrough.
 * Feeds the real SessionHeader, Transcript, AgentHub, and TodoTree components with zero host/disk side effects.
 */
import type {
  AgentSnapshot,
  GuestSnapshot,
  SessionEntry,
  SubagentLifecyclePayload,
  SubagentProgressPayload,
} from "@omp-desktop/collab-client";
import type { TodoPhase } from "../collab-ui/todos/todos";
import type { BridgeState, CostInfo, LiveSession } from "../host";
import type { ModelListResult } from "../session/bridge";

export type DemoRepoId = "billing-api" | "web-console";
export type DemoSessionId = "auth-fix" | "checkout-wt" | "nav-polish";

export type DemoSession = {
  id: DemoSessionId;
  repoId: DemoRepoId;
  worktree?: string;
  title: string;
  folderName: string;
  cwd: string;
  profile: string;
  cost: string;
  costInfo: CostInfo;
  ctxPercent: number;
  model: string;
  vendor: string;
  role: string;
  effort: string;
  unread?: boolean;
  busy?: boolean;
  prNumber?: number;
  branch: string;
  liveSession: LiveSession;
  bridge: BridgeState;
  snapshot: GuestSnapshot;
};

const NOW = Date.now();

function makeBridge(opts: {
  id: string;
  cwd: string;
  title: string;
  profile: string;
  model: string;
  vendor: string;
  role: string;
  effort: string;
  busy: boolean;
}): BridgeState {
  return {
    pid: 42000,
    agentId: `demo-agent-${opts.id}`,
    mode: "interactive",
    profile: opts.profile,
    agentDir: null,
    sessionId: `demo-session-${opts.id}`,
    sessionFile: null,
    cwd: opts.cwd,
    title: opts.title,
    model: { provider: opts.vendor, id: opts.model, name: opts.model, vendor: opts.vendor },
    role: opts.role,
    thinking: {
      effective: opts.effort,
      configured: opts.effort,
      autoResolved: null,
      available: ["off", "low", "medium", "high"],
    },
    busy: opts.busy,
    queue: { steering: [], followUp: [] },
    live: true,
    bridge: { editor: true, pipe: null },
  };
}

function makeDemoSession(opts: {
  id: DemoSessionId;
  repoId: DemoRepoId;
  worktree?: string;
  title: string;
  folderName: string;
  cwd: string;
  profile: string;
  costUsd: number;
  ctxPercent: number;
  model: string;
  vendor: string;
  role: string;
  effort: string;
  unread?: boolean;
  busy?: boolean;
  prNumber?: number;
  branch: string;
}): DemoSession {
  const bridge = makeBridge({
    id: opts.id,
    cwd: opts.cwd,
    title: opts.title,
    profile: opts.profile,
    model: opts.model,
    vendor: opts.vendor,
    role: opts.role,
    effort: opts.effort,
    busy: Boolean(opts.busy),
  });
  const liveSession: LiveSession = {
    instanceId: `demo:${opts.id}`,
    generation: 1,
    pid: 42000,
    sessionId: bridge.sessionId,
    name: opts.title,
    cwd: opts.cwd,
    model: { provider: opts.vendor, id: opts.model },
    startedAt: NOW - 1000 * 60 * 14,
    participants: 1,
    relayConnected: true,
    busy: Boolean(opts.busy),
    inputRequired: false,
    access: "control",
    profile: opts.profile,
    bridge,
    ptyId: 1,
    status: "live",
    unread: Boolean(opts.unread),
    handoff: null,
  };
  const snapshot = {
    header: { title: opts.title },
    state: {
      sessionName: opts.title,
      cwd: opts.cwd,
      participants: [{ id: "self", name: "You", role: "host", readOnly: false }],
      contextUsage: { percent: opts.ctxPercent },
    },
  } as unknown as GuestSnapshot;

  return {
    id: opts.id,
    repoId: opts.repoId,
    worktree: opts.worktree,
    title: opts.title,
    folderName: opts.folderName,
    cwd: opts.cwd,
    profile: opts.profile,
    cost: `$${opts.costUsd.toFixed(2)}`,
    costInfo: {
      main: opts.costUsd * 0.75,
      agents: opts.costUsd * 0.25,
      total: opts.costUsd,
      premiumRequests: 2,
      incomplete: false,
      unknownCount: 0,
      sinceClear: false,
      source: "native",
    },
    ctxPercent: opts.ctxPercent,
    model: opts.model,
    vendor: opts.vendor,
    role: opts.role,
    effort: opts.effort,
    unread: opts.unread,
    busy: opts.busy,
    prNumber: opts.prNumber,
    branch: opts.branch,
    liveSession,
    bridge,
    snapshot,
  };
}

export const DEMO_REPOS: Array<{ id: DemoRepoId; name: string; monogram: string; path: string }> = [
  { id: "billing-api", name: "billing-api", monogram: "BA", path: "C:\\dev\\billing-api" },
  { id: "web-console", name: "web-console", monogram: "WC", path: "C:\\dev\\web-console" },
];

export const DEMO_SESSIONS: DemoSession[] = [
  makeDemoSession({
    id: "auth-fix",
    repoId: "billing-api",
    title: "Fix retry token refresh race",
    folderName: "billing-api",
    cwd: "C:\\dev\\billing-api",
    profile: "default",
    costUsd: 0.18,
    ctxPercent: 34,
    model: "claude-sonnet-4.5",
    vendor: "anthropic",
    role: "default",
    effort: "medium",
    busy: true,
    prNumber: 412,
    branch: "fix/retry-token-refresh",
  }),
  makeDemoSession({
    id: "checkout-wt",
    repoId: "billing-api",
    worktree: "billing-api-checkout",
    title: "Add idempotency key header",
    folderName: "billing-api-checkout",
    cwd: "C:\\dev\\billing-api-checkout",
    profile: "work",
    costUsd: 0.09,
    ctxPercent: 21,
    model: "gpt-5.3-codex",
    vendor: "openai",
    role: "fast",
    effort: "low",
    unread: true,
    branch: "feat/idempotency-key",
  }),
  makeDemoSession({
    id: "nav-polish",
    repoId: "web-console",
    title: "Keyboard nav in sidebar tree",
    folderName: "web-console",
    cwd: "C:\\dev\\web-console",
    profile: "default",
    costUsd: 0.12,
    ctxPercent: 18,
    model: "claude-sonnet-4.5",
    vendor: "anthropic",
    role: "plan",
    effort: "high",
    branch: "ui/sidebar-kbd-nav",
  }),
];

/** Real Collab SessionEntry[] so `<Transcript />` renders real tool cards and real condensed toggling. */
export const DEMO_TRANSCRIPT_ENTRIES: SessionEntry[] = [
  {
    type: "message",
    id: "demo-u1",
    parentId: null,
    timestamp: new Date(NOW - 120_000).toISOString(),
    message: {
      role: "user",
      content: "Fix the token refresh race when multiple API requests hit 401 at the same time, and add a unit test.",
      timestamp: NOW - 120_000,
    },
  },
  {
    type: "message",
    id: "demo-a1",
    parentId: "demo-u1",
    timestamp: new Date(NOW - 115_000).toISOString(),
    message: {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "tc-read-1",
          name: "read",
          arguments: { path: "src/auth/retryClient.ts" },
        },
      ],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-4.5",
      usage: { input: 1420, output: 110, cacheRead: 0, cacheWrite: 0, totalTokens: 1530, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.04 } },
      stopReason: "toolUse",
      timestamp: NOW - 115_000,
    },
  },
  {
    type: "message",
    id: "demo-tr1",
    parentId: "demo-a1",
    timestamp: new Date(NOW - 114_000).toISOString(),
    message: {
      role: "toolResult",
      toolCallId: "tc-read-1",
      toolName: "read",
      content: [
        {
          type: "text",
          text: "1: export async function refreshToken() {\n2:   return fetchNewToken();\n3: }",
        },
      ],
      isError: false,
      timestamp: NOW - 114_000,
    },
  },
  {
    type: "message",
    id: "demo-a2",
    parentId: "demo-tr1",
    timestamp: new Date(NOW - 95_000).toISOString(),
    message: {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "tc-edit-1",
          name: "edit",
          arguments: { path: "src/auth/retryClient.ts" },
        },
      ],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-4.5",
      usage: { input: 1850, output: 190, cacheRead: 0, cacheWrite: 0, totalTokens: 2040, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.06 } },
      stopReason: "toolUse",
      timestamp: NOW - 95_000,
    },
  },
  {
    type: "message",
    id: "demo-tr2",
    parentId: "demo-a2",
    timestamp: new Date(NOW - 94_000).toISOString(),
    message: {
      role: "toolResult",
      toolCallId: "tc-edit-1",
      toolName: "edit",
      content: [{ type: "text", text: "Updated src/auth/retryClient.ts (+6 -2)." }],
      isError: false,
      timestamp: NOW - 94_000,
    },
  },
  {
    type: "message",
    id: "demo-a3",
    parentId: "demo-tr2",
    timestamp: new Date(NOW - 60_000).toISOString(),
    message: {
      role: "assistant",
      content: [
        {
          type: "text",
          text: "**Fixed:** Concurrent `401` responses now share one `inflightRefresh` promise in `src/auth/retryClient.ts`.\n\n- Added single-flight lock cleared in `.finally()`\n- Verified with `src/auth/retry.test.ts` (**2/2 passed**)",
        },
      ],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-4.5",
      usage: { input: 2100, output: 240, cacheRead: 0, cacheWrite: 0, totalTokens: 2340, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.08 } },
      stopReason: "stop",
      timestamp: NOW - 60_000,
    },
  },
] as unknown as SessionEntry[];

/** Real AgentSnapshot[] + maps so `<AgentHub />` renders the authentic OMP Desktop sub-agents hub. */
export const DEMO_AGENT_SNAPSHOTS: AgentSnapshot[] = [
  {
    id: "sub-scout-1",
    displayName: "SchemaScout",
    kind: "sub",
    parentId: "main",
    status: "idle",
    hasSessionFile: false,
    createdAt: NOW - 110_000,
    lastActivity: NOW - 70_000,
  },
  {
    id: "sub-runner-1",
    displayName: "TestRunner",
    kind: "sub",
    parentId: "main",
    status: "running",
    hasSessionFile: false,
    createdAt: NOW - 55_000,
    lastActivity: NOW - 4_000,
  },
];

export const DEMO_AGENT_PROGRESS: ReadonlyMap<string, SubagentProgressPayload> = new Map([
  [
    "sub-scout-1",
    {
      index: 0,
      agent: "scout",
      task: "Map every caller of refreshToken() across src/auth/",
      progress: {
        index: 0,
        id: "sub-scout-1",
        agent: "scout",
        status: "completed",
        task: "Map every caller of refreshToken() across src/auth/",
        description: "Found 4 callers; single-flight lock resolves the race",
        recentTools: [
          { tool: "grep", args: "refreshToken src/auth", endMs: NOW - 85_000 },
          { tool: "read", args: "src/auth/retryClient.ts", endMs: NOW - 75_000 },
        ],
        recentOutput: ["Mapped 4 callers of refreshToken() across src/auth/."],
        toolCount: 4,
        requests: 3,
        tokens: 3420,
        cost: 0.02,
        durationMs: 38_000,
        resolvedModel: "openai/gpt-5-mini",
        modelRole: "smol",
        resolvedThinkingLevel: "low",
      },
    },
  ],
  [
    "sub-runner-1",
    {
      index: 1,
      agent: "task",
      task: "Run retry.test.ts concurrency suite and verify 0 flakes",
      progress: {
        index: 1,
        id: "sub-runner-1",
        agent: "task",
        status: "running",
        task: "Run retry.test.ts concurrency suite and verify 0 flakes",
        description: "Running auth/retry.test.ts (14/16 passed)…",
        currentTool: "bash",
        currentToolArgs: "npm test -- retry.test.ts",
        currentToolStartMs: NOW - 4_000,
        recentTools: [{ tool: "read", args: "src/auth/retry.test.ts", endMs: NOW - 12_000 }],
        recentOutput: ["✓ refreshes once under 5 parallel 401 responses (28ms)"],
        toolCount: 2,
        requests: 2,
        tokens: 1840,
        cost: 0.03,
        durationMs: 14_000,
        resolvedModel: "anthropic/claude-sonnet-4.5",
        modelRole: "default",
        resolvedThinkingLevel: "medium",
      },
    },
  ],
]);

export const DEMO_AGENT_LIFECYCLE: ReadonlyMap<string, SubagentLifecyclePayload> = new Map();

export const DEMO_PREVIOUS_SESSIONS = [
  { id: "prev-1", title: "Audit webhook signature check", folder: "billing-api", profile: "default", time: "2h ago" },
  { id: "prev-2", title: "Refactor invoice PDF layout", folder: "web-console", profile: "work", time: "Yesterday" },
  { id: "prev-3", title: "Migrate Playwright smoke tests", folder: "web-console", profile: "default", time: "3d ago" },
];

export const DEMO_MODEL_ROLES = [
  { role: "default", vendor: "anthropic", model: "claude-sonnet-4.5", desc: "Everyday coding & edits", active: true },
  { role: "fast", vendor: "openai", model: "gpt-5.3-codex", desc: "Quick refactors & Q&A", active: false },
  { role: "plan", vendor: "anthropic", model: "claude-opus-4.5", desc: "Architecture & deep review", active: false },
  { role: "smol", vendor: "openai", model: "gpt-5-mini", desc: "Lightweight scouts & summaries", active: false },
];

export const DEMO_SLASH_COMMANDS = [
  { name: "/compact", desc: "Summarize older turns to free context window" },
  { name: "/model", desc: "Switch active model or assign a role" },
  { name: "/plan", desc: "Enter structured planning mode before editing" },
  { name: "/review", desc: "Review current branch diff for bugs & risks" },
];

/** Real TodoPhase[] for `<TodoTree />`. */
export const DEMO_TODO_PHASES: TodoPhase[] = [
  {
    name: "1. Root cause",
    tasks: [
      { content: "Trace parallel 401 refresh calls", status: "completed", blocker: null },
      { content: "Add single-flight refresh lock", status: "completed", blocker: null },
    ],
  },
  {
    name: "2. Verification",
    tasks: [
      { content: "Add concurrent retry unit test", status: "in_progress", blocker: null },
      { content: "Open PR and confirm CI green", status: "pending", blocker: null },
    ],
  },
];

/** Full ModelListResult feeding the real `<ModelHub />` master-detail dialog and `<ModelHubAssign />`. */
export const DEMO_MODEL_CATALOG: ModelListResult = {
  current: { provider: "anthropic", id: "claude-sonnet-4.5" },
  role: "default",
  roles: {
    default: "anthropic/claude-sonnet-4.5:medium",
    smol: "openai/gpt-5-mini:low",
    slow: "anthropic/claude-opus-4.5:high",
    plan: "anthropic/claude-opus-4.5:high",
    commit: "openai/gpt-5-mini:low",
  },
  cycleOrder: ["default", "smol", "slow", "plan"],
  modelRoleStorage: "global",
  taskOverridden: false,
  contextTokens: 68_000,
  taskModel: null,
  models: [
    {
      provider: "anthropic",
      id: "claude-sonnet-4.5",
      name: "Claude Sonnet 4.5",
      vendor: "anthropic",
      reasoning: true,
      thinkingLevels: ["low", "medium", "high"],
      assignableThinkingLevels: ["inherit", "off", "low", "medium", "high"],
      contextWindow: 200_000,
      roles: ["default"],
      description: "Balanced coding model for daily edits, debugging, and tool use.",
    },
    {
      provider: "anthropic",
      id: "claude-opus-4.5",
      name: "Claude Opus 4.5",
      vendor: "anthropic",
      reasoning: true,
      thinkingLevels: ["low", "medium", "high", "max"],
      assignableThinkingLevels: ["inherit", "off", "low", "medium", "high", "max"],
      contextWindow: 200_000,
      roles: ["slow", "plan"],
      description: "Deep reasoning model for architecture, planning, and tricky bugs.",
    },
    {
      provider: "openai",
      id: "gpt-5.3-codex",
      name: "GPT-5.3 Codex",
      vendor: "openai",
      reasoning: true,
      thinkingLevels: ["low", "medium", "high", "xhigh"],
      assignableThinkingLevels: ["inherit", "off", "low", "medium", "high", "xhigh"],
      contextWindow: 400_000,
      roles: [],
      description: "High-throughput agentic coding model with wide context window.",
    },
    {
      provider: "openai",
      id: "gpt-5-mini",
      name: "GPT-5 Mini",
      vendor: "openai",
      reasoning: true,
      thinkingLevels: ["low", "medium"],
      assignableThinkingLevels: ["inherit", "off", "low", "medium"],
      contextWindow: 200_000,
      roles: ["smol", "commit"],
      description: "Fast, low-cost model for scouts, summaries, and commit messages.",
    },
    {
      provider: "google",
      id: "gemini-2.5-pro",
      name: "Gemini 2.5 Pro",
      vendor: "google",
      reasoning: true,
      thinkingLevels: ["low", "medium", "high"],
      assignableThinkingLevels: ["inherit", "off", "low", "medium", "high"],
      contextWindow: 1_000_000,
      roles: ["vision"],
      description: "1M-token context model for large repos and multimodal analysis.",
    },
  ],
  roleInfo: [
    { role: "default", name: "Default", tag: null, color: "accent", section: "chat", hidden: false, builtin: true },
    { role: "smol", name: "Fast", tag: null, color: "success", section: "chat", hidden: false, builtin: true },
    { role: "slow", name: "Deep", tag: null, color: "warning", section: "chat", hidden: false, builtin: true },
    { role: "plan", name: "Plan", tag: null, color: "accent", section: "chat", hidden: false, builtin: true },
    { role: "vision", name: "Vision", tag: null, color: "muted", section: "chat", hidden: false, builtin: true },
    { role: "commit", name: "Commit", tag: null, color: "dim", section: "chat", hidden: false, builtin: true },
    { role: "tiny", name: "Tiny", tag: null, color: "dim", section: "chat", hidden: false, builtin: true },
    { role: "task", name: "Task", tag: null, color: "warning", section: "chat", hidden: false, builtin: true },
  ],
  resolvedRoles: [
    { role: "default", selector: "anthropic/claude-sonnet-4.5:medium", model: { provider: "anthropic", id: "claude-sonnet-4.5" }, thinkingLevel: "medium", source: "global" },
    { role: "smol", selector: "openai/gpt-5-mini:low", model: { provider: "openai", id: "gpt-5-mini" }, thinkingLevel: "low", source: "global" },
    { role: "slow", selector: "anthropic/claude-opus-4.5:high", model: { provider: "anthropic", id: "claude-opus-4.5" }, thinkingLevel: "high", source: "global" },
    { role: "plan", selector: "anthropic/claude-opus-4.5:high", model: { provider: "anthropic", id: "claude-opus-4.5" }, thinkingLevel: "high", source: "global" },
    { role: "vision", selector: "google/gemini-2.5-pro:medium", model: { provider: "google", id: "gemini-2.5-pro" }, thinkingLevel: "medium", source: "default" },
    { role: "commit", selector: "openai/gpt-5-mini:low", model: { provider: "openai", id: "gpt-5-mini" }, thinkingLevel: "low", source: "global" },
    { role: "tiny", selector: null, model: null, thinkingLevel: null, source: null },
    { role: "task", selector: null, model: null, thinkingLevel: null, source: null },
  ],
};
