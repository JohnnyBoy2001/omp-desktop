import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionEntry } from "@omp-desktop/collab-client";
import type { ImageBlobResult } from "../../host/types.ts";
import { createTranscriptImageHydrator } from "./transcriptImages.ts";

const hash = (n: number): string => n.toString(16).padStart(64, "0");
const image = (n: number) => ({ type: "image", mimeType: "image/png", data: `blob:sha256:${hash(n)}` });
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXioAAAAASUVORK5CYII=";
const entries = (values: unknown[]): SessionEntry[] => values.map(value => JSON.stringify(value)).join("\n")
	.split("\n").map(line => JSON.parse(line));

function record(value: unknown): Record<string, unknown> {
	assert.ok(value !== null && typeof value === "object" && !Array.isArray(value));
	return value as Record<string, unknown>;
}

function content(entry: SessionEntry): Record<string, unknown>[] {
	const blocks = record(entry).content;
	assert.ok(Array.isArray(blocks));
	return blocks.map(record);
}

const status = (block: Record<string, unknown>): unknown => record(block.blob).status;

test("raw journal user, custom and tool-result images resolve before rendering, across polling batches", async () => {
	let reads = 0;
	const hydrate = createTranscriptImageHydrator(async () => {
		reads++;
		return { status: "resolved", data: png };
	}, () => true);
	const raw = entries([
		{ type: "message", message: { role: "user", content: [{ type: "text", text: "look" }, image(1)] } },
		{ type: "custom_message", content: [image(1), { ...image(2), data: "AQ==" }] },
		{ type: "message", message: { role: "toolResult", content: [image(1)], details: { images: [image(1)] } } },
	]);
	const original = structuredClone(raw);
	const resolved = await hydrate(raw);
	assert.deepEqual(resolved, entries([
		{ type: "message", message: { role: "user", content: [{ type: "text", text: "look" }, { ...image(1), data: png }] } },
		{ type: "custom_message", content: [{ ...image(1), data: png }, { ...image(2), data: "AQ==" }] },
		{ type: "message", message: { role: "toolResult", content: [{ ...image(1), data: png }], details: { images: [{ ...image(1), data: png }] } } },
	]));
	assert.equal(reads, 1);
	assert.equal(content((await hydrate(entries([{ type: "custom_message", content: [image(1)] }])))![0])[0].data, png);
	assert.equal(reads, 1, "later transcript polls reuse the image instead of re-fetching it");
	assert.deepEqual(raw, original);
});

test("missing, oversized, invalid and failed lookups remain explicit unavailable image blocks", async () => {
	const hydrate = createTranscriptImageHydrator(async value => {
		if (value === hash(1)) return { status: "missing" };
		if (value === hash(2)) return { status: "too_large", size: 9 * 1024 * 1024 };
		throw new Error("host disconnected");
	}, () => true);
	const output = content((await hydrate(entries([{ type: "custom_message", content: [
		image(1), image(2), image(3), { ...image(4), data: "blob:sha256:../private" },
	] }])))![0]);
	assert.deepEqual(output.map(block => block.data), ["", "", "", ""]);
	assert.deepEqual(output.map(status), ["missing", "too_large", "unavailable", "invalid"]);
	const withoutHost = createTranscriptImageHydrator(undefined, () => true);
	assert.equal(status(content((await withoutHost(entries([{ type: "custom_message", content: [image(1)] }])))![0])[0]), "unavailable");
});

test("an old owner completion publishes nothing and does not start the next lookup", async () => {
	let current = true;
	let reads = 0;
	const pending = Promise.withResolvers<ImageBlobResult>();
	const hydrate = createTranscriptImageHydrator(() => {
		reads++;
		return pending.promise;
	}, () => current);
	const old = hydrate(entries([{ type: "custom_message", content: [image(1), image(2)] }]));
	// Let the recursive walk reach the first image without a timer or transport.
	while (reads === 0) await Promise.resolve();
	current = false;
	pending.resolve({ status: "resolved", data: png });
	assert.equal(await old, null);
	assert.equal(reads, 1);
	const fresh = createTranscriptImageHydrator(async () => ({ status: "resolved", data: png }), () => true);
	assert.equal(content((await fresh(entries([{ type: "custom_message", content: [image(1)] }])))![0])[0].data, png);
});

test("per-image, aggregate and lookup-count bounds retain explicit blocks, never raw blob URLs", async () => {
	const max = 8 * 1024 * 1024;
	const data = "A".repeat(4 * Math.ceil(max / 3) - 1) + "=";
	const hydrate = createTranscriptImageHydrator(async () => ({ status: "resolved", data }), () => true);
	const batch = await hydrate(entries([{ type: "custom_message", content: Array.from({ length: 7 }, (_, i) => image(i)) }]));
	const blocks = content(batch![0]);
	assert.ok(blocks.slice(0, 6).every(block => block.data === data));
	assert.equal(blocks[6].data, "");
	assert.equal(status(blocks[6]), "budget_exceeded");
	const tooLarge = createTranscriptImageHydrator(async () => ({ status: "resolved", data: data + "AAAA" }), () => true);
	const oversized = content((await tooLarge(entries([{ type: "custom_message", content: [image(1)] }])))![0])[0];
	assert.equal(oversized.data, "");
	assert.equal(status(oversized), "too_large");
	let reads = 0;
	const missing = createTranscriptImageHydrator(async () => { reads++; return { status: "missing" }; }, () => true);
	const many = content((await missing(entries([{ type: "custom_message", content: Array.from({ length: 257 }, (_, i) => image(i)) }])))![0]);
	assert.equal(reads, 256);
	assert.equal(status(many[256]), "budget_exceeded");
});
