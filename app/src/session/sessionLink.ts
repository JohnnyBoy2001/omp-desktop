/**
 * Links to other omp sessions in a transcript: a `file:` URL of a session journal (`…\sessions\<bucket>\<file>.jsonl`)
 * opens that session in OMP Desktop instead of the browser. DOM-free so `node --test` covers it.
 */
import type { LiveSession, PreviousSession, SessionRef } from "../host/types";

/** Windows path comparison key: separators normalized, case-insensitive. */
function pathKey(path: string): string {
	return path.replace(/\//g, "\\").toLowerCase();
}

/** The journal path a `file:` link to a local `.jsonl` file names (`file:///C:/a/b.jsonl` → `C:\a\b.jsonl`), else null. */
export function sessionLinkPath(href: string): string | null {
	try {
		const url = new URL(href.trim());
		if (url.protocol !== "file:" || url.host !== "" || !/\.jsonl$/i.test(url.pathname)) return null;
		return decodeURIComponent(url.pathname).replace(/^\/(?=[A-Za-z]:)/, "").replace(/\//g, "\\");
	} catch {
		return null;
	}
}

/**
 * What a session link opens: the live session writing that journal, else its read-only transcript. An unlisted
 * journal's profile follows the host's store layout (`omp_history::discover_stores`):
 * `<base>\profiles\<name>\agent\sessions\<bucket>\<file>` is profile `<name>`, anything else `default`.
 */
export function sessionLinkTarget(
	path: string,
	live: readonly LiveSession[],
	known: Readonly<Record<string, PreviousSession>>,
): SessionRef {
	const key = pathKey(path);
	const row = live.find(s => s.bridge?.sessionFile && pathKey(s.bridge.sessionFile) === key);
	if (row) return { kind: "live", instanceId: row.instanceId };
	const record = Object.values(known).find(r => pathKey(r.path) === key);
	if (record) return { kind: "previous", path: record.path, profile: record.profile };
	const profile = /[\\/]profiles[\\/]([^\\/]+)[\\/]agent[\\/]sessions[\\/][^\\/]+[\\/][^\\/]+$/i.exec(path)?.[1];
	return { kind: "previous", path, profile: profile ?? "default" };
}
