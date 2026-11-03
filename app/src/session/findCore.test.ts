import assert from "node:assert/strict";
import { test } from "node:test";
import { collectFindMatches, isCompleteFindTranscript, retainFindMatch, stepFindMatch } from "./findCore.ts";

test("unpaged history find accepts skipped malformed lines but rejects tail pages and impossible counts", () => {
	assert.equal(isCompleteFindTranscript({ start: 1, total: 2, entries: ["tail"] }), false);
	assert.equal(isCompleteFindTranscript({ start: 0, total: 2, entries: ["parsed"] }), true);
	assert.equal(isCompleteFindTranscript({ start: 0, total: 2, entries: ["first", "second"] }), true);
	assert.equal(isCompleteFindTranscript({ start: 0, total: 2, entries: ["first", "second", "extra"] }), false);
	assert.equal(isCompleteFindTranscript({ start: 0, total: 0, entries: [] }), true);
});

test("navigation wraps in both directions, including one and zero matches", () => {
	assert.equal(stepFindMatch(2, 3, 1), 0);
	assert.equal(stepFindMatch(0, 3, -1), 2);
	assert.equal(stepFindMatch(0, 1, 1), 0);
	assert.equal(stepFindMatch(0, 1, -1), 0);
	assert.equal(stepFindMatch(-1, 0, 1), -1);
});

test("streaming changes retain the selected row/offset without depending on the old result index", () => {
	const selected = { row: "middle", offset: 42 };
	assert.equal(retainFindMatch([{ row: "older", offset: 0 }, selected, { row: "new", offset: 4 }], selected, 0), 1);
	assert.equal(retainFindMatch([selected], selected, 1), 0);
	assert.equal(retainFindMatch([{ row: "other", offset: 3 }], selected, 9), 0);
	assert.equal(retainFindMatch([], selected, 0), -1);
	assert.equal(retainFindMatch([{ row: "new", offset: 0 }], null, -1), 0);
});

/** Minimal DOM fixture: real node ancestry, text traversal and range endpoints, without a browser dependency. */
class FixtureNode {
	nodeType = 1;
	tagName: string;
	parentElement: FixtureNode | null = null;
	children: FixtureNode[] = [];
	textContent = "";
	dataset: { findRow?: string } = {};
	classes: string[] = [];
	ariaHidden = false;
	display: string;
	visibility = "";
	hasBox: boolean;
	constructor(tag: string, children: (FixtureNode | string)[] = []) {
		this.tagName = tag.toUpperCase();
		this.display = ["DIV", "P", "PRE", "LI", "H1", "H2", "H3", "H4", "H5", "H6", "TD", "TH", "SUMMARY"].includes(this.tagName) ? "block" : this.tagName === "BUTTON" ? "inline-block" : "inline";
		this.hasBox = this.tagName !== "ANNOTATION";
		for (const child of children) {
			const node = typeof child === "string" ? new FixtureText(child) : child;
			node.parentElement = this;
			this.children.push(node);
		}
	}
	checkVisibility(): boolean {
		if (!this.hasBox || this.display === "contents") return false;
		for (let node: FixtureNode | null = this; node; node = node.parentElement) {
			if (node.display === "none") return false;
		}
		return true;
	}
	closest(selector: string): FixtureNode | null {
		for (let node: FixtureNode | null = this; node; node = node.parentElement) {
			if (selector.split(",").some(part => {
				const sel = part.trim();
				if (sel.startsWith(".")) return node!.classes.includes(sel.slice(1));
				if (sel === "[data-find-row]") return node!.dataset.findRow !== undefined;
				if (sel === '[aria-hidden="true"]') return node!.ariaHidden;
				return node!.tagName === sel.toUpperCase();
			})) return node;
		}
		return null;
	}
}
class FixtureText extends FixtureNode {
	constructor(text: string) { super("#text"); this.nodeType = 3; this.textContent = text; }
	get length(): number { return this.textContent.length; }
}
function fixture(children: FixtureNode[]): HTMLElement {
	const root = new FixtureNode("div", children);
	root.classes = ["tr-root"];
	const flatten = (node: FixtureNode): FixtureNode[] => node.children.flatMap(child => [child, ...flatten(child)]);
	Object.assign(root, { ownerDocument: {
		defaultView: { getComputedStyle: (element: FixtureNode) => {
			let visibility = "visible";
			for (let node: FixtureNode | null = element; node; node = node.parentElement) {
				if (node.visibility) { visibility = node.visibility; break; }
			}
			const parentDisplay = element.parentElement?.display;
			const display = element.display === "inline" && (parentDisplay === "flex" || parentDisplay === "grid") ? "block" : element.display;
			return { display, visibility };
		} },
		createTreeWalker: () => {
			const nodes = flatten(root);
			let index = 0;
			return { nextNode: () => nodes[index++] ?? null };
		},
		createRange: () => {
			const range = {
				startContainer: null as FixtureNode | null, startOffset: 0, endContainer: null as FixtureNode | null, endOffset: 0,
				setStart(node: FixtureNode, offset: number) { this.startContainer = node; this.startOffset = offset; },
				setEnd(node: FixtureNode, offset: number) { this.endContainer = node; this.endOffset = offset; },
			};
			return range as unknown as Range;
		},
	} });
	return root as unknown as HTMLElement;
}
function scan(root: HTMLElement, query: string) {
	const previous = Object.getOwnPropertyDescriptor(globalThis, "NodeFilter");
	Object.defineProperty(globalThis, "NodeFilter", { configurable: true, value: { SHOW_TEXT: 4, SHOW_ELEMENT: 1 } });
	try { return collectFindMatches(root, query); }
	finally { if (previous) Object.defineProperty(globalThis, "NodeFilter", previous); else Reflect.deleteProperty(globalThis, "NodeFilter"); }
}

test("find treats punctuation as literal, ignores case, and returns DOM-compatible offsets", () => {
	const offsets = (text: string, query: string) => scan(fixture([new FixtureNode("p", [text])]), query)
		.map(({ range }) => ({ start: range.startOffset, end: range.endOffset }));
	assert.deepEqual(offsets("😀 Needle.7+? / NEEDLE.7+? / needleX777", "needle.7+?"), [{ start: 3, end: 13 }, { start: 16, end: 26 }]);
	assert.deepEqual(offsets("a [x] b [X]", "[x]"), [{ start: 2, end: 5 }, { start: 8, end: 11 }]);
	assert.deepEqual(offsets("foo", ""), []);
	assert.deepEqual(offsets("foo", "missing"), []);
	assert.deepEqual(offsets("banana", "ana"), [{ start: 1, end: 4 }]);
	// Case folding must not shift later matches (lowercasing İ expands to two UTF-16 units).
	assert.deepEqual(offsets("İx X", "x"), [{ start: 1, end: 2 }, { start: 3, end: 4 }]);
});

test("find spans inline Markdown nodes and sets exact range endpoints", () => {
	const paragraph = new FixtureNode("p", ["Ne", new FixtureNode("strong", ["edle"]), ".7+?"]);
	const matches = scan(fixture([paragraph]), "needle.7+?");
	assert.equal(matches.length, 1);
	assert.equal(matches[0].range.startContainer, paragraph.children[0]);
	assert.equal(matches[0].range.startOffset, 0);
	assert.equal(matches[0].range.endContainer, paragraph.children[2]);
	assert.equal(matches[0].range.endOffset, 4);
});

test("find skips unrendered gutters, annotation source and hidden text while keeping visible author badges", () => {
	const gutter = new FixtureNode("div", ["agent needle"]);
	gutter.classes = ["tr-gutter"];
	gutter.display = "none";
	const badge = new FixtureNode("span", ["Casey needle"]);
	badge.classes = ["tr-badge"];
	badge.display = "inline-block";
	const guestGutter = new FixtureNode("div", [badge]);
	guestGutter.classes = ["tr-gutter"];
	const displayHidden = new FixtureNode("span", [new FixtureNode("strong", ["needle display hidden"])]);
	displayHidden.display = "none";
	const visibleOverride = new FixtureNode("span", ["needle visible override"]);
	visibleOverride.visibility = "visible";
	const visibilityHidden = new FixtureNode("span", ["needle visibility hidden", visibleOverride]);
	visibilityHidden.visibility = "hidden";
	const math = new FixtureNode("math", [new FixtureNode("semantics", [new FixtureNode("mi", ["needle"]), new FixtureNode("annotation", ["TeXneedle source"])])]);
	const root = fixture([gutter, guestGutter, new FixtureNode("p", [displayHidden, visibilityHidden, math])]);
	assert.equal(scan(root, "needle").length, 3);
	assert.equal(scan(root, "Casey needle").length, 1);
	assert.equal(scan(root, "agent").length, 0);
	assert.equal(scan(root, "TeXneedle").length, 0);
	assert.equal(scan(root, "display hidden").length, 0);
	assert.equal(scan(root, "visibility hidden").length, 0);
});

test("visible display-contents markup still participates in inline literal matches", () => {
	const contents = new FixtureNode("span", ["edle"]);
	contents.display = "contents";
	assert.equal(scan(fixture([new FixtureNode("p", ["Ne", contents])]), "needle").length, 1);
});

test("find never invents a substring across paragraph, hard-break, or excluded-control boundaries", () => {
	assert.equal(scan(fixture([new FixtureNode("p", ["foo"]), new FixtureNode("p", ["bar"])]), "foobar").length, 0);
	assert.equal(scan(fixture([new FixtureNode("p", ["foo", new FixtureNode("br"), "bar"])]), "foobar").length, 0);
	assert.equal(scan(fixture([new FixtureNode("p", ["foo", new FixtureNode("button", ["hidden"]), "bar"])]), "foobar").length, 0);
	assert.equal(scan(fixture([new FixtureNode("p", ["foo", new FixtureNode("div"), "bar"])]), "foobar").length, 0);
});

test("find separates CSS block and flex controls but preserves inline text inside a flex item", () => {
	const block = new FixtureNode("span", ["bar"]);
	block.display = "block";
	assert.equal(scan(fixture([new FixtureNode("p", ["foo", block])]), "foobar").length, 0);
	const name = new FixtureNode("span", ["bash"]);
	const command = new FixtureNode("span", [new FixtureNode("strong", ["ls"]), " -la"]);
	const head = new FixtureNode("div", [name, command]);
	head.display = "flex";
	const root = fixture([head]);
	assert.equal(scan(root, "bashls").length, 0);
	assert.equal(scan(root, "ls -la").length, 1);
	assert.equal(scan(root, "bash").length, 1);
});

test("find keeps distinct row identities and offsets and excludes nested agent transcripts", () => {
	const first = new FixtureNode("span", ["first needle"]);
	first.dataset.findRow = "first";
	const second = new FixtureNode("span", ["second needle"]);
	second.dataset.findRow = "second";
	const nested = new FixtureNode("div", [new FixtureNode("p", ["needle nested agent"])]);
	nested.classes = ["tr-root"];
	const agentBody = new FixtureNode("div", [new FixtureNode("p", ["needle agent body"])]);
	agentBody.classes = ["ag-view-body"];
	const root = fixture([first, second, nested, agentBody, new FixtureNode("button", ["needle chrome"])]);
	const matches = scan(root, "needle");
	assert.deepEqual(matches.map(({ row, offset }) => ({ row, offset })), [{ row: "first", offset: 6 }, { row: "second", offset: 7 }]);
	assert.equal(scan(root, "needlesecond").length, 0);
});
