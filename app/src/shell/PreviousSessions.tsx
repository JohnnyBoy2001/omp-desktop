/** "Previous sessions": collapsed on every launch; flat newest-first list with search and paging. */
import { ChevronDown, ChevronRight, RotateCcw, Search } from "lucide-react";
import type { PreviousSession } from "../host";
import {
  baseName,
  loadMoreHistory,
  reloadHistory,
  selectSession,
  setHistoryExpanded,
  setHistoryQuery,
  useHistory,
  useSelectedSession,
} from "../state";
import { relativeTime, shortPath } from "./format";

function PreviousRow({ item, selected }: { item: PreviousSession; selected: boolean }) {
  return (
    <button
      type="button"
      className={`lp-prev-row${selected ? " is-selected" : ""}`}
      title={`${item.title ?? "Untitled session"}\n${item.cwd}\nProfile: ${item.profile}\n${new Date(item.mtime).toLocaleString()}`}
      onClick={() => selectSession({ kind: "previous", path: item.path, profile: item.profile })}
    >
      <span className="lp-prev-line">
        <span className="lp-prev-title">{item.title || "Untitled session"}</span>
        <span className="lp-prev-time">{relativeTime(item.mtime)}</span>
      </span>
      <span className="lp-prev-meta">
        <span className="lp-prev-cwd">{baseName(item.cwd) || shortPath(item.cwd)}</span>
        <span className="lp-prev-profile">{item.profile}</span>
      </span>
    </button>
  );
}

export function PreviousSessions() {
  const { expanded, query, items, total, loading, error } = useHistory();
  const selected = useSelectedSession();
  const selectedPath = selected?.kind === "previous" ? selected.path : null;

  return (
    <section className={`lp-prev${expanded ? " is-expanded" : ""}`} aria-label="Previous sessions">
      <button
        type="button"
        className="lp-section-head lp-prev-head"
        aria-expanded={expanded}
        onClick={() => setHistoryExpanded(!expanded)}
      >
        {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        <span>Previous sessions</span>
        {expanded && total > 0 && <span className="faint lp-count">{total}</span>}
      </button>
      {expanded && (
        <>
          <div className="lp-prev-search">
            <Search size={13} className="faint" />
            <input
              className="lp-prev-input"
              placeholder="Search title or folder"
              value={query}
              spellCheck={false}
              onChange={(e) => setHistoryQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && query) {
                  e.stopPropagation();
                  setHistoryQuery("");
                }
              }}
            />
          </div>
          <div className="lp-prev-list">
            {items.map((item) => (
              <PreviousRow key={item.path} item={item} selected={item.path === selectedPath} />
            ))}
            {error && (
              <div className="lp-prev-status">
                <span className="lp-error">{error}</span>
                <button type="button" className="icon-btn" title="Retry" onClick={() => void reloadHistory()}>
                  <RotateCcw size={13} />
                </button>
              </div>
            )}
            {!error && !loading && items.length === 0 && (
              <div className="lp-prev-status faint">{query ? "No matching sessions" : "No previous sessions"}</div>
            )}
            {loading && <div className="lp-prev-status faint">Loading…</div>}
            {!loading && !error && items.length < total && (
              <button type="button" className="btn btn-ghost lp-more" onClick={loadMoreHistory}>
                Load more ({total - items.length} remaining)
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}
