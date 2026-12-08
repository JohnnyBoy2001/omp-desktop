/**
 * Executes a classified slash command for a live session in OMP Desktop.
 * Shared by the live composer (`LiveSessionPane`) and the Command Palette (`CommandPalette`).
 */
import { bridgeCall } from "../host";
import type { LiveSession } from "../host";

type CompactResult = { tokensBefore?: number | null; tokensAfter?: number | null };
type FreshResult = { closedProviderSessions?: number };
type ShakeResult = { mode?: string; dropped?: number; tokensBefore?: number | null; tokensAfter?: number | null };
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

export { classifySlashCommand, parseSlashCommand, RAW_OMP_COMMANDS, SHAKE_MODES, THINKING_LEVELS } from "./slashRouterCore";
export type { DesktopUiAction, ParsedSlashCommand, ShakeMode, SlashRoute, ThinkingLevel } from "./slashRouterCore";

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
		case "planReview": {
			const hasReview = session.bridge?.input?.some((entry) => entry.kind === "planReview") ?? false;
			if (hasReview) {
				notify("info", "Plan review", "The plan review is already open above the composer.");
			} else {
				void bridgeCall(session.instanceId, "command.run", { text: "/plan-review" })
					.then(() => notify("info", "Plan review", "Requested plan review (opens above the composer when a plan is active)."))
					.catch((err) => notify("error", "Plan review", err instanceof Error ? err.message : String(err)));
			}
			return;
		}
		case "skillfulStatus": {
			const val = session.bridge?.modes?.skillful;
			notify("info", "Skill listing", val === true ? "On (skills listed in prompt)." : val === false ? "Off (skills omitted from prompt)." : "Status unavailable.");
			return;
		}
		case "extendedContextStatus": {
			const val = session.bridge?.modes?.extendedContext;
			notify("info", "Extended context", val === true ? "On (larger context windows enabled)." : val === false ? "Off (default context windows)." : "Status unavailable.");
			return;
		}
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
			} else if (route.method === "session.fresh") {
				const result = await bridgeCall<FreshResult>(session.instanceId, "session.fresh", route.params);
				const count = result.closedProviderSessions ?? 0;
				notify(
					"info",
					"Fresh provider session",
					`Started fresh provider stream (${count} ${count === 1 ? "provider state" : "provider states"} pruned).`,
				);
			} else if (route.method === "session.shake") {
				const result = await bridgeCall<ShakeResult>(session.instanceId, "session.shake", route.params);
				const dropped = result.dropped ?? 0;
				const before = result.tokensBefore;
				const after = result.tokensAfter;
				const detail =
					dropped === 0
						? "Nothing heavy to drop from context."
						: before != null && after != null
							? `Dropped ${dropped} item(s): ${before.toLocaleString()} → ${after.toLocaleString()} tokens.`
							: `Dropped ${dropped} heavy item(s) from context.`;
				notify("info", `Context shaken (${result.mode ?? route.params.mode})`, detail);
			}
			return route;
		}

		case "passthrough":
			await bridgeCall(session.instanceId, "command.run", { text: route.text });
			if (route.openTab === "todos") {
				showPanelTab({ kind: "live", instanceId: session.instanceId }, "todos");
				setRightCollapsed(false);
			}
			if (route.feedback) {
				notify("info", `/${route.command}`, route.feedback);
			}
			return route;
	}
}
