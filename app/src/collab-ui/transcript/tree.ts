import { escapeHtml } from "../lib/format.ts";

/** Called at Markdown block boundaries, never inside a code fence. Keep unfinished blocks as source. */
export function treeBlock(source: string) {
	const open = /^ {0,3}(:{3,})tree(?:[ \t]+([^\n]*))?\n/i.exec(source);
	if (!open) return;
	const close = /^ {0,3}(:{3,})[ \t]*$/gm;
	close.lastIndex = open[0].length;
	const end = close.exec(source);
	if (!end || end[1] !== open[1]) return;

	const title = open[2]?.trim();
	let html = '<div class="tr-tree">';
	if (title) html += `<div class="tr-tree-title">${escapeHtml(title)}</div>`;
	// Track actual indent columns rather than assuming two spaces per nesting level.
	const levels: number[] = [];
	for (const line of source.slice(open[0].length, end.index).split("\n")) {
		if (!line.trim()) continue;
		const [, space, label] = /^([ \t]*)(?:[-+*][ \t]+)?(.+)$/.exec(line)!;
		const indent = space.replaceAll("\t", "    ").length;
		while (levels.length > 1 && indent < levels.at(-1)!) {
			levels.pop();
			html += "</li></ul>";
		}
		if (!levels.length || indent > levels.at(-1)!) {
			levels.push(indent);
			html += "<ul>";
		} else {
			html += "</li>";
		}
		const name = label.trim().replace(/^`([^`]+)`$/, "$1");
		const folder = name.endsWith("/") ? ' class="tr-tree-dir"' : "";
		html += `<li><span${folder}>${escapeHtml(name)}</span>`;
	}
	if (!levels.length) return;
	html += "</li></ul>".repeat(levels.length) + "</div>\n";
	return { type: "tree", raw: source.slice(0, close.lastIndex + 1), html };
}
