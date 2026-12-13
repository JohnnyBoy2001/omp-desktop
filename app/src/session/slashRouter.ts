/**
 * Executes a classified slash command for a live session in OMP Desktop.
 * Shared by the live composer (`LiveSessionPane`) and the Command Palette (`CommandPalette`).
 */
import { bridgeCall } from "../host";
import type { LiveSession } from "../host";
import { pickFolder, revealPath } from "../host/platform";

type CompactResult = { tokensBefore?: number | null; tokensAfter?: number | null };
type FreshResult = { closedProviderSessions?: number };
type ShakeResult = { mode?: string; dropped?: number; tokensBefore?: number | null; tokensAfter?: number | null };
type DirsResult = { cwd: string; additional: string[]; added?: string | null; removed?: string | null };
type ExportResult = { path: string };
type ExtractResult = { text?: string | null; url?: string | null };
import { showPanelTab } from "../panes/store";
import {
	notify,
	openLoginDialog,
	openLogoutDialog,
	openMcpDialog,
	openModal,
	openPhoneLink,
	openRenameSession,
	openSessionInspector,
	openSettingsTab,
	runAction,
	setHistoryExpanded,
	setRightCollapsed,
} from "../state";
import { classifySlashCommand, type DesktopUiAction, type SlashRoute } from "./slashRouterCore";
import { openExternal } from "./links";
import { showTerminal } from "./terminal";

export { classifySlashCommand, parseSlashCommand, RAW_OMP_COMMANDS, SHAKE_MODES, THINKING_LEVELS } from "./slashRouterCore";
export type { DesktopUiAction, ParsedSlashCommand, ShakeMode, SlashRoute, ThinkingLevel } from "./slashRouterCore";

function runUiAction(session: LiveSession, action: DesktopUiAction, args: string): void {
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
		case "addDirPicker": {
			void pickFolder(session.bridge?.cwd ?? session.cwd).then(async (picked) => {
				if (!picked) return;
				try {
					const res = await bridgeCall<DirsResult>(session.instanceId, "session.dirs", { action: "add", path: picked });
					notify("info", "Workspace directory", res.added ? `Added ${res.added}` : "Directory is already in this workspace.");
				} catch (err) {
					notify("error", "Add directory failed", err instanceof Error ? err.message : String(err));
				}
			});
			return;
		}
		case "sessionInfo": {
			const b = session.bridge;
			const parts = [
				b?.model ? `Model: ${b.model.provider}/${b.model.id}` : null,
				b?.thinking?.effective ? `Effort: ${b.thinking.effective}` : null,
				`CWD: ${b?.cwd ?? session.cwd}`,
				`ID: ${b?.sessionId ?? session.sessionId}`,
			].filter(Boolean);
			const file = b?.sessionFile ?? null;
			notify(
				"info",
				b?.title ?? session.name ?? "Session info",
				parts.join(" · "),
				file ? { label: "Reveal journal", onClick: () => void revealPath(file) } : undefined,
			);
			return;
		}
		case "inspectContext":
			openSessionInspector(session, "context");
			return;
		case "inspectTools":
			openSessionInspector(session, "tools");
			return;
		case "inspectJobs":
			openSessionInspector(session, "jobs");
			return;
		case "phoneLink":
			openPhoneLink(session);
			return;
		case "moveDirPicker": {
			void pickFolder(session.bridge?.cwd ?? session.cwd).then(async (picked) => {
				if (!picked) return;
				try {
					await bridgeCall(session.instanceId, "command.run", { text: `/move ${picked}` });
					notify("info", "Session moved", `Moved session to ${picked}.`);
				} catch (err) {
					notify("error", "Move session failed", err instanceof Error ? err.message : String(err));
				}
			});
			return;
		}
		case "loginDialog":
			openLoginDialog(session, args.trim() || undefined);
			return;
		case "logoutDialog":
			openLogoutDialog(session, args.trim() || undefined);
			return;
		case "mcpDialog":
			openMcpDialog(session);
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
			runUiAction(session, route.action, route.args);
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
			} else if (route.method === "session.dirs") {
				const result = await bridgeCall<DirsResult>(session.instanceId, "session.dirs", route.params);
				if (route.params.action === "list") {
					const all = [result.cwd, ...result.additional];
					notify("info", `Workspace directories (${all.length})`, all.join("\n"));
				} else if (route.params.action === "add") {
					notify("info", "Workspace directory", result.added ? `Added ${result.added}` : "Directory is already in this workspace.");
				} else {
					notify("info", "Workspace directory", result.removed ? `Removed ${result.removed}` : "Directory was not in this workspace.");
				}
			} else if (route.method === "session.export") {
				const result = await bridgeCall<ExportResult>(session.instanceId, "session.export", route.params);
				notify("info", "Session exported", result.path, {
					label: "Reveal file",
					onClick: () => void revealPath(result.path),
				});
			} else if (route.method === "session.extract") {
				const result = await bridgeCall<ExtractResult>(session.instanceId, "session.extract", route.params);
				if (route.params.kind === "lastLink") {
					if (!result.url) notify("info", "/open", "No link found in this conversation.");
					else {
						openExternal(result.url);
						notify("info", "Opened link", result.url);
					}
				} else if (!result.text) {
					notify("info", "/copy", "No assistant reply to copy yet.");
				} else {
					await navigator.clipboard.writeText(result.text);
					notify("info", "Copied to clipboard", "Last assistant reply copied.");
				}
			} else if (route.method === "session.cancelJob") {
				const result = await bridgeCall<{ cancelled: number }>(session.instanceId, "session.cancelJob", route.params);
				notify(
					"info",
					"Background jobs",
					result.cancelled > 0 ? `Cancelled ${result.cancelled} job(s).` : "No running job matched.",
				);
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
