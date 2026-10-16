/**
 * The todo plan as a tree: each phase is a status node with its name and done/total count, and its tasks hang beneath
 * it on a rail. Used by the right panel's Todos tab (default density) and the `todo` tool card (`compact`).
 */
import { Circle, CircleAlert, CircleCheck, CircleX, LoaderCircle } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { countTasks, phaseStatus, TODO_STATUS_LABEL, type TodoPhase, type TodoStatus } from "./todos";
import "./todo-tree.css";

const STATUS_ICON: Record<TodoStatus, LucideIcon> = {
	completed: CircleCheck,
	in_progress: LoaderCircle,
	pending: Circle,
	blocked: CircleAlert,
	abandoned: CircleX,
};

function StatusNode({ status }: { status: TodoStatus }): ReactNode {
	const Icon = STATUS_ICON[status];
	const label = TODO_STATUS_LABEL[status];
	return (
		<span className={`tt-node tt-node--${status}`} role="img" aria-label={label} title={label}>
			<Icon aria-hidden />
		</span>
	);
}

export function TodoTree({ phases, compact = false }: { phases: readonly TodoPhase[]; compact?: boolean }): ReactNode {
	return (
		<ul className={`tt-tree${compact ? " tt-tree--compact" : ""}`} aria-label="Todo plan">
			{phases.map((phase, p) => {
				const counts = countTasks(phase.tasks);
				const name = phase.name || `Phase ${p + 1}`;
				return (
					<li key={p} className={`tt-phase${phase.tasks.length > 0 ? " tt-phase--open" : ""}`}>
						<div className="tt-row">
							<StatusNode status={phaseStatus(phase)} />
							<span className="tt-text tt-phase-name">{name}</span>
							<span className="tt-count" title={`${counts.done} of ${counts.total} tasks done`}>
								{counts.done}/{counts.total}
							</span>
						</div>
						{phase.tasks.length > 0 && (
							<ul className="tt-tasks" aria-label={name}>
								{phase.tasks.map((task, t) => (
									<li key={t} className={`tt-task tt-task--${task.status}`}>
										<div className="tt-row">
											<StatusNode status={task.status} />
											<span className="tt-text">{task.content}</span>
										</div>
										{task.status === "blocked" && task.blocker !== null && (
											<div className="tt-blocker">{task.blocker}</div>
										)}
									</li>
								))}
							</ul>
						)}
					</li>
				);
			})}
		</ul>
	);
}
