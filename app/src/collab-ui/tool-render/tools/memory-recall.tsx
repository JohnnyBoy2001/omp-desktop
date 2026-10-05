/*
 * Ported from oh-my-pi `packages/collab-web/src/tool-render/tools/memory-recall.tsx`
 * (https://github.com/can1357/oh-my-pi @ 2a2c6dcbbb558c0f8145f67f28b3370984f2bf60).
 * Copyright (c) 2025 Mario Zechner, (c) 2025-2026 Can Bölük, (c) 2026 Stencil Labs, Inc.
 * MIT License — see ../../LICENSE-oh-my-pi.
 */
/**
 * `recall` — search long-term memory. Details are always empty; everything
 * lives in the result text: a `Found N relevant memories (as of … UTC):`
 * header followed by blank-line-separated `- <text> [type] (date)` bullets.
 */
import type { ReactNode } from "react";
import { Badge, Badges, InvalidArg, Output, ResultText, Row } from "../parts";
import type { ToolRenderer, ToolRenderProps } from "../types";
import { normalizeWs, resultTextOf, str, truncate } from "../util";

function foundCount(props: ToolRenderProps): number | null {
	const { result } = props;
	if (!result || result.isError) return null;
	const match = resultTextOf(result).match(/^Found (\d+) relevant/);
	return match ? Number(match[1]) : 0;
}

function Summary(props: ToolRenderProps): ReactNode {
	const query = str(props.args.query);
	const found = foundCount(props);
	return (
		<>
			{query !== null ? <span>{truncate(normalizeWs(query), 96)}</span> : <InvalidArg what="query" />}
			{found !== null && (
				<> {found > 0 ? <Badge tone="accent">{found} found</Badge> : <Badge tone="warn">no matches</Badge>}</>
			)}
		</>
	);
}

interface RecallEntry {
	text: string;
	type: string | null;
	date: string | null;
}

/** Best-effort parse of one `- <text> [type] (date)` bullet. */
function parseEntry(raw: string): RecallEntry {
	let text = raw.replace(/^-\s+/, "").trim();
	let date: string | null = null;
	let type: string | null = null;
	const dateMatch = text.match(/\s\(([^()]+)\)$/);
	if (dateMatch) {
		date = dateMatch[1] ?? null;
		text = text.slice(0, -dateMatch[0].length);
	}
	const typeMatch = text.match(/\s\[([^[\]]+)\]$/);
	if (typeMatch) {
		type = typeMatch[1] ?? null;
		text = text.slice(0, -typeMatch[0].length);
	}
	return { text, type, date };
}

function Body(props: ToolRenderProps): ReactNode {
	const { args, result } = props;
	const query = str(args.query) ?? "";
	const text = resultTextOf(result);
	const found = foundCount(props);
	let asOf: string | null = null;
	let entries: RecallEntry[] = [];
	if (found !== null && found > 0) {
		asOf = text.match(/\(as of ([^()]+) UTC\)/)?.[1] ?? null;
		entries = text
			.replace(/^[^\n]*\n+/, "")
			.split(/\n{2,}/)
			.map(parseEntry)
			.filter(entry => entry.text.length > 0);
	}
	return (
		<>
			{query && <Output text={query} title="query" maxLines={4} />}
			{entries.length > 0 ? (
				<>
					{asOf && <Badges items={[`as of ${asOf} UTC`]} />}
					<div className="tv-list">
						{entries.map((entry, i) => (
							<Row key={i}>
								<span>{entry.text}</span>
								{(entry.type !== null || entry.date !== null) && <Badges items={[entry.type, entry.date]} />}
							</Row>
						))}
					</div>
				</>
			) : (
				<ResultText result={result} maxLines={12} />
			)}
		</>
	);
}

export const recallRenderer: ToolRenderer = { Summary, Body };
