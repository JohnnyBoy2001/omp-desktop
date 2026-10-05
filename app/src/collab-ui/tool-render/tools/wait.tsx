/*
 * Ported from oh-my-pi `packages/collab-web/src/tool-render/tools/wait.tsx`
 * (https://github.com/can1357/oh-my-pi @ 2a2c6dcbbb558c0f8145f67f28b3370984f2bf60).
 * Copyright (c) 2025 Mario Zechner, (c) 2025-2026 Can Bölük, (c) 2026 Stencil Labs, Inc.
 * MIT License — see ../../LICENSE-oh-my-pi.
 */
import type { ReactNode } from "react";
import type { ToolRenderer, ToolRenderProps } from "../types";
import { detailsRecord } from "../util";
import { ircRenderer } from "./irc";
import { jobRenderer } from "./job";

/** A consumed peer message renders as IRC; otherwise show the job snapshot. */
function Summary(props: ToolRenderProps): ReactNode {
	return detailsRecord(props.result)?.waited ? (
		<ircRenderer.Summary {...props} args={{ op: "wait" }} />
	) : (
		<jobRenderer.Summary {...props} args={{ poll: [] }} />
	);
}

function Body(props: ToolRenderProps): ReactNode {
	return detailsRecord(props.result)?.waited ? (
		ircRenderer.Body ? (
			<ircRenderer.Body {...props} args={{ op: "wait" }} />
		) : null
	) : jobRenderer.Body ? (
		<jobRenderer.Body {...props} args={{ poll: [] }} />
	) : null;
}

export const waitRenderer: ToolRenderer = { Summary, Body };
