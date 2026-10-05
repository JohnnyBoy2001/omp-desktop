/**
 * Embedded browser panes (one per live session, created lazily) and the OMP browser target of
 * each session. At most two panes live at once (~130 MB each): opening a third closes the least
 * recently used one, whose session falls back to OMP's default browser. Inactive panes are parked
 * outside the window rather than hidden, because a hidden WebView2 hangs CDP screenshots.
 */
import { useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { bridgeCall, host } from "../../host";
import type { LiveSession } from "../../host";
import { useSessions } from "../../state";
import { browserApi, errorMessage } from "../api";
import type { PaneBounds, PaneEvent } from "../api";

export const MAX_LIVE_PANES = 2;
const PARK_X = -20000;

export type PaneState = {
  paneId: string;
  instanceId: string;
  cdpUrl: string;
  url: string;
  title: string;
  loading: boolean;
  lastUsed: number;
};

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

function patchPane(paneId: string, patch: Partial<PaneState>): void {
  const pane = state.panes[paneId];
  if (!pane) return;
  emit({ ...state, panes: { ...state.panes, [paneId]: { ...pane, ...patch } } });
}

function removePane(paneId: string): void {
  const panes = { ...state.panes };
  delete panes[paneId];
  emit({ ...state, panes });
}

function setError(instanceId: string, message: string | null): void {
  const errors = { ...state.errors };
  if (message) errors[instanceId] = message;
  else delete errors[instanceId];
  emit({ ...state, errors });
}

/** Stable pane id (`[A-Za-z0-9_-]{1,64}`) for a session; also names its WebView2 profile dir. */
export function paneIdFor(instanceId: string): string {
  return `s-${instanceId.replace(/[^A-Za-z0-9_-]/g, "_")}`.slice(0, 64);
}

function targetKey(target: { mode: string; cdpUrl?: string | null }): string {
  return target.mode === "embedded" ? `embedded|${target.cdpUrl}` : target.mode;
}

async function setTarget(instanceId: string, target: { mode: "embedded"; cdpUrl: string } | { mode: "relay" } | { mode: "default" }): Promise<void> {
  requested.set(instanceId, targetKey(target));
  confirmed.delete(instanceId);
  try {
    await bridgeCall(instanceId, "browser.setTarget", target);
    setError(instanceId, null);
  } catch (err) {
    setError(instanceId, `Could not switch the OMP browser: ${errorMessage(err)}`);
  }
}

function liveSession(instanceId: string): LiveSession | undefined {
  return useSessions.getState().live.find((s) => s.instanceId === instanceId);
}

/** Brings each session's bridge target in line with its pane (after reloads, bridge reconnects, restarts). */
function reconcile(live: LiveSession[]): void {
  const liveIds = new Set(live.map((s) => s.instanceId));
  // Session gone (judged only while the host is connected): free its pane and profile.
  if (host.connected) {
    for (const pane of Object.values(state.panes)) {
      if (!liveIds.has(pane.instanceId)) {
        removePane(pane.paneId);
        browserApi.close(pane.paneId, true).catch(() => undefined);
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
    const pane = state.panes[paneIdFor(session.instanceId)];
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

/** Re-adopts panes that outlived a UI reload (needs the live list), then prunes stale profiles. */
async function adoptExisting(live: LiveSession[]): Promise<void> {
  const infos = await browserApi.list().catch(() => []);
  const panes = { ...state.panes };
  for (const info of infos) {
    const owner = live.find((s) => paneIdFor(s.instanceId) === info.paneId);
    if (!owner) {
      browserApi.close(info.paneId, true).catch(() => undefined);
      continue;
    }
    panes[info.paneId] ??= {
      paneId: info.paneId,
      instanceId: owner.instanceId,
      cdpUrl: info.cdpUrl,
      url: info.url ?? "",
      title: "",
      loading: false,
      lastUsed: 0,
    };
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

async function evictFor(keepPaneId: string): Promise<void> {
  const others = Object.values(state.panes)
    .filter((p) => p.paneId !== keepPaneId)
    .sort((a, b) => a.lastUsed - b.lastUsed);
  while (others.length >= MAX_LIVE_PANES) {
    const victim = others.shift();
    if (victim) await destroyPane(victim.instanceId, false);
  }
}

/** Opens (or returns) the session's pane at `bounds` and points the session's OMP browser at it. */
export async function ensurePane(instanceId: string, bounds: PaneBounds): Promise<PaneState | null> {
  start();
  if (adoption) await adoption;
  const paneId = paneIdFor(instanceId);
  const existing = state.panes[paneId];
  if (existing) {
    patchPane(paneId, { lastUsed: Date.now() });
    return existing;
  }
  const pending = creating.get(paneId);
  if (pending) return pending;
  const work = (async () => {
    await evictFor(paneId);
    try {
      const info = await browserApi.open(paneId, bounds);
      const pane: PaneState = {
        paneId,
        instanceId,
        cdpUrl: info.cdpUrl,
        url: info.url ?? "",
        title: "",
        loading: false,
        lastUsed: Date.now(),
      };
      emit({ ...state, panes: { ...state.panes, [paneId]: pane } });
      setError(instanceId, null);
      if (!relayChosen.has(instanceId) && liveSession(instanceId)?.bridge) {
        await setTarget(instanceId, { mode: "embedded", cdpUrl: pane.cdpUrl });
      }
      return pane;
    } catch (err) {
      setError(instanceId, `Could not open the browser pane: ${errorMessage(err)}`);
      return null;
    } finally {
      creating.delete(paneId);
    }
  })();
  creating.set(paneId, work);
  return work;
}

/** Closes a session's pane; its OMP browser falls back to the default unless relay is chosen. */
export async function destroyPane(instanceId: string, purge: boolean): Promise<void> {
  const paneId = paneIdFor(instanceId);
  const pane = state.panes[paneId];
  if (!pane) return;
  removePane(paneId);
  await browserApi.close(paneId, purge).catch(() => undefined);
  const target = liveSession(instanceId)?.bridge?.browser;
  if (target?.mode === "embedded" && target.cdpUrl === pane.cdpUrl) {
    await setTarget(instanceId, { mode: "default" });
  }
}

/** Shows the pane at `bounds`, or parks it offscreen (still rendering, so CDP screenshots work). */
export function placePane(paneId: string, bounds: PaneBounds | null): void {
  if (!state.panes[paneId]) return;
  const placed = bounds ?? { x: PARK_X, y: 0, width: 800, height: 600 };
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
  const pane = state.panes[paneIdFor(instanceId)];
  await setTarget(instanceId, pane ? { mode: "embedded", cdpUrl: pane.cdpUrl } : { mode: "default" });
}

export function navigatePane(paneId: string, input: string): Promise<void> {
  const text = input.trim();
  let url = text;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(text)) {
    url = /^[^\s/]+\.[^\s/]+|^localhost(:\d+)?(\/|$)/i.test(text)
      ? `${/^localhost|^127\./i.test(text) ? "http" : "https"}://${text}`
      : `https://www.bing.com/search?q=${encodeURIComponent(text)}`;
  }
  return browserApi.navigate(paneId, url);
}
