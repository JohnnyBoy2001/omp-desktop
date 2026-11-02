/**
 * Pure logic of the Open on phone dialog (`PhoneLinkDialog.tsx`; unit-tested by `phoneLinkView.test.ts`): which
 * session link answer is still current, and what the dialog may show for it (QR, copy, or why not).
 */
import { parseCollabLink, phoneLink } from "@omp-desktop/collab-client";
import type { LiveSession, LocalRelayStatus } from "../host/types";
import type { SessionLink } from "../session/runtimeCore";

/** Hosts of a relay on this PC (`URL.hostname` form). The parser allows plain ws:// only for the first two. */
const LOOPBACK_HOSTS: Record<string, true> = { localhost: true, "127.0.0.1": true, "[::1]": true };

/** The Collab room a live row stands for: a new room (generation) or another session in the same omp process
 * (sessionId) makes every link fetched before it obsolete, as in `runtimeCore.ts` rotation. */
export interface CollabIdentity {
  instanceId: string;
  generation: number;
  sessionId: string | null;
}

export function collabIdentity(row: LiveSession): CollabIdentity {
  return { instanceId: row.instanceId, generation: row.generation, sessionId: row.sessionId };
}

/** Stable key of a {@link CollabIdentity}, for effect dependencies and comparisons. */
export function identityKey(identity: CollabIdentity): string {
  return `${identity.instanceId}\n${identity.generation}\n${identity.sessionId ?? ""}`;
}

/**
 * Whether a `session.link` answer requested for `requestedFor` may still be shown: the row must still be that room
 * (`current`, null when the row is gone or not live), and the link not older than the row's generation.
 */
export function linkIsCurrent(requestedFor: CollabIdentity, current: CollabIdentity | null, link: SessionLink): boolean {
  return current !== null && identityKey(requestedFor) === identityKey(current) && link.generation >= current.generation;
}

/**
 * What the dialog shows for a session link:
 * - `phone`: the public phone link (QR). `local`: bridged by the host's local relay. `copyable`: view links only, so a
 *   control capability never reaches the Windows clipboard (history, cloud sync).
 * - `upstream-off`: the session is on the host's relay, but its my.omp.sh bridge is turned off.
 * - `unbridged`: a relay on this PC that is not the host's (no relay, another port, or TLS: the host's relay is plain
 *   `ws://` only); phones cannot reach it.
 * - `other-relay`: a relay phones cannot open (not the public `wss://my.omp.sh`), or an unparseable link.
 */
export type PhoneView =
  | { kind: "phone"; phone: string; local: boolean; copyable: boolean }
  | { kind: "upstream-off" }
  | { kind: "unbridged" }
  | { kind: "other-relay" };

/** `relay`: `host.info.localRelay` (null when not running or against a host without it). */
export function phoneLinkView(link: SessionLink, relay: LocalRelayStatus | null): PhoneView {
  const parsed = parseCollabLink(link.url);
  if ("error" in parsed) return { kind: "other-relay" };
  const relayUrl = new URL(parsed.wsUrl);
  if (LOOPBACK_HOSTS[relayUrl.hostname]) {
    // Only the host's own relay (plain ws, same port) bridges rooms to my.omp.sh; a wss loopback relay never is.
    if (relayUrl.protocol !== "ws:" || !relay || relayUrl.port !== String(relay.port)) return { kind: "unbridged" };
    if (!relay.upstreamEnabled) return { kind: "upstream-off" };
    const phone = phoneLink(link.url, relay.upstreamOrigin.replace(/^wss:/i, "https:"));
    if (!phone) return { kind: "other-relay" };
    return { kind: "phone", phone, local: true, copyable: parsed.writeToken === undefined };
  }
  // Direct public sessions: only the public relay itself (`phoneLink` accepts only `wss://my.omp.sh`, default port).
  const phone = phoneLink(link.url);
  if (!phone) return { kind: "other-relay" };
  return { kind: "phone", phone, local: false, copyable: parsed.writeToken === undefined };
}
