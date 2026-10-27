/** A single Monaco editor instance that swaps document models (one per open tab). */
import { useEffect, useRef } from "react";
import type { editor } from "monaco-editor";
import type { EditorDocument } from "./documents";
import { attachNavigation } from "./lsp-monaco";
import type { NavContext } from "./lsp-monaco";
import { useMonaco } from "./monaco";

type Props = {
  doc: EditorDocument;
  /** Bumps when the document's model becomes available. */
  ready: boolean;
  /** Session panel and Files root that code navigation (definitions, references) works in. */
  nav: NavContext;
  onCursor?: (line: number, column: number) => void;
};

/** Selects and reveals the document's pending reveal request, when the editor shows its model. */
function applyReveal(instance: editor.IStandaloneCodeEditor, doc: EditorDocument): void {
  if (!doc.model || instance.getModel() !== doc.model) return;
  const target = doc.takeReveal();
  if (!target) return;
  const range = {
    startLineNumber: target.line + 1,
    startColumn: target.character + 1,
    endLineNumber: (target.endLine ?? target.line) + 1,
    endColumn: (target.endCharacter ?? target.character) + 1,
  };
  instance.setSelection(range);
  instance.revealRangeInCenterIfOutsideViewport(range);
  instance.focus();
}

export function CodeEditor({ doc, ready, nav, onCursor }: Props) {
  const monaco = useMonaco();
  const container = useRef<HTMLDivElement>(null);
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null);
  const docRef = useRef(doc);
  const cursorRef = useRef(onCursor);
  cursorRef.current = onCursor;
  const navRef = useRef(nav);
  navRef.current = nav;

  useEffect(() => {
    if (!monaco || !container.current) return;
    const fontFamily = getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim();
    const instance = monaco.editor.create(container.current, {
      model: null,
      automaticLayout: true,
      minimap: { enabled: false },
      fontSize: 13,
      fontFamily: fontFamily || undefined,
      scrollBeyondLastLine: false,
      renderWhitespace: "selection",
      fixedOverflowWidgets: true,
    });
    // Ctrl+S saves the current document.
    instance.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => void docRef.current.save());
    instance.onDidChangeCursorPosition((e) => cursorRef.current?.(e.position.lineNumber, e.position.column));
    const navigation = attachNavigation(monaco, instance, navRef);
    editorRef.current = instance;
    return () => {
      const current = docRef.current;
      if (instance.getModel()) current.viewState = instance.saveViewState();
      navigation.dispose();
      instance.dispose();
      editorRef.current = null;
    };
  }, [monaco]);

  // Swap models, remembering each document's scroll/cursor.
  useEffect(() => {
    const instance = editorRef.current;
    if (!instance) return;
    const previous = docRef.current;
    if (previous !== doc && instance.getModel() && instance.getModel() === previous.model) {
      previous.viewState = instance.saveViewState();
    }
    docRef.current = doc;
    if (!ready || !doc.model) {
      instance.setModel(null);
      return;
    }
    if (instance.getModel() !== doc.model) {
      instance.setModel(doc.model);
      if (doc.viewState) instance.restoreViewState(doc.viewState);
      const pos = instance.getPosition();
      if (pos) cursorRef.current?.(pos.lineNumber, pos.column);
    }
    instance.focus();
    applyReveal(instance, doc);
    // Later requests (e.g. a reference clicked while this file is shown) apply immediately.
    return doc.onRevealRequest(() => applyReveal(instance, doc));
  }, [doc, ready, monaco]);

  // With `fixedOverflowWidgets`, Monaco puts the context menu's shadow root in this container, outside `.monaco-editor`;
  // `monaco-component` gives it the theme's `--vscode-*` colors (scoped to `.monaco-editor, .monaco-component`).
  return <div ref={container} className="rp-monaco monaco-component" data-keyscope="local" />;
}
