/**
 * Embedded browser panes of live sessions, created lazily, in two pools:
 * - Browser panes (`s-…`, one per session): the default target of the session's OMP browser, each
 *   with its own profile and CDP endpoint.
 * - PR panes (`pr-…`, one per session): the PR status tab. They share one persistent profile (one
 *   sign-in for every PR) and are never an OMP browser target.
 * Each pool keeps at most two panes (~130 MB each): opening a third closes that pool's least
 * recently used one; an evicted Browser pane's session falls back to OMP's default browser.
 * Inactive panes are parked outside the window rather than hidden, because a hidden WebView2 hangs
 * CDP screenshots.
 */
import { useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { bridgeCall, host } from "../../host";
import type { LiveSession } from "../../host";
import { searchUrl, useSessions } from "../../state";
import { browserApi, errorMessage } from "../api";
import type { PaneBounds, PaneEvent, PaneInfo, PaneKind } from "../api";

export const MAX_LIVE_PANES = 2;
/** PR panes have their own pool: they never evict Browser panes, nor Browser panes them. */
export const MAX_PR_PANES = 2;
const POOL_SIZE: Record<PaneKind, number> = { browser: MAX_LIVE_PANES, pr: MAX_PR_PANES };
/** Parked panes sit at this physical x, sized to an 800×600 CSS viewport. */
const PARK_X = -20000;

type PaneCommon = {
  paneId: string;
  instanceId: string;
  url: string;
  title: string;
  loading: boolean;
  lastUsed: number;
};

export type BrowserPane = PaneCommon & { kind: "browser"; cdpUrl: string };
/** `prUrl`: the PR the pane was last sent to; null when adopted after a UI reload (unknown: `followPr` checks its page). */
export type PrPane = PaneCommon & { kind: "pr"; prUrl: string | null };
export type PaneState = BrowserPane | PrPane;

/** `errors` by pane id; a Browser pane's also covers switching its session's OMP browser. */
type ManagerState = { panes: Record<string, PaneState>; errors: Record<string, string> };

let state: ManagerState = { panes: {}, errors: {} };
const listeners = new Set<() => void>();
let started = false;
/** Last `browser.setTarget` request per session (`mode|cdpUrl`), so reconciliation never loops. */
const requested = new Map<string, string>();
/** Sessions whose bridge state has shown their last request applied. */
const confirmed = new Set<string>();
/** Sessions whose user chose relay; reconciliation must not switch them back to the pane. */
const relayChosen = new Set<string>();
const creating = new Map<string, Promise<PaneState | null>>();

function emit(next: ManagerState): void {
  state = next;
  for (const listener of listeners) listener();
}

function patchPane(paneId: string, patch: Partial<PaneCommon>): void {
  const pane = state.panes[paneId];
  if (!pane) return;
  emit({ ...state, panes: { ...state.panes, [paneId]: { ...pane, ...patch } } });
}

function setPrUrl(paneId: string, prUrl: string): void {
  const pane = state.panes[paneId];
  if (pane?.kind === "pr") emit({ ...state, panes: { ...state.panes, [paneId]: { ...pane, prUrl } } });
}

function removePane(paneId: string): void {
  const panes = { ...state.panes };
  delete panes[paneId];
  emit({ ...state, panes });
}

function setError(paneId: string, message: string | null): void {
  const errors = { ...state.errors };
  if (message) errors[paneId] = message;
  else delete errors[paneId];
  emit({ ...state, errors });
}

/** Stable pane id (`[A-Za-z0-9_-]{1,64}`) for a session; also names its WebView2 profile dir. */
export function paneIdFor(instanceId: string): string {
  return `s-${instanceId.replace(/[^A-Za-z0-9_-]/g, "_")}`.slice(0, 64);
}

/** Stable PR pane id for a session (same rules); every PR pane shares one profile dir. */
export function prPaneIdFor(instanceId: string): string {
  return `pr-${instanceId.replace(/[^A-Za-z0-9_-]/g, "_")}`.slice(0, 64);
}

/** Manager state of a pane `open_browser_pane`/`list_browser_panes` reported. */
function paneFrom(info: PaneInfo, instanceId: string, lastUsed: number): PaneState {
  const common = { paneId: info.paneId, instanceId, url: info.url ?? "", title: "", loading: false, lastUsed };
  return info.kind === "browser" ? { ...common, kind: "browser", cdpUrl: info.cdpUrl } : { ...common, kind: "pr", prUrl: null };
}

/** The session's Browser pane, if open. */
function browserPane(instanceId: string): BrowserPane | undefined {
  const pane = state.panes[paneIdFor(instanceId)];
  return pane?.kind === "browser" ? pane : undefined;
}

function targetKey(target: { mode: string; cdpUrl?: string | null }): string {
  return target.mode === "embedded" ? `embedded|${target.cdpUrl}` : target.mode;
}

async function setTarget(instanceId: string, target: { mode: "embedded"; cdpUrl: string } | { mode: "relay" } | { mode: "default" }): Promise<void> {
  requested.set(instanceId, targetKey(target));
  confirmed.delete(instanceId);
  try {
    await bridgeCall(instanceId, "browser.setTarget", target);
    setError(paneIdFor(instanceId), null);
  } catch (err) {
    setError(paneIdFor(instanceId), `Could not switch the OMP browser: ${errorMessage(err)}`);
  }
}

function liveSession(instanceId: string): LiveSession | undefined {
  return useSessions.getState().live.find((s) => s.instanceId === instanceId);
}

/** Brings each session's bridge target in line with its Browser pane (after reloads, bridge reconnects, restarts). */
function reconcile(live: LiveSession[]): void {
  const liveIds = new Set(live.map((s) => s.instanceId));
  // Session gone (judged only while the host is connected): free its panes and its Browser profile.
  if (host.connected) {
    for (const pane of Object.values(state.panes)) {
      if (!liveIds.has(pane.instanceId)) {
        removePane(pane.paneId);
        browserApi.close(pane.paneId, pane.kind === "browser").catch(() => undefined);
      }
    }
  }
  for (const session of live) {
    const target = session.bridge?.browser;
    if (!target) continue;
    const pending = requested.get(session.instanceId);
    if (pending === targetKey(target)) confirmed.add(session.instanceId);
    // A relay choice made elsewhere (TUI `/browser`, before a GUI reload) is respected — but not a
    // state pushed before the bridge applied our own newer request (e.g. relay toggled off).
    if (target.mode === "relay" && (pending === undefined || pending === "relay" || confirmed.has(session.instanceId))) {
      relayChosen.add(session.instanceId);
    }
    if (relayChosen.has(session.instanceId)) continue;
    const pane = browserPane(session.instanceId);
    if (pane) {
      const want = `embedded|${pane.cdpUrl}`;
      const onPane = target.mode === "embedded" && target.cdpUrl === pane.cdpUrl;
      if (!onPane && requested.get(session.instanceId) !== want) {
        void setTarget(session.instanceId, { mode: "embedded", cdpUrl: pane.cdpUrl });
      }
    } else if (target.mode === "embedded" && requested.get(session.instanceId) !== "default") {
      // Points at a pane that no longer exists (app restarted, pane evicted while the bridge was away).
      void setTarget(session.instanceId, { mode: "default" });
    }
  }
}

/** Re-adopts panes that outlived a UI reload (needs the live list), then prunes stale Browser profiles. */
async function adoptExisting(live: LiveSession[]): Promise<void> {
  const infos = await browserApi.list().catch(() => []);
  const panes = { ...state.panes };
  for (const info of infos) {
    const idFor = info.kind === "pr" ? prPaneIdFor : paneIdFor;
    const owner = live.find((s) => idFor(s.instanceId) === info.paneId);
    if (!owner) {
      // An orphan Browser pane's profile goes with it; the shared PR profile always stays.
      browserApi.close(info.paneId, info.kind === "browser").catch(() => undefined);
      continue;
    }
    panes[info.paneId] ??= paneFrom(info, owner.instanceId, 0);
  }
  emit({ ...state, panes });
  adopted = true;
  reconcile(useSessions.getState().live);
  browserApi.prune(live.map((s) => paneIdFor(s.instanceId))).catch(() => undefined);
}

let adopted = false;
/** In-flight re-adoption; pane creation waits for it so it never races a surviving pane. */
let adoption: Promise<void> | null = null;

function onSessions(live: LiveSession[]): void {
  if (adopted) reconcile(live);
  else if (!adoption && host.connected) adoption = adoptExisting(live);
}

function start(): void {
  if (started) return;
  started = true;
  void listen<PaneEvent>("browser-pane:load", ({ payload }) => {
    patchPane(payload.paneId, {
      ...(payload.url ? { url: payload.url } : {}),
      loading: payload.loading === true,
    });
  });
  void listen<PaneEvent>("browser-pane:title", ({ payload }) => {
    if (payload.title !== null) patchPane(payload.paneId, { title: payload.title });
  });
  if (useSessions.getState().loaded) onSessions(useSessions.getState().live);
  useSessions.subscribe((s, prev) => {
    if (s.loaded && (s.live !== prev.live || !prev.loaded)) onSessions(s.live);
  });
}

function subscribe(listener: () => void): () => void {
  start();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useBrowserPanes(): ManagerState {
  return useSyncExternalStore(subscribe, () => state);
}

/** Makes room in `kind`'s pool for one more pane by closing its least recently used ones. */
async function evictFor(kind: PaneKind, keepPaneId: string): Promise<void> {
  const others = Object.values(state.panes)
    .filter((p) => p.kind === kind && p.paneId !== keepPaneId)
    .sort((a, b) => a.lastUsed - b.lastUsed);
  while (others.length >= POOL_SIZE[kind]) {
    const victim = others.shift();
    if (victim) await destroyPane(victim.paneId, false);
  }
}

/** Returns the session's `kind` pane, or opens it at `bounds` (evicting within its pool) and runs `init`. */
async function openPane(
  kind: PaneKind,
  instanceId: string,
  bounds: PaneBounds,
  init: (pane: PaneState) => Promise<void>,
): Promise<PaneState | null> {
  start();
  if (adoption) await adoption;
  const paneId = kind === "pr" ? prPaneIdFor(instanceId) : paneIdFor(instanceId);
  const existing = state.panes[paneId];
  if (existing) {
    patchPane(paneId, { lastUsed: Date.now() });
    return existing;
  }
  const pending = creating.get(paneId);
  if (pending) return pending;
  const work = (async () => {
    await evictFor(kind, paneId);
    try {
      const pane = paneFrom(await browserApi.open(paneId, bounds, kind), instanceId, Date.now());
      emit({ ...state, panes: { ...state.panes, [paneId]: pane } });
      setError(paneId, null);
      await init(pane);
      return pane;
    } catch (err) {
      setError(paneId, `Could not open the ${kind === "pr" ? "PR" : "browser"} pane: ${errorMessage(err)}`);
      return null;
    } finally {
      creating.delete(paneId);
    }
  })();
  creating.set(paneId, work);
  return work;
}

/** Opens (or returns) the session's Browser pane at `bounds` and points the session's OMP browser at it. */
export function ensurePane(instanceId: string, bounds: PaneBounds): Promise<PaneState | null> {
  return openPane("browser", instanceId, bounds, async (pane) => {
    if (pane.kind === "browser" && !relayChosen.has(instanceId) && liveSession(instanceId)?.bridge) {
      await setTarget(instanceId, { mode: "embedded", cdpUrl: pane.cdpUrl });
    }
  });
}

/** Opens (or returns) the session's PR pane at `bounds`; a new one is sent to `prUrl`. Never an OMP browser target. */
export function ensurePrPane(instanceId: string, bounds: PaneBounds, prUrl: string): Promise<PaneState | null> {
  return openPane("pr", instanceId, bounds, (pane) => sendToPr(pane.paneId, prUrl));
}

/** Sends a PR pane to `prUrl`, remembered first so a concurrent follow never sends it twice. */
async function sendToPr(paneId: string, prUrl: string): Promise<void> {
  setPrUrl(paneId, prUrl);
  try {
    await browserApi.navigate(paneId, prUrl);
    setError(paneId, null);
  } catch (err) {
    setError(paneId, `Could not open the pull request: ${errorMessage(err)}`);
  }
}

/** `url` is the PR page or one of its sub-pages (`…/pull/12/files`, `?…`, `#…`; never `…/pull/123`). */
function onPrPage(url: string, prUrl: string): boolean {
  let pr = prUrl;
  try {
    pr = new URL(prUrl).href; // the webview reports normalized URLs (escaped spaces, lowercase host)
  } catch {
    // compared as is
  }
  return url === pr || (url.startsWith(pr) && ["/", "?", "#"].includes(url[pr.length]));
}

/**
 * Keeps the session's PR pane on the session's PR: it is sent to `prUrl` only when that differs from
 * the PR it was last sent to, so re-showing the tab keeps whatever page the user browsed to.
 */
export async function followPr(instanceId: string, prUrl: string): Promise<void> {
  start();
  if (adoption) await adoption;
  const pane = state.panes[prPaneIdFor(instanceId)];
  if (pane?.kind !== "pr" || pane.prUrl === prUrl) return;
  // Adopted after a UI reload (last PR unknown): still on this PR, it keeps its page; else the branch
  // moved on to another PR meanwhile.
  if (pane.prUrl === null && onPrPage(pane.url, prUrl)) setPrUrl(pane.paneId, prUrl);
  else await sendToPr(pane.paneId, prUrl);
}

/** "Back to PR": sends the session's PR pane to `prUrl` again. */
export function showPr(instanceId: string, prUrl: string): Promise<void> {
  return sendToPr(prPaneIdFor(instanceId), prUrl);
}

/**
 * Closes the session's PR pane (its branch has no PR any more); the shared profile stays. Starts the
 * manager first: after a UI reload no pane tab may have mounted to adopt the surviving pane.
 */
export async function closePrPane(instanceId: string): Promise<void> {
  const paneId = prPaneIdFor(instanceId);
  start();
  if (adoption) await adoption;
  await creating.get(paneId);
  await destroyPane(paneId, false);
}

/** Closes a pane; a Browser pane's session falls back to OMP's default browser unless relay is chosen. */
async function destroyPane(paneId: string, purge: boolean): Promise<void> {
  const pane = state.panes[paneId];
  if (!pane) return;
  removePane(paneId);
  await browserApi.close(paneId, purge).catch(() => undefined);
  if (pane.kind !== "browser") return;
  const target = liveSession(pane.instanceId)?.bridge?.browser;
  if (target?.mode === "embedded" && target.cdpUrl === pane.cdpUrl) {
    await setTarget(pane.instanceId, { mode: "default" });
  }
}

/** Shows the pane at `bounds` (physical px), or parks it offscreen (still rendering, so CDP screenshots work). */
export function placePane(paneId: string, bounds: PaneBounds | null): void {
  if (!state.panes[paneId]) return;
  const dpr = window.devicePixelRatio;
  const placed = bounds ?? { x: PARK_X, y: 0, width: Math.round(800 * dpr), height: Math.round(600 * dpr) };
  browserApi.setBounds(paneId, placed).catch(() => undefined);
}

/** "Your Chrome (relay)" toggle. Off returns the session to its embedded pane. */
export async function setRelay(instanceId: string, on: boolean): Promise<void> {
  if (on) {
    relayChosen.add(instanceId);
    await setTarget(instanceId, { mode: "relay" });
    return;
  }
  relayChosen.delete(instanceId);
  const pane = browserPane(instanceId);
  await setTarget(instanceId, pane ? { mode: "embedded", cdpUrl: pane.cdpUrl } : { mode: "default" });
}

export function navigatePane(paneId: string, input: string): Promise<void> {
  const text = input.trim();
  let url = text;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(text)) {
    url = /^[^\s/]+\.[^\s/]+|^localhost(:\d+)?(\/|$)/i.test(text)
      ? `${/^localhost|^127\./i.test(text) ? "http" : "https"}://${text}`
      : searchUrl(text);
  }
  return browserApi.navigate(paneId, url);
}
