/*
 * Ported from oh-my-pi `packages/collab-web/src/tool-render/tools/todo.tsx`
 * (https://github.com/can1357/oh-my-pi @ 2a2c6dcbbb558c0f8145f67f28b3370984f2bf60).
 * Copyright (c) 2025 Mario Zechner, (c) 2025-2026 Can Bölük, (c) 2026 Stencil Labs, Inc.
 * MIT License — see ../../LICENSE-oh-my-pi.
 * Changes: the result renders as the shared todo tree (`../../todos/TodoTree`) instead of the upstream board;
 * session find reveals complete operation text.
 */
/** `todo` — phased task-list ops and the resulting plan. */
import type { ReactNode } from "react";
import { useTranscriptSearch } from "../../transcript/searchContext";
import { TodoTree } from "../../todos/TodoTree";
import { parseTodoPhases } from "../../todos/todos";
import { Badges, ResultText, Row } from "../parts";
import type { ToolRenderer, ToolRenderProps } from "../types";
import { detailsRecord, isRecord, normalizeWs, str, truncate } from "../util";

/**
 * Normalize call args to a flat op list. The current `todo` contract sends a
 * single top-level op `{op,...}`; legacy transcripts still carry the batched
 * `{ops:[...]}` shape. Non-record entries (streaming deltas) are dropped.
 */
function toOps(args: ToolRenderProps["args"]): unknown[] {
	if (Array.isArray(args.ops)) return args.ops;
	return typeof args.op === "string" ? [args] : [];
}

function Summary({ args }: ToolRenderProps): ReactNode {
	const ops = toOps(args);
	const counts: Record<string, number> = {};
	const order: string[] = [];
	let firstTask: string | null = null;
	for (const entry of ops) {
		if (!isRecord(entry)) continue;
		const op = str(entry.op) ?? "update";
		if (counts[op] === undefined) {
			counts[op] = 0;
			order.push(op);
		}
		counts[op]++;
		if (firstTask === null) {
			firstTask = str(entry.task) ?? str(entry.phase);
			if (firstTask === null && Array.isArray(entry.list)) {
				const head = entry.list.find(isRecord);
				if (head && Array.isArray(head.items)) firstTask = str(head.items[0]);
			}
		}
	}
	const labels = order.map(op => (counts[op] > 1 ? `${op}×${counts[op]}` : op));
	return (
		<>
			<Badges items={labels.length > 0 ? labels : ["update"]} />
			{firstTask !== null && <span> {truncate(normalizeWs(firstTask), 60)}</span>}
		</>
	);
}

/** One arg op as a labeled row: op name + the task/phase/list it touches. */
function opRow(entry: unknown, key: number, searching: boolean): ReactNode {
	if (!isRecord(entry)) return null;
	const parts: string[] = [];
	const task = str(entry.task);
	const phase = str(entry.phase);
	if (task !== null) parts.push(task);
	if (phase !== null) parts.push(phase);
	if (Array.isArray(entry.items) && entry.items.length > 0) {
		parts.push(`${entry.items.length} item${entry.items.length === 1 ? "" : "s"}`);
	}
	if (Array.isArray(entry.list) && entry.list.length > 0) {
		let tasks = 0;
		for (const phaseEntry of entry.list) {
			if (isRecord(phaseEntry) && Array.isArray(phaseEntry.items)) tasks += phaseEntry.items.length;
		}
		parts.push(`${entry.list.length} phase${entry.list.length === 1 ? "" : "s"} · ${tasks} tasks`);
	}
	return (
		<Row key={key} k={str(entry.op) ?? "update"}>
			{searching ? parts.join(" · ") : truncate(normalizeWs(parts.join(" · ")), 160)}
		</Row>
	);
}

function Body({ args, result }: ToolRenderProps): ReactNode {
	const searching = useTranscriptSearch();
	const ops = toOps(args);
	const rec = detailsRecord(result);
	const phases = rec && !result?.isError ? parseTodoPhases(rec.phases) : null;
	return (
		<>
			{ops.length > 0 && <div className="tv-list">{ops.map((op, index) => opRow(op, index, searching))}</div>}
			{phases !== null && phases.length > 0 ? (
				<TodoTree phases={phases} compact />
			) : (
				<ResultText result={result} maxLines={8} />
			)}
		</>
	);
}

export const todoRenderer: ToolRenderer = { Summary, Body };
