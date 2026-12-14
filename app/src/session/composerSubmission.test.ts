import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { type PromptSnippet, prepareComposerSubmission } from "./composerSubmission.ts";
import { type ComposerDraft, EMPTY_DRAFT } from "./drafts.ts";

function snippet(id: string, placement: PromptSnippet["placement"], body: string): PromptSnippet {
	return {
		id, name: id, description: "", placement, order: 0, body,
		scope: "user", source: "user", path: `/snippets/${id}.md`,
	};
}

// Selection order, not name/order sorting, controls composition within each placement.
const snippets = [
	snippet("append-z", "append", "APPEND ONE"),
	snippet("prepend-z", "prepend", "PREPEND ONE"),
	snippet("prepend-a", "prepend", "PREPEND TWO"),
	snippet("append-a", "append", "APPEND TWO"),
];

function draft(text: string): ComposerDraft {
	return { text, images: [], snippets };
}

describe("prepareComposerSubmission", () => {
	test("keeps the skill command first and wraps its user arguments in all selected snippets", () => {
		const current = draft("/skill:review USER PROMPT");
		const result = prepareComposerSubmission(current, true);
		assert.equal(result.command, true);
		assert.equal(result.message,
			"/skill:review PREPEND ONE\n\nPREPEND TWO\n\nUSER PROMPT\n\nAPPEND ONE\n\nAPPEND TWO");
		assert.equal(result.text, "/skill:review USER PROMPT");
		assert.deepEqual(result.cleared, EMPTY_DRAFT);
		// The original draft remains available to the send failure restoration guard.
		assert.equal(current.text, "/skill:review USER PROMPT");
		assert.strictEqual(current.snippets, snippets);
	});

	test("an argumentless skill receives all selected snippets in placement order", () => {
		const result = prepareComposerSubmission(draft("/skill:review"), true);
		const [command, ...args] = result.message.split(/\s+/u);
		assert.equal(command, "/skill:review");
		assert.equal(args.join(" "), "PREPEND ONE PREPEND TWO APPEND ONE APPEND TWO");
		assert.deepEqual(result.cleared, EMPTY_DRAFT);
	});

	test("preserves Unicode names and multiline arguments without flattening their contents", () => {
		const result = prepareComposerSubmission(draft("/skill:审查\tRésumé 🧪\n  第二行\n\nlast line"), true);
		assert.equal(result.message,
			"/skill:审查 PREPEND ONE\n\nPREPEND TWO\n\nRésumé 🧪\n  第二行\n\nlast line\n\nAPPEND ONE\n\nAPPEND TWO");
	});

	test("skills without selected snippets keep the original trimmed command text exactly", () => {
		const current = { ...draft("  /skill:review\t  Résumé\n  next line  "), snippets: [] };
		const result = prepareComposerSubmission(current, true);
		assert.equal(result.message, "/skill:review\t  Résumé\n  next line");
		assert.equal(result.message, result.text);
	});

	test("ordinary slash commands keep snippets selected and are never composed", () => {
		for (const text of ["/clear", "/model switch", "/skills:review", "/skill", "/skill:", "/skill: args"]) {
			const current = draft(text);
			const result = prepareComposerSubmission(current, true);
			assert.equal(result.command, true, text);
			assert.equal(result.message, text);
			assert.equal(result.cleared.text, "");
			assert.strictEqual(result.cleared.snippets, snippets);
			assert.notStrictEqual(result.cleared, current);
		}
	});

	test("without a bridge a skill stays literal and retains its snippets for the next prompt", () => {
		const result = prepareComposerSubmission(draft("/skill:review USER PROMPT"), false);
		assert.equal(result.command, true);
		assert.equal(result.message, "/skill:review USER PROMPT");
		assert.strictEqual(result.cleared.snippets, snippets);
	});

	test("a skill-looking image submission remains a literal snippet-wrapped prompt", () => {
		const current: ComposerDraft = {
			...draft("/skill:review USER PROMPT"),
			images: [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }],
		};
		const result = prepareComposerSubmission(current, true);
		assert.equal(result.command, false);
		assert.equal(result.message,
			"PREPEND ONE\n\nPREPEND TWO\n\n/skill:review USER PROMPT\n\nAPPEND ONE\n\nAPPEND TWO");
		assert.strictEqual(result.cleared, EMPTY_DRAFT);
	});

	test("bridged non-skill slash commands still run with images attached and preserve images and snippets", () => {
		const images = [{ type: "image" as const, data: "aW1hZ2U=", mimeType: "image/png" }];
		for (const text of ["/model", "/clear", "/thinking high", "/skill", "/skill:"]) {
			const current: ComposerDraft = { ...draft(text), images };
			const result = prepareComposerSubmission(current, true);
			assert.equal(result.command, true, text);
			assert.equal(result.message, text);
			assert.equal(result.cleared.text, "");
			assert.strictEqual(result.cleared.images, images);
			assert.strictEqual(result.cleared.snippets, snippets);
		}
	});

	test("without a bridge, slash text with images stays a prompt so images are not dropped", () => {
		const images = [{ type: "image" as const, data: "aW1hZ2U=", mimeType: "image/png" }];
		const current: ComposerDraft = { ...draft("/model"), images };
		const result = prepareComposerSubmission(current, false);
		assert.equal(result.command, false);
		assert.strictEqual(result.cleared, EMPTY_DRAFT);
	});

	test("ordinary prompt composition and raw recall text stay unchanged", () => {
		const result = prepareComposerSubmission(draft("  USER PROMPT  "), true);
		assert.equal(result.command, false);
		assert.equal(result.text, "USER PROMPT");
		assert.equal(result.message,
			"PREPEND ONE\n\nPREPEND TWO\n\nUSER PROMPT\n\nAPPEND ONE\n\nAPPEND TWO");
		assert.strictEqual(result.cleared, EMPTY_DRAFT);
	});

	test("a skill token inside a prompt is not reclassified as a slash command", () => {
		const result = prepareComposerSubmission(draft("Please /skill:review this"), true);
		assert.equal(result.command, false);
		assert.equal(result.message,
			"PREPEND ONE\n\nPREPEND TWO\n\nPlease /skill:review this\n\nAPPEND ONE\n\nAPPEND TWO");
	});

	test("consumed snippets do not repeat on a later skill or ordinary prompt", () => {
		const first = prepareComposerSubmission(draft("/skill:review FIRST"), true);
		for (const text of ["/skill:review SECOND", "SECOND PROMPT"]) {
			const next = prepareComposerSubmission({ ...first.cleared, text }, true);
			assert.equal(next.message, text);
			assert.deepEqual(next.cleared.snippets, []);
		}
	});

	test("pending skills have distinct cleared identities from later skill and plain submissions", () => {
		for (const selected of [snippets, []]) {
			const original = { ...draft("/skill:review FIRST"), snippets: selected };
			const first = prepareComposerSubmission(original, true);
			for (const text of ["/skill:review SECOND", "SECOND PROMPT"]) {
				const laterDraft = { ...first.cleared, text };
				const later = prepareComposerSubmission(laterDraft, true);
				// A late failure cannot match the later draft in the pane's reference guard.
				assert.notStrictEqual(first.cleared, later.cleared);
				assert.deepEqual(first.cleared, EMPTY_DRAFT);
				assert.deepEqual(later.cleared, EMPTY_DRAFT);
			}
		}
	});

	test("ordinary slash retention still lets the next prompt consume the snippets once", () => {
		const command = prepareComposerSubmission(draft("/clear"), true);
		const prompt = prepareComposerSubmission({ ...command.cleared, text: "USER PROMPT" }, true);
		assert.equal(prompt.message,
			"PREPEND ONE\n\nPREPEND TWO\n\nUSER PROMPT\n\nAPPEND ONE\n\nAPPEND TWO");
		assert.strictEqual(prompt.cleared, EMPTY_DRAFT);
	});
});
