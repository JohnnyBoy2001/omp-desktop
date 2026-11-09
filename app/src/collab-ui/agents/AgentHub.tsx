/*
 * Agent Hub: the desktop rendering of omp's native TUI Agent Hub (`packages/tui/src/overlays/agent-hub.ts`,
 * https://github.com/can1357/oh-my-pi @ v18.11.1, 7cc912940b107eb2d771b0d106c640a8eddc9edf).
 * Copyright (c) 2025 Mario Zechner, (c) 2025-2026 Can Bölük, (c) 2026 Stencil Labs, Inc.
 * MIT License — see ../LICENSE-oh-my-pi.
 * Changes: React/DOM layout instead of terminal lines (CSS truncation, no width math except the
 * child-name preview and output path); subagents only (`kind === "sub"`); usage only from task progress;
 * no filter/activity tab/revive/kill keys (the agent view has Kill/Revive); no "Changes" section; a click
 * that ends a text selection doesn't select a row or switch the roster view.
 */
import type {
	AgentSnapshot,
	GuestClient,
	SubagentLifecyclePayload,
	SubagentProgressPayload,
} from "@omp-desktop/collab-client";
import type { KeyboardEvent, ReactNode, RefObject } from "react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { unlessSelecting } from "../lib/selection";
import type { TranscriptProps } from "../transcript/Transcript";
import type { AgentAttachmentProps } from "./AgentComposer";
import { AgentView } from "./AgentView";
import {
	type AgentMetrics,
	type AgentTree,
	activityClock,
	aggregateMetrics,
	fitPathTail,
	formatAge,
	formatChildNames,
	formatCost,
	formatLocalDateTimeWithOffset,
	formatMetricDuration,
	formatNumber,
	MAIN_AGENT_ID,
	modelChip,
	oneLine,
	progressMetrics,
	projectAgentTree,
	type RosterRank,
	rankRoster,
	STATUS_GLYPH,
	STATUS_TONE,
	STATUSES,
	taskSummary,
	treeMetadataIndent,
	treePrefix,
} from "./hub";
import { ModelChip } from "./ModelChip";
import type { ResolveAgentImageBlob } from "./transcriptImages";
import "./agents.css";

export type HubViewMode = "flat" | "tree";

/** Relative ages refresh on this cadence (native `AGE_TICK_MS`). */
const AGE_TICK_MS = 5_000;

function useNow(intervalMs: number): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), intervalMs);
		return () => clearInterval(timer);
	}, [intervalMs]);
	return now;
}

/** Characters of the element's font that fit its content box (`probe` holds ten of them). */
function useFitChars(box: RefObject<HTMLElement | null>, probe: RefObject<HTMLElement | null>): number {
	const [chars, setChars] = useState(40);
	useLayoutEffect(() => {
		const element = box.current;
		const sample = probe.current;
		if (!element || !sample) return;
		const measure = (): void => {
			const charWidth = sample.getBoundingClientRect().width / 10;
			const style = getComputedStyle(element);
			const inner = element.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight);
			if (charWidth > 0) setChars(Math.max(1, Math.floor(inner / charWidth)));
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		return () => observer.disconnect();
	}, [box, probe]);
	return chars;
}

interface RowData {
	agent: AgentSnapshot;
	payload: SubagentProgressPayload | undefined;
	lifecycle: SubagentLifecyclePayload | undefined;
	metrics: AgentMetrics | undefined;
	task: string | undefined;
}

export interface AgentHubProps extends AgentAttachmentProps {
	agents: readonly AgentSnapshot[];
	progress: ReadonlyMap<string, SubagentProgressPayload>;
	lifecycle: ReadonlyMap<string, SubagentLifecyclePayload>;
	/** The roster is showing (Alt+A / header button); otherwise only `openAgent` is. */
	hubOpen: boolean;
	selectedId: string | null;
	onSelect(id: string): void;
	viewMode: HubViewMode;
	onViewMode(mode: HubViewMode): void;
	/** Agent shown full-pane; back returns to the roster when `hubOpen`, else to the transcript. */
	openAgent: AgentSnapshot | undefined;
	client: GuestClient | null;
	readOnly: boolean;
	host?: TranscriptProps["host"];
	resolveImageBlob?: ResolveAgentImageBlob;
	/** Effective `agents.open` key for hints. */
	toggleKey: string | null;
	onOpen(id: string): void;
	onBack(): void;
}

export function AgentHub(props: AgentHubProps): ReactNode {
	const { openAgent, client } = props;
	const showingAgent = openAgent !== undefined && client !== null;
	// Captured during the first render, before the roster's mount effect takes focus.
	const [opener] = useState(() => (document.activeElement instanceof HTMLElement ? document.activeElement : null));
	// Roster rank and the last selected index outlive the roster while an agent is open (back keeps the order).
	const rank = useRef<RosterRank>({ order: null, next: 0 });
	const lastIndex = useRef(0);

	useEffect(
		() => () => {
			if (opener?.isConnected) opener.focus();
		},
		[opener],
	);

	return (
		<div className="ah-root">
			{showingAgent ? (
				<AgentView
					key={openAgent.id}
					agent={openAgent}
					progress={props.progress.get(openAgent.id)}
					client={client}
					readOnly={props.readOnly}
					canAttach={props.canAttach}
					onSendImages={props.onSendImages}
					host={props.host}
					resolveImageBlob={props.resolveImageBlob}
					back={props.hubOpen ? "hub" : "transcript"}
					toggleKey={props.toggleKey}
					onBack={props.onBack}
				/>
			) : props.hubOpen ? (
				<HubRoster {...props} rank={rank} lastIndex={lastIndex} />
			) : null}
		</div>
	);
}

function HubRoster(
	props: AgentHubProps & { rank: RefObject<RosterRank>; lastIndex: RefObject<number> },
): ReactNode {
	const { agents, progress, lifecycle, selectedId, onSelect, viewMode, onViewMode, onOpen, rank, lastIndex } = props;
	const now = useNow(AGE_TICK_MS);
	const hubRef = useRef<HTMLElement | null>(null);
	const listRef = useRef<HTMLDivElement | null>(null);

	// Take focus on open and on return from the agent view so the roster keys work at once.
	useEffect(() => {
		hubRef.current?.focus();
	}, []);

	const roster = useMemo(() => {
		const subs = agents.filter(agent => agent.kind === "sub");
		const flat = rankRoster(subs, rank.current);
		const tree = viewMode === "tree" ? projectAgentTree(flat, rank.current.order) : null;
		const childrenByParent = new Map<string, AgentSnapshot[]>();
		for (const agent of flat) {
			const parent = agent.parentId ?? MAIN_AGENT_ID;
			const children = childrenByParent.get(parent);
			if (children) children.push(agent);
			else childrenByParent.set(parent, [agent]);
		}
		const rows: RowData[] = (tree?.rows ?? flat).map(agent => {
			const payload = progress.get(agent.id);
			const lc = lifecycle.get(agent.id);
			const task = payload?.progress.description ?? payload?.progress.task ?? payload?.task ?? lc?.description;
			return {
				agent,
				payload,
				lifecycle: lc,
				metrics: progressMetrics(payload?.progress),
				task: task ? taskSummary(task) : undefined,
			};
		});
		const counts = { running: 0, idle: 0, parked: 0, aborted: 0 };
		for (const agent of flat) counts[agent.status]++;
		return { rows, tree, childrenByParent, counts, total: aggregateMetrics(rows.map(row => row.metrics)) };
	}, [agents, progress, lifecycle, viewMode]);

	const { rows, tree, childrenByParent, counts, total } = roster;
	const found = selectedId === null ? -1 : rows.findIndex(row => row.agent.id === selectedId);
	const index = found >= 0 ? found : Math.min(lastIndex.current, Math.max(0, rows.length - 1));
	lastIndex.current = index;
	const selected = rows[index];
	const selectedKey = selected?.agent.id;

	useEffect(() => {
		if (selectedKey === undefined) return;
		listRef.current
			?.querySelector(`[data-agent-id="${CSS.escape(selectedKey)}"]`)
			?.scrollIntoView({ block: "nearest" });
	}, [selectedKey, viewMode]);

	const byId = useMemo(() => new Map(agents.map(agent => [agent.id, agent])), [agents]);

	const onKeyDown = (e: KeyboardEvent<HTMLElement>): void => {
		const target = e.target;
		// Never steal keys from a text field (the agent view's chat input lives under the same root).
		const typing =
			target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
		if (typing || e.altKey || e.ctrlKey || e.metaKey) return;
		if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !e.shiftKey) {
			e.preventDefault();
			const next = Math.max(0, Math.min(index + (e.key === "ArrowDown" ? 1 : -1), rows.length - 1));
			if (rows[next]) onSelect(rows[next].agent.id);
		} else if (e.key === "Enter" && !e.shiftKey && !(target instanceof HTMLButtonElement)) {
			e.preventDefault();
			if (selected) onOpen(selected.agent.id);
		} else if (e.key === "Tab" && !e.shiftKey) {
			e.preventDefault();
			onViewMode(viewMode === "flat" ? "tree" : "flat");
		}
	};

	const activeTime = formatMetricDuration(total.durationMs);
	const statusParts = STATUSES.filter(status => counts[status] > 0);

	return (
		<section ref={hubRef} className="ah-hub" aria-label="Agent Hub" tabIndex={-1} onKeyDown={onKeyDown}>
			<header className="ah-head">
				<div className="ah-title">Agent Hub</div>
				<div className="ah-summary">
					<b>Roster</b>
					<span className="ah-faint"> · </span>
					<button
						type="button"
						className={viewMode === "flat" ? "ah-tab ah-tab--active" : "ah-tab"}
						aria-pressed={viewMode === "flat"}
						onClick={unlessSelecting(() => onViewMode("flat"))}
					>
						Flat
					</button>
					<span className="ah-faint">/</span>
					<button
						type="button"
						className={viewMode === "tree" ? "ah-tab ah-tab--active" : "ah-tab"}
						aria-pressed={viewMode === "tree"}
						onClick={unlessSelecting(() => onViewMode("tree"))}
					>
						By parent
					</button>
					{statusParts.map(status => (
						<span key={status} className="ah-count">
							<span className="ah-faint"> · </span>
							<span className={`ah-tone--${STATUS_TONE[status]}`}>
								{STATUS_GLYPH[status]} {counts[status]} {status}
							</span>
						</span>
					))}
				</div>
				{total.reportedAgents === 0 ? (
					<div className="ah-line ah-faint">
						<span className="ah-text">
							Usage — · 0/{rows.length} measured
						</span>
					</div>
				) : (
					<div className="ah-line">
						<span className="ah-text">
							<span className="ah-tone--warning">{formatCost(total.cost)}</span>
							<span className="ah-faint">
								{[
									"",
									activeTime ? `${activeTime} agent time` : "agent time —",
									`${formatNumber(total.requests)} req`,
									`${formatNumber(total.tools)} tools`,
									`${formatNumber(total.tokens)} tok`,
									`${total.reportedAgents}/${rows.length} measured`,
								].join(" · ")}
							</span>
						</span>
					</div>
				)}
			</header>
			<div className="ah-body">
				<div ref={listRef} className="ah-roster" role="listbox" aria-label="Subagents">
					{rows.length === 0 ? (
						<div className="ah-empty">
							<div className="ah-line">
								<span className="ah-text">
									<span className="ah-faint">○ </span>
									<b>No agents in this session</b>
								</span>
							</div>
							<div className="ah-wrap ah-faint">
								Finished, parked, and killed subagents remain with the session that created them.
							</div>
						</div>
					) : (
						rows.map((row, i) => (
							<RosterRow
								key={row.agent.id}
								row={row}
								selected={i === index}
								tree={tree}
								hasChildren={childrenByParent.has(row.agent.id)}
								parent={row.agent.parentId === undefined ? undefined : byId.get(row.agent.parentId)}
								now={now}
								onSelect={onSelect}
								onOpen={onOpen}
							/>
						))
					)}
				</div>
				<AgentDetail
					row={selected}
					childAgents={selected ? (childrenByParent.get(selected.agent.id) ?? []) : []}
					now={now}
				/>
			</div>
			<footer className="ah-foot">
				<b>↑↓</b> select{"  "}
				<b>Enter</b> open session{"  "}
				<b>Tab</b> Flat / By parent{"  "}
				<b>Esc</b> close hub
			</footer>
		</section>
	);
}

function RosterRow(props: {
	row: RowData;
	selected: boolean;
	tree: AgentTree | null;
	hasChildren: boolean;
	parent: AgentSnapshot | undefined;
	now: number;
	onSelect(id: string): void;
	onOpen(id: string): void;
}): ReactNode {
	const { row, selected, tree, hasChildren, parent, now, onSelect, onOpen } = props;
	const { agent, metrics } = row;
	const branch = tree ? treePrefix(agent.id, tree, false) : "";
	// Detail lines start under the name (cursor, space, branch, glyph, space); in the tree they carry the
	// ancestry rails plus this node's own child rail. Metrics share one roster-wide column origin.
	const detailIndent = 4 + branch.length;
	const continuation = tree ? `  ${treePrefix(agent.id, tree, true)}${hasChildren ? "│ " : "  "}` : "";
	const indent = tree ? continuation : " ".repeat(detailIndent);
	const metadataPrefix = tree
		? continuation + " ".repeat(Math.max(0, treeMetadataIndent(tree.maxDepth) - detailIndent))
		: indent;
	const showParent = tree === null && agent.parentId !== undefined && agent.parentId !== MAIN_AGENT_ID && parent?.kind !== "main";
	const age = formatAge(agent.lastActivity, now);
	const cells = metrics
		? [
				formatCost(metrics.cost),
				formatMetricDuration(metrics.durationMs) ?? "—",
				`${formatNumber(metrics.requests)} req`,
				`${formatNumber(metrics.tools)} tools`,
				`${formatNumber(metrics.tokens)} tok`,
			]
		: ["—", "—", "—", "—", "—"];

	return (
		<div
			className={selected ? "ah-row ah-row--selected" : "ah-row"}
			role="option"
			aria-selected={selected}
			data-agent-id={agent.id}
			onClick={unlessSelecting(() => onSelect(agent.id))}
			onDoubleClick={() => onOpen(agent.id)}
		>
			<div className="ah-line ah-line--id">
				<span className="ah-id">
					<span className="ah-pre">
						<span className="ah-caret">{selected ? "›" : " "}</span> <span className="ah-faint">{branch}</span>
					</span>
					<span className={`ah-pre ah-tone--${STATUS_TONE[agent.status]}`}>{STATUS_GLYPH[agent.status]} </span>
					<span className="ah-names">
						<b className="ah-name">{agent.id}</b>
						{showParent ? (
							<span className="ah-parent">
								{"  ↳ "}
								{agent.parentId}
							</span>
						) : null}
					</span>
				</span>
				<ModelChip chip={modelChip(row.payload?.progress)} />
			</div>
			<div className="ah-line">
				<span className="ah-pre ah-faint">{indent}</span>
				<span className="ah-text" title={row.task}>
					{row.task ?? "—"}
				</span>
			</div>
			<div className="ah-line">
				<span className="ah-pre ah-faint">{metadataPrefix}</span>
				<span className="ah-metrics ah-faint">
					{cells.map((cell, i) => (
						<span key={i} className={`ah-cell ah-cell--${i}`}>
							{cell}
						</span>
					))}
					<span className="ah-cell ah-cell--5">{age}</span>
				</span>
			</div>
		</div>
	);
}

function AgentDetail(props: {
	row: RowData | undefined;
	childAgents: readonly AgentSnapshot[];
	now: number;
}): ReactNode {
	const { row, childAgents: children, now } = props;
	const boxRef = useRef<HTMLElement | null>(null);
	const probeRef = useRef<HTMLSpanElement | null>(null);
	const width = useFitChars(boxRef, probeRef);

	if (!row) {
		return (
			<aside ref={boxRef} className="ah-detail">
				<span ref={probeRef} className="ah-probe" aria-hidden="true">
					0000000000
				</span>
				<div className="ah-line ah-faint">
					<span className="ah-text">Select an agent to inspect</span>
				</div>
			</aside>
		);
	}

	const { agent, payload, metrics } = row;
	const p = payload?.progress;
	const tone = STATUS_TONE[agent.status];
	const type = payload?.agent ?? p?.agent ?? row.lifecycle?.agent;
	const duration = metrics ? formatMetricDuration(metrics.durationMs) : undefined;
	const current = p ? (p.currentToolIntent ?? p.lastIntent ?? p.currentTool) : undefined;
	const sessionFile = payload?.sessionFile ?? row.lifecycle?.sessionFile;
	const spawnedBy = agent.parentId ?? MAIN_AGENT_ID;
	const ratio =
		metrics?.contextTokens !== undefined && metrics.contextWindow
			? Math.max(0, Math.min(1, metrics.contextTokens / metrics.contextWindow))
			: null;
	// Recent tools arrive newest first; the log reads oldest → newest, then the in-flight call.
	const recent = p ? [...p.recentTools].reverse() : [];

	const line = (text: string, className = ""): ReactNode => (
		<div className={`ah-line ${className}`}>
			<span className="ah-text" title={text}>
				{text}
			</span>
		</div>
	);

	return (
		<aside ref={boxRef} className="ah-detail" aria-label={`${agent.id} details`}>
			<span ref={probeRef} className="ah-probe" aria-hidden="true">
				0000000000
			</span>
			<div className="ah-line">
				<span className="ah-text">
					<span className={`ah-tone--${tone}`}>{STATUS_GLYPH[agent.status]}</span> <b>{type ?? agent.id}</b>
				</span>
			</div>
			{type ? line(agent.id, "ah-muted") : null}
			<div className="ah-line">
				<span className="ah-text">
					<span className={`ah-tone--${tone}`}>{agent.status}</span>
					<span className="ah-faint">
						{duration ? ` · ${duration}` : ""} · {formatAge(agent.lastActivity, now)}
					</span>
				</span>
			</div>
			<div className="ah-line">
				<span className="ah-text">
					<ModelChip chip={modelChip(p)} />
				</span>
			</div>

			{row.task ? (
				<>
					<div className="ah-section">Task</div>
					{line(row.task)}
				</>
			) : null}

			{current ? (
				<>
					<div className="ah-section">Current</div>
					{line(oneLine(current))}
				</>
			) : null}

			<div className="ah-section">Usage</div>
			{metrics ? (
				<>
					{line(
						[
							formatCost(metrics.cost),
							`${formatNumber(metrics.requests)} req`,
							`${formatNumber(metrics.tools)} tools`,
							`${formatNumber(metrics.tokens)} tok`,
						].join(" · "),
					)}
					{ratio !== null && metrics.contextTokens !== undefined && metrics.contextWindow ? (
						<div className="ah-line ah-gauge-line">
							<span className="ah-gauge" aria-hidden="true">
								<span className="ah-gauge-fill" style={{ width: `${ratio * 100}%` }} />
							</span>
							<span className="ah-text">
								{formatNumber(metrics.contextTokens)}/{formatNumber(metrics.contextWindow)}{" "}
								{Math.round(ratio * 100)}%
							</span>
						</div>
					) : null}
				</>
			) : (
				line("usage —", "ah-faint")
			)}

			<div className="ah-section">Lineage</div>
			{line(
				`Spawned by ${oneLine(spawnedBy)}${children.length > 0 ? ` · ${children.length} ${children.length === 1 ? "child" : "children"}` : ""}`,
			)}
			{children.length > 0
				? line(
						formatChildNames(
							children.map(child => child.id),
							width,
						),
						"ah-faint",
					)
				: null}
			{line(`Registered ${formatLocalDateTimeWithOffset(new Date(agent.createdAt))}`, "ah-faint")}

			{sessionFile ? (
				<>
					<div className="ah-section">Output</div>
					<div className="ah-line ah-faint">
						<span className="ah-text" title={sessionFile}>
							{fitPathTail(sessionFile, width)}
						</span>
					</div>
				</>
			) : null}

			<div className="ah-section">Recent activity</div>
			{recent.length === 0 && !p?.currentTool ? line("No response or tool activity yet", "ah-muted") : null}
			{recent.map((tool, i) => (
				<div key={`${tool.endMs}:${i}`} className="ah-line">
					<span className="ah-pre ah-faint">{activityClock(tool.endMs)} </span>
					<span className={`ah-pre ${tool.isError ? "ah-tone--error" : "ah-tone--success"}`}>
						{tool.isError ? "✗" : "✓"}{" "}
					</span>
					<span className="ah-pre ah-muted">{oneLine(tool.tool)} </span>
					<span className="ah-text" title={tool.intent ?? tool.args}>
						{oneLine(tool.intent ?? tool.args)}
					</span>
				</div>
			))}
			{p?.currentTool ? (
				<div className="ah-line">
					<span className="ah-pre ah-faint">
						{p.currentToolStartMs !== undefined ? activityClock(p.currentToolStartMs) : "--:--:--"}{" "}
					</span>
					<span className="ah-pre ah-tone--accent">
						<span className="ah-spin">⟳</span>{" "}
					</span>
					<span className="ah-pre ah-muted">{oneLine(p.currentTool)} </span>
					<span className="ah-text" title={p.currentToolIntent ?? p.currentToolArgs}>
						{oneLine(p.currentToolIntent ?? p.currentToolArgs ?? "")}
					</span>
				</div>
			) : null}
		</aside>
	);
}
