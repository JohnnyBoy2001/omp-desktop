/** A single Monaco editor instance that swaps document models (one per open tab). */
import { useEffect, useRef } from "react";
import type { editor } from "monaco-editor";
import type { EditorDocument } from "./documents";
import { useMonaco } from "./monaco";

type Props = {
  doc: EditorDocument;
  /** Bumps when the document's model becomes available. */
  ready: boolean;
  onCursor?: (line: number, column: number) => void;
};

export function CodeEditor({ doc, ready, onCursor }: Props) {
  const monaco = useMonaco();
  const container = useRef<HTMLDivElement>(null);
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null);
  const docRef = useRef(doc);
  const cursorRef = useRef(onCursor);
  cursorRef.current = onCursor;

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
    editorRef.current = instance;
    return () => {
      const current = docRef.current;
      if (instance.getModel()) current.viewState = instance.saveViewState();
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
  }, [doc, ready, monaco]);

  return <div ref={container} className="rp-monaco" data-keyscope="local" />;
}
