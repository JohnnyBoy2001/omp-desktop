/**
 * Settings → Models: the visual manager of app-wide model visibility. Edits a draft of the approved policy — a minimum
 * generation per family (GPT, Claude; empty = no rule) and Auto/Hide/Keep per exact provider/id — previews it against
 * one live session's catalog (`models.visibility.preview`; the approved state via `models.catalog`), lists hidden and
 * uncertain models and exceptions for models outside that catalog, and lists pending proposals. "Review & approve"
 * proposes the draft (`models.visibility.propose`), which opens the review dialog; nothing persists before Approve.
 */
import { EyeOff } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { LiveSession } from "../host";
import type { BridgeModel } from "../session/bridge";
import {
  type CatalogResult,
  canonicalPolicy,
  EMPTY_POLICY,
  FAMILIES,
  FAMILY_LABEL,
  fetchModelCatalog,
  hiddenKeys,
  identityKey,
  openVisibilityReview,
  previewVisibility,
  proposeVisibility,
  samePolicy,
  selectedLiveSession,
  sessionTitle,
  useLiveSessions,
  useModelVisibility,
  useUi,
  uncertainReasons,
  visibilityErrorText,
  type VisibilityFamily,
  type VisibilityOverride,
  type VisibilityPolicy,
} from "../state";
import { relativeTime } from "./format";
import { groupByProvider } from "./VisibilityReviewDialog";

type Choice = "auto" | "hide" | "keep";
type View = "all" | "hidden" | "uncertain" | "exceptions";

const RULE_HINT: Record<VisibilityFamily, string> = {
  gpt: "e.g. 5 hides GPT-4 models",
  claude: "e.g. 4 hides Claude 3.x models",
};

const PREVIEW_DEBOUNCE_MS = 250;

/** Rule field text → minimum generation; null = empty (no rule); NaN = invalid. */
function parseGeneration(text: string): number | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  return /^[1-9]\d*$/.test(trimmed) ? Number(trimmed) : Number.NaN;
}

function ruleTexts(policy: VisibilityPolicy): Record<VisibilityFamily, string> {
  const texts = { gpt: "", claude: "" };
  for (const rule of policy.rules) texts[rule.family] = String(rule.minimumGeneration);
  return texts;
}

export function ModelVisibilityTab() {
  const { policy, proposals, policyError, loadError, loaded } = useModelVisibility();
  const live = useLiveSessions();
  const sources = useMemo(() => live.filter((session) => session.bridge !== null), [live]);
  const requested = useUi((s) => s.modelSource);
  const [sourceId, setSourceId] = useState<string | null>(
    () => requested ?? selectedLiveSession()?.instanceId ?? null,
  );
  const source: LiveSession | null =
    sources.find((session) => session.instanceId === sourceId) ?? sources[0] ?? null;

  // The draft: rule field texts (may be mid-typing/invalid) and exact exceptions, started from `base`.
  const [base, setBase] = useState<VisibilityPolicy>(policy);
  const [rules, setRules] = useState<Record<VisibilityFamily, string>>(() => ruleTexts(policy));
  const [overrides, setOverrides] = useState<VisibilityOverride[]>(policy.overrides);

  const generations = { gpt: parseGeneration(rules.gpt), claude: parseGeneration(rules.claude) };
  const invalid = FAMILIES.filter((family) => Number.isNaN(generations[family]));
  const draft: VisibilityPolicy = canonicalPolicy({
    v: 1,
    rules: FAMILIES.flatMap((family) => {
      const value = generations[family];
      return value === null || Number.isNaN(value) ? [] : [{ family, minimumGeneration: value }];
    }),
    overrides,
  });
  const draftKey = JSON.stringify(draft);
  const dirty = !samePolicy(draft, policy);

  const resetDraft = (next: VisibilityPolicy): void => {
    setBase(next);
    setRules(ruleTexts(next));
    setOverrides(next.overrides);
  };

  // An approval (here or elsewhere) adopts the new policy unless there are unrelated unsaved edits.
  const outdatedDraft = !samePolicy(base, policy);
  useEffect(() => {
    if (!outdatedDraft) return;
    if (samePolicy(draft, base) || samePolicy(draft, policy)) resetDraft(policy);
    // `draft` is derived each render; the approved policy is what changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [policy, outdatedDraft]);

  // Preview of the draft against the source catalog (the approved state when unchanged), debounced.
  const [latest, setPreview] = useState<CatalogResult | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const request = useRef(0);
  const instanceId = source?.instanceId ?? null;
  // A result for another session (just switched away from) is never shown as this one's.
  const preview = latest?.source.instanceId === instanceId ? latest : null;
  useEffect(() => {
    if (instanceId === null || invalid.length > 0) return;
    const id = ++request.current;
    const timer = window.setTimeout(() => {
      (dirty ? previewVisibility(instanceId, draft) : fetchModelCatalog(instanceId)).then(
        (result) => {
          if (id !== request.current) return;
          setPreview(result);
          setPreviewError(null);
        },
        (err: unknown) => id === request.current && setPreviewError(visibilityErrorText(err)),
      );
    }, PREVIEW_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
    // `draftKey` stands for `draft`/`dirty`; `policy` re-reads the approved state after an approval.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instanceId, draftKey, policy, invalid.length]);

  const [query, setQuery] = useState("");
  const [view, setView] = useState<View>("all");
  const [proposing, setProposing] = useState(false);
  const [proposeError, setProposeError] = useState<string | null>(null);

  const catalogModels = preview?.catalog.models ?? [];
  const hidden = useMemo(() => hiddenKeys(preview), [preview]);
  const uncertain = useMemo(() => uncertainReasons(preview), [preview]);
  const overrideByKey = new Map(overrides.map((entry) => [identityKey(entry), entry.visibility]));
  const inCatalog = new Set(catalogModels.map(identityKey));
  const foreignOverrides = preview ? overrides.filter((entry) => !inCatalog.has(identityKey(entry))) : [];

  const needle = query.trim().toLowerCase();
  const shown = catalogModels.filter((model) => {
    const key = identityKey(model);
    if (view === "hidden" && !hidden.has(key)) return false;
    if (view === "uncertain" && !uncertain.has(key)) return false;
    if (view === "exceptions" && !overrideByKey.has(key)) return false;
    return !needle || `${model.name} ${model.provider} ${model.id}`.toLowerCase().includes(needle);
  });
  const counts: Record<View, number> = {
    all: catalogModels.length,
    hidden: hidden.size,
    uncertain: uncertain.size,
    exceptions: catalogModels.filter((model) => overrideByKey.has(identityKey(model))).length,
  };

  const setChoice = (model: BridgeModel, choice: Choice): void => {
    setOverrides((current) => {
      const rest = current.filter((entry) => entry.provider !== model.provider || entry.id !== model.id);
      return choice === "auto" ? rest : [...rest, { provider: model.provider, id: model.id, visibility: choice }];
    });
  };

  const review = (): void => {
    if (!instanceId) return;
    setProposing(true);
    setProposeError(null);
    proposeVisibility(instanceId, draft, "Edited in Desktop Settings → Models")
      .catch((err: unknown) => setProposeError(visibilityErrorText(err)))
      .finally(() => setProposing(false));
  };

  const statusOf = (model: BridgeModel): { text: string; hidden: boolean } => {
    const key = identityKey(model);
    const choice = overrideByKey.get(key);
    if (choice === "hide") return { text: "Hidden (exception)", hidden: true };
    if (choice === "keep") return { text: "Kept visible (exception)", hidden: false };
    if (hidden.has(key)) return { text: "Hidden by rule", hidden: true };
    const reason = uncertain.get(key);
    if (reason !== undefined) return { text: `Uncertain, stays visible: ${reason}`, hidden: false };
    return { text: "Visible", hidden: false };
  };

  return (
    <div className="st-view mv-manager">
      <div className="st-page-head">
        <div>
          <h1 className="st-page-title">Model visibility</h1>
          <p className="st-page-desc">
            Choose which models OMP Desktop pickers offer — model hub, model switcher, role and Task assignment — in every
            session, profile and project. Hidden models keep working where they are already in use; OMP's own model
            settings are not changed.
          </p>
        </div>
      </div>

      {policyError && (
        <div className="ns-error" role="alert">
          The saved visibility policy is invalid ({policyError}); no models are hidden until you approve a new one.
        </div>
      )}
      {loadError && (
        <div className="ns-error" role="alert">
          {loadError}
        </div>
      )}

      {proposals.length > 0 && (
        <div className="st-block">
          <div className="st-block-head">
            <div className="st-block-title">Awaiting approval</div>
          </div>
          <div className="st-card">
            {proposals.map((proposal) => (
              <div key={proposal.id} className="st-card-row">
                <div className="st-row-info">
                  <div className="st-label">{proposal.summary || "Model visibility change"}</div>
                  <div className="st-hint">
                    {proposal.origin === "skill" ? "Requested by an OMP session" : "Proposed"}{" "}
                    {relativeTime(proposal.createdAt)} · {proposal.source.label} · {proposal.hidden.length} hidden of{" "}
                    {proposal.catalog.models.length}
                  </div>
                </div>
                <button type="button" className="btn" onClick={() => openVisibilityReview(proposal.id)}>
                  Review…
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="st-block">
        <div className="st-block-head">
          <div className="st-block-title">Catalog &amp; generation rules</div>
        </div>
        <div className="st-card">
          <div className="st-card-row">
            <div className="st-row-info">
              <div className="st-label">Preview with</div>
              <div className="st-hint">
                Rules apply app-wide; this session's model list shows what they match and is the scope a change is checked
                against.
              </div>
            </div>
            {sources.length > 0 ? (
              <select
                className="field"
                aria-label="Session whose model catalog to preview"
                value={source?.instanceId ?? ""}
                onChange={(e) => {
                  setSourceId(e.target.value);
                  setPreviewError(null);
                }}
              >
                {sources.map((session) => (
                  <option key={session.instanceId} value={session.instanceId}>
                    {sessionTitle(session)} · {session.profile}
                  </option>
                ))}
              </select>
            ) : (
              <span className="st-hint">No session with an OMP Desktop bridge</span>
            )}
          </div>
          {FAMILIES.map((family) => (
            <div key={family} className="st-card-row">
              <div className="st-row-info">
                <div className="st-label">Minimum {FAMILY_LABEL[family]} generation</div>
                <div className={`st-hint${invalid.includes(family) ? " st-invalid" : ""}`}>
                  {invalid.includes(family)
                    ? "Enter a whole number of 1 or more, or leave empty for no rule."
                    : `Hide ${FAMILY_LABEL[family]} models, from any provider, before this major generation (${RULE_HINT[family]}). Empty = no rule.`}
                </div>
              </div>
              <div className="mv-rule">
                <input
                  className="field mv-rule-input"
                  inputMode="numeric"
                  aria-label={`Minimum ${FAMILY_LABEL[family]} generation`}
                  aria-invalid={invalid.includes(family)}
                  placeholder="No rule"
                  value={rules[family]}
                  disabled={!source}
                  onChange={(e) => setRules((current) => ({ ...current, [family]: e.target.value }))}
                />
                {rules[family] !== "" && (
                  <button
                    type="button"
                    className="btn btn-ghost"
                    aria-label={`Remove the ${FAMILY_LABEL[family]} rule`}
                    onClick={() => setRules((current) => ({ ...current, [family]: "" }))}
                  >
                    Remove
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
        {sources.length === 0 ? (
          <div className="st-hint">
            Start or open a session to load its model catalog; changes are previewed and checked against a live catalog.
          </div>
        ) : (
          <div className="st-hint">
            Matching models that appear later are hidden too. Models whose generation the host cannot tell stay visible
            (listed as uncertain); only an exact Hide exception hides them.
          </div>
        )}
      </div>

      <div className="st-block">
        <div className="st-block-head">
          <div className="st-block-title">
            Models{source ? ` of ${sessionTitle(source)}` : ""}
            {preview && (
              <span className="st-hint" role="status" style={{ fontWeight: 400 }}>
                {" "}
                · {dirty ? "With your edits" : "Now"}: {hidden.size} of {catalogModels.length} hidden
                {uncertain.size > 0 ? `, ${uncertain.size} uncertain` : ""}
              </span>
            )}
          </div>
        </div>
        {previewError && (
          <div className="ns-error" role="alert">
            Couldn't load the catalog: {previewError}
          </div>
        )}
        {source && !preview && !previewError && <div className="st-hint">Loading models…</div>}
        {preview && (
          <>
            <div className="mv-toolbar">
              <input
                className="field mv-search"
                placeholder="Search name, provider, id…"
                aria-label="Search models"
                spellCheck={false}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <div className="mv-views" role="toolbar" aria-label="Show">
                {(
                  [
                    ["all", "All"],
                    ["hidden", "Hidden"],
                    ["uncertain", "Uncertain"],
                    ["exceptions", "Exceptions"],
                  ] as Array<[View, string]>
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    className={`btn btn-ghost mv-view${view === id ? " is-active" : ""}`}
                    aria-pressed={view === id}
                    onClick={() => setView(id)}
                  >
                    {label} <span className="mv-count">{counts[id]}</span>
                  </button>
                ))}
              </div>
            </div>
            {shown.length === 0 ? (
              <div className="st-card">
                <div className="st-card-row">
                  <div className="st-hint">
                    {catalogModels.length === 0 ? "This session's catalog has no models." : "No models match this view."}
                  </div>
                </div>
              </div>
            ) : (
              <div className="mv-groups mv-model-groups">
                {groupByProvider(shown, (model) => model.name).map(([provider, models]) => (
                  <div key={provider} className="st-block">
                    <div className="mv-group-head">
                      {provider} <span className="mv-count">{models.length}</span>
                    </div>
                    <div className="st-card">
                      {models.map((model) => {
                        const key = identityKey(model);
                        const status = statusOf(model);
                        const choice: Choice = overrideByKey.get(key) ?? "auto";
                        return (
                          <div key={key} className={`st-card-row mv-model${status.hidden ? " is-hidden" : ""}`}>
                            <div className="mv-model-text">
                              <div className="mv-model-name">
                                {status.hidden && <EyeOff size={12} aria-label="hidden" />} {model.name}{" "}
                                <code>{model.id}</code>
                              </div>
                              <div className="st-hint">{status.text}</div>
                            </div>
                            <div
                              className="mv-choice"
                              role="radiogroup"
                              aria-label={`Visibility of ${model.name} (${provider})`}
                            >
                              {(["auto", "hide", "keep"] as const).map((option) => (
                                <label key={option} className={`mv-choice-opt${choice === option ? " is-on" : ""}`}>
                                  <input
                                    type="radio"
                                    name={`mv-${key}`}
                                    checked={choice === option}
                                    onChange={() => setChoice(model, option)}
                                  />
                                  {option === "auto" ? "Auto" : option === "hide" ? "Hide" : "Keep"}
                                </label>
                              ))}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>

      {foreignOverrides.length > 0 && (
        <div className="st-block">
          <div className="st-block-head">
            <div className="st-block-title">Exceptions for models outside this catalog</div>
          </div>
          <div className="st-card">
            {foreignOverrides.map((entry) => (
              <div key={identityKey(entry)} className="st-card-row">
                <div className="st-row-info">
                  <div className="st-label">
                    <code>
                      {entry.provider}/{entry.id}
                    </code>
                  </div>
                  <div className="st-hint">{entry.visibility === "hide" ? "Always hidden" : "Always kept visible"}</div>
                </div>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() =>
                    setOverrides((current) =>
                      current.filter((other) => other.provider !== entry.provider || other.id !== entry.id),
                    )
                  }
                >
                  Remove
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {proposeError && (
        <div className="ns-error" role="alert">
          {proposeError}
        </div>
      )}
      {outdatedDraft && dirty && (
        <div className="st-hint st-invalid">
          The approved policy changed while you were editing. Discard your edits to start from it.
        </div>
      )}
      <div className="st-card mv-actions">
        <div className="st-card-row">
          <span className="st-hint">
            {dirty ? "Edits are not applied until you review and approve them." : "No unsaved edits."}
          </span>
          <div className="mv-action-buttons">
            <button
              type="button"
              className="btn"
              disabled={samePolicy(draft, EMPTY_POLICY) || !source}
              onClick={() => {
                setRules({ gpt: "", claude: "" });
                setOverrides([]);
              }}
            >
              Remove all rules
            </button>
            <button type="button" className="btn" disabled={!dirty && invalid.length === 0} onClick={() => resetDraft(policy)}>
              Discard edits
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!loaded || !source || !dirty || invalid.length > 0 || proposing}
              onClick={review}
            >
              {proposing ? "Preparing…" : "Review & approve…"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
