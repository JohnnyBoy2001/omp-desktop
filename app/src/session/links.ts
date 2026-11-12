/** Opens links in the user's browser (Tauri opener), never inside the app webview; session journal links open in-app. */
import { openUrl } from "@tauri-apps/plugin-opener";
import type { MouseEvent } from "react";
import { inTauri } from "../host";
import { notify, selectSession, useHistory, useSessions } from "../state";
import { sessionLinkPath, sessionLinkTarget } from "./sessionLink";

/** Schemes the app hands to the OS; must match the `opener:allow-open-url` scope in `capabilities/default.json`. */
const EXTERNAL_URL = /^(https?|mailto):/i;

/** Opens an http(s)/mailto URL in the default browser or mail app; other schemes are ignored. */
export function openExternal(href: string): void {
	if (!EXTERNAL_URL.test(href)) return;
	if (!inTauri) {
		window.open(href, "_blank", "noopener");
		return;
	}
	openUrl(href).catch((err: unknown) => notify("error", "Could not open link", err instanceof Error ? err.message : String(err)));
}

/**
 * Delegated click handler for a pane: intercepts `<a href>` clicks inside rendered markdown/tool output. A link to an
 * omp session journal opens that session; anything else goes to `openExternal`.
 */
export function interceptLinkClick(e: MouseEvent<HTMLElement>): void {
	const anchor = (e.target as HTMLElement).closest?.("a[href]");
	if (!(anchor instanceof HTMLAnchorElement) || !e.currentTarget.contains(anchor)) return;
	e.preventDefault();
	const journal = sessionLinkPath(anchor.href);
	if (journal === null) openExternal(anchor.href);
	else selectSession(sessionLinkTarget(journal, useSessions.getState().live, useHistory.getState().known));
}
