/**
 * Language-server navigation in the Files editor: a Definition provider (F12, Ctrl+click) backed by `lsp_request`,
 * an editor opener that shows cross-file targets in the Files tab, and the Find All References (Shift+F12) and
 * Go to Implementation (Ctrl+F12) actions whose results go to the References panel.
 *
 * Monaco's peek/hover previews need a model for each target; targets not open in the Files tab get read-only preview
 * models (bounded, evicted oldest first) so Peek Definition and the Ctrl+hover preview render real code.
 */
import type * as MonacoNs from "monaco-editor";
import type { editor, IDisposable, IPosition, IRange, languages, Uri } from "monaco-editor";
import { cwdKey } from "../../state";
import { fsApi } from "../api";
import type { LspLocation } from "../api";
import { navSupported, openNavTarget, reportNavFailure, requestNav, runSymbolQuery, setNotice, showPanelResults, useNav } from "../files/lsp";
import type { NavQuery } from "../files/lsp";
import { documentForModel, findDocument } from "./documents";

type Monaco = typeof MonacoNs;

/** Where an editor's navigation goes: the session panel and its Files root. */
export type NavContext = { sessionKey: string; root: string };
type NavRef = { current: NavContext };

const contexts = new WeakMap<editor.ICodeEditor, NavRef>();
/** The Files editor focused last (peek editors inside it have no context of their own). */
let lastContext: NavRef | null = null;

const MAX_PREVIEWS = 30;
const MAX_PREVIEW_FILES = 20;
/** Preview models by URI string, oldest first. */
const previews = new Map<string, { model: editor.ITextModel; path: string }>();

/** A multi-target definition result, shown in the panel when Monaco navigates to one of its targets. */
let lastDefinition: { at: number; sessionKey: string; query: NavQuery; locations: LspLocation[] } | null = null;
const LAST_DEFINITION_MS = 30_000;
/** The latest definition request (Ctrl+hover then click ask for the same word). */
let definitionCache: { key: string; at: number; promise: Promise<LspLocation[]> } | null = null;
const DEFINITION_CACHE_MS = 10_000;

/**
 * When the user last asked for a definition explicitly: F12 or Ctrl/Cmd+click in any editor (peeks included), or a
 * Files editor's context menu until the mouse moves over that editor again. Monaco also asks the Definition provider
 * for the Ctrl+hover link preview; only explicit requests report failures (missing server, errors).
 */
let explicitAt = 0;
let explicitMenu = false;
const EXPLICIT_MS = 3000;

/** Absolute path of a document or preview model; null for any other model (diffs, peeks of unknown files). */
function modelPath(model: editor.ITextModel): string | null {
  return documentForModel(model)?.absPath ?? previews.get(model.uri.toString())?.path ?? null;
}

function contextFor(monaco: Monaco, model: editor.ITextModel): NavContext | null {
  for (const ed of monaco.editor.getEditors()) {
    const ref = ed.getModel() === model ? contexts.get(ed) : undefined;
    if (ref) return ref.current;
  }
  return lastContext?.current ?? null;
}

/** The model URI for absolute `path`: the open document's or preview's, else a `file:` URI. */
function uriFor(monaco: Monaco, path: string): Uri {
  const model = findDocument(path)?.model;
  if (model) return model.uri;
  for (const preview of previews.values()) if (cwdKey(preview.path) === cwdKey(path)) return preview.model.uri;
  return monaco.Uri.file(path);
}

function toRange(l: LspLocation): IRange {
  return { startLineNumber: l.line + 1, startColumn: l.character + 1, endLineNumber: l.endLine + 1, endColumn: l.endCharacter + 1 };
}

/** Creates preview models for result files that have none (skipped for large result sets). */
async function ensurePreviews(monaco: Monaco, locations: LspLocation[]): Promise<void> {
  const paths = [...new Map(locations.map((l) => [cwdKey(l.path), l.path])).values()];
  if (paths.length > MAX_PREVIEW_FILES) return;
  await Promise.all(
    paths.map(async (path) => {
      if (findDocument(path)?.model) return;
      const uri = monaco.Uri.file(path);
      if (monaco.editor.getModel(uri)) return;
      const cut = path.lastIndexOf("\\");
      const content = await fsApi.read(path.slice(0, cut), path.slice(cut + 1)).catch(() => null);
      if (content?.kind !== "text" || monaco.editor.getModel(uri) || findDocument(path)?.model) return;
      const model = monaco.editor.createModel(content.text, undefined, uri);
      const key = uri.toString();
      previews.set(key, { model, path });
      model.onWillDispose(() => previews.delete(key));
      for (const [oldKey, old] of previews) {
        if (previews.size <= MAX_PREVIEWS) break;
        previews.delete(oldKey);
        old.model.dispose();
      }
    }),
  );
}

function definitionProvider(monaco: Monaco): languages.DefinitionProvider {
  return {
    async provideDefinition(model, position) {
      const path = modelPath(model);
      if (!path || !navSupported(path)) return null;
      const ctx = contextFor(monaco, model);
      if (!ctx) return null;
      const line = position.lineNumber - 1;
      const character = position.column - 1;
      const explicit = explicitMenu || Date.now() - explicitAt < EXPLICIT_MS;
      explicitMenu = false;
      const wordStart = model.getWordAtPosition(position)?.startColumn ?? position.column;
      const key = `${model.uri.toString()}|${model.getVersionId()}|${position.lineNumber}|${wordStart}|${ctx.root}`;
      let promise = definitionCache && definitionCache.key === key && Date.now() - definitionCache.at < DEFINITION_CACHE_MS ? definitionCache.promise : null;
      if (!promise) {
        const request = requestNav(ctx.root, path, "definition", line, character).then((r) => r.locations);
        promise = request;
        definitionCache = { key, at: Date.now(), promise: request };
        request.catch(() => {
          if (definitionCache?.promise === request) definitionCache = null;
        });
      }
      let locations: LspLocation[];
      try {
        locations = await promise;
      } catch (err) {
        if (!explicit) return null;
        const retry = () => {
          const ed = monaco.editor.getEditors().find((e) => e.getModel() === model && contexts.has(e));
          if (!ed) return;
          ed.setPosition(position);
          ed.focus();
          explicitAt = Date.now();
          ed.trigger("lsp", "editor.action.revealDefinition", null);
        };
        void reportNavFailure(ctx.sessionKey, ctx.root, path, err, retry);
        return null;
      }
      if (useNav.getState().notices[ctx.sessionKey]) setNotice(ctx.sessionKey, undefined);
      if (locations.length === 0) return null;
      const word = model.getWordAtPosition(position)?.word;
      lastDefinition =
        locations.length > 1
          ? {
              at: Date.now(),
              sessionKey: ctx.sessionKey,
              locations,
              query: {
                kind: "definition",
                title: word ? `Definitions of '${word}'` : "Definitions",
                root: ctx.root,
                path,
                run: () => requestNav(ctx.root, path, "definition", line, character),
              },
            }
          : null;
      await ensurePreviews(monaco, locations);
      return locations.map((l) => ({ uri: uriFor(monaco, l.path), range: toRange(l) }));
    },
  };
}

/** Absolute path behind a navigation target URI (an open/preview model, else a `file:` URI). */
function pathForUri(monaco: Monaco, resource: Uri): string | null {
  const model = monaco.editor.getModel(resource);
  const known = model ? modelPath(model) : null;
  if (known) return known;
  if (resource.scheme !== "file") return null;
  return resource.fsPath.replace(/\//g, "\\").replace(/^([a-z]):/, (_, d: string) => `${d.toUpperCase()}:`);
}

function isRange(value: IRange | IPosition): value is IRange {
  return "startLineNumber" in value;
}

/** Cross-file jumps (definition targets, peek double-clicks) open in the Files tab; out-of-root ones are reported. */
function editorOpener(monaco: Monaco): editor.ICodeEditorOpener {
  return {
    openCodeEditor(source, resource, selectionOrPosition) {
      const path = pathForUri(monaco, resource);
      const ctx = contexts.get(source)?.current ?? lastContext?.current;
      if (!path || !ctx) return false;
      const multi = lastDefinition;
      lastDefinition = null;
      if (multi && Date.now() - multi.at < LAST_DEFINITION_MS && multi.locations.some((l) => cwdKey(l.path) === cwdKey(path))) {
        showPanelResults(multi.sessionKey, multi.query, multi.locations);
      }
      const at = selectionOrPosition ?? { lineNumber: 1, column: 1 };
      const target = isRange(at)
        ? { line: at.startLineNumber - 1, character: at.startColumn - 1, endLine: at.endLineNumber - 1, endCharacter: at.endColumn - 1 }
        : { line: at.lineNumber - 1, character: at.column - 1 };
      openNavTarget(ctx.sessionKey, ctx.root, path, target);
      return true;
    },
  };
}

let installed = false;

/**
 * Registers the Definition provider and editor opener once (the bundled TS worker's are off, see monaco-setup), and
 * the capture listeners that mark explicit definition requests (`explicitAt`).
 */
function install(monaco: Monaco): void {
  if (installed) return;
  installed = true;
  const selector = ["typescript", "javascript", "csharp"].map((language) => ({ language, scheme: "file" }));
  monaco.languages.registerDefinitionProvider(selector, definitionProvider(monaco));
  monaco.editor.registerEditorOpener(editorOpener(monaco));
  // Monaco also binds Ctrl+F12 to Go to Definition in browsers (where F12 opens dev tools); here Ctrl+F12 is Go to
  // Implementation, as in VS Code, and Go to Definition is F12 only.
  monaco.editor.addKeybindingRule({ keybinding: monaco.KeyMod.CtrlCmd | monaco.KeyCode.F12, command: "-editor.action.revealDefinition" });
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "F12") explicitAt = Date.now();
    },
    true,
  );
  window.addEventListener(
    "pointerdown",
    (e) => {
      if (e.ctrlKey || e.metaKey) explicitAt = Date.now();
    },
    true,
  );
}

function runSymbolAction(monaco: Monaco, ed: editor.ICodeEditor, op: "references" | "implementation"): void {
  const model = ed.getModel();
  const position = ed.getPosition();
  if (!model || !position) return;
  const path = modelPath(model);
  const ctx = contexts.get(ed)?.current ?? contextFor(monaco, model);
  if (!path || !ctx) return;
  const word = model.getWordAtPosition(position)?.word ?? null;
  runSymbolQuery(ctx.sessionKey, ctx.root, path, op, position.lineNumber - 1, position.column - 1, word);
}

/** Wires a Files editor to code navigation; `nav.current` is read at each use. */
export function attachNavigation(monaco: Monaco, ed: editor.IStandaloneCodeEditor, nav: NavRef): IDisposable {
  install(monaco);
  contexts.set(ed, nav);
  lastContext ??= nav;
  // Several definitions go to the References panel (see the opener) instead of Monaco's peek.
  ed.updateOptions({ gotoLocation: { multipleDefinitions: "goto", multipleImplementations: "goto", multipleReferences: "goto" } });
  const supported = ed.createContextKey<boolean>("ompNavSupported", false);
  const update = () => {
    const model = ed.getModel();
    const path = model ? modelPath(model) : null;
    supported.set(path !== null && navSupported(path));
  };
  update();
  const disposables: IDisposable[] = [
    ed.onDidChangeModel(update),
    ed.onDidFocusEditorWidget(() => {
      lastContext = nav;
      update();
    }),
    // The menu's Go to Definition is explicit; hovering the text again afterwards is a link preview again.
    ed.onContextMenu(() => {
      explicitMenu = true;
    }),
    ed.onMouseMove((e) => {
      if (e.target.type === monaco.editor.MouseTargetType.CONTENT_TEXT) explicitMenu = false;
    }),
    ed.addAction({
      id: "omp.lsp.goToImplementation",
      label: "Go to Implementation",
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.F12],
      precondition: "ompNavSupported",
      contextMenuGroupId: "navigation",
      contextMenuOrder: 1.25,
      run: (target) => runSymbolAction(monaco, target, "implementation"),
    }),
    ed.addAction({
      id: "omp.lsp.findAllReferences",
      label: "Find All References",
      keybindings: [monaco.KeyMod.Shift | monaco.KeyCode.F12],
      precondition: "ompNavSupported",
      contextMenuGroupId: "navigation",
      contextMenuOrder: 1.45,
      run: (target) => runSymbolAction(monaco, target, "references"),
    }),
  ];
  return {
    dispose() {
      for (const d of disposables) d.dispose();
      contexts.delete(ed);
      if (lastContext === nav) lastContext = null;
    },
  };
}
