// Unit tests of the bold classifier behind Settings → Bold colors: `npm test` in app/ (node --test).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { type BoldToken, boldKind, leadingStrong, strongOpenTag } from "./boldKind.ts";

const strong = (text: string): BoldToken => ({ type: "strong", text, tokens: [{ type: "text", text }] });
const text = (value: string): BoldToken => ({ type: "text", text: value });

describe("boldKind", () => {
	test("status words win over quantity and label, danger before warn before ok", () => {
		for (const word of ["fail", "Failed", "failing", "ERROR", "errors", "broken", "blocked", "crash"]) {
			assert.equal(boldKind(word, true), "danger", word);
		}
		for (const word of ["risk", "Warning", "caution", "breaking", "deprecated"]) assert.equal(boldKind(word, true), "warn", word);
		for (const word of ["done", "pass", "passed", "passes", "Fixed", "works", "working", "success", "succeeded", "resolved"]) {
			assert.equal(boldKind(word, true), "ok", word);
		}
		assert.equal(boldKind("3 tests failed", true), "danger");
		assert.equal(boldKind("Fixed, but still a risk", false), "warn");
		assert.equal(boldKind("Build failed after the fix was done", false), "danger");
	});

	test("status words match whole words only", () => {
		assert.equal(boldKind("failover", false), "default");
		assert.equal(boldKind("passport", false), "default");
		assert.equal(boldKind("doneness", true), "label");
		assert.equal(boldKind("networking", false), "default");
	});

	test("a quantity starts with a digit, optionally after ~ $ + -", () => {
		for (const value of ["15 minutes", "3 files", "~2 h", "$40", "+12%", "-5 ms", " 7 "]) assert.equal(boldKind(value, true), "num", value);
		assert.equal(boldKind("v2", false), "default");
		assert.equal(boldKind("about 3", false), "default");
	});

	test("otherwise a leading bold is a label and any other bold the default", () => {
		assert.equal(boldKind("Cause:", true), "label");
		assert.equal(boldKind("Cause:", false), "default");
		assert.equal(boldKind("important", false), "default");
	});
});

describe("leadingStrong", () => {
	test("finds a bold that opens a paragraph", () => {
		const cause = strong("Cause:");
		assert.equal(leadingStrong([cause, text(" missing header")]), cause);
	});

	test("skips blank text and a task checkbox, and looks into list item text and paragraphs", () => {
		const label = strong("Fix:");
		assert.equal(leadingStrong([text("  "), label]), label);
		assert.equal(leadingStrong([{ type: "checkbox" }, { type: "text", text: "Fix: x", tokens: [label, text(" x")] }]), label);
		assert.equal(leadingStrong([{ type: "paragraph", tokens: [label] }, { type: "space" }]), label);
	});

	test("a bold after other content is not leading", () => {
		assert.equal(leadingStrong([text("Run "), strong("npm test")]), undefined);
		assert.equal(leadingStrong([{ type: "link", tokens: [strong("x")] }]), undefined);
		assert.equal(leadingStrong([]), undefined);
	});
});

describe("strongOpenTag", () => {
	test("agent replies carry the kind class", () => {
		assert.equal(strongOpenTag("Cause:", true, true), '<strong class="tr-b-label">');
		assert.equal(strongOpenTag("failed", true, true), '<strong class="tr-b-danger">');
		assert.equal(strongOpenTag("15 min", false, true), '<strong class="tr-b-num">');
		assert.equal(strongOpenTag("note", false, true), '<strong class="tr-b-default">');
	});

	test("user messages keep bold weight-only, whatever the text", () => {
		for (const value of ["Cause:", "failed", "15 min", "note"]) assert.equal(strongOpenTag(value, true, false), "<strong>");
	});
});
