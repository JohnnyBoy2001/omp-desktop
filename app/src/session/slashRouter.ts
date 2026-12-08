/**
 * Executes a classified slash command for a live session in OMP Desktop.
 * Shared by the live composer (`LiveSessionPane`) and the Command Palette (`CommandPalette`).
 */
import { bridgeCall } from "../host";
import type { LiveSession } from "../host";

type CompactResult = { tokensBefore?: number | null; tokensAfter?: number | null };
import { showPanelTab } from "../panes/store";
import {
	notify,
	openModal,
	openRenameSession,
	openSettingsTab,
	runAction,
	setHistoryExpanded,
	setRightCollapsed,
} from "../state";
import { classifySlashCommand, type DesktopUiAction, type SlashRoute } from "./slashRouterCore";
import { showTerminal } from "./terminal";

export { classifySlashCommand, parseSlashCommand, RAW_OMP_COMMANDS, THINKING_LEVELS } from "./slashRouterCore";
export type { DesktopUiAction, ParsedSlashCommand, SlashRoute, ThinkingLevel } from "./slashRouterCore";

function runUiAction(session: LiveSession, action: DesktopUiAction): void {
	const ref = { kind: "live", instanceId: session.instanceId } as const;
	switch (action) {
		case "modelHub":
			runAction("model.hub");
			return;
		case "modelSwitch":
			runAction("model.switch");
			return;
		case "agentHub":
			runAction("agents.open");
			return;
		case "renameDialog":
			openRenameSession(session);
			return;
		case "newSession":
			openModal("newSession");
			return;
		case "endSession":
			runAction("session.end");
			return;
		case "previousSessions":
			setHistoryExpanded(true);
			notify("info", "Previous sessions", "Pick a session from Previous sessions on the left.");
			return;
		case "settingsKeys":
			openSettingsTab("keys");
			return;
		case "settingsUsage":
			openSettingsTab("usage");
			return;
		case "panelChanges":
			showPanelTab(ref, "changes");
			setRightCollapsed(false);
			return;
		case "panelTodos":
			showPanelTab(ref, "todos");
			setRightCollapsed(false);
			return;
		case "panelBrowser":
			showPanelTab(ref, "browser");
			setRightCollapsed(false);
			return;
	}
}

export interface RunSlashOptions {
	/** Called before opening a Desktop UI modal/panel or showing a Raw OMP redirect (used by CommandPalette to close itself first). */
	beforeLocalAction?: () => void;
}

/**
 * Routes and runs a slash command for `session`.
 * Returns the route that was executed, or null when `text` is not a slash command.
 * Throws on bridge RPC failure so callers can surface errors or restore the composer draft.
 */
export async function runSlashCommand(
	session: LiveSession,
	text: string,
	options?: RunSlashOptions,
): Promise<SlashRoute | null> {
	const route = classifySlashCommand(text);
	if (!route) return null;

	switch (route.kind) {
		case "ui":
			options?.beforeLocalAction?.();
			runUiAction(session, route.action);
			return route;

		case "rawOmp":
			options?.beforeLocalAction?.();
			notify("info", `/${route.command} runs in Raw OMP`, route.reason, {
				label: session.ptyId != null ? "Open Raw OMP" : "Show terminal",
				onClick: () => void showTerminal(session),
			});
			return route;

		case "invalid":
			options?.beforeLocalAction?.();
			notify("info", `/${route.command}`, route.message);
			return route;

		case "bridgeMethod": {
			if (route.method === "thinking.set") {
				await bridgeCall(session.instanceId, "thinking.set", route.params);
				notify("info", "Reasoning effort", `Set to ${route.params.level}.`);
			} else if (route.method === "rename") {
				await bridgeCall(session.instanceId, "rename", route.params);
				notify("info", "Session renamed", route.params.name);
			} else if (route.method === "compact") {
				const result = await bridgeCall<CompactResult>(session.instanceId, "compact", route.params);
				const before = result.tokensBefore;
				const after = result.tokensAfter;
				const summary =
					before != null && after != null
						? `Context reduced from ${before.toLocaleString()} to ${after.toLocaleString()} tokens.`
						: "Context compacted.";
				notify("info", "Context compacted", summary);
			}
			return route;
		}

		case "passthrough":
			await bridgeCall(session.instanceId, "command.run", { text: route.text });
			if (route.openTab === "todos") {
				showPanelTab({ kind: "live", instanceId: session.instanceId }, "todos");
				setRightCollapsed(false);
			}
			return route;
	}
}
