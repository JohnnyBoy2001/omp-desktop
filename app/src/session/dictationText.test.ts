// Unit tests of the composer's dictation insertion: `npm test` in app/ (node --test; dictationText.ts is pure).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { insertDictation } from "./dictationText.ts";

/** Inserts at the `|` caret (or replaces the `[…]` selection) of `marked`; returns the result with `|` at the caret. */
function dictate(marked: string, segment: string): string {
	const selection = /\[(.*?)\]/s.exec(marked);
	const value = selection ? marked.replace(/\[(.*?)\]/s, "$1") : marked.replace("|", "");
	const start = selection ? selection.index : marked.indexOf("|");
	const end = selection ? start + selection[1].length : start;
	const { text, caret } = insertDictation(value, start, end, segment);
	return `${text.slice(0, caret)}|${text.slice(caret)}`;
}

describe("insertDictation", () => {
	test("empty draft: capitalized, no padding", () => {
		assert.equal(dictate("|", "hello world."), "Hello world.|");
	});

	test("after a sentence: space and capital", () => {
		assert.equal(dictate("Fix the bug.|", "Then run the tests."), "Fix the bug. Then run the tests.|");
		assert.equal(dictate("Done?|", "yes"), "Done? Yes|");
	});

	test("mid-sentence: plain capitalized word lower-cased", () => {
		assert.equal(dictate("fix the bug in|", "The parser."), "fix the bug in the parser.|");
		assert.equal(dictate("fix the bug in |", "The parser."), "fix the bug in the parser.|");
	});

	test("mid-sentence: I, acronyms and mixed case kept", () => {
		assert.equal(dictate("and then|", "I think so"), "and then I think so|");
		assert.equal(dictate("and then|", "I'm done"), "and then I'm done|");
		assert.equal(dictate("call the|", "API now"), "call the API now|");
		assert.equal(dictate("|", "iPhone apps"), "iPhone apps|");
	});

	test("line start counts as a sentence start", () => {
		assert.equal(dictate("Notes:\n|", "first item"), "Notes:\nFirst item|");
	});

	test("before following text: space after, sentence continues", () => {
		assert.equal(dictate("please |is broken", "The parser."), "please the parser| is broken");
		assert.equal(dictate("|world", "hello"), "Hello| world");
	});

	test("no space next to punctuation or brackets", () => {
		assert.equal(dictate("a list (|)", "see below"), "a list (see below|)");
		assert.equal(dictate("word|, more", "another"), "word another|, more");
		assert.equal(dictate("she said \"|", "hi"), "she said \"hi|");
	});

	test("replaces the selection", () => {
		assert.equal(dictate("Fix [the old thing] now", "The parser"), "Fix the parser| now");
	});

	test("blank segment changes nothing", () => {
		assert.equal(dictate("abc|", "   "), "abc|");
	});
});
