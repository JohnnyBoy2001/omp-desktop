/**
 * Incremental JSONL parsing for streamed subagent transcripts.
 *
 * Ported from oh-my-pi `packages/collab-web/src/lib/jsonl.ts`
 * (https://github.com/can1357/oh-my-pi @ 2a2c6dcbbb558c0f8145f67f28b3370984f2bf60).
 * Copyright (c) 2025 Mario Zechner, (c) 2025-2026 Can Bölük, (c) 2026 Stencil Labs, Inc.
 * MIT License — see ../LICENSE-oh-my-pi.
 *
 * Transcript bytes arrive in arbitrary chunks; the trailing partial line is
 * returned as `carry` and prepended to the next chunk by the caller.
 * Unparseable complete lines are skipped (tolerant decode).
 */
export function parseJsonl(text: string, carry: string): { items: unknown[]; carry: string } {
	const lines = (carry + text).split("\n");
	const nextCarry = lines.pop() ?? "";
	const items: unknown[] = [];
	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			items.push(JSON.parse(trimmed));
		} catch {
			// skip unparseable line
		}
	}
	return { items, carry: nextCarry };
}
