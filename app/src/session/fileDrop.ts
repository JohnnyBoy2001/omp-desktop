import type { ImageContent } from "@omp-desktop/collab-client";

export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export interface DroppedImage {
	index: number;
	path: string;
	mimeType: string;
}

/** Keep the native spelling and index: image reads are authorized by drop ID and original path index. */
export function partitionDroppedPaths(paths: readonly string[]): { files: string[]; images: DroppedImage[] } {
	const files: string[] = [];
	const images: DroppedImage[] = [];
	for (let index = 0; index < paths.length; index++) {
		const path = paths[index];
		const extension = /\.([^./\\]+)$/.exec(path)?.[1].toLowerCase();
		const mimeType = extension === "png" ? "image/png"
			: extension === "jpg" || extension === "jpeg" ? "image/jpeg"
			: extension === "gif" ? "image/gif"
			: extension === "webp" ? "image/webp" : null;
		if (mimeType) images.push({ index, path, mimeType });
		else files.push(path);
	}
	return { files, images };
}

/** Replace the selection, separating paths from adjacent text and each other without normalizing them. */
export function insertDroppedPaths(value: string, start: number, end: number, paths: readonly string[]): { text: string; caret: number } {
	if (paths.length === 0) return { text: value, caret: end };
	const before = value.slice(0, start);
	const after = value.slice(end);
	const inserted = paths.map(path => /\s/.test(path) ? `"${path}"` : path).join("\n");
	const head = `${before}${before && !/\s$/.test(before) ? " " : ""}${inserted} `;
	return { text: `${head}${after}`, caret: head.length };
}

/** Same ImageContent encoding for pasted, selected and native dropped images. */
export function encodeImage(buffer: ArrayBuffer, mimeType: string): ImageContent | null {
	if (!IMAGE_TYPES.includes(mimeType) || buffer.byteLength === 0 || buffer.byteLength > MAX_IMAGE_BYTES) return null;
	const bytes = new Uint8Array(buffer);
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return { type: "image", data: btoa(binary), mimeType };
}

/** Browser picker/paste reader: reject unsupported or oversized files before reading their bytes. */
export async function readImage(file: File): Promise<ImageContent | null> {
	if (!IMAGE_TYPES.includes(file.type) || file.size > MAX_IMAGE_BYTES) return null;
	return encodeImage(await file.arrayBuffer(), file.type);
}

/** Merge only after the entire batch is read; cancellation cannot attach to a new composer owner. */
export async function readImageFiles(
	files: Iterable<File>,
	isActive: () => boolean,
): Promise<{ images: ImageContent[]; rejected: string[] } | null> {
	const images: ImageContent[] = [];
	const rejected: string[] = [];
	for (const file of files) {
		if (!isActive()) return null;
		try {
			const image = await readImage(file);
			if (!isActive()) return null;
			if (image) images.push(image);
			else rejected.push(`${file.name} — PNG/JPEG/GIF/WebP up to 5 MiB`);
		} catch (error) {
			if (!isActive()) return null;
			rejected.push(`${file.name} — ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return { images, rejected };
}

/** A bad image doesn't discard its neighbors. Cancellation stops reads when the originating composer is hidden. */
export async function readDropImages(
	paths: readonly DroppedImage[],
	read: (index: number) => Promise<ArrayBuffer>,
	isActive: () => boolean,
): Promise<{ images: ImageContent[]; rejected: string[] } | null> {
	const images: ImageContent[] = [];
	const rejected: string[] = [];
	for (const { index, path, mimeType } of paths) {
		if (!isActive()) return null;
		try {
			const buffer = await read(index);
			if (!isActive()) return null;
			const image = encodeImage(buffer, mimeType);
			if (image) images.push(image);
			else rejected.push(`${path} — PNG/JPEG/GIF/WebP up to 5 MiB`);
		} catch (error) {
			if (!isActive()) return null;
			rejected.push(`${path} — ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return { images, rejected };
}
