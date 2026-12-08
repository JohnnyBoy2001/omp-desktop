/**
 * Session header: one dense line — title, folder, profile, connection/busy state, then context, cost,
 * participants, the Open on phone action and the agents entry point. Model and effort controls live in the composer.
 */
import type { GuestSnapshot } from "@omp-desktop/collab-client";
import { Bot, FolderOpen, Smartphone, Users } from "lucide-react";
import type { ReactNode } from "react";
import { unlessSelecting } from "../collab-ui/lib/selection";
import type { BridgeState, CostInfo, LiveSession } from "../host";
import { baseName, openPhoneLink } from "../state";
import { costBreakdown, fmtCostTotal } from "./format";
import type { ConnectionStatus } from "./runtime";

export interface SessionHeaderProps {
	row: LiveSession | undefined;
	bridge: BridgeState | null;
	snapshot: GuestSnapshot | null;
	/** Connection state as displayed (the pane holds `reconnecting` back for its first seconds; LiveSessionPane). */
	status: ConnectionStatus;
	cost: CostInfo | null;
	busy: boolean;
	subagents: number;
	runningSubagents: number;
	onOpenAgents(): void;
}

const STATUS_LABEL: Record<ConnectionStatus, string> = {
	idle: "not joined",
	joining: "joining…",
	live: "live",
	reconnecting: "reconnecting…",
	error: "connection failed",
	gone: "session ended",
};

export function SessionHeader(props: SessionHeaderProps): ReactNode {
	const { row, bridge, snapshot, status, cost, busy, subagents, runningSubagents } = props;
	const state = snapshot?.state ?? null;
	const title = bridge?.title ?? row?.name ?? state?.sessionName ?? snapshot?.header?.title ?? "Untitled session";
	const cwd = bridge?.cwd ?? row?.cwd ?? state?.cwd ?? "";
	const participants = state?.participants ?? [];
	const context = state?.contextUsage?.percent ?? null;
	const connTitle = [
		`Collab: ${STATUS_LABEL[status]}`,
		bridge ? `Desktop bridge connected (${bridge.mode})` : "Desktop bridge not connected — controls limited",
	].join("\n");

	return (
		<header className="sv-header">
			<div className="sv-header-main">
				<span className={`sv-conn sv-conn--${status}`} title={connTitle}>
					<span className="sv-conn-dot" aria-hidden />
				</span>
				<h1 className="sv-header-title" title={title}>
					{title}
				</h1>
				{cwd && (
					<span className="sv-header-cwd" title={cwd}>
						<FolderOpen size={12} aria-hidden />
						{baseName(cwd)}
					</span>
				)}
				{row && row.profile !== "default" && <span className="sv-chip">{row.profile}</span>}
				{bridge?.modes?.serviceTier && (
					<span className="sv-chip sv-chip--accent" title={`Service tier: ${bridge.modes.serviceTier}`}>
						{bridge.modes.serviceTier === "priority" ? "fast" : bridge.modes.serviceTier === "flex" ? "slow" : bridge.modes.serviceTier}
					</span>
				)}
				{bridge?.modes?.extendedContext === true && (
					<span className="sv-chip sv-chip--accent" title="Extended context windows enabled">
						ext ctx
					</span>
				)}
				{bridge?.modes?.computer === true && (
					<span className="sv-chip sv-chip--accent" title="Computer use enabled for this session">
						computer
					</span>
				)}
				{bridge?.modes?.skillful === false && (
					<span className="sv-chip sv-chip--faint" title="Skills omitted from system prompt for this session">
						no skills
					</span>
				)}
				{status !== "live" && <span className="sv-conn-label">{STATUS_LABEL[status]}</span>}
				{busy && (
					<span className="sv-busy" title="Agent is working">
						<span className="sv-spinner" aria-hidden /> working
					</span>
				)}
			</div>
			<div className="sv-header-actions">
				{!bridge && (
					<span className="sv-meta sv-meta--off" title="Desktop bridge not connected — model, effort and commands are limited">
						no bridge
					</span>
				)}
				{participants.length > 1 && (
					<span className="sv-meta" title={participants.map(p => `${p.name} (${p.role}${p.readOnly ? ", view" : ""})`).join("\n")}>
						<Users size={12} aria-hidden />
						{participants.length}
					</span>
				)}
				{context !== null && (
					<span className="sv-meta" title="Context window used">
						{Math.round(context)}% ctx
					</span>
				)}
				{cost && (
					<span className="sv-meta sv-cost" title={costBreakdown(cost)}>
						{fmtCostTotal(cost)}
					</span>
				)}
				{row?.status === "live" && (
					<button
						type="button"
						className="sv-iconbtn"
						onClick={unlessSelecting(() => openPhoneLink(row))}
						title="Open on phone"
						aria-label="Open on phone"
					>
						<Smartphone size={15} aria-hidden />
					</button>
				)}
				<button
					type="button"
					className="sv-iconbtn sv-agents-btn"
					onClick={unlessSelecting(props.onOpenAgents)}
					title="Agents (Alt+A)"
					aria-label="Agents"
				>
					<Bot size={15} aria-hidden />
					{subagents > 0 && (
						<span className={`sv-count${runningSubagents > 0 ? " sv-count--live" : ""}`}>{subagents}</span>
					)}
				</button>
			</div>
		</header>
	);
}
