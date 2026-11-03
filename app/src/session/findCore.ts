function literalPattern(query: string): RegExp {
	return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
}

export interface FindIdentity { row: string; offset: number }

/** Keep the selected occurrence across streaming updates; removal selects the nearest remaining one. */
export function retainFindMatch(matches: readonly FindIdentity[], previous: FindIdentity | null, index: number): number {
	if (matches.length === 0) return -1;
	if (previous !== null) {
		const same = matches.findIndex(match => match.row === previous.row && match.offset === previous.offset);
		if (same !== -1) return same;
	}
	return Math.max(0, Math.min(index, matches.length - 1));
}

export function stepFindMatch(index: number, total: number, direction: 1 | -1): number {
	return total === 0 ? -1 : (Math.max(0, index) + direction + total) % total;
}

/** An unpaged host read starts at zero; malformed branch lines can reduce its rendered entries. */
export function isCompleteFindTranscript(page: { start: number; total: number; entries: readonly unknown[] }): boolean {
	return page.start === 0 && page.entries.length <= page.total;
}

export interface DomFindMatch extends FindIdentity { range: Range }

/** Search rendered text across inline markup, never across separate blocks or transcript chrome. */
export function collectFindMatches(root: HTMLElement, query: string): DomFindMatch[] {
	if (!query) return [];
	const pattern = literalPattern(query);
	const styles = new Map<Element, CSSStyleDeclaration>();
	const visibility = new Map<Element, boolean>();
	const styleOf = (element: Element): CSSStyleDeclaration => {
		let style = styles.get(element);
		if (!style) { style = root.ownerDocument.defaultView!.getComputedStyle(element); styles.set(element, style); }
		return style;
	};
	const isRendered = (element: Element): boolean => {
		const cached = visibility.get(element);
		if (cached !== undefined) return cached;
		const style = styleOf(element);
		// display:contents has no box of its own, but its visible text still belongs to its parent box.
		let box = element;
		while (styleOf(box).display === "contents" && box.parentElement) box = box.parentElement;
		const rendered = style.visibility !== "hidden" && style.visibility !== "collapse" && box.checkVisibility();
		visibility.set(element, rendered);
		return rendered;
	};
	const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
	type Segment = { block: Element; row: string; nodes: Text[]; text: string; offset: number };
	const segments: Segment[] = [];
	let segment: Segment | undefined;
	const rowOffsets = new Map<string, number>();
	let node: Node | null;
	while ((node = walker.nextNode()) !== null) {
		if (node.nodeType !== 3) {
			const element = node as Element;
			const display = styleOf(element).display;
			if (element.tagName === "BR" || (display !== "inline" && display !== "contents")) segment = undefined;
			continue;
		}
		const parent = node.parentElement;
		if (!parent || !node.textContent || parent.closest('button, [aria-hidden="true"], script, style, .tr-empty, .tr-shimmer, .tv-diff-row--gap, .tv-cmd-prompt, .ag-view-body') || parent.closest(".tr-root") !== root || !isRendered(parent)) {
			segment = undefined;
			continue;
		}
		// Computed display also separates flex/grid items and inline-block controls, not inline Markdown.
		let block = parent;
		while (block !== root && (styleOf(block).display === "inline" || styleOf(block).display === "contents")) block = block.parentElement ?? root;
		const row = parent.closest<HTMLElement>("[data-find-row]")?.dataset.findRow ?? "$transcript";
		if (!segment || segment.block !== block || segment.row !== row) {
			segment = { block, row, nodes: [], text: "", offset: rowOffsets.get(row) ?? 0 };
			segments.push(segment);
		}
		segment.nodes.push(node as Text);
		segment.text += node.textContent;
		rowOffsets.set(row, segment.offset + segment.text.length);
	}
	const matches: DomFindMatch[] = [];
	for (const segment of segments) {
		pattern.lastIndex = 0;
		let occurrence: RegExpExecArray | null;
		while ((occurrence = pattern.exec(segment.text)) !== null) {
			const start = occurrence.index;
			const matchEnd = start + occurrence[0].length;
			const range = root.ownerDocument.createRange();
			let offset = 0;
			let started = false;
			for (const text of segment.nodes) {
				const end = offset + text.length;
				if (!started && start < end) {
					range.setStart(text, start - offset);
					started = true;
				}
				if (started && matchEnd <= end) {
					range.setEnd(text, matchEnd - offset);
					break;
				}
				offset = end;
			}
			matches.push({ row: segment.row, offset: segment.offset + start, range });
		}
	}
	return matches;
}
