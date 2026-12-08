/**
 * The composer's slash-command popup:
 * - Ordinary commands: omp TUI autocomplete look (bottom-up, best match at the bottom next to the input, 10 rows).
 * - Inside `/skill:`: top-down grouped view with sticky section headers, compact 2-line rows (bare skill name +
 *   1-line quick fact), and a footer with match/group counts and `↻ Re-group`.
 */
import { RefreshCw } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";
import { useLayoutEffect, useRef } from "react";
import type { BridgeCommand } from "../host";
import type { SkillSection } from "./skillGroupsCore";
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
/** Height reserved above a selected row in grouped skill mode so sticky section headers never cover it. */
const STICKY_HEADER_CLEARANCE_PX = 32;

export interface SkillPopupView {
	sections: readonly SkillSection<BridgeCommand>[];
	filtered: boolean;
	pending: boolean;
	llmAvailable: boolean;
	regroupError: string | null;
	onRegroup(): void;
}

export interface SlashPopupProps {
	id: string;
	items: readonly SlashCompletion<BridgeCommand>[];
	selected: number;
	/** Shown instead of rows when there are none (loading, error, no match). */
	status: string;
	/** Present when the user is inside the `/skill:` namespace: switches to top-down sticky-section layout. */
	skillView?: SkillPopupView | null;
	onHover(index: number): void;
	onPick(index: number): void;
}
export function SlashPopup({ id, items, selected, status, skillView, onHover, onPick }: SlashPopupProps): ReactNode {
	const rootRef = useRef<HTMLDivElement | null>(null);
	const listRef = useRef<HTMLElement | null>(null);
	const isSkillView = Boolean(skillView);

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
		const listRect = list.getBoundingClientRect();
		const rowRect = row.getBoundingClientRect();
		const rowTop = rowRect.top - listRect.top + list.scrollTop;
		const clearance = isSkillView ? STICKY_HEADER_CLEARANCE_PX : 0;
		if (rowTop - clearance < list.scrollTop) {
			list.scrollTop = Math.max(0, rowTop - clearance);
		} else if (rowTop + row.offsetHeight > list.scrollTop + list.clientHeight) {
			list.scrollTop = rowTop + row.offsetHeight - list.clientHeight;
		}
	}, [selected, items, isSkillView]);

	if (skillView) {
		const totalSkills = items.length;
		const groupCount = skillView.sections.length;
		const countLabel = skillView.filtered
			? `${totalSkills} match${totalSkills === 1 ? "" : "es"} in ${groupCount} group${groupCount === 1 ? "" : "s"}`
			: `${totalSkills} skill${totalSkills === 1 ? "" : "s"} in ${groupCount} group${groupCount === 1 ? "" : "s"}`;
		return (
			<div
				ref={rootRef}
				className="sv-slash sv-slash--skills"
				onMouseDown={e => e.preventDefault()}
			>
				{totalSkills === 0 ? (
					<div className="sv-slash-status">{status}</div>
				) : (
					<div
						ref={el => {
							listRef.current = el;
						}}
						id={id}
						className="sv-slash-skills-list"
						role="listbox"
						aria-label="Skills"
					>
						{skillView.sections.map(section => (
							<section
								key={section.category}
								className={`sv-slash-section sv-slash-section--c${section.colorIndex}`}
								aria-label={section.category}
							>
								<div className="sv-slash-section-head">
									<span className="sv-slash-section-bar" aria-hidden />
									<span className="sv-slash-section-title">{section.category}</span>
									<span className="sv-slash-section-count">
										{section.items.length}
										{skillView.filtered ? (section.items.length === 1 ? " match" : " matches") : ""}
									</span>
								</div>
								<ul className="sv-slash-section-rows" role="presentation">
									{section.items.map(({ item, flatIndex, bareName, quickFact }) => {
										const isSelected = flatIndex === selected;
										return (
											<li
												key={`${flatIndex}:${item.value}`}
												id={`${id}-${flatIndex}`}
												role="option"
												aria-selected={isSelected}
												className="sv-slash-skill-row"
												title={item.description || undefined}
												onMouseMove={() => !isSelected && onHover(flatIndex)}
												onClick={() => onPick(flatIndex)}
											>
												<div className="sv-slash-skill-top">
													<span className="sv-slash-mark" aria-hidden>
														{isSelected ? "❯" : ""}
													</span>
													<span className="sv-slash-icon" aria-hidden>
														✦
													</span>
													<span className="sv-slash-skill-name">{bareName}</span>
												</div>
												{quickFact && <div className="sv-slash-skill-fact">{quickFact}</div>}
											</li>
										);
									})}
								</ul>
							</section>
						))}
					</div>
				)}
				<div className="sv-slash-skills-foot">
					<span className="sv-slash-skills-meta">
						{skillView.pending
							? "Organizing skills…"
							: skillView.regroupError
								? `Re-group unavailable: ${skillView.regroupError}`
								: countLabel}
					</span>
					<button
						type="button"
						className="sv-slash-regroup"
						disabled={skillView.pending}
						title={
							skillView.llmAvailable
								? "Re-group all visible skills with your omp model"
								: "Requires a logged-in model in omp (click to retry)"
						}
						onClick={skillView.onRegroup}
					>
						<RefreshCw size={11} className={skillView.pending ? "spin" : undefined} aria-hidden />
						Re-group
					</button>
				</div>
			</div>
		);
	}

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
				<ul
					ref={el => {
						listRef.current = el;
					}}
					id={id}
					className="sv-slash-list"
					role="listbox"
					aria-label="Slash commands"
				>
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
