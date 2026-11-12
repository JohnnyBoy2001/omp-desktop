// Unit tests of transcript links to other omp sessions: `npm test` in app/ (node --test).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { LiveSession, PreviousSession } from "../host/types.ts";
import { sessionLinkPath, sessionLinkTarget } from "./sessionLink.ts";

const DEFAULT_JOURNAL = "C:\\Users\\me\\.omp\\agent\\sessions\\-C--work-\\2026-11-12T10-00-00-000Z_abc.jsonl";
const PROFILE_JOURNAL = "C:\\Users\\me\\.omp\\profiles\\work\\agent\\sessions\\-C--work-\\2026-11-12T10-00-00-000Z_def.jsonl";

const liveRow = (instanceId: string, sessionFile: string | null): LiveSession =>
	({ instanceId, bridge: sessionFile === null ? null : { sessionFile } }) as LiveSession;

describe("sessionLinkPath", () => {
	test("turns a file: URL of a journal into its Windows path, decoding escapes", () => {
		assert.equal(sessionLinkPath("file:///C:/Users/me/.omp/agent/sessions/-C--work-/2026-11-12T10-00-00-000Z_abc.jsonl"), DEFAULT_JOURNAL);
		assert.equal(sessionLinkPath("file:///C:/Users/John%20Doe/s/b/x.JSONL"), "C:\\Users\\John Doe\\s\\b\\x.JSONL");
	});

	test("ignores other files, schemes and remote file hosts", () => {
		for (const href of [
			"file:///C:/Users/me/notes.md",
			"https://example.com/a.jsonl",
			"C:/Users/me/.omp/agent/sessions/b/x.jsonl",
			"file://server/share/b/x.jsonl",
			"not a url",
		]) {
			assert.equal(sessionLinkPath(href), null, href);
		}
	});
});

describe("sessionLinkTarget", () => {
	test("opens the live session that writes the journal, matching paths case- and separator-insensitively", () => {
		const live = [liveRow("other", "C:\\x.jsonl"), liveRow("no-bridge", null), liveRow("abc", DEFAULT_JOURNAL.toUpperCase().replace(/\\/g, "/"))];
		assert.deepEqual(sessionLinkTarget(DEFAULT_JOURNAL, live, {}), { kind: "live", instanceId: "abc" });
	});

	test("opens a non-live journal read-only, with a listed record's own path and profile", () => {
		const record = { path: PROFILE_JOURNAL, profile: "work" } as PreviousSession;
		assert.deepEqual(sessionLinkTarget(PROFILE_JOURNAL.toLowerCase(), [liveRow("other", "C:\\x.jsonl")], { [record.path]: record }), {
			kind: "previous",
			path: PROFILE_JOURNAL,
			profile: "work",
		});
	});

	test("derives an unlisted journal's profile from the store layout", () => {
		assert.deepEqual(sessionLinkTarget(PROFILE_JOURNAL, [], {}), { kind: "previous", path: PROFILE_JOURNAL, profile: "work" });
		assert.deepEqual(sessionLinkTarget(DEFAULT_JOURNAL, [], {}), { kind: "previous", path: DEFAULT_JOURNAL, profile: "default" });
	});
});
