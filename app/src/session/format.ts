/** Display helpers shared by the session view. */
import { HostError } from "../host";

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

