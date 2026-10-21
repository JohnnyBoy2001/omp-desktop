/**
 * Agent model chip: `SMOL · gpt-6.1-sol ◒ high` (role tag · model, thinking level). Never shrinks or wraps;
 * neighbours truncate instead (agents.css `.ah-chip`).
 */
import type { ReactNode } from "react";
import type { ModelChipData } from "./hub";

export function ModelChip({ chip }: { chip: ModelChipData }): ReactNode {
	if (!chip.role && !chip.model) return <span className="ah-chip ah-faint">—</span>;
	return (
		<span className="ah-chip">
			{chip.role ? <span className={`ah-tone--${chip.role.color}`}>{chip.role.text}</span> : null}
			{chip.role && chip.model ? <span className="ah-faint"> · </span> : null}
			{chip.fallback ? <span className="ah-tone--warning">fallback → </span> : null}
			{chip.model ? <span>{chip.model}</span> : null}
			{chip.thinking ? <span className="ah-tone--accent"> {chip.thinking}</span> : null}
		</span>
	);
}
