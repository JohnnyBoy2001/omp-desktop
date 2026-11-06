import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { encodeImage, insertDroppedPaths, MAX_IMAGE_BYTES, partitionDroppedPaths, readDropImages } from "./fileDrop.ts";

const bytes = (...values: number[]): ArrayBuffer => new Uint8Array(values).buffer;

describe("dropped file paths", () => {
	test("ordinary paths replace the current selection and stay separate from surrounding words", () => {
		const path = String.raw`C:\Work\Readme.md`;
		const next = insertDroppedPaths("check old then", 6, 9, [path]);
		assert.equal(next.text, `check ${path}  then`);
		assert.equal(next.caret, `check ${path} `.length);
		const typed = `${next.text.slice(0, next.caret)}summarize${next.text.slice(next.caret)}`;
		assert.equal(typed, `check ${path} summarize then`);
		assert.equal(insertDroppedPaths("leftright", 4, 4, [path]).text, `left ${path} right`);
	});

	test("whitespace paths are quoted and batches use newlines without changing absolute spelling", () => {
		const paths = [String.raw`C:\Mixed CASE\日本語.txt`, String.raw`\\server\a share\file.txt`, String.raw`C:\plain.txt`];
		const next = insertDroppedPaths("", 0, 0, paths);
		assert.equal(next.text, `"${paths[0]}"\n"${paths[1]}"\n${paths[2]} `);
		assert.equal(`${next.text.slice(0, next.caret)}read these`, `"${paths[0]}"\n"${paths[1]}"\n${paths[2]} read these`);
		assert.equal(insertDroppedPaths("notes:\n", 7, 7, [paths[2]]).text, `notes:\n${paths[2]} `);
	});

	test("repeated drops insert at the resulting caret without concatenating filenames", () => {
		const first = insertDroppedPaths("use  now", 4, 4, [String.raw`C:\first.txt`]);
		const second = insertDroppedPaths(first.text, first.caret, first.caret, [String.raw`C:\second.txt`]);
		assert.equal(second.text, String.raw`use C:\first.txt C:\second.txt  now`);
	});

	test("only supported image extensions attach, retaining native indices in mixed batches", () => {
		const paths = [String.raw`C:\note.txt`, String.raw`C:\photo.JpEg`, String.raw`C:\image.svg`, String.raw`C:\gif.GIF`, String.raw`C:\folder.png\plain`, String.raw`C:\p.PNG`, String.raw`C:\w.webp`];
		const { files, images } = partitionDroppedPaths(paths);
		assert.deepEqual(files, [paths[0], paths[2], paths[4]]);
		assert.deepEqual(images, [
			{ index: 1, path: paths[1], mimeType: "image/jpeg" },
			{ index: 3, path: paths[3], mimeType: "image/gif" },
			{ index: 5, path: paths[5], mimeType: "image/png" },
			{ index: 6, path: paths[6], mimeType: "image/webp" },
		]);
	});

	test("image-only batches do not erase a text selection", () => {
		assert.deepEqual(insertDroppedPaths("keep these words", 5, 10, []), { text: "keep these words", caret: 10 });
	});
});

describe("dropped image attachments", () => {
	test("encodes existing ImageContent and preserves the inclusive 5 MiB limit", () => {
		assert.deepEqual(encodeImage(bytes(0, 127, 255), "image/png"), { type: "image", mimeType: "image/png", data: "AH//" });
		assert.equal(encodeImage(new ArrayBuffer(MAX_IMAGE_BYTES), "image/jpeg")?.type, "image");
		assert.equal(encodeImage(new ArrayBuffer(MAX_IMAGE_BYTES + 1), "image/jpeg"), null);
		assert.equal(encodeImage(bytes(1), "image/svg+xml"), null);
	});

	test("all 20 supported images attach, with no batch count limit", async () => {
		const { images } = partitionDroppedPaths(Array.from({ length: 20 }, (_, i) => `C:\\image-${i}.png`));
		const read: number[] = [];
		const result = await readDropImages(images, async index => {
			read.push(index);
			return bytes(index);
		}, () => true);
		assert.equal(result?.images.length, 20);
		assert.deepEqual(result?.rejected, []);
		assert.deepEqual(read, Array.from({ length: 20 }, (_, i) => i));
		assert.equal(result?.images[19].data, "Ew==");
	});

	test("an unreadable or oversize image is reported individually without losing neighboring files/images", async () => {
		const paths = ["C:\\note.txt", "C:\\bad.png", "C:\\good.jpg", "C:\\large.gif", "C:\\last.webp"];
		const { files, images } = partitionDroppedPaths(paths);
		const result = await readDropImages(images, async index => {
			if (index === 1) throw new Error("Not a supported image");
			return index === 3 ? new ArrayBuffer(MAX_IMAGE_BYTES + 1) : bytes(index);
		}, () => true);
		assert.deepEqual(files, [paths[0]]);
		assert.deepEqual(result?.images.map(image => image.mimeType), ["image/jpeg", "image/webp"]);
		assert.deepEqual(result?.rejected, [
			`${paths[1]} — Not a supported image`,
			`${paths[3]} — PNG/JPEG/GIF/WebP up to 5 MiB`,
		]);
	});

	test("hiding the originating composer cancels a pending image and further native reads", async () => {
		const { images } = partitionDroppedPaths(["C:\\first.png", "C:\\next.png"]);
		let active = true;
		let finish!: (buffer: ArrayBuffer) => void;
		const read: number[] = [];
		const pending = readDropImages(images, index => {
			read.push(index);
			return new Promise<ArrayBuffer>(resolve => { finish = resolve; });
		}, () => active);
		active = false;
		finish(bytes(1));
		assert.equal(await pending, null);
		assert.deepEqual(read, [0]);
	});
});
