/** Opens transcript links in the user's browser (Tauri opener), never inside the app webview. */
import { openUrl } from "@tauri-apps/plugin-opener";
import type { MouseEvent } from "react";
import { inTauri } from "../host";

/** Delegated click handler for a pane: intercepts `<a href>` clicks inside rendered markdown/tool output. */
export function interceptLinkClick(e: MouseEvent<HTMLElement>): void {
	const anchor = (e.target as HTMLElement).closest?.("a[href]");
	if (!(anchor instanceof HTMLAnchorElement) || !e.currentTarget.contains(anchor)) return;
	e.preventDefault();
	const href = anchor.href;
	if (!/^(https?|mailto):/i.test(href)) return;
	if (inTauri) void openUrl(href);
	else window.open(href, "_blank", "noopener");
}
