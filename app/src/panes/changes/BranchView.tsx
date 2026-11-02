/** Branch scope of the Changes tab: every file the pull request will contain, diffed against the merge base. */
import { useCallback, useRef } from "react";
import type { KeyboardEvent } from "react";
import { CircleCheck, CloudDownload, FileCode2, LoaderCircle, TriangleAlert } from "lucide-react";
import type { BaseSource, BranchChanges } from "../api";
import { branchFor, fetchTarget, openPr } from "../branch";
import type { BranchSnapshot } from "../branch";
import { branchStatusCode } from "../gitStatus";
import { PaneEmpty } from "../PaneEmpty";
import { useBranchReview } from "../review";
import type { ReviewPathState } from "../reviewCore";
import type { ChangeViewMode } from "../store";
import { BasePicker } from "./BasePicker";
import { DiffView } from "./DiffView";
import { openExternal } from "../../session/links";

type Props = {
  repoRoot: string;
  branch: BranchSnapshot;
  selected: string | null;
  onSelect: (path: string) => void;
  onOpen: (path: string) => void;
  onShowUncommitted: () => void;
  view: ChangeViewMode;
  onViewChange: (view: ChangeViewMode) => void;
};

const SOURCE_LABEL: Record<BaseSource, string> = {
  override: "picked base",
  pullRequest: "pull request target",
  remoteHead: "remote default branch",
  default: "fallback base",
};

function FetchButton({ repoRoot, branch }: { repoRoot: string; branch: BranchSnapshot }) {
  const target = fetchTarget(branch.changes);
  const slash = target?.indexOf("/") ?? -1;
  return (
    <button
      type="button"
      className="btn btn-ghost rp-fetch-btn"
      disabled={!target || branch.fetching}
      title={
        target
          ? `Download the latest ${target} (git fetch ${target.slice(0, slash)} ${target.slice(slash + 1)} --no-tags)`
          : "No base branch to fetch"
      }
      onClick={() => void branchFor(repoRoot).fetch()}
    >
      {branch.fetching ? <LoaderCircle size={13} className="spin" /> : <CloudDownload size={13} />}
      Fetch
    </button>
  );
}

function PrLink({ branch }: { branch: BranchSnapshot }) {
  const pr = openPr(branch.pr);
  if (pr) {
    return (
      <a
        className="rp-pr-link"
        href={pr.url}
        title={`${pr.title} (${pr.headBranch} → ${pr.baseBranch})`}
        onClick={(e) => {
          e.preventDefault();
          openExternal(pr.url);
        }}
      >
        PR #{pr.number}
      </a>
    );
  }
  if (branch.prLoading) return <span className="faint" title="Looking up the pull request…">PR…</span>;
  if (branch.pr?.note) return <span className="faint" title={branch.pr.note}>no PR info</span>;
  return null;
}

function totals(changes: BranchChanges): string {
  let added = 0;
  let deleted = 0;
  for (const f of changes.files) {
    added += f.added ?? 0;
    deleted += f.deleted ?? 0;
  }
  const files = `${changes.total} file${changes.total === 1 ? "" : "s"}`;
  return changes.statsSkipped ? files : `${files} · +${added} −${deleted}`;
}

const UNAVAILABLE_REASON = {
  binary: "Binary file — Viewed is unavailable",
  tooLarge: "Oversized file — Viewed is unavailable",
  symlink: "Symbolic link — Viewed is unavailable",
  submodule: "Submodule or nested repository — Viewed is unavailable",
} as const;

function reviewLabel(state: ReviewPathState | undefined): string | null {
  if (state?.identity?.kind === "unavailable") return UNAVAILABLE_REASON[state.identity.reason];
  if (state?.status === "checking") return "Checking Viewed content…";
  if (state?.status === "verifyError") return `Couldn't verify Viewed content: ${state.error}`;
  if (state?.status === "viewed") return "Viewed";
  if (state?.changed) return "Changed since viewed";
  return null;
}

export function BranchView({ repoRoot, branch, selected, onSelect, onOpen, onShowUncommitted, view, onViewChange }: Props) {
  const controller = branchFor(repoRoot);
  const { changes } = branch;
  const entry = changes?.files.find((f) => f.path === selected) ?? changes?.files[0] ?? null;
  const review = useBranchReview(repoRoot, branch, entry?.path ?? null);
  const selectedPath = useRef(entry?.path ?? null);
  selectedPath.current = entry?.path ?? null;
  const onCollapsedChange = useCallback((collapsed: boolean) => {
    if (selectedPath.current) review.setCollapsed(selectedPath.current, collapsed);
  }, [review.setCollapsed]);
  const onChanged = useCallback(() => controller.refresh(), [controller]);
  if (!changes) {
    return branch.error ? (
      <PaneEmpty
        icon={<TriangleAlert size={22} />}
        title="Couldn't compare with the base"
        actions={<button type="button" className="btn" onClick={() => controller.refresh()}>Try again</button>}
      >
        {branch.error}
      </PaneEmpty>
    ) : (
      <PaneEmpty icon={<LoaderCircle size={22} className="spin" />} title="Comparing with the base branch…" />
    );
  }
  const base = changes.base;
  const files = changes.files;
  const selectedReview = entry ? review.snapshot.paths[entry.path] : undefined;
  const selectedReason = reviewLabel(selectedReview);
  const headerActions = entry ? (
    <>
      {selectedReason && selectedReview?.status !== "viewed" ? <span className="rp-review-notice">{selectedReason}</span> : null}
      {selectedReview?.status === "verifyError" ? (
        <button type="button" className="btn btn-ghost" onClick={() => review.retry(entry.path)}>Retry check</button>
      ) : null}
      <button
        type="button"
        className="btn btn-ghost rp-review-toggle"
        aria-pressed={selectedReview?.marked ?? false}
        disabled={!selectedReview?.marked && !review.canMark(entry.path)}
        title={selectedReview?.marked ? "Unmark Viewed and show code" : selectedReason ?? "Mark the displayed content Viewed and hide code"}
        onClick={() => selectedReview?.marked ? review.unmark(entry.path) : review.mark(entry.path)}
      >
        <CircleCheck size={13} /> Viewed
      </button>
    </>
  ) : null;
  const baseLabel = base?.name ?? changes.requestedMissing ?? "Pick a base";
  const baseTitle = base
    ? `Comparing with ${base.name} (${SOURCE_LABEL[base.source]}) from merge base ${base.mergeBase.slice(0, 10)}. Click to change the base.`
    : "Choose the branch to compare with";

  return (
    <>
      <div className="rp-toolbar rp-base-bar">
        <span className="faint">vs</span>
        <BasePicker repoRoot={repoRoot} label={baseLabel} title={baseTitle} />
        <PrLink branch={branch} />
        {base ? (
          <span className="faint rp-mono" title={`Merge base ${base.mergeBase}`}>
            {base.mergeBase.slice(0, 7)}
          </span>
        ) : null}
        <span className="rp-spacer" />
        <FetchButton repoRoot={repoRoot} branch={branch} />
      </div>
      {changes.requestedMissing && base ? (
        <div className="rp-banner rp-banner-warn">
          <span>
            {changes.requestedMissing} isn't available locally, so this compares with {base.name}. Fetch it to compare against it.
          </span>
        </div>
      ) : null}
      {branch.fetchError ? (
        <div className="rp-banner rp-banner-error">
          <span>{branch.fetchError}</span>
          <button type="button" className="btn btn-ghost" onClick={() => controller.dismissFetchError()}>
            Dismiss
          </button>
        </div>
      ) : null}
      {branch.error ? <div className="rp-banner rp-banner-error">{branch.error}</div> : null}
      {review.snapshot.notice ? (
        <div className="rp-banner rp-banner-warn" role="status">
          <span>{review.snapshot.notice}</span>
          <button type="button" className="btn btn-ghost" onClick={review.dismissNotice}>Dismiss</button>
        </div>
      ) : null}
      {changes.problem ? (
        <PaneEmpty
          icon={<TriangleAlert size={22} />}
          title={changes.problem.code === "unborn" ? "No commits yet" : "Can't compare with a base"}
          actions={
            <button type="button" className="btn" onClick={onShowUncommitted}>
              Show uncommitted changes
            </button>
          }
        >
          {changes.problem.message}
        </PaneEmpty>
      ) : files.length === 0 ? (
        <PaneEmpty icon={<CircleCheck size={22} />} title={`No changes vs ${base?.name ?? "the base"}`}>
          The branch and its working tree match the merge base. Commits and edits made here show up as the pull request's
          changes.
        </PaneEmpty>
      ) : (
        <>
          <div className="rp-change-list" role="list" aria-label="Files changed on this branch">
            <div className="rp-change-summary faint" role="presentation">
              {totals(changes)}
              <span className="rp-review-progress" role="status">
                {review.snapshot.viewed} of {files.length} viewed
                {review.snapshot.checking ? ` · ${review.snapshot.checking} checking` : ""}
                {review.snapshot.errors ? ` · ${review.snapshot.errors} couldn't verify` : ""}
                {changes.truncated ? ` · first ${files.length} of ${changes.total}` : ""}
              </span>
            </div>
            {files.map((f, index) => {
              const code = branchStatusCode(f);
              const slash = f.path.lastIndexOf("/");
              const state = review.snapshot.paths[f.path];
              const label = reviewLabel(state) ?? (f.submodule ? UNAVAILABLE_REASON.submodule : f.binary ? UNAVAILABLE_REASON.binary : null);
              const select = () => { review.reopen(f.path); onSelect(f.path); };
              const navigate = (event: KeyboardEvent<HTMLButtonElement>) => {
                const next = event.key === "ArrowDown" ? Math.min(index + 1, files.length - 1)
                  : event.key === "ArrowUp" ? Math.max(index - 1, 0)
                  : event.key === "Home" ? 0 : event.key === "End" ? files.length - 1 : null;
                if (next === null) return;
                event.preventDefault();
                review.reopen(files[next].path);
                onSelect(files[next].path);
                event.currentTarget.parentElement?.parentElement?.querySelectorAll<HTMLButtonElement>(".rp-change-select")[next]?.focus();
              };
              return (
                <div
                  key={`${f.path}|${f.origPath ?? ""}`}
                  className={`rp-change-row${f === entry ? " active" : ""}`}
                  role="listitem"
                  title={f.origPath ? `${f.origPath} → ${f.path}` : f.path}
                >
                  <button
                    type="button"
                    className="rp-change-select"
                    aria-current={f === entry ? "true" : undefined}
                    aria-label={`${f.path}, ${code.label}${label ? `, ${label}` : ""}`}
                    onClick={select}
                    onKeyDown={navigate}
                  >
                  <span className={`rp-status-letter tone-${code.tone}`} title={code.label}>{code.letter}</span>
                  <span className="rp-change-name">{f.path.slice(slash + 1)}</span>
                  <span className="rp-change-dir faint">{slash > 0 ? f.path.slice(0, slash) : ""}</span>
                  {label ? (
                    <span className={`rp-review-state${state?.status === "viewed" ? " tone-success" : " faint"}`} title={label} aria-label={label}>
                      {state?.status === "viewed" ? <CircleCheck size={13} />
                        : state?.status === "checking" ? <LoaderCircle size={13} className="spin" />
                        : state?.status === "verifyError" || state?.changed ? <TriangleAlert size={13} /> : null}
                      {state?.status !== "viewed" && state?.status !== "checking" ? <span>{state?.status === "verifyError" ? "Couldn't verify" : state?.changed ? "Changed since viewed" : label}</span> : null}
                    </span>
                  ) : null}
                  <span className="rp-change-stat">
                    {f.binary ? (
                      <span className="faint">binary</span>
                    ) : f.added !== null || f.deleted !== null ? (
                      <>
                        <span className="tone-success">+{f.added ?? 0}</span> <span className="tone-danger">−{f.deleted ?? 0}</span>
                      </>
                    ) : null}
                  </span>
                  </button>
                  {state?.status === "verifyError" ? (
                    <button type="button" className="btn btn-ghost" aria-label={`Retry verification for ${f.path}`} onClick={() => review.retry(f.path)}>Retry</button>
                  ) : null}
                  <button
                    type="button"
                    className="icon-btn"
                    title={f.status === "D" ? "Deleted on this branch" : "Open in Files"}
                    disabled={f.status === "D"}
                    aria-label={f.status === "D" ? `${f.path}, deleted on this branch` : `Open ${f.path} in Files`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpen(f.path);
                    }}
                  >
                    <FileCode2 size={13} />
                  </button>
                </div>
              );
            })}
            {changes.truncated ? (
              <div className="rp-change-row faint">
                Showing the first {files.length} of {changes.total} files.
              </div>
            ) : null}
            {changes.statsSkipped ? <div className="rp-change-row faint">Line counts skipped: too many files.</div> : null}
          </div>
          {entry && base ? (
            entry.submodule ? (
              <div className="rp-empty">
                <p>{entry.path} is a submodule or nested repository; open it to see its changes.</p>
                <span className="rp-review-notice">{UNAVAILABLE_REASON.submodule}</span>
                <button type="button" className="btn btn-ghost rp-review-toggle" aria-pressed={false} disabled><CircleCheck size={13} /> Viewed</button>
              </div>
            ) : (
              <DiffView
                key={`${review.context}|${entry.path}|${base.mergeBase}`}
                repoRoot={repoRoot}
                path={entry.path}
                origPath={entry.origPath}
                source={{ kind: "branch", mergeBase: base.mergeBase, status: entry.status }}
                refreshKey={branch.generation}
                onChanged={onChanged}
                view={view}
                onViewChange={onViewChange}
                headerActions={headerActions}
                collapsed={selectedReview?.collapsed ?? false}
                onCollapsedChange={onCollapsedChange}
                reviewEpoch={selectedReview?.epoch ?? 0}
                onReviewStateChange={review.onReviewStateChange}
              />
            )
          ) : null}
        </>
      )}
    </>
  );
}
