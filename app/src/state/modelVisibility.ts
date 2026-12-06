/**
 * App-wide model visibility (docs/protocol.md "Model visibility"): the host owns the policy (settings `modelVisibility`)
 * and is the only generation classifier. The GUI reads the approved policy and pending proposals with
 * `models.visibility.get` on every host connection, keeps them current from `models.visibility.changed`, and opens the
 * review dialog for every proposal it has not shown yet (from any session's skill or from Settings → Models).
 * Pickers load `models.catalog` (the full bridge `model.list` plus the host's hidden/uncertain decisions) and offer
 * only rows whose exact provider/id the host did not hide; the full catalog stays available for current-model and
 * role metadata. Policy changes only through propose → explicit Approve in the review dialog.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import { host, HostError } from "../host";
import type { ModelListResult } from "../session/bridge";
import { describeError } from "./notify";
import { useUi } from "./ui";

export type ModelKey = { provider: string; id: string };
export type VisibilityFamily = "gpt" | "claude";
export type VisibilityRule = { family: VisibilityFamily; minimumGeneration: number };
export type VisibilityOverride = ModelKey & { visibility: "hide" | "keep" };
export type VisibilityPolicy = { v: 1; rules: VisibilityRule[]; overrides: VisibilityOverride[] };

/** The live session whose cached bridge `model.list` a catalog/preview was computed from. */
export type CatalogSource = { instanceId: string; profile: string; cwd: string; label: string };

/** `models.catalog` result: every bridge row (hidden ones included) and the host's decisions for them. */
export type CatalogResult = {
  catalog: ModelListResult;
  policy: VisibilityPolicy;
  hidden: ModelKey[];
  /** Rows the host could not classify confidently; they stay visible unless an exact Hide override names them. */
  uncertain: Array<ModelKey & { reason: string }>;
  source: CatalogSource;
  /** The stored policy is invalid; the default (empty) policy applies until an approval overwrites it. */
  policyError?: string;
};

/** `models.visibility.preview` result: `policy` is the proposed one; `hidden`/`uncertain` follow it. */
export type VisibilityPreview = CatalogResult & { basePolicy: VisibilityPolicy };

/** A pending, in-memory proposal; only Approve in the review dialog persists its frozen `policy`. */
export type VisibilityProposal = VisibilityPreview & {
  id: string;
  /** Epoch ms. */
  createdAt: number;
  summary: string;
  /** `skill`: a session's `desktop_models` tool; `gui`: Settings → Models. */
  origin?: "gui" | "skill";
};

/** `models.visibility.get` result and `models.visibility.changed` payload. */
export type VisibilitySnapshot = { policy: VisibilityPolicy; proposals: VisibilityProposal[]; policyError?: string };

export const FAMILIES: readonly VisibilityFamily[] = ["gpt", "claude"];
export const FAMILY_LABEL: Record<VisibilityFamily, string> = { gpt: "GPT", claude: "Claude" };

export const EMPTY_POLICY: VisibilityPolicy = { v: 1, rules: [], overrides: [] };

/** Exact identity key for set membership; ids may contain `/`, so `provider/id` strings are never split. */
export function identityKey(key: ModelKey): string {
  return JSON.stringify([key.provider, key.id]);
}

export function sameIdentity(a: ModelKey | null | undefined, b: ModelKey | null | undefined): boolean {
  return !!a && !!b && a.provider === b.provider && a.id === b.id;
}

/**
 * The host's canonical form: rules in `FAMILIES` order, overrides by provider then id (code-unit order), each entry
 * rebuilt with only its fields so serialized comparisons ignore key order and extra fields.
 */
export function canonicalPolicy(policy: VisibilityPolicy): VisibilityPolicy {
  const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  return {
    v: 1,
    rules: policy.rules
      .map(({ family, minimumGeneration }) => ({ family, minimumGeneration }))
      .sort((a, b) => FAMILIES.indexOf(a.family) - FAMILIES.indexOf(b.family)),
    overrides: policy.overrides
      .map(({ provider, id, visibility }) => ({ provider, id, visibility }))
      .sort((a, b) => byString(a.provider, b.provider) || byString(a.id, b.id)),
  };
}

export function samePolicy(a: VisibilityPolicy, b: VisibilityPolicy): boolean {
  return JSON.stringify(canonicalPolicy(a)) === JSON.stringify(canonicalPolicy(b));
}

export function ruleFor(policy: VisibilityPolicy, family: VisibilityFamily): VisibilityRule | null {
  return policy.rules.find((rule) => rule.family === family) ?? null;
}

export function overrideFor(policy: VisibilityPolicy, key: ModelKey): VisibilityOverride | null {
  return policy.overrides.find((entry) => sameIdentity(entry, key)) ?? null;
}

/** One rule or exception that differs between two policies (`null` = absent on that side). */
export type PolicyChange =
  | { kind: "rule"; family: VisibilityFamily; before: number | null; after: number | null }
  | { kind: "override"; key: ModelKey; before: "hide" | "keep" | null; after: "hide" | "keep" | null };

export function policyChanges(before: VisibilityPolicy, after: VisibilityPolicy): PolicyChange[] {
  const changes: PolicyChange[] = [];
  for (const id of FAMILIES) {
    const was = ruleFor(before, id)?.minimumGeneration ?? null;
    const now = ruleFor(after, id)?.minimumGeneration ?? null;
    if (was !== now) changes.push({ kind: "rule", family: id, before: was, after: now });
  }
  const keys = new Map<string, ModelKey>();
  for (const entry of [...before.overrides, ...after.overrides]) keys.set(identityKey(entry), entry);
  for (const key of keys.values()) {
    const was = overrideFor(before, key)?.visibility ?? null;
    const now = overrideFor(after, key)?.visibility ?? null;
    if (was !== now) changes.push({ kind: "override", key: { provider: key.provider, id: key.id }, before: was, after: now });
  }
  return changes;
}

// ── store ─────────────────────────────────────────────────────────────────

type VisibilityState = {
  /** The approved policy the host applies (the default until the first `models.visibility.get`). */
  policy: VisibilityPolicy;
  proposals: VisibilityProposal[];
  policyError: string | null;
  /** `models.visibility.get` failed (null once a snapshot arrived). */
  loadError: string | null;
  loaded: boolean;
  /** Bumped whenever the approved policy changes: open pickers reload their catalog. */
  revision: number;
};

export const useModelVisibility = create<VisibilityState>(() => ({
  policy: EMPTY_POLICY,
  proposals: [],
  policyError: null,
  loadError: null,
  loaded: false,
  revision: 0,
}));

/** Proposals the review dialog already opened for (or the user dismissed/deferred); never auto-opened again. */
const shown = new Set<string>();
// Live events supersede in-flight snapshots; newer refresh requests supersede older ones.
let snapshotVersion = 0;
let latestSnapshotRequest = 0;

function applySnapshot(snapshot: VisibilitySnapshot): void {
  snapshotVersion += 1;
  const previous = useModelVisibility.getState();
  const changed = !samePolicy(previous.policy, snapshot.policy);
  const proposals = [...snapshot.proposals].sort((a, b) => a.createdAt - b.createdAt);
  useModelVisibility.setState({
    policy: snapshot.policy,
    proposals,
    policyError: snapshot.policyError ?? null,
    loadError: null,
    loaded: true,
    revision: changed ? previous.revision + 1 : previous.revision,
  });
  const ui = useUi.getState();
  // A reviewed proposal that was approved/dismissed (here or elsewhere) closes its dialog.
  if (ui.visibilityReview !== null && !proposals.some((entry) => entry.id === ui.visibilityReview)) {
    useUi.setState({ visibilityReview: null });
  }
  const next = proposals.find((entry) => !shown.has(entry.id));
  if (next && useUi.getState().visibilityReview === null) openVisibilityReview(next.id);
}

/** Re-reads the policy and pending proposals (every host connection; never rejects). */
export function refreshModelVisibility(): Promise<void> {
  const request = ++latestSnapshotRequest;
  const version = snapshotVersion;
  return host
    .call<VisibilitySnapshot>("models.visibility.get")
    .then((snapshot) => {
      if (request === latestSnapshotRequest && version === snapshotVersion) applySnapshot(snapshot);
    })
    .catch((err) => {
      if (request === latestSnapshotRequest && version === snapshotVersion) {
        useModelVisibility.setState({ loadError: visibilityErrorText(err) });
      }
    });
}

let initialized = false;

/** Subscribes to `models.visibility.changed`. Idempotent. */
export function initModelVisibility(): void {
  if (initialized) return;
  initialized = true;
  host.on("models.visibility.changed", (payload) => applySnapshot(payload as VisibilitySnapshot));
}

/** Shows the review dialog for `proposalId` (above any open dialog). */
export function openVisibilityReview(proposalId: string): void {
  shown.add(proposalId);
  useUi.setState({ visibilityReview: proposalId });
}

/** Hides the review dialog; the proposal stays pending (Settings → Models and the pickers list it). */
export function closeVisibilityReview(): void {
  useUi.setState({ visibilityReview: null });
}

// ── host calls ────────────────────────────────────────────────────────────

/** Human text for a visibility call failure (host codes from docs/protocol.md). */
export function visibilityErrorText(err: unknown): string {
  const code = err instanceof HostError ? err.code : null;
  if (code === "unknown_method") return "This OMP Desktop host predates model visibility. Restart the host to update it.";
  if (code === "stale_proposal") {
    return "The approved visibility policy changed after this was proposed, so the proposal was discarded. Preview the change again.";
  }
  if (code === "too_many_proposals") return "Too many visibility changes are pending. Approve or cancel some in Settings → Models first.";
  if (code === "not_found") return `${describeError(err)} (the session or proposal no longer exists).`;
  return describeError(err);
}

export function fetchModelCatalog(instanceId: string): Promise<CatalogResult> {
  return host.call<CatalogResult>("models.catalog", { instanceId });
}

export function previewVisibility(instanceId: string, policy: VisibilityPolicy): Promise<VisibilityPreview> {
  return host.call<VisibilityPreview>("models.visibility.preview", { instanceId, policy });
}

/**
 * Creates a pending proposal and opens its review dialog (without waiting for `models.visibility.changed`, which also
 * lists it).
 */
export async function proposeVisibility(instanceId: string, policy: VisibilityPolicy, summary: string): Promise<VisibilityProposal> {
  const proposal = await host.call<VisibilityProposal>("models.visibility.propose", { instanceId, policy, summary });
  useModelVisibility.setState((s) =>
    s.proposals.some((entry) => entry.id === proposal.id) ? s : { proposals: [...s.proposals, proposal] },
  );
  openVisibilityReview(proposal.id);
  return proposal;
}

export function approveVisibility(proposalId: string): Promise<{ policy: VisibilityPolicy }> {
  return host.call<{ policy: VisibilityPolicy }>("models.visibility.approve", { proposalId });
}

export function dismissVisibility(proposalId: string): Promise<null> {
  return host.call<null>("models.visibility.dismiss", { proposalId });
}

// ── catalog helpers ───────────────────────────────────────────────────────

/** Hidden identity keys of a catalog/preview (see {@link identityKey}). */
export function hiddenKeys(result: CatalogResult | null): Set<string> {
  return new Set((result?.hidden ?? []).map(identityKey));
}

/** Uncertainty reasons by identity key. */
export function uncertainReasons(result: CatalogResult | null): Map<string, string> {
  return new Map((result?.uncertain ?? []).map((entry) => [identityKey(entry), entry.reason]));
}

/** The catalog row a `provider/id[:level]` selector names (matched against rows, never split); null for aliases. */
export function selectorModel<T extends ModelKey>(models: readonly T[], selector: string | null): T | null {
  if (selector === null) return null;
  return models.find((model) => selector === `${model.provider}/${model.id}` || selector.startsWith(`${model.provider}/${model.id}:`)) ?? null;
}

/** A current assignment that points at a model the catalog/preview hides: it keeps working but is no longer offered. */
export type AffectedAssignment = { what: string; model: ModelKey; name: string };

export function affectedAssignments(result: CatalogResult): AffectedAssignment[] {
  const hidden = hiddenKeys(result);
  const { models, current, resolvedRoles, taskModel } = result.catalog;
  const nameOf = (key: ModelKey): string => models.find((model) => sameIdentity(model, key))?.name ?? key.id;
  const affected: AffectedAssignment[] = [];
  if (current && hidden.has(identityKey(current))) affected.push({ what: "Session model", model: current, name: nameOf(current) });
  for (const role of resolvedRoles) {
    if (role.model && hidden.has(identityKey(role.model))) {
      affected.push({ what: `@${role.role} role`, model: role.model, name: nameOf(role.model) });
    }
  }
  const task = selectorModel(models, taskModel);
  if (task && hidden.has(identityKey(task))) affected.push({ what: "Task subagent model", model: task, name: task.name });
  return affected;
}

/**
 * The live catalog of a session for a picker: reloads when the session changes, when the approved policy changes
 * (`models.visibility.changed`, so open selectors follow approvals), and on `reload()` (after a role/Task mutation).
 * The previous result stays while a reload runs; responses of superseded requests are dropped.
 */
export function useModelCatalog(instanceId: string | null): {
  result: CatalogResult | null;
  error: string | null;
  reload: () => void;
  hidden: Set<string>;
  isHidden: (model: ModelKey) => boolean;
} {
  const revision = useModelVisibility((s) => s.revision);
  const [result, setResult] = useState<CatalogResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);
  const reload = useCallback(() => {
    if (!instanceId) return;
    const id = ++request.current;
    setError(null);
    fetchModelCatalog(instanceId).then(
      (next) => {
        if (id === request.current) setResult(next);
      },
      (err: unknown) => {
        if (id === request.current) setError(visibilityErrorText(err));
      },
    );
  }, [instanceId]);
  useEffect(reload, [reload, revision]);
  const hidden = useMemo(() => hiddenKeys(result), [result]);
  const isHidden = useCallback((model: ModelKey) => hidden.has(identityKey(model)), [hidden]);
  return { result, error, reload, hidden, isHidden };
}
