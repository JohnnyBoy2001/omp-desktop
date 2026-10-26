/**
 * Click-vs-select guard for the session pane, whose text is selectable (`.sv-pane { user-select: text }`).
 * A click that only finished selecting text (a drag, or a double/triple-click word/line select) must not also
 * toggle, expand or open the element it landed on.
 */
import type { KeyboardEvent, MouseEvent } from "react";

/** Selection endpoints as they were when the current mouse press began; `null` = collapsed or none. */
interface SelectionSnapshot {
	anchorNode: Node | null;
	anchorOffset: number;
	focusNode: Node | null;
	focusOffset: number;
}

let pressSnapshot: SelectionSnapshot | null = null;
let tracking = false;

function snapshotSelection(): SelectionSnapshot | null {
	const selection = window.getSelection();
	if (selection === null || selection.isCollapsed) return null;
	const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
	return { anchorNode, anchorOffset, focusNode, focusOffset };
}

/**
 * Installs (once) a document capture-phase `mousedown` listener that snapshots the selection before the
 * press's default action (caret placement, word/line select) changes it. Called while rendering guarded
 * controls, so it is in place before their first click.
 */
function trackPresses(): void {
	if (tracking) return;
	tracking = true;
	document.addEventListener(
		"mousedown",
		() => {
			pressSnapshot = snapshotSelection();
		},
		true,
	);
}

/**
 * True when this click ended a text selection inside the clicked element: the press changed the selection
 * to a non-collapsed range (a drag, or a double/triple-click word/line select, which Chromium makes in
 * mousedown's default action, after the snapshot) with its anchor or focus within `event.currentTarget`.
 * A plain click acts: it leaves no selection, or leaves a selection that already existed when the press
 * began unchanged (Chromium keeps it until after `click` when the press lands inside it). A `<button>`,
 * where no selection can start, only sees selection ends outside itself.
 */
export function endsTextSelection(event: MouseEvent<Element>): boolean {
	trackPresses();
	const current = snapshotSelection();
	if (current === null) return false;
	const before = pressSnapshot;
	if (
		before !== null &&
		before.anchorNode === current.anchorNode &&
		before.anchorOffset === current.anchorOffset &&
		before.focusNode === current.focusNode &&
		before.focusOffset === current.focusOffset
	) {
		return false;
	}
	const element = event.currentTarget;
	return element.contains(current.anchorNode) || element.contains(current.focusNode);
}

/** Wraps a click handler so it is skipped when the click only ended a text selection. */
export function unlessSelecting<E extends Element>(action: (event: MouseEvent<E>) => void): (event: MouseEvent<E>) => void {
	trackPresses();
	return event => {
		if (!endsTextSelection(event)) action(event);
	};
}

/**
 * Props for a clickable element that is not a `<button>` because its text must stay drag-selectable
 * (Chromium never starts a selection inside a `<button>`): `role="button"`, focusable, Enter/Space activate
 * like a native button, and a mouse click is skipped when it only ended a text selection.
 */
export function selectableButtonProps(onActivate: () => void): {
	role: "button";
	tabIndex: 0;
	onClick(event: MouseEvent<HTMLElement>): void;
	onKeyDown(event: KeyboardEvent<HTMLElement>): void;
} {
	trackPresses();
	return {
		role: "button",
		tabIndex: 0,
		onClick: event => {
			if (!endsTextSelection(event)) onActivate();
		},
		onKeyDown: event => {
			// Only the element's own keys; app shortcuts claimed earlier (capture phase) keep priority.
			if (event.target !== event.currentTarget || event.defaultPrevented) return;
			if (event.altKey || event.ctrlKey || event.metaKey) return;
			if (event.key !== "Enter" && event.key !== " ") return;
			event.preventDefault();
			if (!event.repeat) onActivate();
		},
	};
}
