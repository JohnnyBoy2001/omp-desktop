import type { SessionEntry } from "@omp-desktop/collab-client";
import type { ImageBlobResult } from "../../host/types";

export type ResolveAgentImageBlob = (agentId: string, hash: string) => Promise<ImageBlobResult>;

const PREFIX = "blob:sha256:";
const MAX_IMAGE_BASE64 = 4 * Math.ceil((8 * 1024 * 1024) / 3);
const MAX_TOTAL_BYTES = 48 * 1024 * 1024;
const MAX_LOOKUPS = 256;
type Resolution = ImageBlobResult | { status: "invalid" | "unavailable" | "budget_exceeded" };

/** One transcript owner, not a global cache: serial, deduplicated and bounded across polls. */
export function createTranscriptImageHydrator(
	resolve: ((hash: string) => Promise<ImageBlobResult>) | undefined,
	isCurrent: () => boolean,
): (entries: readonly SessionEntry[]) => Promise<readonly SessionEntry[] | null> {
	const loaded = new Map<string, Resolution>();
	let remaining = MAX_TOTAL_BYTES;
	let lookups = 0;

	const load = async (hash: string): Promise<Resolution> => {
		const cached = loaded.get(hash);
		if (cached) return cached;
		if (!/^[0-9a-f]{64}$/.test(hash)) return { status: "invalid" };
		if (!resolve) return { status: "unavailable" };
		if (lookups >= MAX_LOOKUPS || remaining === 0) return { status: "budget_exceeded" };
		lookups++;
		let result: Resolution;
		try {
			result = await resolve(hash);
			if (result.status === "resolved") {
				const data = result.data;
				const bytes = Math.floor(data.length * 3 / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
				if (data.length > MAX_IMAGE_BASE64) result = { status: "too_large", size: bytes };
				else if (bytes > remaining) result = { status: "budget_exceeded" };
				else remaining -= bytes;
			}
		} catch {
			// No automatic retry of unavailable stores; reopen the conversation to try again.
			result = { status: "unavailable" };
		}
		loaded.set(hash, result);
		return result;
	};

	const visit = async (value: unknown): Promise<unknown> => {
		if (!isCurrent()) return value;
		if (Array.isArray(value)) {
			let updated: unknown[] | undefined;
			for (let i = 0; i < value.length; i++) {
				const child = await visit(value[i]);
				if (child !== value[i]) {
					updated ??= value.slice();
					updated[i] = child;
				}
			}
			return updated ?? value;
		}
		if (value === null || typeof value !== "object") return value;
		const record = value as Record<string, unknown>;
		if (record.type === "image" && typeof record.data === "string" && record.data.startsWith(PREFIX)) {
			const hash = record.data.slice(PREFIX.length);
			const result = await load(hash);
			return result.status === "resolved"
				? { ...record, data: result.data }
				: { ...record, data: "", blob: { hash, ...result } };
		}
		let updated: Record<string, unknown> | undefined;
		for (const [key, value] of Object.entries(record)) {
			const child = await visit(value);
			if (child !== value) {
				updated ??= { ...record };
				updated[key] = child;
			}
		}
		return updated ?? value;
	};

	return async entries => {
		const hydrated = await visit(entries) as readonly SessionEntry[];
		return isCurrent() ? hydrated : null;
	};
}
