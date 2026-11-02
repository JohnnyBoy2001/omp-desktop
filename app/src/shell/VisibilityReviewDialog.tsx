/**
 * Model visibility review: the only place a visibility policy is approved. Opens for every new proposal (a session's
 * `desktop_models` skill tool or Settings → Models) above any other dialog, and shows exactly what Approve persists:
 * the frozen proposed policy versus the approved one it was based on, the catalog it was checked against, which models
 * of that catalog become hidden or shown again (by provider), uncertain models, current assignments that point at
 * hidden models, and how rules match models that appear later. Approve → `models.visibility.approve`; Cancel change →
 * `models.visibility.dismiss`; Later (Esc, ✕, backdrop) only closes the dialog, the proposal stays pending.
 */
import { AlertTriangle } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { HostError } from "../host";
import type { BridgeModel } from "../session/bridge";
import {
  affectedAssignments,
  approveVisibility,
  closeVisibilityReview,
  dismissVisibility,
  FAMILY_LABEL,
  fetchModelCatalog,
  hiddenKeys,
  identityKey,
  notify,
  policyChanges,
  samePolicy,
  useModelVisibility,
  useOverlay,
  useUi,
  visibilityErrorText,
} from "../state";
import type { ModelKey, VisibilityFamily, VisibilityProposal } from "../state";
import { relativeTime, shortPath } from "./format";
import { Modal } from "./Modal";

const OVERRIDE_LABEL = { hide: "Hide", keep: "Keep visible" } as const;

/** Keys grouped by provider (first-seen order), each group sorted by display name. */
export function groupByProvider<T extends ModelKey>(keys: readonly T[], nameOf: (key: T) => string): Array<[string, T[]]> {
  const groups = new Map<string, T[]>();
  for (const key of keys) groups.set(key.provider, [...(groups.get(key.provider) ?? []), key]);
  return [...groups].map(([provider, entries]) => [provider, [...entries].sort((a, b) => nameOf(a).localeCompare(nameOf(b)))]);
}

function ruleText(family: VisibilityFamily, value: number | null): string {
  return value === null ? "no rule" : `hide ${FAMILY_LABEL[family]} models before generation ${value}`;
}

function VisibilityReviewDialog({ proposalId }: { proposalId: string }) {
  const proposal = useModelVisibility((s) => s.proposals.find((entry) => entry.id === proposalId) ?? null);
  const approved = useModelVisibility((s) => s.policy);
  useOverlay(true);
  if (!proposal) return null;
  return <ReviewBody key={proposal.id} proposal={proposal} approved={approved} />;
}

function ReviewBody({ proposal, approved }: { proposal: VisibilityProposal; approved: VisibilityProposal["policy"] }) {
  const [busy, setBusy] = useState<"approve" | "dismiss" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // What the source catalog hides today, to tell newly hidden models from already hidden ones.
  const [currentHidden, setCurrentHidden] = useState<Set<string> | null>(null);
  const [currentError, setCurrentError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchModelCatalog(proposal.source.instanceId).then(
      (result) => !cancelled && setCurrentHidden(hiddenKeys(result)),
      (err: unknown) => !cancelled && setCurrentError(visibilityErrorText(err)),
    );
    return () => {
      cancelled = true;
    };
  }, [proposal.source.instanceId, approved]);

  const models = useMemo(() => {
    const byKey = new Map<string, BridgeModel>();
    for (const model of proposal.catalog.models) byKey.set(identityKey(model), model);
    return byKey;
  }, [proposal]);
  const nameOf = (key: ModelKey): string => models.get(identityKey(key))?.name ?? key.id;

  const stale = !samePolicy(proposal.basePolicy, approved);
  const changes = policyChanges(proposal.basePolicy, proposal.policy);
  const proposedHidden = hiddenKeys(proposal);
  const newlyHidden = currentHidden ? proposal.hidden.filter((key) => !currentHidden.has(identityKey(key))) : proposal.hidden;
  const stillHidden = currentHidden ? proposal.hidden.length - newlyHidden.length : 0;
  const shownAgain = currentHidden
    ? proposal.catalog.models.filter((model) => currentHidden.has(identityKey(model)) && !proposedHidden.has(identityKey(model)))
    : [];
  const affected = affectedAssignments(proposal);
  const total = proposal.catalog.models.length;

  /** Approve/Cancel: the host's `models.visibility.changed` also closes the dialog once the proposal is gone. */
  const settle = (kind: "approve" | "dismiss"): void => {
    setBusy(kind);
    setError(null);
    (kind === "approve" ? approveVisibility(proposal.id) : dismissVisibility(proposal.id)).then(closeVisibilityReview, (err: unknown) => {
      const text = visibilityErrorText(err);
      // A stale or vanished proposal is discarded by the host, which closes this dialog: report it as a notice.
      if (err instanceof HostError && (err.code === "stale_proposal" || err.code === "not_found")) {
        notify("error", "Model visibility change not applied", text);
        closeVisibilityReview();
        return;
      }
      setBusy(null);
      setError(text);
    });
  };

  const modelList = (keys: readonly ModelKey[]): ReactNode => (
    <div className="mv-groups">
      {groupByProvider(keys, nameOf).map(([provider, entries]) => (
        <div key={provider} className="mv-group">
          <div className="mv-group-head">
            {provider} <span className="mv-count">{entries.length}</span>
          </div>
          <ul className="mv-list">
            {entries.map((key) => (
              <li key={identityKey(key)}>
                <span>{nameOf(key)}</span> <code>{key.id}</code>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );

  return (
    <Modal
      title="Review model visibility change"
      onClose={closeVisibilityReview}
      width={680}
      className="mv-review"
      footer={
        <>
          <span className="mv-foot-note">Approve saves exactly this policy; nothing changes until you approve.</span>
          <button type="button" className="btn" disabled={busy !== null} onClick={() => settle("dismiss")}>
            {busy === "dismiss" ? "Cancelling…" : "Cancel change"}
          </button>
          <button
            type="button"
            className="btn"
            disabled={busy !== null}
            onClick={closeVisibilityReview}
            title="Keep it pending; review it later in Settings → Models"
          >
            Later
          </button>
          <button type="button" className="btn btn-primary" disabled={busy !== null || stale} onClick={() => settle("approve")}>
            {busy === "approve" ? "Approving…" : "Approve"}
          </button>
        </>
      }
    >
      <div className="mv-review-body">
        <p className="mv-summary">{proposal.summary || "Model visibility change"}</p>
        <p className="st-hint">
          {proposal.origin === "skill" ? "Requested by an OMP session" : proposal.origin === "gui" ? "From Settings → Models" : "Proposed"}{" "}
          {relativeTime(proposal.createdAt)} · checked against the catalog of <strong>{proposal.source.label}</strong> (
          {proposal.source.profile} profile, {shortPath(proposal.source.cwd)}).
        </p>
        {stale && (
          <div className="ns-error" role="alert">
            <AlertTriangle size={13} aria-hidden /> The approved policy changed after this was proposed, so approving it could
            undo that change. Cancel it and preview the change again.
          </div>
        )}
        {error && (
          <div className="ns-error" role="alert">
            {error}
          </div>
        )}

        <div className="st-sub">Rule changes</div>
        {changes.length === 0 ? (
          <p className="st-hint">None: the proposal equals the approved policy.</p>
        ) : (
          <ul className="mv-changes">
            {changes.map((change) =>
              change.kind === "rule" ? (
                <li key={`rule:${change.family}`}>
                  <strong>{FAMILY_LABEL[change.family]}</strong>: {ruleText(change.family, change.after)}{" "}
                  <span className="mv-was">(was: {ruleText(change.family, change.before)})</span>
                </li>
              ) : (
                <li key={`override:${identityKey(change.key)}`}>
                  <strong>{nameOf(change.key)}</strong> <code>{change.key.provider}/{change.key.id}</code>:{" "}
                  {change.after ? OVERRIDE_LABEL[change.after] : "Auto (follow rules)"}{" "}
                  <span className="mv-was">(was: {change.before ? OVERRIDE_LABEL[change.before] : "Auto"})</span>
                </li>
              ),
            )}
          </ul>
        )}

        <div className="st-sub">Scope and future models</div>
        <ul className="mv-notes">
          <li>
            App-wide in OMP Desktop: every model picker of every session, profile and project. OMP's own model settings,
            role assignments and the terminal's model picker are not changed.
          </li>
          <li>
            GPT and Claude rules also hide matching models that appear later, from any provider. A Hide or Keep exception
            applies only to that exact provider and id. Models the host cannot classify stay visible unless an exception
            hides them.
          </li>
        </ul>

        <div className="st-sub">
          In this catalog ({total} model{total === 1 ? "" : "s"})
        </div>
        {currentError && <p className="st-hint">Could not compare with what is hidden now ({currentError}).</p>}
        <p className="st-hint">
          {proposal.hidden.length} hidden under the proposal
          {currentHidden ? ` · ${newlyHidden.length} newly hidden · ${stillHidden} already hidden · ${shownAgain.length} shown again` : ""}.
        </p>
        {newlyHidden.length > 0 && (
          <details className="mv-details" open={newlyHidden.length <= 12}>
            <summary>{currentHidden ? "Newly hidden" : "Hidden"} ({newlyHidden.length})</summary>
            {modelList(newlyHidden)}
          </details>
        )}
        {shownAgain.length > 0 && (
          <details className="mv-details" open={shownAgain.length <= 12}>
            <summary>Shown again ({shownAgain.length})</summary>
            {modelList(shownAgain)}
          </details>
        )}
        {proposal.uncertain.length > 0 && (
          <details className="mv-details">
            <summary>Uncertain, stay visible ({proposal.uncertain.length})</summary>
            <p className="st-hint">The host could not tell these models' generation; rules never hide them.</p>
            <div className="mv-groups">
              {groupByProvider(proposal.uncertain, nameOf).map(([provider, entries]) => (
                <div key={provider} className="mv-group">
                  <div className="mv-group-head">
                    {provider} <span className="mv-count">{entries.length}</span>
                  </div>
                  <ul className="mv-list">
                    {entries.map((entry) => (
                      <li key={identityKey(entry)}>
                        <span>{nameOf(entry)}</span> <code>{entry.id}</code> <span className="mv-reason">{entry.reason}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </details>
        )}

        <div className="st-sub">Current assignments</div>
        {affected.length === 0 ? (
          <p className="st-hint">No session model, role or Task model of this session would point at a hidden model.</p>
        ) : (
          <>
            <p className="st-hint">
              These keep working (and role shortcuts and cycling still reach them), but pickers stop offering the model:
            </p>
            <ul className="mv-changes">
              {affected.map((entry) => (
                <li key={`${entry.what}:${identityKey(entry.model)}`}>
                  <strong>{entry.what}</strong>: {entry.name} <code>{entry.model.provider}/{entry.model.id}</code>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </Modal>
  );
}

/** Shell mount point: the review dialog for the proposal `visibilityReview` names, if any. */
export function VisibilityReview() {
  const proposalId = useUi((s) => s.visibilityReview);
  return proposalId ? <VisibilityReviewDialog key={proposalId} proposalId={proposalId} /> : null;
}
