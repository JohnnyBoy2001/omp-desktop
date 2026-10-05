/** Base picker of the branch scope: automatic (PR target, then the remote default) or any remote branch, per repository. */
import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, LoaderCircle } from "lucide-react";
import { errorMessage, gitApi } from "../api";
import { setBaseOverride, useBaseOverride } from "../branch";

/** Rows rendered at once; big monorepos have tens of thousands of remote branches. */
const MAX_SHOWN = 200;
const USUAL_BASE = /\/(main|master|develop)$/;

type Props = { repoRoot: string; label: string; title: string };

export function BasePicker({ repoRoot, label, title }: Props) {
  const override = useBaseOverride(repoRoot);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [branches, setBranches] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setBranches(null);
    setError(null);
    gitApi
      .remoteBranches(repoRoot)
      .then((r) => {
        if (cancelled) return;
        // Usual bases first, otherwise git's (alphabetical) order.
        setBranches([...r.branches.filter((b) => USUAL_BASE.test(b)), ...r.branches.filter((b) => !USUAL_BASE.test(b))]);
      })
      .catch((err) => !cancelled && setError(errorMessage(err)));
    const onPointerDown = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      cancelled = true;
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [open, repoRoot]);

  const choose = (base: string | null) => {
    setOpen(false);
    setQuery("");
    setBaseOverride(repoRoot, base);
  };
  const needle = query.trim().toLowerCase();
  const matches = branches?.filter((b) => b.toLowerCase().includes(needle)) ?? [];

  return (
    <div className="rp-base-picker" ref={root}>
      <button
        type="button"
        className="rp-base-btn"
        title={title}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <span>{label}</span>
        <ChevronDown size={12} />
      </button>
      {open ? (
        <div className="rp-base-menu" onKeyDown={(e) => e.key === "Escape" && setOpen(false)}>
          <input
            className="field"
            autoFocus
            spellCheck={false}
            placeholder="Filter remote branches"
            aria-label="Filter remote branches"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && matches.length > 0) choose(matches[0]);
            }}
          />
          <div className="rp-base-list" role="listbox" aria-label="Base branch">
            <button type="button" className="ctx-item" role="option" aria-selected={override === null} onClick={() => choose(null)}>
              {override === null ? <Check size={13} /> : <span className="rp-base-check" />}
              <span>Automatic</span>
              <span className="faint">PR target, else remote default</span>
            </button>
            {branches === null ? (
              error ? (
                <div className="rp-base-note rp-error">{error}</div>
              ) : (
                <div className="rp-base-note faint">
                  <LoaderCircle size={13} className="spin" /> Loading remote branches…
                </div>
              )
            ) : null}
            {matches.slice(0, MAX_SHOWN).map((b) => (
              <button key={b} type="button" className="ctx-item" role="option" aria-selected={b === override} title={b} onClick={() => choose(b)}>
                {b === override ? <Check size={13} /> : <span className="rp-base-check" />}
                <span className="rp-base-name">{b}</span>
              </button>
            ))}
            {matches.length > MAX_SHOWN ? (
              <div className="rp-base-note faint">{matches.length - MAX_SHOWN} more · type to filter</div>
            ) : null}
            {branches !== null && matches.length === 0 ? (
              <div className="rp-base-note faint">{branches.length === 0 ? "No remote branches. Fetch one first." : "No matching remote branches"}</div>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
