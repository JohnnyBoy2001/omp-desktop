/**
 * The composer's slash-command popup (omp TUI autocomplete look): opens above the composer, best match at the bottom
 * next to the input, 10 visible rows, the rest scrolls. Keyboard handling lives in the Composer; rows keep the
 * textarea focused (mousedown is prevented) and pick on click.
 */
import type { CSSProperties, ReactNode } from "react";
import { useLayoutEffect, useRef } from "react";
import type { BridgeCommand } from "../host";
import type { SlashCompletion } from "./slashCompletion";

/** Row glyph by `commands.list` source (omp's unicode `cmd.*` symbols); the `skill:` group uses the skill glyph. */
const SOURCE_ICONS: Record<string, string> = {
	builtin: "❯",
	extension: "🧩",
	skill: "✦",
	mcp_prompt: "🔌",
	custom: "✎",
	file: "✎",
	template: "✎",
};
/** Widest name column, in characters (longer names ellipsize). */
const MAX_NAME_CH = 28;
/** Gap kept between the popup's top and the transcript's top edge. */
const TOP_GAP_PX = 8;

export interface SlashPopupProps {
	id: string;
	items: readonly SlashCompletion<BridgeCommand>[];
	selected: number;
	/** Shown instead of rows when there are none (loading, error, no match). */
	status: string;
	onHover(index: number): void;
	onPick(index: number): void;
}

export function SlashPopup({ id, items, selected, status, onHover, onPick }: SlashPopupProps): ReactNode {
	const rootRef = useRef<HTMLDivElement | null>(null);
	const listRef = useRef<HTMLUListElement | null>(null);

	// Stay inside the pane (`.sv-root` clips): never taller than the space between the transcript top and the composer.
	useLayoutEffect(() => {
		const root = rootRef.current;
		const anchor = root?.parentElement;
		const pane = root?.closest(".sv-pane");
		if (!root || !anchor || !pane) return;
		const top = (pane.querySelector(".sv-transcript") ?? pane).getBoundingClientRect().top;
		root.style.maxHeight = `${Math.max(0, anchor.getBoundingClientRect().top - top - TOP_GAP_PX)}px`;
	});

	// Keep the selected row visible (scrollTop only: scrollIntoView could also scroll the clipping ancestors).
	useLayoutEffect(() => {
		const list = listRef.current;
		const row = list?.querySelector<HTMLElement>('[aria-selected="true"]');
		if (!list || !row) return;
		if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop;
		else if (row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight) {
			list.scrollTop = row.offsetTop + row.offsetHeight - list.clientHeight;
		}
	}, [selected, items]);

	const nameCh = Math.min(MAX_NAME_CH, Math.max(8, ...items.map(item => item.value.length)) + 1);
	return (
		<div
			ref={rootRef}
			className="sv-slash"
			style={{ "--sv-slash-name": `${nameCh}ch` } as CSSProperties}
			// Keep the textarea focused (a blur closes the popup) when clicking rows, the status or the scrollbar.
			onMouseDown={e => e.preventDefault()}
		>
			{items.length === 0 ? (
				<div className="sv-slash-status">{status}</div>
			) : (
				<ul ref={listRef} id={id} className="sv-slash-list" role="listbox" aria-label="Slash commands">
					{/* Rank 1 renders last: the best match sits next to the input. */}
					{items
						.map((item, index) => ({ item, index }))
						.reverse()
						.map(({ item, index }) => {
							const isSelected = index === selected;
							return (
								<li
									key={`${index}:${item.value}`}
									id={`${id}-${index}`}
									role="option"
									aria-selected={isSelected}
									className="sv-slash-row"
									title={item.description || undefined}
									onMouseMove={() => !isSelected && onHover(index)}
									onClick={() => onPick(index)}
								>
									<span className="sv-slash-mark" aria-hidden>
										{isSelected ? "❯" : ""}
									</span>
									<span className="sv-slash-icon" aria-hidden>
										{SOURCE_ICONS[item.command?.source ?? "skill"] ?? SOURCE_ICONS.builtin}
									</span>
									<span className="sv-slash-name">{item.value}</span>
									<span className="sv-slash-desc">{item.description}</span>
								</li>
							);
						})}
				</ul>
			)}
		</div>
	);
}
