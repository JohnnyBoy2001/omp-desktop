/**
 * The todo plan as a tree: each phase is a status node with its name and done/total count, and its tasks hang beneath
 * it on a rail. Used by the right panel's Todos tab (default density) and the `todo` tool card (`compact`).
 *
 * In-progress nodes (the active task and its phase) animate only while `working` (the agent is running): a spinning
 * loader, or with reduced motion (Windows "Animation effects" off) a filled dot that glows; otherwise they show a still
 * dot. Tool cards never pass `working`: they are past snapshots.
 *
 * Finished phases (completed or abandoned) start collapsed and the rest expanded; clicking a phase row toggles it.
 */
import { ChevronRight, Circle, CircleAlert, CircleCheck, CircleDot, CircleX, LoaderCircle } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useState } from "react";
import { selectableButtonProps } from "../lib/selection";
import { countTasks, phaseStatus, TODO_STATUS_LABEL, type TodoPhase, type TodoStatus } from "./todos";
import "./todo-tree.css";

const STATUS_ICON: Record<TodoStatus, LucideIcon> = {
	completed: CircleCheck,
	in_progress: CircleDot,
	pending: Circle,
	blocked: CircleAlert,
	abandoned: CircleX,
};

function StatusNode({ status, working }: { status: TodoStatus; working: boolean }): ReactNode {
	const label = TODO_STATUS_LABEL[status];
	if (working && status === "in_progress") {
		// Both icons render; todo-tree.css shows the loader, or the glowing dot under `prefers-reduced-motion`.
		return (
			<span className="tt-node tt-node--in_progress tt-node--working" role="img" aria-label={label} title={label}>
				<LoaderCircle className="tt-spinner" aria-hidden />
				<Circle className="tt-glow" aria-hidden />
			</span>
		);
	}
	const Icon = STATUS_ICON[status];
	return (
		<span className={`tt-node tt-node--${status}`} role="img" aria-label={label} title={label}>
			<Icon aria-hidden />
		</span>
	);
}

function PhaseItem({ phase, name, working }: { phase: TodoPhase; name: string; working: boolean }): ReactNode {
	const status = phaseStatus(phase);
	const counts = countTasks(phase.tasks);
	// The user's toggle wins; until then a phase follows its status (it collapses when it finishes).
	const [toggled, setToggled] = useState<boolean | null>(null);
	const hasTasks = phase.tasks.length > 0;
	const open = hasTasks && (toggled ?? !(status === "completed" || status === "abandoned"));
	return (
		<li className={`tt-phase${open ? " tt-phase--open" : ""}`}>
			<div
				className={`tt-row${hasTasks ? " tt-phase-row" : ""}`}
				{...(hasTasks ? { ...selectableButtonProps(() => setToggled(!open)), "aria-expanded": open } : {})}
			>
				<StatusNode status={status} working={working} />
				<span className="tt-text tt-phase-name">{name}</span>
				<span className="tt-count" title={`${counts.done} of ${counts.total} tasks done`}>
					{counts.done}/{counts.total}
				</span>
				{hasTasks && <ChevronRight className="tt-chevron" aria-hidden />}
			</div>
			{open && (
				<ul className="tt-tasks" aria-label={name}>
					{phase.tasks.map((task, t) => (
						<li key={t} className={`tt-task tt-task--${task.status}`}>
							<div className="tt-row">
								<StatusNode status={task.status} working={working} />
								<span className="tt-text">{task.content}</span>
							</div>
							{task.status === "blocked" && task.blocker !== null && <div className="tt-blocker">{task.blocker}</div>}
						</li>
					))}
				</ul>
			)}
		</li>
	);
}

export function TodoTree({
	phases,
	compact = false,
	working = false,
}: {
	phases: readonly TodoPhase[];
	compact?: boolean;
	/** The session's agent is running: animate the active task and its phase. */
	working?: boolean;
}): ReactNode {
	return (
		<ul className={`tt-tree${compact ? " tt-tree--compact" : ""}`} aria-label="Todo plan">
			{phases.map((phase, p) => {
				const name = phase.name || `Phase ${p + 1}`;
				// Keyed by position and name: a toggle stays with its phase, and resets when another phase takes that slot.
				return <PhaseItem key={`${p}:${name}`} phase={phase} name={name} working={working} />;
			})}
		</ul>
	);
}
