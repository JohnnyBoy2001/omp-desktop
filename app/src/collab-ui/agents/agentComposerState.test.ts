import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createAgentComposerState, reduceAgentComposer } from "./agentComposerState.ts";

const image = { type: "image" as const, mimeType: "image/png", data: "AQ==" };
const nextImage = { ...image, data: "Ag==" };
const writable = { type: "submit" as const, canWrite: true, canAttach: true };

function imageDraft(text = "") {
	let state = createAgentComposerState();
	state = reduceAgentComposer(state, { type: "text", text });
	return reduceAgentComposer(state, { type: "images", images: [image] });
}

describe("subagent image submission", () => {
	test("image-only messages are sendable; empty and whitespace-only text are not", () => {
		const empty = createAgentComposerState();
		assert.equal(reduceAgentComposer(empty, writable).submission, null);
		const blank = reduceAgentComposer(empty, { type: "text", text: " \n " });
		assert.equal(reduceAgentComposer(blank, writable).submission, null);
		const attached = imageDraft();
		const pending = reduceAgentComposer(attached, writable);
		assert.deepEqual(pending.submission, { text: "", images: [image] });
		const admitted = reduceAgentComposer(pending, { type: "settled", submission: pending.submission! });
		assert.deepEqual(admitted.draft, { text: "", images: [] });
	});

	test("pending prevents duplicate admission even when the draft changes", () => {
		const pending = reduceAgentComposer(imageDraft("first message"), writable);
		const edited = reduceAgentComposer(pending, { type: "text", text: "next message" });
		const repeated = reduceAgentComposer(edited, writable);
		assert.deepEqual(repeated.submission, { text: "first message", images: [image] });
		assert.deepEqual(repeated.draft, { text: "next message", images: [image] });
	});

	test("loss of write permission or attachment transport never consumes attachments", () => {
		const ready = imageDraft("keep me");
		for (const permission of [{ canWrite: false, canAttach: true }, { canWrite: true, canAttach: false }]) {
			const blocked = reduceAgentComposer(ready, { type: "submit", ...permission });
			assert.equal(blocked.submission, null);
			assert.deepEqual(blocked.draft, { text: "keep me", images: [image] });
			assert.ok(blocked.error);
		}
		const text = reduceAgentComposer(createAgentComposerState(), { type: "text", text: "still available without the bridge" });
		assert.deepEqual(reduceAgentComposer(text, { type: "submit", canWrite: true, canAttach: false }).submission,
			{ text: "still available without the bridge", images: [] });
	});

	test("admission removes submitted A but keeps B ingested while pending out of the first payload", () => {
		const pending = reduceAgentComposer(imageDraft("  compare these\nwithout trimming  "), writable);
		const ingested = reduceAgentComposer(pending, { type: "images", images: [nextImage] });
		assert.deepEqual(ingested.submission, { text: "  compare these\nwithout trimming  ", images: [image] });
		const admitted = reduceAgentComposer(ingested, { type: "settled", submission: pending.submission! });
		assert.deepEqual(admitted.draft, { text: "", images: [nextImage] });
		assert.equal(admitted.submission, null);
		assert.deepEqual(reduceAgentComposer(admitted, writable).submission, { text: "", images: [nextImage] });
	});

	test("editing text while pending retains the new text but never retains admitted images", () => {
		const pending = reduceAgentComposer(imageDraft("old message"), writable);
		const edited = reduceAgentComposer(pending, { type: "text", text: "new message" });
		const admitted = reduceAgentComposer(edited, { type: "settled", submission: pending.submission! });
		assert.deepEqual(admitted.draft, { text: "new message", images: [] });
		assert.deepEqual(reduceAgentComposer(admitted, writable).submission, { text: "new message", images: [] });
	});

	test("removal during admission stays removed and a newly attached identical image is not consumed", () => {
		const ready = reduceAgentComposer(imageDraft(), { type: "images", images: [nextImage] });
		const pending = reduceAgentComposer(ready, writable);
		let edited = reduceAgentComposer(pending, { type: "remove", index: 0 });
		const reattached = { ...image };
		edited = reduceAgentComposer(edited, { type: "images", images: [reattached] });
		const admitted = reduceAgentComposer(edited, { type: "settled", submission: pending.submission! });
		assert.deepEqual(admitted.draft, { text: "", images: [reattached] });
		assert.deepEqual(reduceAgentComposer(admitted, writable).submission, { text: "", images: [reattached] });
	});

	test("failure preserves all current edits, additions and removals and permits an explicit retry", () => {
		const pending = reduceAgentComposer(imageDraft("old message"), writable);
		let edited = reduceAgentComposer(pending, { type: "text", text: "new message" });
		edited = reduceAgentComposer(edited, { type: "images", images: [nextImage] });
		edited = reduceAgentComposer(edited, { type: "remove", index: 0 });
		const failed = reduceAgentComposer(edited, { type: "settled", submission: pending.submission!, error: "Image rejected" });
		assert.deepEqual(failed.draft, { text: "new message", images: [nextImage] });
		assert.equal(failed.submission, null);
		assert.equal(failed.error, "Image rejected");
		const retry = reduceAgentComposer(failed, writable);
		assert.deepEqual(retry.submission, { text: "new message", images: [nextImage] });
		assert.equal(retry.error, null);
	});

	test("a late completion of a failed attempt cannot settle an unchanged retry payload", () => {
		const pending = reduceAgentComposer(imageDraft("retry this"), writable);
		const failed = reduceAgentComposer(pending, { type: "settled", submission: pending.submission!, error: "Delivery unknown" });
		assert.deepEqual(failed.draft, { text: "retry this", images: [image] });
		const retry = reduceAgentComposer(failed, writable);
		const lateSuccess = reduceAgentComposer(retry, { type: "settled", submission: pending.submission! });
		assert.deepEqual(lateSuccess, retry);
		const lateFailure = reduceAgentComposer(lateSuccess, { type: "settled", submission: pending.submission!, error: "late failure" });
		assert.deepEqual(lateFailure, retry);
		const admitted = reduceAgentComposer(lateFailure, { type: "settled", submission: retry.submission! });
		assert.deepEqual(admitted.draft, { text: "", images: [] });
		assert.equal(admitted.submission, null);
	});

	test("a foreign owner's completion cannot settle the current owner's pending payload", () => {
		const old = reduceAgentComposer(imageDraft("first agent"), writable);
		const next = reduceAgentComposer(imageDraft("second agent"), writable);
		assert.deepEqual(reduceAgentComposer(next, { type: "settled", submission: old.submission! }), next);
		assert.deepEqual(reduceAgentComposer(next, { type: "settled", submission: old.submission!, error: "late failure" }), next);
	});
});
