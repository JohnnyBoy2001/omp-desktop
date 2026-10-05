/** Lazy Monaco loader shared by the Files and Changes tabs. */
import { useEffect, useState } from "react";
import type * as MonacoNs from "monaco-editor";

export type Monaco = typeof MonacoNs;

let loaded: Monaco | null = null;
let loading: Promise<Monaco> | null = null;

export function loadMonaco(): Promise<Monaco> {
  loading ??= import("./monaco-setup").then((m) => {
    loaded = m.monaco;
    return m.monaco;
  });
  return loading;
}

/** The Monaco namespace once loaded (null while the chunk downloads). */
export function useMonaco(): Monaco | null {
  const [monaco, setMonaco] = useState<Monaco | null>(loaded);
  useEffect(() => {
    if (monaco) return;
    let cancelled = false;
    void loadMonaco().then((m) => {
      if (!cancelled) setMonaco(m);
    });
    return () => {
      cancelled = true;
    };
  }, [monaco]);
  return monaco;
}
