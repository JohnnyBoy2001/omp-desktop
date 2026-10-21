/** Display helpers shared by the session view; the sidebar's session rows reuse the cost labels. */
import { type CostInfo, HostError } from "../host";

/** Human-readable failure text; bridge/host failures keep their machine code. */
export function describeError(err: unknown): string {
	if (err instanceof HostError) return `${err.message} (${err.code})`;
	return err instanceof Error ? err.message : String(err);
}

/** USD with cents; sub-cent totals keep three significant decimals. */
export function fmtUsd(value: number): string {
	if (value > 0 && value < 0.01) return `$${value.toFixed(3)}`;
	return `$${value.toFixed(2)}`;
}

/** A session total as shown in the header and sidebar rows: `≥` marks an estimate missing some usage. */
export function fmtCostTotal(cost: CostInfo): string {
	return `${cost.incomplete ? "≥" : ""}${fmtUsd(cost.total)}`;
}

/** Tooltip for a session total: main agent, subagents, premium requests, and whether some usage is unpriced. */
export function costBreakdown(cost: CostInfo): string {
	const premium = cost.premiumRequests ? ` · ${cost.premiumRequests} premium requests` : "";
	return `Main ${fmtUsd(cost.main)} · subagents ${fmtUsd(cost.agents)}${premium}${cost.incomplete ? " · some usage unpriced" : ""}`;
}

