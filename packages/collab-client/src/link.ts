/**
 * Collab link parsing + wire-envelope handling (guest side).
 *
 * Ported from oh-my-pi `packages/collab-web/src/lib/link.ts`
 * (https://github.com/can1357/oh-my-pi @ 2a2c6dcbbb558c0f8145f67f28b3370984f2bf60).
 * Copyright (c) 2025 Mario Zechner, (c) 2025-2026 Can Bölük, (c) 2026 Stencil Labs, Inc.
 * MIT License — see ../LICENSE-oh-my-pi.
 * Changes: dropped host/relay-only helpers (generateRoomId, formatCollabLink,
 * rewriteEnvelopePeer); parse errors never echo the link (it carries the room
 * key and write token); plain ws:// to IPv6 loopback (`[::1]`) is rejected with an
 * explicit error (the OMP Desktop CSP cannot allow IPv6 literals); added `phoneLink`.
 *
 * Accepted link forms: bare `<roomId>.<key>` (default relay), scheme-less
 * `host[:port]/r/<roomId>.<key>`, `wss://host/r/<roomId>.<key>`, legacy `#`
 * separators, and `https://web-host/#<link>` browser deep links — including omp's
 * loopback-relay form `http://127.0.0.1:<p>/#ws://127.0.0.1:<p>/r/<roomId>.<key>`.
 * `<key>` is base64url of the 32-byte room key (view) or key ∥ 16-byte write token (control).
 * Wire envelope: `[4B uint32 BE peerId][sealed payload]` — the guest always
 * sends peerId 0; the relay rewrites it to the sender's id.
 */

import {
	DEFAULT_RELAY_URL,
	DEFAULT_WEB_URL,
	ENVELOPE_HEADER_LENGTH,
	type ParsedCollabLink,
	ROOM_KEY_BYTES,
	WRITE_TOKEN_BYTES,
} from "./wire.ts";

const ROOM_PATH_RE = /^\/r\/([A-Za-z0-9_-]{10,64})(?:\.([A-Za-z0-9_-]+))?$/;
const BARE_LINK_RE = /^([A-Za-z0-9_-]{10,64})[#.]([A-Za-z0-9_-]+)$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
/** Hosts plain `ws://` may reach. IPv6 loopback is refused explicitly: CSP host sources cannot name IPv6 literals. */
const LOCAL_HOSTNAMES: Record<string, true> = { localhost: true, "127.0.0.1": true };

// ═══════════════════════════════════════════════════════════════════════════
// base64url (no Buffer in the browser)
// ═══════════════════════════════════════════════════════════════════════════

export function encodeBase64Url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function decodeBase64Url(text: string): Uint8Array | null {
	if (!B64URL_RE.test(text)) return null;
	const base64 = text.replaceAll("-", "+").replaceAll("_", "/");
	const padded = base64.length % 4 === 0 ? base64 : base64 + "=".repeat(4 - (base64.length % 4));
	let binary: string;
	try {
		binary = atob(padded);
	} catch {
		return null;
	}
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
	return out;
}

// ═══════════════════════════════════════════════════════════════════════════
// Wire envelope
// ═══════════════════════════════════════════════════════════════════════════

export function packEnvelope(peerId: number, sealed: Uint8Array): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(ENVELOPE_HEADER_LENGTH + sealed.byteLength);
	new DataView(out.buffer).setUint32(0, peerId, false);
	out.set(sealed, ENVELOPE_HEADER_LENGTH);
	return out;
}

export function unpackEnvelope(data: Uint8Array): { peerId: number; payload: Uint8Array } | null {
	if (data.byteLength < ENVELOPE_HEADER_LENGTH) return null;
	const peerId = new DataView(data.buffer, data.byteOffset, ENVELOPE_HEADER_LENGTH).getUint32(0, false);
	return { peerId, payload: data.subarray(ENVELOPE_HEADER_LENGTH) };
}

// ═══════════════════════════════════════════════════════════════════════════
// Link format
// ═══════════════════════════════════════════════════════════════════════════

/** Normalize a relay base URL (ws/wss/http/https) into a ws/wss origin, or an error. */
function normalizeRelayOrigin(relayUrl: string): { origin: string } | { error: string } {
	let url: URL;
	try {
		url = new URL(relayUrl);
	} catch {
		return { error: "Invalid relay URL" };
	}
	let scheme: string;
	switch (url.protocol) {
		case "wss:":
		case "https:":
			scheme = "wss:";
			break;
		case "ws:":
		case "http:":
			scheme = "ws:";
			break;
		default:
			return { error: `Unsupported relay URL scheme: ${url.protocol}` };
	}
	if (scheme === "ws:" && (url.hostname === "[::1]" || url.hostname === "::1")) {
		return { error: "plain ws:// to IPv6 loopback ([::1]) is not supported; use ws://127.0.0.1" };
	}
	if (scheme === "ws:" && !LOCAL_HOSTNAMES[url.hostname]) {
		return { error: "relay link must be wss:// (plain ws:// is only allowed for localhost and 127.0.0.1)" };
	}
	const port = url.port ? `:${url.port}` : "";
	return { origin: `${scheme}//${url.hostname}${port}` };
}

/** Parse any accepted collab link form. Error messages never contain the link itself. */
export function parseCollabLink(link: string): ParsedCollabLink | { error: string } {
	// Lenient input: terminals that open OSC 8 links through strict URL stacks
	// (macOS Foundation) percent-encode the legacy second `#` to `%23`.
	let text = link.trim().replace(/%23/gi, "#");
	// Bare `<roomId>.<key>` (legacy `<roomId>#<key>`) → default relay.
	const bare = BARE_LINK_RE.exec(text);
	if (bare) text = `${DEFAULT_RELAY_URL}/r/${bare[1]}.${bare[2]}`;
	// Scheme-less `host[:port]/r/…` → wss.
	else if (!text.includes("://")) text = `wss://${text}`;
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		return { error: "Invalid collab link" };
	}
	if ((url.protocol === "http:" || url.protocol === "https:") && url.hash) {
		const inner = url.hash.startsWith("#") ? url.hash.slice(1) : url.hash;
		const parsed = parseCollabLink(inner);
		if (!("error" in parsed)) return parsed;
	}
	const normalized = normalizeRelayOrigin(url.origin);
	if ("error" in normalized) return normalized;
	const match = ROOM_PATH_RE.exec(url.pathname);
	if (!match) {
		// Non-http(s) deep links may also carry a complete collab link in the
		// fragment. http(s) links are handled once above so invalid fragments
		// fall through to direct relay validation instead of double-recursing.
		const inner = url.hash.startsWith("#") ? url.hash.slice(1) : url.hash;
		if (inner && url.protocol !== "http:" && url.protocol !== "https:") return parseCollabLink(inner);
		return { error: "Collab link must contain a /r/<roomId> path" };
	}
	const roomId = match[1] as string;
	// Key rides dot-joined in the path (`/r/<roomId>.<key>`); legacy links
	// carry it in the fragment (`/r/<roomId>#<key>`).
	const fragment = match[2] ?? (url.hash.startsWith("#") ? url.hash.slice(1) : url.hash);
	if (!fragment) {
		return { error: "Collab link is missing the <key> part" };
	}
	const secret = decodeBase64Url(fragment);
	if (!secret || (secret.byteLength !== ROOM_KEY_BYTES && secret.byteLength !== ROOM_KEY_BYTES + WRITE_TOKEN_BYTES)) {
		return { error: "Collab link key must be 32 (view) or 48 (full) base64url bytes" };
	}
	const key = secret.subarray(0, ROOM_KEY_BYTES);
	const writeToken = secret.byteLength > ROOM_KEY_BYTES ? secret.subarray(ROOM_KEY_BYTES) : undefined;
	return { wsUrl: `${normalized.origin}/r/${roomId}`, roomId, key, writeToken };
}

/**
 * The public phone link for a session link: the same room and secret on the public web viewer
 * (`<upstreamWebOrigin>/#<roomId>.<key>`), whose relay is the viewer's host over wss.
 * - Loopback-relay links (`ws://127.0.0.1:<p>/r/…`, any {@link LOCAL_HOSTNAMES} host): OMP Desktop's local relay
 *   bridges the room to the public relay under the same room id, so the public form reaches it.
 * - Links on the public relay itself: returned normalized to the browser form.
 * - Anything else (another relay, unparseable link, invalid `upstreamWebOrigin`): null.
 * The result is a capability like its input: never log or persist it.
 */
export function phoneLink(link: string, upstreamWebOrigin: string = DEFAULT_WEB_URL): string | null {
	const parsed = parseCollabLink(link);
	if ("error" in parsed) return null;
	let web: URL;
	let relay: URL;
	try {
		web = new URL(upstreamWebOrigin);
		relay = new URL(parsed.wsUrl);
	} catch {
		return null;
	}
	if (web.protocol !== "https:") return null;
	const loopback = LOCAL_HOSTNAMES[relay.hostname] === true;
	if (!loopback && !(relay.protocol === "wss:" && relay.host === web.host)) return null;
	const secret = new Uint8Array(parsed.key.byteLength + (parsed.writeToken?.byteLength ?? 0));
	secret.set(parsed.key);
	if (parsed.writeToken) secret.set(parsed.writeToken, parsed.key.byteLength);
	return `${web.origin}/#${parsed.roomId}.${encodeBase64Url(secret)}`;
}
