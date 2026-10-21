// Test-only extension: `/usage-handoff-emit <phase>` publishes a contract-v1 status on the usage-handoff extension's
// `usage-handoff:status` bus channel, as `extensions/usage-handoff/` does, so the harnesses can check the bridge →
// host → GUI relay without reaching a real usage limit.
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

export default function usageHandoffEmitter(pi: ExtensionAPI): void {
	pi.registerCommand("usage-handoff-emit", {
		description: "Test only: emit a fake usage-handoff status",
		handler: async (args, ctx) => {
			const phase = args.trim() || "switched";
			pi.events.emit("usage-handoff:status", {
				v: 1,
				phase,
				rootAgentId: ctx.agent.id,
				sessionId: ctx.sessionManager.getSessionId(),
				provider: "anthropic",
				window: "anthropic:5h",
				usedFraction: 0.83,
				threshold: 0.8,
				fromAccount: "a@example.com",
				toAccount: "b@example.com",
				worktrees: [{ root: ctx.cwd, doc: `${ctx.cwd}\\.omp\\handoff.md` }],
				indexPath: `${ctx.cwd}\\.omp\\handoff-index.md`,
				token: "must-not-be-relayed",
				ts: Date.now(),
			});
		},
	});
}
