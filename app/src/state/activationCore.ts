/** Pure helpers for notification / `--open-session` activation (selection + sidebar group expansion). */

export type LiveIdLike = { instanceId: string };

export type SessionGroupLike<S extends LiveIdLike = LiveIdLike> = {
  key: string;
  sessions: readonly S[];
  children: readonly { key: string; sessions: readonly S[] }[];
};

export type OpenLivePlan =
  | { kind: "select"; instanceId: string }
  | { kind: "follow"; instanceId: string };

/** Decides whether an activation target can be selected immediately or must be followed until listed. */
export function planOpenLiveSession(live: readonly LiveIdLike[], instanceId: string): OpenLivePlan {
  return live.some((s) => s.instanceId === instanceId)
    ? { kind: "select", instanceId }
    : { kind: "follow", instanceId };
}

/** Returns the folder/worktree group keys that must be expanded so `instanceId` is visible in the sidebar. */
export function ancestorGroupKeysForSession(
  groups: readonly SessionGroupLike[],
  instanceId: string,
): string[] {
  for (const g of groups) {
    if (g.sessions.some((s) => s.instanceId === instanceId)) return [g.key];
    const child = g.children.find((c) => c.sessions.some((s) => s.instanceId === instanceId));
    if (child) return [g.key, child.key];
  }
  return [];
}

/** Removes any collapsed group keys hiding `instanceId`; returns `collapsed` unchanged if already visible. */
export function expandGroupsForSession(
  collapsed: string[],
  groups: readonly SessionGroupLike[],
  instanceId: string,
): string[] {
  const keysToOpen = ancestorGroupKeysForSession(groups, instanceId);
  if (keysToOpen.length === 0 || !keysToOpen.some((k) => collapsed.includes(k))) return collapsed;
  return collapsed.filter((k) => !keysToOpen.includes(k));
}
