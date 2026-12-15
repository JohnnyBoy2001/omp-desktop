import assert from "node:assert/strict";
import test from "node:test";
import { treeBlock } from "./tree.ts";

test("nested lists close at the right sibling and leave the next paragraph intact", () => {
	const source = ":::tree Project\n- app/\n    - `src/`\n        - index.ts\n    - package.json\n- README.md\n:::\nNext";
	const block = treeBlock(source)!;
	assert.equal(source.slice(block.raw.length), "Next");
	assert.match(block.html, /Project<\/div><ul><li><span class="tr-tree-dir">app\/<\/span><ul>/);
	assert.match(block.html, /index.ts<\/span><\/li><\/ul><\/li><li><span>package.json<\/span><\/li><\/ul><\/li><li><span>README.md/);
});

test("plain indented names and titles are text, not HTML", () => {
	const block = treeBlock("::::tree <demo>\nroot/\n\t<img src=x> & notes\n::::")!;
	assert.match(block.html, /&lt;demo&gt;/);
	assert.match(block.html, /root\/<\/span><ul><li><span>&lt;img src=x&gt; &amp; notes/);
});

test("streaming, empty and unrelated blocks stay in Markdown", () => {
	for (const text of [":::tree\n- partial", ":::tree\n:::", ":::trees\nx\n:::", "```\n:::tree\nx\n:::\n```"])
		assert.equal(treeBlock(text), undefined);
});
