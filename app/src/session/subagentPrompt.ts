import type { ImageContent } from "@omp-desktop/collab-client";

/** Fit a single host WebSocket frame, reserving room for the bridge request envelope. */
export const MAX_BRIDGE_PROMPT_PARAMS_BYTES = 16 * 1024 * 1024 - 1024;
const promptEncoder = new TextEncoder();

/** Reject image-bearing bridge prompt params before transmission: an oversized frame would drop the connection. */
export function requireBridgePromptFits<T extends object>(params: T): T {
	if (promptEncoder.encode(JSON.stringify(params)).byteLength > MAX_BRIDGE_PROMPT_PARAMS_BYTES) {
		throw new Error("This image message exceeds the bridge request limit (16 MiB UTF-8). Remove an image or shorten the text, then retry.");
	}
	return params;
}

export function prepareSubagentPrompt(agentId: string, text: string, images: readonly ImageContent[]): {
	agentId: string;
	text: string;
	images: readonly ImageContent[];
} {
	return requireBridgePromptFits({ agentId, text, images });
}

/** Admission, not a settled model turn or a successful RPC envelope, allows the editor to clear its draft. */
export function requireSubagentAdmission(result: unknown, agentId: string): void {
	if (typeof result === "object" && result !== null) {
		const reply = result as Record<string, unknown>;
		if (reply.agentId === agentId && reply.admitted === true) return;
	}
	throw new Error("The subagent did not confirm admission of the image message. Your draft has been kept.");
}

/** HostClient/bridgeCall reject with an Error carrying the host's code, not an admission result. */
export function isSubagentDeliveryUnknown(error: unknown): boolean {
	if (typeof error !== "object" || error === null || !("code" in error)) return false;
	return error.code === "timeout" || error.code === "bridge_closed" || error.code === "disconnected";
}
