/**
 * Pure core logic and step catalog for OMP Desktop's first-run guided walkthrough.
 * Kept free of DOM/React/localStorage globals so unit tests run directly under `node --test`.
 */

export type WalkthroughSection = "intro" | "left" | "middle" | "right" | "finish";

export type WalkthroughRightTab = "changes" | "files" | "terminal" | "todos" | "raw" | "browser" | "pr";

export type WalkthroughDemoPreset = {
  /** Which demo repo is focused in the left rail ("all" | "billing-api" | "web-console"). */
  demoRepo?: "all" | "billing-api" | "web-console";
  /** Which demo session is active in the middle/right panes. */
  demoSession?: "auth-fix" | "checkout-wt" | "nav-polish";
  /** Optional simulated popover/dialog/drawer open during this step. */
  overlay?:
    | "none"
    | "palette"
    | "folder-menu"
    | "session-menu"
    | "worktree-menu"
    | "new-session"
    | "settings-flash"
    | "phone-link"
    | "subagents"
    | "model-roles"
    | "model-roles-assign"
    | "slash-popup"
    | "login-popup";
  /** Whether Previous Sessions is expanded in the demo left pane. */
  previousExpanded?: boolean;
  /** Whether the Updates button shows the blue update-available dot. */
  showUpdateDot?: boolean;
  /** Whether condensed output (hide tool calls) is toggled on in the demo composer. */
  condensed?: boolean;
  /** Active right-panel tab for this step. */
  rightTab?: WalkthroughRightTab;
};

export type WalkthroughStep = {
  id: string;
  section: WalkthroughSection;
  /** Matches `data-wt-target="<target>"` inside the walkthrough sandbox. */
  target: string;
  title: string;
  body: string;
  shortcuts?: string[];
  tip?: string;
  /** Preferred popover side relative to the highlighted target. */
  placement?: WalkthroughPlacement;
  preset: WalkthroughDemoPreset;
};

export type WalkthroughPlacement = "right" | "left" | "top" | "bottom" | "center";

export type WalkthroughRect = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export const WALKTHROUGH_SECTION_LABELS: Record<WalkthroughSection, string> = {
  intro: "Welcome",
  left: "Left pane",
  middle: "Middle pane",
  right: "Right pane",
  finish: "Get started",
};

export const WALKTHROUGH_STORAGE_KEY = "omp.walkthrough.completed";

export const WALKTHROUGH_STEPS: readonly WalkthroughStep[] = [
  // ── Intro (keyboard navigation) ────────────────────────────────────────
  {
    id: "intro-keyboard-nav",
    section: "intro",
    target: "center",
    title: "Walk through with your Left and Right arrow keys",
    body: "Use the → and ← arrow keys on your keyboard to step forward and back through this tour — no need to move your mouse around to click Next or Back.",
    tip: "Press → now to begin. Press Esc anytime to exit the tour.",
    shortcuts: ["→ Next step", "← Previous step", "Esc Exit"],
    placement: "center",
    preset: { demoRepo: "all", demoSession: "auth-fix", overlay: "none", rightTab: "changes" },
  },

  // ── Left pane (top-left → down → bottom) ──────────────────────────────
  {
    id: "left-nav-arrows",
    section: "left",
    target: "left-nav-arrows",
    title: "Jump back and forward between sessions",
    body: "Use the Back and Forward arrows to move through your recently visited sessions like browser history.",
    shortcuts: ["Alt+←", "Alt+→"],
    placement: "right",
    preset: { demoRepo: "all", demoSession: "auth-fix", overlay: "none", rightTab: "changes" },
  },
  {
    id: "left-command-palette",
    section: "left",
    target: "left-command-palette-modal",
    title: "Command palette",
    body: "Open the command palette to jump to any session, switch models, toggle panels, or run any desktop action from the keyboard.",
    shortcuts: ["Ctrl+K"],
    placement: "right",
    preset: { demoRepo: "all", demoSession: "auth-fix", overlay: "palette", rightTab: "changes" },
  },
  {
    id: "left-repos-rail",
    section: "left",
    target: "left-repos-rail",
    title: "Switch repositories in the workspace rail",
    body: "Each tile represents a repository or folder. Click either sample repo (BA or WC) right now to filter the session list and see its data.",
    tip: "Ctrl+Click multiple tiles to build a focused batch.",
    placement: "right",
    preset: { demoRepo: "billing-api", demoSession: "auth-fix", overlay: "none", rightTab: "changes" },
  },
  {
    id: "left-folder-menu",
    section: "left",
    target: "left-folder-menu",
    title: "Right-click a folder: Focus view & Worktrees",
    body: "Right-click any repo or folder to put it in Focused view, or create a standard or sparse Git worktree directly from the sidebar.",
    tip: "Sparse worktrees check out only the subdirectories you need in large monorepos.",
    placement: "right",
    preset: { demoRepo: "all", demoSession: "auth-fix", overlay: "folder-menu", rightTab: "changes" },
  },
  {
    id: "left-sessions-tree",
    section: "left",
    target: "left-sessions-tree",
    title: "Your live sessions & worktrees",
    body: "Live OMP sessions are grouped under their repository and worktree. Click any session to switch to it — unread dots and spinners show activity at a glance.",
    placement: "right",
    preset: { demoRepo: "all", demoSession: "auth-fix", overlay: "none", rightTab: "changes" },
  },
  {
    id: "left-session-worktree-actions",
    section: "left",
    target: "left-session-menu",
    title: "Right-click sessions & worktrees",
    body: "Right-click a session to rename or end/delete it. Right-click a linked worktree to delete the worktree cleanly right from the sidebar.",
    placement: "right",
    preset: { demoRepo: "all", demoSession: "checkout-wt", overlay: "session-menu", rightTab: "changes" },
  },
  {
    id: "left-new-session",
    section: "left",
    target: "left-new-session-dialog",
    title: "Start a new session",
    body: "Click either + button (bottom-left of the rail or top-right of the Sessions header) to open New Session, pick your working folder, and choose an OMP profile.",
    shortcuts: ["Ctrl+N"],
    placement: "right",
    preset: { demoRepo: "all", demoSession: "auth-fix", overlay: "new-session", rightTab: "changes" },
  },
  {
    id: "left-previous-sessions",
    section: "left",
    target: "left-previous-search",
    title: "Search previous sessions",
    body: "Expand Previous sessions to browse past transcripts and filter them instantly with the search box. Click any row to read or resume it.",
    placement: "right",
    preset: { demoRepo: "all", demoSession: "auth-fix", overlay: "none", previousExpanded: true, rightTab: "changes" },
  },
  {
    id: "left-feedback",
    section: "left",
    target: "left-feedback-btn",
    title: "Send feedback",
    body: "Click the envelope to preview the form. Outside the tour, describe a bug or idea and paste or select screenshots. You don’t need a GitHub account.",
    tip: "Real reports and screenshots are public on GitHub. Remove private details first. This preview won’t post anything.",
    shortcuts: ["Enter to send", "Shift+Enter for a new line"],
    placement: "right",
    preset: { demoRepo: "all", demoSession: "auth-fix", overlay: "none", rightTab: "changes" },
  },
  {
    id: "left-updates",
    section: "left",
    target: "left-updates-btn",
    title: "App updates",
    body: "When a newer OMP Desktop build is ready, a blue dot appears on this downloads icon. Click it to view release notes and update.",
    placement: "right",
    preset: { demoRepo: "all", demoSession: "auth-fix", overlay: "none", previousExpanded: false, showUpdateDot: true, rightTab: "changes" },
  },
  {
    id: "left-settings-btn",
    section: "left",
    target: "left-settings-btn",
    title: "Open Settings",
    body: "Click the gear icon at the bottom-left (or press Ctrl+,) anytime to open OMP Desktop settings.",
    shortcuts: ["Ctrl+,"],
    placement: "right",
    preset: { demoRepo: "all", demoSession: "auth-fix", overlay: "none", previousExpanded: false, rightTab: "changes" },
  },
  {
    id: "left-settings",
    section: "left",
    target: "left-settings-preview",
    title: "Settings categories (and replay this tour anytime)",
    body: "Use the highlighted sidebar on the left (or its search box) to switch between Appearance, Notifications, Speech, Shortcuts, Models, Usage limits, and Updates. You can also relaunch this walkthrough from Appearance → Onboarding & help.",
    shortcuts: ["Ctrl+,"],
    placement: "right",
    preset: { demoRepo: "all", demoSession: "auth-fix", overlay: "settings-flash", previousExpanded: false, rightTab: "changes" },
  },

  // ── Middle pane (header → sub-agents → composer) ──────────────────────
  {
    id: "middle-header-title",
    section: "middle",
    target: "middle-header-main",
    title: "Session title, context & cost",
    body: "The header shows your active session title, folder, connection status, context window usage (% ctx), and running session cost.",
    shortcuts: ["Ctrl+F"],
    tip: "Press Ctrl+F anytime to search inside the current transcript.",
    placement: "bottom",
    preset: { demoRepo: "all", demoSession: "auth-fix", overlay: "none", rightTab: "changes" },
  },
  {
    id: "middle-phone-relay",
    section: "middle",
    target: "middle-phone-btn",
    title: "Continue on your phone",
    body: "Click the phone icon to generate a private relay link & QR code so you can monitor or steer this exact session from your phone.",
    placement: "bottom",
    preset: { demoRepo: "all", demoSession: "auth-fix", overlay: "phone-link", rightTab: "changes" },
  },
  {
    id: "middle-subagents",
    section: "middle",
    target: "middle-subagents-drawer",
    title: "Inspect running sub-agents",
    body: "The bot icon shows how many sub-agents are working on tasks. Click either sample sub-agent below to see how nested agent output and progress look.",
    shortcuts: ["Alt+A"],
    placement: "left",
    preset: { demoRepo: "all", demoSession: "auth-fix", overlay: "subagents", rightTab: "changes" },
  },
  {
    id: "middle-composer-tools",
    section: "middle",
    target: "middle-composer-left",
    title: "Voice, snippets, images & condensed view",
    body: "From left to right: hold or click the mic for voice dictation, insert saved prompt snippets, attach screenshots/images, or toggle condensed view to hide tool calls and read direct output only.",
    shortcuts: ["Alt+S", "Ctrl+Alt+O"],
    tip: "Try clicking the eye icon right now to toggle tool calls on and off in the sample chat.",
    placement: "top",
    preset: { demoRepo: "all", demoSession: "auth-fix", overlay: "none", condensed: false, rightTab: "changes" },
  },
  {
    id: "middle-model-selector",
    section: "middle",
    target: "middle-model-roles",
    title: "Model Hub — pick models & keyboard shortcuts",
    body: "Press Alt+M (or click the model pill) to browse models by provider, filter favorites, adjust Thinking Effort, and drive every action from the highlighted shortcut bar at the bottom.",
    shortcuts: ["Alt+M", "Alt+A", "Alt+T", "Alt+R", "Alt+F"],
    tip: "Every action in the bottom shortcut bar works directly from the keyboard without touching the mouse.",
    placement: "right",
    preset: { demoRepo: "all", demoSession: "auth-fix", overlay: "model-roles", rightTab: "changes" },
  },
  {
    id: "middle-model-assign-roles",
    section: "middle",
    target: "middle-model-roles",
    title: "Assign models to roles (default, smol, slow, plan)",
    body: "Click Assign to role… (Alt+A) to bind any model + effort level to a role: default for main chat, smol for fast side tasks, slow/plan for deep reasoning, commit for commit messages, and task for sub-agents.",
    shortcuts: ["Alt+A", "Alt+T"],
    tip: "The right side shows a live before → after preview before you save the role.",
    placement: "right",
    preset: { demoRepo: "all", demoSession: "auth-fix", overlay: "model-roles-assign", rightTab: "changes" },
  },
  {
    id: "middle-model-call-roles",
    section: "middle",
    target: "middle-model-pills",
    title: "How to switch & call roles in OMP Desktop",
    body: "Call your roles 3 ways: press Ctrl+P to cycle roles (default → smol → slow → plan), press Alt+P for the quick switcher, or type /model @plan (or /model smol) directly in chat or Raw OMP.",
    shortcuts: ["Ctrl+P", "Alt+P", "Shift+Tab"],
    tip: "Shift+Tab cycles the thinking effort pill without changing the model.",
    placement: "top",
    preset: { demoRepo: "all", demoSession: "auth-fix", overlay: "none", rightTab: "changes" },
  },
  {
    id: "middle-model-visibility-skill",
    section: "middle",
    target: "middle-composer-skill",
    title: "Hide unused models with /skill:omp-desktop-models",
    body: "Type /skill:omp-desktop-models followed by a short prompt to declutter your model picker. The agent reads your catalog and proposes a visibility policy — nothing changes until you click Approve in OMP Desktop.",
    tip: "Hidden models disappear from pickers, while any role or active session using them keeps working.",
    placement: "top",
    preset: { demoRepo: "all", demoSession: "auth-fix", overlay: "none", rightTab: "changes" },
  },
  {
    id: "middle-slash-steer",
    section: "middle",
    target: "middle-composer-input",
    title: "Slash commands, steering & queuing",
    body: "Type / to open the slash command popup. While the agent is busy, Enter steers the active turn and Alt+Enter queues a follow-up message.",
    shortcuts: ["Enter", "Alt+Enter"],
    placement: "right",
    preset: { demoRepo: "all", demoSession: "auth-fix", overlay: "slash-popup", rightTab: "changes" },
  },

  // ── Right pane (7 tabs + collapse toggle) ─────────────────────────────
  {
    id: "right-changes",
    section: "right",
    target: "right-tab-changes",
    title: "Changes (Git diff & branch review)",
    body: "Review uncommitted edits or your full branch diff side-by-side, mark files as Viewed, or discard individual hunks.",
    placement: "left",
    preset: { demoRepo: "all", demoSession: "auth-fix", overlay: "none", rightTab: "changes" },
  },
  {
    id: "right-files",
    section: "right",
    target: "right-tab-files",
    title: "Files (tree & code editor)",
    body: "Browse your repository files, edit code with Monaco + language-server navigation, or jump straight into VS Code.",
    placement: "left",
    preset: { demoRepo: "all", demoSession: "auth-fix", overlay: "none", rightTab: "files" },
  },
  {
    id: "right-terminal",
    section: "right",
    target: "right-tab-terminal",
    title: "Integrated terminal",
    body: "Open PowerShell (or your configured shell) right next to the session. Terminals are owned by the background host and survive GUI reloads.",
    placement: "left",
    preset: { demoRepo: "all", demoSession: "auth-fix", overlay: "none", rightTab: "terminal" },
  },
  {
    id: "right-todos",
    section: "right",
    target: "right-tab-todos",
    title: "To-do list",
    body: "Track the agent's live task phases and checklist items in real time without scrolling back through the chat.",
    placement: "left",
    preset: { demoRepo: "all", demoSession: "auth-fix", overlay: "none", rightTab: "todos" },
  },
  {
    id: "right-raw-omp",
    section: "right",
    target: "right-tab-raw",
    title: "Raw OMP — the literal OMP session",
    body: "Raw OMP is the exact live OMP terminal session backing this chat. Every command and prompt you run in the desktop composer works identically here, and vice versa.",
    placement: "left",
    preset: { demoRepo: "all", demoSession: "auth-fix", overlay: "none", rightTab: "raw" },
  },
  {
    id: "right-browser",
    section: "right",
    target: "right-tab-browser",
    title: "Embedded Browser",
    body: "Preview local apps or web pages in an embedded browser pane that your OMP session's browser tools can drive directly.",
    placement: "left",
    preset: { demoRepo: "all", demoSession: "auth-fix", overlay: "none", rightTab: "browser" },
  },
  {
    id: "right-pr",
    section: "right",
    target: "right-tab-pr",
    title: "Pull Request status & panel toggle",
    body: "As soon as your branch has an open or draft PR, this tab appears automatically to the right of Browser. Collapse or expand the whole right panel anytime with Ctrl+Alt+B.",
    shortcuts: ["Ctrl+Alt+B"],
    placement: "left",
    preset: { demoRepo: "all", demoSession: "auth-fix", overlay: "none", rightTab: "pr" },
  },

  // ── Finish (sign in with /login) ───────────────────────────────────────
  {
    id: "finish-login",
    section: "finish",
    target: "finish-login-composer",
    title: "Sign in with /login to start using your models",
    body: "You're ready to get started. Open any session, type /login in the composer (or Raw OMP), and sign in to your AI providers — GitHub Copilot, Anthropic, OpenAI, Google, and more — to unlock your models and start working.",
    tip: "Run /login once per profile. Your sign-in stays saved for future sessions.",
    shortcuts: ["/login", "Enter"],
    placement: "top",
    preset: { demoRepo: "all", demoSession: "auth-fix", overlay: "login-popup", rightTab: "changes" },
  },
];

export function clampStepIndex(index: number, total = WALKTHROUGH_STEPS.length): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(total - 1, Math.trunc(index)));
}

export function nextStepIndex(current: number, total = WALKTHROUGH_STEPS.length): number | null {
  if (total <= 0) return null;
  const next = current + 1;
  return next < total ? next : null;
}

export function prevStepIndex(current: number): number {
  return Math.max(0, current - 1);
}

export function shouldAutoStartWalkthrough(input: {
  completed: boolean;
  cliSetupBlocking: boolean;
  alreadyActive: boolean;
  autoChecked: boolean;
}): boolean {
  return !input.completed && !input.cliSetupBlocking && !input.alreadyActive && !input.autoChecked;
}

export function sectionProgress(
  stepIndex: number,
  steps: readonly WalkthroughStep[] = WALKTHROUGH_STEPS,
): { section: WalkthroughSection; label: string; indexInSection: number; sectionTotal: number } {
  const safe = clampStepIndex(stepIndex, steps.length);
  const step = steps[safe];
  const sameSection = steps.filter((s) => s.section === step.section);
  const indexInSection = sameSection.findIndex((s) => s.id === step.id);
  return {
    section: step.section,
    label: WALKTHROUGH_SECTION_LABELS[step.section],
    indexInSection: indexInSection < 0 ? 0 : indexInSection,
    sectionTotal: sameSection.length,
  };
}

export function computePopoverPosition(input: {
  target: WalkthroughRect | null;
  preferred: WalkthroughPlacement;
  popover: { width: number; height: number };
  viewport: { width: number; height: number };
  bannerHeight?: number;
  margin?: number;
  gap?: number;
}): { left: number; top: number; side: WalkthroughPlacement } {
  const bannerHeight = input.bannerHeight ?? 36;
  const margin = input.margin ?? 16;
  const gap = input.gap ?? 16;
  const { width: vw, height: vh } = input.viewport;
  const { width: pw, height: ph } = input.popover;

  const minLeft = margin;
  const maxLeft = Math.max(minLeft, vw - pw - margin);
  const minTop = bannerHeight + margin;
  const maxTop = Math.max(minTop, vh - ph - margin);
  const clampX = (x: number) => Math.max(minLeft, Math.min(maxLeft, Math.round(x)));
  const clampY = (y: number) => Math.max(minTop, Math.min(maxTop, Math.round(y)));

  if (!input.target || input.preferred === "center") {
    return {
      left: clampX((vw - pw) / 2),
      top: clampY(bannerHeight + (vh - bannerHeight - ph) / 2),
      side: "center",
    };
  }

  const t = input.target;
  const orderMap: Record<Exclude<WalkthroughPlacement, "center">, Array<Exclude<WalkthroughPlacement, "center">>> = {
    right: ["right", "left", "bottom", "top"],
    left: ["left", "right", "bottom", "top"],
    top: ["top", "bottom", "right", "left"],
    bottom: ["bottom", "top", "right", "left"],
  };
  const candidates = orderMap[input.preferred];

  // For tall targets (like a full pane or sidebar rail), keep the card near the upper-middle
  // rather than drifting far below the header/tabs.
  const alignedY =
    t.height > ph * 1.4
      ? clampY(t.top + Math.min(48, (t.height - ph) / 2))
      : clampY(t.top + (t.height - ph) / 2);
  const alignedX = clampX(t.left + (t.width - pw) / 2);

  const trySide = (side: Exclude<WalkthroughPlacement, "center">) => {
    if (side === "right") {
      const left = t.left + t.width + gap;
      return { left, top: alignedY, fits: left + pw <= vw - margin };
    }
    if (side === "left") {
      const left = t.left - pw - gap;
      return { left, top: alignedY, fits: left >= margin };
    }
    if (side === "top") {
      const top = t.top - ph - gap;
      return { left: alignedX, top, fits: top >= minTop };
    }
    const top = t.top + t.height + gap;
    return { left: alignedX, top, fits: top + ph <= vh - margin };
  };

  for (const side of candidates) {
    const res = trySide(side);
    if (res.fits) {
      return { left: clampX(res.left), top: clampY(res.top), side };
    }
  }

  // None fits without overlapping the target (e.g. wide dialog or tight viewport):
  // pick the side with the most available room and clamp into the viewport.
  const rooms: Array<{ side: Exclude<WalkthroughPlacement, "center">; room: number }> = [
    { side: "right", room: vw - margin - (t.left + t.width + gap) },
    { side: "left", room: t.left - gap - margin },
    { side: "top", room: t.top - gap - minTop },
    { side: "bottom", room: vh - margin - (t.top + t.height + gap) },
  ];
  rooms.sort((a, b) => b.room - a.room);
  const best = trySide(rooms[0]!.side);
  return { left: clampX(best.left), top: clampY(best.top), side: rooms[0]!.side };
}

export type WalkthroughKeyAction = "next" | "prev" | "exit" | null;

/**
 * Maps walkthrough keyboard events to navigation actions.
 * ArrowRight, ArrowLeft, and Escape always navigate so auto-focused or pre-filled
 * demo inputs (such as the New Session folder field) can never trap the user.
 */
export function resolveWalkthroughKeyAction(key: string, targetTag?: string | null): WalkthroughKeyAction {
  if (key === "Escape") return "exit";
  if (key === "ArrowRight") return "next";
  if (key === "ArrowLeft") return "prev";
  const tag = targetTag?.toUpperCase();
  if (key === "Enter" && tag !== "INPUT" && tag !== "TEXTAREA") return "next";
  return null;
}
