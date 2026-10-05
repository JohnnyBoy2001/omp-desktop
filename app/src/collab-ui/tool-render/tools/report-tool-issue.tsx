/*
 * Ported from oh-my-pi `packages/collab-web/src/tool-render/tools/report-tool-issue.tsx`
 * (https://github.com/can1357/oh-my-pi @ 2a2c6dcbbb558c0f8145f67f28b3370984f2bf60).
 * Copyright (c) 2025 Mario Zechner, (c) 2025-2026 Can Bölük, (c) 2026 Stencil Labs, Inc.
 * MIT License — see ../../LICENSE-oh-my-pi.
 */
/** `report_tool_issue` — automated QA grievance: which tool misbehaved + how. */
import type { ReactNode } from "react";
import { Badge, InvalidArg, Note, ResultText } from "../parts";
import type { ToolRenderer, ToolRenderProps } from "../types";
import { normalizeWs, str, truncate } from "../util";

function Summary({ args }: ToolRenderProps): ReactNode {
	const tool = str(args.tool);
	const report = str(args.report);
	if (!tool && !report) return <InvalidArg what="report" />;
	return (
		<span>
			{tool && <Badge tone="warn">{tool}</Badge>}
			{report && <span> {truncate(normalizeWs(report), 80)}</span>}
		</span>
	);
}

function Body({ args, result }: ToolRenderProps): ReactNode {
	const report = str(args.report);
	return (
		<>
			{report && <Note tone="warn">{report}</Note>}
			<ResultText result={result} maxLines={4} />
		</>
	);
}

export const reportToolIssueRenderer: ToolRenderer = { Summary, Body };
