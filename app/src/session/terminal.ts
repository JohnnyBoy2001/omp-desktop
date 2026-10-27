/**
 * Bring a live session's own omp terminal into view: GUI-started sessions (host ConPTY) show their TUI in the Raw OMP
 * tab; terminal-started ones bring the window of the terminal hosting the omp process to the front.
 */
import type { LiveSession } from "../host";
import { showTerminalWindow } from "../host/platform";
import { showPanelTab } from "../panes/store";
import { notify, selectSession, setRightCollapsed } from "../state";

export async function showTerminal(session: LiveSession): Promise<void> {
	if (session.ptyId != null) {
		const ref = { kind: "live", instanceId: session.instanceId } as const;
		showPanelTab(ref, "raw");
		setRightCollapsed(false);
		selectSession(ref);
		return;
	}
	const result = session.pid > 0 ? await showTerminalWindow(session.pid) : null;
	if (result?.focused) return;
	const message =
		result && result.method !== "none"
			? `Couldn't bring ${result.exe ?? "the terminal window"} to the front.`
			: "Couldn't find a terminal window for this session.";
	notify("info", "Show terminal", message);
}
