import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { PromptSnippet } from "./composerSubmission.ts";
import {
	canEditSnippetInPlace,
	createEmptySnippetDraft,
	DEFAULT_SNIPPET_ORDER,
	draftFromSnippet,
	filterVisibleSnippets,
	reconcileSelectionAfterSave,
	validateSnippetDraft,
} from "./snippetEditor.ts";
function makeSnippet(overrides: Partial<PromptSnippet> = {}): PromptSnippet {
	return {
		id: "/snippets/plan-first.md",
		path: "/snippets/plan-first.md",
		name: "Plan First",
		description: "Share a short plan first.",
		placement: "prepend",
		order: 10,
		body: "Share a short plan before editing.",
		scope: "builtin",
		source: "builtin",
		...overrides,
	};
}

describe("snippetEditor helpers", () => {
	test("marks only user and project snippets as editable in place", () => {
		assert.equal(canEditSnippetInPlace(makeSnippet({ source: "builtin", scope: "builtin" })), false);
		assert.equal(canEditSnippetInPlace(makeSnippet({ source: "inherited", scope: "user" })), false);
		assert.equal(canEditSnippetInPlace(makeSnippet({ source: "user", scope: "user" })), true);
		assert.equal(canEditSnippetInPlace(makeSnippet({ source: "project", scope: "project" })), true);
	});

	test("draftFromSnippet enters customize mode for builtin snippets without mutating builtin path", () => {
		const builtin = makeSnippet();
		const draft = draftFromSnippet(builtin);
		assert.equal(draft.mode, "customize");
		assert.equal(draft.path, undefined);
		assert.equal(draft.sourceId, builtin.id);
		assert.equal(draft.sourceKind, "builtin");
		assert.equal(draft.scope, "user");
		assert.equal(draft.name, "Plan First");
		assert.equal(draft.orderText, "10");
	});

	test("draftFromSnippet enters edit mode for user/project snippets and clears default order text", () => {
		const proj = makeSnippet({
			id: "/repo/.omp/snippets/custom.md",
			path: "/repo/.omp/snippets/custom.md",
			source: "project",
			scope: "project",
			order: DEFAULT_SNIPPET_ORDER,
		});
		const draft = draftFromSnippet(proj);
		assert.equal(draft.mode, "edit");
		assert.equal(draft.path, proj.path);
		assert.equal(draft.scope, "project");
		assert.equal(draft.orderText, "");
	});

	test("validateSnippetDraft trims valid drafts and rejects missing or malformed fields", () => {
		const ok = validateSnippetDraft({
			...createEmptySnippetDraft("append"),
			name: "  Verify  ",
			description: "  Run tests  ",
			orderText: " 25 ",
			body: "  Run targeted tests.  ",
		});
		assert.equal(ok.ok, true);
		if (ok.ok) {
			assert.deepEqual(ok.params, {
				scope: "user",
				name: "Verify",
				description: "Run tests",
				placement: "append",
				order: 25,
				body: "Run targeted tests.",
			});
		}

		assert.equal(validateSnippetDraft(createEmptySnippetDraft()).ok, false);
		assert.equal(
			validateSnippetDraft({ ...createEmptySnippetDraft(), name: "Valid", body: "Body", orderText: "12.5" }).ok,
			false,
		);
		assert.equal(
			validateSnippetDraft({ ...createEmptySnippetDraft(), name: "Line1\nLine2", body: "Body" }).ok,
			false,
		);
	});

	test("reconcileSelectionAfterSave carries selection from builtin id to user override id", () => {
		const builtin = makeSnippet({ id: "/install/bridge/snippets/plan-first.md" });
		const override = makeSnippet({
			id: "/home/.omp/agent/snippets/plan-first.md",
			path: "/home/.omp/agent/snippets/plan-first.md",
			source: "user",
			scope: "user",
		});
		const other = makeSnippet({ id: "/install/bridge/snippets/concise.md", name: "Concise" });
		const enabled = new Set([builtin.id, other.id, "/stale/deleted.md"]);

		const reconciled = reconcileSelectionAfterSave(enabled, builtin.id, override, [override, other]);
		assert.deepEqual([...reconciled].sort(), [override.id, other.id].sort());
	});

	test("filterVisibleSnippets hides only builtin starters when disabled", () => {
		const builtin = makeSnippet({ id: "/b/plan.md", source: "builtin", scope: "builtin" });
		const inherited = makeSnippet({ id: "/i/inh.md", source: "inherited", scope: "user" });
		const user = makeSnippet({ id: "/u/usr.md", source: "user", scope: "user" });
		const project = makeSnippet({ id: "/p/prj.md", source: "project", scope: "project" });
		const all = [builtin, inherited, user, project];

		assert.deepEqual(filterVisibleSnippets(all, false), all);
		assert.deepEqual(filterVisibleSnippets(all, true), [inherited, user, project]);
	});
});
