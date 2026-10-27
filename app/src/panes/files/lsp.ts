/**
 * Files tab code navigation through the app's language servers (`lsp_*` commands): the References panel and
 * editor notices per session, server status from `lsp-status` events, and syncing the `lsp.servers` setting to the
 * backend. Depends only on the Files root, so it works for live and previous sessions alike.
 */
import { create } from "zustand";
import { inTauri } from "../../host";
import { cwdKey, notify, useSettingsStore } from "../../state";
import { errorCode, errorMessage, lspApi } from "../api";
import type { LspLocation, LspLocations, LspOp, LspServerConfig, LspServerInfo, LspState, LspStatus } from "../api";
import { findDocument } from "../editor/documents";
import { fileName, joinPath, relativeTo } from "../paths";
import { openFileInFiles } from "./actions";
import { getPanelState } from "../store";
import type { RevealTarget } from "../editor/documents";

/** Extensions (no dot, lower case) of each built-in server; the `lsp.servers` setting can change or add to them. */
const BUILTIN_EXTENSIONS: Record<string, Record<string, true>> = {
  typescript: { ts: true, mts: true, cts: true, tsx: true, js: true, mjs: true, cjs: true, jsx: true },
  csharp: { cs: true },
};

/** Whether a configured language server handles `path` (by extension). */
export function navSupported(path: string): boolean {
  const name = path.slice(Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/")) + 1);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return false;
  const ext = name.slice(dot + 1).toLowerCase();
  const servers: LspServerConfig[] = useSettingsStore.getState().settings.lsp?.servers ?? [];
  const configured = new Map(servers.map((s) => [s.id, s]));
  for (const [id, builtin] of Object.entries(BUILTIN_EXTENSIONS)) {
    const override = configured.get(id);
    if (override?.disabled) continue;
    if (ext in (override?.extensions ?? builtin)) return true;
  }
  return servers.some((s) => !s.disabled && !(s.id in BUILTIN_EXTENSIONS) && s.extensions !== undefined && ext in s.extensions);
}

export type NavKind = "definition" | "references" | "implementation" | "fileReferences";

/** A navigation request the panel can re-run (refresh, retry after installing the server). */
export type NavQuery = {
  kind: NavKind;
  title: string;
  /** Files root (results are `inRoot` relative to it). */
  root: string;
  /** Absolute path of the queried file. */
  path: string;
  run: () => Promise<LspLocations>;
};

export type RefsPanel = {
  id: number;
  query: NavQuery;
  status: "loading" | "ready" | "error" | "missing";
  locations: LspLocation[];
  error: string | null;
  server: LspServerInfo | null;
  /** The server's project root (with `server.id`, the key of its `lsp-status` events). */
  projectRoot: string | null;
};

export type ServerActivity = { serverId: string; root: string; state: LspState; message?: string };

/** Above-editor notice of an implicit request (Go to Definition) that failed. */
export type NavNotice =
  | { kind: "missing"; server: LspServerInfo; retry: (() => void) | null }
  | { kind: "error"; message: string };

type NavStore = {
  panels: Record<string, RefsPanel | undefined>;
  notices: Record<string, NavNotice | undefined>;
  /** By `serverKey`. */
  servers: Record<string, ServerActivity>;
  /** Display names by server id (from `lsp_status`). */
  names: Record<string, string>;
};

export const useNav = create<NavStore>(() => ({ panels: {}, notices: {}, servers: {}, names: {} }));

export function serverKey(serverId: string, root: string): string {
  return `${serverId}|${cwdKey(root)}`;
}

function rememberStatus(status: LspStatus): void {
  const server = status.server;
  if (!server) return;
  useNav.setState((s) => ({
    names: { ...s.names, [server.id]: server.name },
    servers: status.root
      ? { ...s.servers, [serverKey(server.id, status.root)]: { serverId: server.id, root: status.root, state: status.state, message: status.message } }
      : s.servers,
  }));
}

let initialized = false;
let configured: Promise<void> = Promise.resolve();

/** Sends the `lsp.servers` setting to the backend (now and on change) and tracks `lsp-status` events. Idempotent. */
function initLsp(): void {
  if (initialized || !inTauri) return;
  initialized = true;
  void lspApi.onStatus((event) =>
    useNav.setState((s) => ({ servers: { ...s.servers, [serverKey(event.serverId, event.root)]: event } })),
  );
  let sent: LspServerConfig[] | undefined | null = null;
  const sync = (): Promise<void> => {
    const { loaded, settings } = useSettingsStore.getState();
    const servers = settings.lsp?.servers;
    if (!loaded || servers === sent) return Promise.resolve();
    sent = servers;
    return lspApi
      .configure(servers ?? null)
      .catch((err) => notify("error", "Invalid language server settings", errorMessage(err)));
  };
  // Requests wait for the first sync (bounded: settings may never load without the host).
  configured = new Promise<void>((resolve) => {
    const timer = window.setTimeout(resolve, 5000);
    const first = () => sync().then(() => {
      window.clearTimeout(timer);
      resolve();
    });
    if (useSettingsStore.getState().loaded) void first();
    else {
      const stop = useSettingsStore.subscribe((s) => {
        if (!s.loaded) return;
        stop();
        void first();
      });
    }
  });
  useSettingsStore.subscribe((s, prev) => {
    if (s.settings.lsp !== prev.settings.lsp) void sync();
  });
}

/** Resolves once the configured server list reached the backend. */
export function lspReady(): Promise<void> {
  initLsp();
  return configured;
}

let panelSeq = 0;

function patchPanel(sessionKey: string, id: number, patch: Partial<RefsPanel>): boolean {
  const panel = useNav.getState().panels[sessionKey];
  if (panel?.id !== id) return false;
  useNav.setState((s) => ({ panels: { ...s.panels, [sessionKey]: { ...panel, ...patch } } }));
  return true;
}

/** Results sorted by path, then position. */
function sorted(locations: LspLocation[]): LspLocation[] {
  return [...locations].sort(
    (a, b) => cwdKey(a.path).localeCompare(cwdKey(b.path)) || a.line - b.line || a.character - b.character,
  );
}

/** Runs `query` into the session's References panel (loading → results / error / install offer). */
export async function runPanelQuery(sessionKey: string, query: NavQuery): Promise<void> {
  const id = ++panelSeq;
  const panel: RefsPanel = { id, query, status: "loading", locations: [], error: null, server: null, projectRoot: null };
  useNav.setState((s) => ({ panels: { ...s.panels, [sessionKey]: panel } }));
  let server: LspServerInfo | null = null;
  try {
    await lspReady();
    const status = await lspApi.status(query.root, query.path);
    rememberStatus(status);
    server = status.server;
    if (status.state === "unsupported" || !server) {
      patchPanel(sessionKey, id, { status: "error", error: `No language server is configured for ${fileName(query.path.replace(/\\/g, "/"))}.` });
      return;
    }
    if (status.state === "missing") {
      patchPanel(sessionKey, id, { status: "missing", server });
      return;
    }
    if (!patchPanel(sessionKey, id, { server, projectRoot: status.root ?? null })) return;
    const result = await query.run();
    patchPanel(sessionKey, id, { status: "ready", locations: sorted(result.locations) });
  } catch (err) {
    if (errorCode(err) === "lsp_missing" && server) patchPanel(sessionKey, id, { status: "missing", server });
    else patchPanel(sessionKey, id, { status: "error", error: errorMessage(err) });
  }
}

/** Shows already known results (Go to Definition with several targets). */
export function showPanelResults(sessionKey: string, query: NavQuery, locations: LspLocation[]): void {
  const panel: RefsPanel = { id: ++panelSeq, query, status: "ready", locations: sorted(locations), error: null, server: null, projectRoot: null };
  useNav.setState((s) => ({ panels: { ...s.panels, [sessionKey]: panel } }));
}

export function closePanel(sessionKey: string): void {
  useNav.setState((s) => ({ panels: { ...s.panels, [sessionKey]: undefined } }));
}

const SYMBOL_TITLES: Record<"references" | "implementation", string> = {
  references: "References",
  implementation: "Implementations",
};

/** Requests in flight by `cwdKey(path)`; a close of the document waits for them (see `closeNavDocument`). */
const inflight = new Map<string, Set<Promise<unknown>>>();

function track<T>(path: string, request: Promise<T>): Promise<T> {
  const key = cwdKey(path);
  const set = inflight.get(key) ?? new Set();
  inflight.set(key, set);
  set.add(request);
  const done = () => {
    set.delete(request);
    if (set.size === 0 && inflight.get(key) === set) inflight.delete(key);
  };
  request.then(done, done);
  return request;
}

/**
 * `lsp_request` once the server settings reached the backend. It sends `path`'s editor buffer (unsaved edits
 * included) when the file is open, else null so the backend reads the file from disk. The text is read when the
 * request is sent, so a re-run never replays a buffer whose tab was closed (a "Don't save" discards it).
 */
export function requestNav(root: string, path: string, op: LspOp, line: number, character: number): Promise<LspLocations> {
  return track(
    path,
    lspReady().then(() => lspApi.request(root, path, findDocument(path)?.model?.getValue() ?? null, op, line, character)),
  );
}

/** Find All References / Go to Implementation at a 0-based position of `path`. */
export function runSymbolQuery(
  sessionKey: string,
  root: string,
  path: string,
  op: "references" | "implementation",
  line: number,
  character: number,
  word: string | null,
): void {
  const title = word ? `${SYMBOL_TITLES[op]} of '${word}'` : SYMBOL_TITLES[op];
  void runPanelQuery(sessionKey, {
    kind: op,
    title,
    root,
    path,
    run: () => requestNav(root, path, op, line, character),
  });
}

/** Files tree "Find files that use this file" for `rel` under the Files root. */
export function runFileReferences(sessionKey: string, root: string, rel: string): void {
  const path = joinPath(root, rel);
  void runPanelQuery(sessionKey, {
    kind: "fileReferences",
    title: `Files that use ${fileName(rel)}`,
    root,
    path,
    run: () =>
      track(path, lspReady().then(() => lspApi.fileReferences(root, path, findDocument(path)?.model?.getValue() ?? null))),
  });
}

/**
 * Opens absolute `path` in the session's Files tab at `target` when it is inside the Files root or already open in a
 * tab (e.g. from the Changes tab); otherwise reports that it cannot be opened there. Returns whether it opened.
 */
export function openNavTarget(sessionKey: string, root: string, path: string, target: RevealTarget): boolean {
  const key = cwdKey(path);
  const tab = getPanelState(sessionKey).files.tabs.find((t) => cwdKey(joinPath(t.root, t.path)) === key);
  if (tab) {
    openFileInFiles(sessionKey, tab.root, tab.path, target);
    return true;
  }
  const rel = relativeTo(root, path);
  if (rel === null || rel === "") {
    notify("info", "Outside the Files folder", `${path} is not under ${root}, so it cannot be opened in the Files tab.`);
    return false;
  }
  openFileInFiles(sessionKey, root, rel, target);
  return true;
}

export function setNotice(sessionKey: string, notice: NavNotice | undefined): void {
  if (useNav.getState().notices[sessionKey] === notice) return;
  useNav.setState((s) => ({ notices: { ...s.notices, [sessionKey]: notice } }));
}

/**
 * An implicit request (Go to Definition) failed: offers installing a missing server (`retry` re-runs the action
 * once installed) or shows the error, unless the same error is already shown.
 */
export async function reportNavFailure(sessionKey: string, root: string, path: string, err: unknown, retry: () => void): Promise<void> {
  if (errorCode(err) === "lsp_missing") {
    const status = await lspApi.status(root, path).catch(() => null);
    if (status) rememberStatus(status);
    if (status?.server && status.state === "missing") {
      setNotice(sessionKey, { kind: "missing", server: status.server, retry });
      return;
    }
  }
  const message = errorMessage(err);
  const current = useNav.getState().notices[sessionKey];
  if (current?.kind !== "error" || current.message !== message) setNotice(sessionKey, { kind: "error", message });
}

/**
 * The last Files editor tab of `path` closed: every server holding the document drops it. Sent once the requests
 * already issued for it have finished (one may still be starting its server and would otherwise open the closed
 * buffer afterwards), and skipped if the file was opened again meanwhile.
 */
export function closeNavDocument(path: string): void {
  if (!inTauri || !initialized || !navSupported(path)) return;
  const pending = [...(inflight.get(cwdKey(path)) ?? [])];
  void Promise.allSettled(pending)
    .then(() => (findDocument(path) ? undefined : lspApi.close(path)))
    .catch(() => {});
}

/** The most recent starting/failed server whose project contains `path` (absolute), for the status bar. */
export function activityFor(servers: Record<string, ServerActivity>, path: string): ServerActivity | null {
  let best: ServerActivity | null = null;
  for (const activity of Object.values(servers)) {
    if (activity.state !== "starting" && activity.state !== "error") continue;
    const rel = relativeTo(activity.root, path);
    if (rel === null) continue;
    if (!best || activity.root.length > best.root.length) best = activity;
  }
  return best;
}
