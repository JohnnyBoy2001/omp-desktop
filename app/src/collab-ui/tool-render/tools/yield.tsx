/*
 * Ported from oh-my-pi `packages/collab-web/src/tool-render/tools/yield.tsx`
 * (https://github.com/can1357/oh-my-pi @ 2a2c6dcbbb558c0f8145f67f28b3370984f2bf60).
 * Copyright (c) 2025 Mario Zechner, (c) 2025-2026 Can Bölük, (c) 2026 Stencil Labs, Inc.
 * MIT License — see ../../LICENSE-oh-my-pi.
 */
/** `yield` — structured data handed back by a subagent at the end of its run. */
import type { ReactNode } from "react";
import { Output, ResultText } from "../parts";
import type { ToolRenderer, ToolRenderProps } from "../types";
import { argsDigest } from "../util";

function Summary({ args }: ToolRenderProps): ReactNode {
	return <span>{argsDigest(args.data ?? args)}</span>;
}

function Body({ args, result }: ToolRenderProps): ReactNode {
	let dataText = "";
	if (args.data !== undefined) {
		try {
			dataText = JSON.stringify(args.data, null, 2) ?? "";
		} catch {
			dataText = String(args.data);
		}
	}
	return (
		<>
			{dataText && <Output text={dataText} lang="json" variant="code" maxLines={12} />}
			<ResultText result={result} maxLines={6} />
		</>
	);
}

export const yieldRenderer: ToolRenderer = { Summary, Body };
