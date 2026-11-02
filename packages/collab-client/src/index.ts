/**
 * @omp-desktop/collab-client — framework-free Collab v3 guest client.
 *
 * ```ts
 * const client = connect(controlLink, { displayName: "OMP Desktop" });
 * const off = client.onChange(() => render(client.getSnapshot()));
 * await client.whenLive();
 * client.prompt("hello");
 * client.abort();
 * client.close();
 * ```
 */

export {
	type ActiveTool,
	type AgentCommand,
	type ConnectionPhase,
	connect,
	GuestClient,
	type GuestClientOptions,
	type GuestSnapshot,
	type Notice,
	type TranscriptResult,
} from "./client.ts";
export { parseJsonl } from "./jsonl.ts";
export { parseCollabLink, phoneLink } from "./link.ts";
export type { ConnectionEvent } from "./socket.ts";
export { decideTranscriptPoll, type TranscriptPollDecision } from "./transcript-poll.ts";
export * from "./wire.ts";
