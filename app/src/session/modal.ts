/**
 * Shared modal plumbing for session-pane overlays: parks native panes (`useOverlay`) and routes
 * Esc (the keymap's `session.interrupt`) to "close this overlay" instead of aborting the turn
 * while the overlay is open (registrations are a LIFO stack; the newest wins).
 */
import { useEffect, useRef } from "react";
import { registerAction, useOverlay } from "../state";

export function useModal(open: boolean, onClose: () => void): void {
	useOverlay(open);
	const closeRef = useRef(onClose);
	closeRef.current = onClose;
	useEffect(() => {
		if (!open) return;
		return registerAction("session.interrupt", () => {
			closeRef.current();
			return true;
		});
	}, [open]);
}
