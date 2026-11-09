/*
 * Ported from oh-my-pi `packages/collab-web/src/components/agents/AgentDrawer.tsx`
 * (https://github.com/can1357/oh-my-pi @ 2a2c6dcbbb558c0f8145f67f28b3370984f2bf60).
 * Copyright (c) 2025 Mario Zechner, (c) 2025-2026 Can Bölük, (c) 2026 Stencil Labs, Inc.
 * MIT License — see ../LICENSE-oh-my-pi.
 * Changes: collab-client API names (`agentCmd`), portable timer type; a full-pane view inside the Agent Hub
 * area with a back breadcrumb and the hub's model chip instead of a side drawer; Escape is owned by the
 * embedding view (the desktop keymap routes Esc), not a window listener here.
 */
import {
	type AgentSnapshot,
	decideTranscriptPoll,
	type GuestClient,
	type SessionEntry,
	type SubagentProgressPayload,
} from "@omp-desktop/collab-client";
import { OctagonX, RotateCcw } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import type { TranscriptProps } from "../transcript/Transcript";
import { Transcript } from "../transcript/Transcript";
import { type AgentAttachmentProps, AgentComposer } from "./AgentComposer";
import {
	formatCost,
	formatMetricDuration,
	formatNumber,
	modelChip,
	progressMetrics,
	STATUS_GLYPH,
	STATUS_TONE,
} from "./hub";
import { ModelChip } from "./ModelChip";
import { createTranscriptImageHydrator, type ResolveAgentImageBlob } from "./transcriptImages";

const EMPTY_TOOLS: TranscriptProps["activeTools"] = new Map();
const POLL_MS = 1200;

export function AgentView(props: AgentAttachmentProps & {
	agent: AgentSnapshot;
	progress?: SubagentProgressPayload;
	client: GuestClient;
	/** View-link guests: hide kill/revive/chat (the host rejects them anyway). */
	readOnly?: boolean;
	/** Forwarded to tool renderers so nested task cards can drill further. */
	host?: TranscriptProps["host"];
	/** Parent-owned read-only lookup; raw journal blob references are never image data. */
	resolveImageBlob?: ResolveAgentImageBlob;
	/** Where the breadcrumb (and Esc) returns to. */
	back: "hub" | "transcript";
	/** Effective hub toggle key (`Alt+A`) for the footer hint, when bound. */
	toggleKey?: string | null;
	onBack(): void;
}): ReactNode {
	const { agent, progress, client, readOnly, host, back, toggleKey, onBack, resolveImageBlob } = props;
	const [entries, setEntries] = useState<readonly SessionEntry[]>([]);
	const [fetchError, setFetchError] = useState<string | null>(null);

	const viewRef = useRef<HTMLElement | null>(null);
	// A replacement guest can show the same agent ID in a different main-session generation.
	const composerOwner = useRef({ client, generation: 0 });
	if (composerOwner.current.client !== client) {
		composerOwner.current = { client, generation: composerOwner.current.generation + 1 };
	}
	// Live transcript: poll the host-side session file while the view is
	// open, appending parsed JSONL entries. State resets when the agent
	// changes; the interval and any in-flight reply are dropped on cleanup.
	// A frame-level host error is terminal: stop polling and show it (the
	// host replies with an unchanged cursor, so retrying would loop hot).
	useEffect(() => {
		setEntries([]);
		setFetchError(null);
		if (!agent.hasSessionFile) return;
		let disposed = false;
		let inFlight = false;
		let cursor = 0;
		let carry = "";
		let acc: readonly SessionEntry[] = [];
		let timer: number | null = null;
		const hydrate = createTranscriptImageHydrator(
			resolveImageBlob ? hash => resolveImageBlob(agent.id, hash) : undefined,
			() => !disposed,
		);
		const stopPolling = () => {
			if (timer !== null) {
				window.clearInterval(timer);
				timer = null;
			}
		};
		const poll = async (): Promise<void> => {
			if (disposed || inFlight) return;
			inFlight = true;
			try {
				const reply = await client.fetchTranscript(agent.id, cursor);
				if (disposed) return;
				const decision = decideTranscriptPoll(reply, carry);
				switch (decision.action) {
					case "retry":
						return; // timeout/transient → keep polling from the same cursor
					case "stop":
						stopPolling();
						setFetchError(decision.message);
						return;
					case "advance":
						cursor = decision.newSize;
						carry = decision.carry;
						if (decision.fresh.length > 0) {
							const hydrated = await hydrate(decision.fresh);
							if (hydrated === null) return;
							acc = [...acc, ...hydrated];
							setEntries(acc);
						}
						return;
				}
			} finally {
				inFlight = false;
			}
		};
		void poll();
		timer = window.setInterval(() => {
			void poll();
		}, POLL_MS);
		return () => {
			disposed = true;
			stopPolling();
		};
	}, [agent.id, agent.hasSessionFile, client, resolveImageBlob]);

	const p = progress?.progress;
	const metrics = progressMetrics(p);
	const stats = metrics
		? [
				formatCost(metrics.cost),
				formatMetricDuration(metrics.durationMs) ?? "time —",
				`${formatNumber(metrics.requests)} req`,
				`${formatNumber(metrics.tools)} tools`,
				`${formatNumber(metrics.tokens)} tok`,
				...(metrics.contextTokens !== undefined && metrics.contextWindow
					? [`ctx ${Math.round(Math.max(0, Math.min(1, metrics.contextTokens / metrics.contextWindow)) * 100)}%`]
					: []),
			].join(" · ")
		: "usage —";
	const tone = STATUS_TONE[agent.status];

	return (
		<section ref={viewRef} className="ag-view" aria-label={agent.id}>
			<header className="ag-view-head">
				<button type="button" className="ag-crumb" onClick={onBack}>
					‹ {back === "hub" ? "Agent Hub" : "Transcript"}
				</button>
				<span className="ah-faint">/</span>
				<span className="ag-view-name" title={agent.id}>
					{agent.id}
				</span>
				<span className={`ag-view-status ah-tone--${tone}`}>
					{STATUS_GLYPH[agent.status]} {agent.status}
				</span>
				<span className="ag-view-chip">
					<ModelChip chip={modelChip(p)} />
				</span>
				{!readOnly && (agent.status === "running" || agent.status === "parked" || agent.status === "aborted") ? (
					<span className="ag-view-actions">
						{agent.status === "running" ? (
							<button
								type="button"
								className="ag-btn ag-btn--danger"
								onClick={() => client.agentCmd("kill", agent.id)}
							>
								<OctagonX size={13} aria-hidden />
								Kill
							</button>
						) : (
							<button type="button" className="ag-btn" onClick={() => client.agentCmd("revive", agent.id)}>
								<RotateCcw size={13} aria-hidden />
								Revive
							</button>
						)}
					</span>
				) : null}
			</header>
			<div className="ag-view-stats" title={stats}>
				{stats}
			</div>
			<div className="ag-view-body">
				{agent.hasSessionFile ? (
					<>
						<Transcript
							entries={entries}
							stream={null}
							streamDone={false}
							activeTools={EMPTY_TOOLS}
							working={agent.status === "running" && fetchError === null}
							host={host}
						/>
						{fetchError !== null ? (
							<div className="ag-fetch-error" role="alert">
								transcript unavailable: {fetchError}
							</div>
						) : null}
					</>
				) : (
					<div className="ag-empty">no transcript available</div>
				)}
			</div>
			<AgentComposer
				key={`${agent.id}:${composerOwner.current.generation}`}
				agentId={agent.id}
				client={client}
				readOnly={readOnly ?? false}
				canAttach={props.canAttach && !readOnly}
				onSendImages={props.onSendImages}
				viewRef={viewRef}
			/>
			<footer className="ah-foot">
				<b>Esc</b> back to {back}
				{toggleKey ? (
					<>
						{"   "}
						<b>{toggleKey}</b> {back === "hub" ? "close hub" : "Agent Hub"}
					</>
				) : null}
			</footer>
		</section>
	);
}
