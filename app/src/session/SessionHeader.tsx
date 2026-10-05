/**
 * Session header: title, cwd, model + role, effort, cost, busy, participants, connection and
 * bridge status, and entry points for the model hub / snippets / agents overlays.
 */
import type { GuestSnapshot } from "@omp-desktop/collab-client";
import { Bot, Brain, Cpu, FolderOpen, ListPlus, Plug, Users } from "lucide-react";
import type { ReactNode } from "react";
import type { BridgeState, LiveSession } from "../host";
import type { CostInfo } from "./bridge";
import { fmtUsd } from "./format";
import type { ConnectionStatus } from "./runtime";

export interface SessionHeaderProps {
	row: LiveSession | undefined;
	bridge: BridgeState | null;
	snapshot: GuestSnapshot | null;
	status: ConnectionStatus;
	cost: CostInfo | null;
	busy: boolean;
	subagents: number;
	runningSubagents: number;
	onOpenModels(): void;
	onCycleThinking(): void;
	onOpenSnippets(): void;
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
	const modelLabel =
		(bridge?.model ? (bridge.model.name ?? bridge.model.id) : null) ?? state?.model?.name ?? row?.model?.id ?? "no model";
	const effort = bridge?.thinking.effective ?? state?.thinkingLevel ?? null;
	const autoResolved = bridge?.thinking.autoResolved ?? null;
	const participants = state?.participants ?? [];
	const context = state?.contextUsage?.percent ?? null;

	return (
		<header className="sv-header">
			<div className="sv-header-main">
				<div className="sv-header-title-row">
					<h1 className="sv-header-title" title={title}>
						{title}
					</h1>
					{busy && (
						<span className="sv-busy" title="Agent is working">
							<span className="sv-spinner" aria-hidden /> working
						</span>
					)}
					<span className={`sv-conn sv-conn--${status}`} title={`Collab: ${STATUS_LABEL[status]}`}>
						<span className="sv-conn-dot" aria-hidden />
						{status !== "live" && STATUS_LABEL[status]}
					</span>
				</div>
				<div className="sv-header-meta">
					{cwd && (
						<span className="sv-meta sv-meta--cwd" title={cwd}>
							<FolderOpen size={12} aria-hidden />
							<span className="sv-meta-text">{cwd}</span>
						</span>
					)}
					{row && row.profile !== "default" && <span className="sv-chip">{row.profile}</span>}
					<span
						className={`sv-meta${bridge ? "" : " sv-meta--off"}`}
						title={bridge ? `Desktop bridge connected (${bridge.mode})` : "Desktop bridge not connected — controls limited"}
					>
						<Plug size={12} aria-hidden />
						{bridge ? "bridge" : "no bridge"}
					</span>
					{participants.length > 0 && (
						<span className="sv-meta" title={participants.map(p => `${p.name} (${p.role}${p.readOnly ? ", view" : ""})`).join("\n")}>
							<Users size={12} aria-hidden />
							{participants.length}
						</span>
					)}
					{context !== null && (
						<span className="sv-meta" title="Context window used">
							ctx {Math.round(context)}%
						</span>
					)}
					{cost && (
						<span
							className="sv-meta sv-cost"
							title={`Main ${fmtUsd(cost.main)} · subagents ${fmtUsd(cost.agents)}${cost.premiumRequests ? ` · ${cost.premiumRequests} premium requests` : ""}${cost.incomplete ? " · some usage unpriced" : ""}`}
						>
							{cost.incomplete ? "≥" : ""}
							{fmtUsd(cost.total)}
						</span>
					)}
				</div>
			</div>
			<div className="sv-header-actions">
				<button
					type="button"
					className="sv-pill"
					onClick={props.onOpenModels}
					disabled={!bridge}
					title={bridge ? "Models (Alt+M) · Ctrl+P cycles roles" : "Model switching needs the desktop bridge"}
				>
					<Cpu size={13} aria-hidden />
					<span className="sv-pill-text">{modelLabel}</span>
					{bridge?.role && <span className="sv-pill-role">{bridge.role}</span>}
				</button>
				{effort !== null && (
					<button
						type="button"
						className="sv-pill"
						onClick={props.onCycleThinking}
						disabled={!bridge}
						title={bridge ? "Effort — click or Shift+Tab to cycle" : "Effort control needs the desktop bridge"}
					>
						<Brain size={13} aria-hidden />
						<span className="sv-pill-text">
							{effort}
							{autoResolved ? ` → ${autoResolved}` : ""}
						</span>
					</button>
				)}
				<button
					type="button"
					className="sv-iconbtn"
					onClick={props.onOpenSnippets}
					disabled={!bridge}
					title="Prompt snippets (Alt+S)"
					aria-label="Prompt snippets"
				>
					<ListPlus size={15} aria-hidden />
				</button>
				<button
					type="button"
					className="sv-iconbtn sv-agents-btn"
					onClick={props.onOpenAgents}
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
