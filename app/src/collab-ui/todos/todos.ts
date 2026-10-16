/**
 * The session's todo plan: the `phases` of the latest successful `todo` tool result (`details.phases`), parsed
 * defensively from the untyped tool details. Shared by the todo strip, the right panel's Todos tab and the `todo`
 * tool card.
 */
import type { SessionEntry } from "@omp-desktop/collab-client";
import { isRecord, str } from "../tool-render/util";

export type TodoStatus = "pending" | "in_progress" | "completed" | "abandoned" | "blocked";

export interface TodoTask {
	content: string;
	status: TodoStatus;
	/** Why a `blocked` task is stuck, when the agent said. */
	blocker: string | null;
}

export interface TodoPhase {
	name: string;
	tasks: TodoTask[];
}

export interface TodoCounts {
	/** Completed tasks (abandoned ones excluded). */
	done: number;
	/** Tasks that are not abandoned. */
	total: number;
	/** Content of the first in-progress task, if any. */
	current: string | null;
}

export const TODO_STATUS_LABEL: Record<TodoStatus, string> = {
	completed: "Completed",
	in_progress: "In progress",
	pending: "Pending",
	blocked: "Blocked",
	abandoned: "Abandoned",
};

/** Typed phases from `details.phases`; null when it is not an array. Malformed phases/tasks are dropped. */
export function parseTodoPhases(raw: unknown): TodoPhase[] | null {
	if (!Array.isArray(raw)) return null;
	const phases: TodoPhase[] = [];
	for (const phase of raw) {
		if (!isRecord(phase)) continue;
		const tasks: TodoTask[] = [];
		if (Array.isArray(phase.tasks)) {
			for (const task of phase.tasks) {
				if (!isRecord(task)) continue;
				const blocker = str(task.blocker);
				const status = task.status;
				tasks.push({
					content: str(task.content) ?? "",
					status:
						status === "completed" || status === "in_progress" || status === "abandoned" || status === "blocked"
							? status
							: "pending",
					blocker: blocker !== null && blocker.trim() !== "" ? blocker : null,
				});
			}
		}
		phases.push({ name: str(phase.name) ?? "", tasks });
	}
	return phases;
}

/** Phases of the latest successful `todo` result in `entries`, or null when there is none. */
export function latestTodoPhases(entries: readonly SessionEntry[]): TodoPhase[] | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
		const message = entry.message;
		if (message.toolName !== "todo" || message.isError) continue;
		const details: unknown = message.details;
		const phases = isRecord(details) ? parseTodoPhases(details.phases) : null;
		if (phases !== null) return phases;
	}
	return null;
}

/** Done/total over `tasks` (abandoned excluded) and the first in-progress task. */
export function countTasks(tasks: readonly TodoTask[]): TodoCounts {
	let done = 0;
	let total = 0;
	let current: string | null = null;
	for (const task of tasks) {
		if (task.status === "abandoned") continue;
		total++;
		if (task.status === "completed") done++;
		else if (task.status === "in_progress" && current === null) current = task.content;
	}
	return { done, total, current };
}

export function countTodos(phases: readonly TodoPhase[]): TodoCounts {
	return countTasks(phases.flatMap(phase => phase.tasks));
}

/**
 * A phase's status from its tasks (abandoned ones ignored): completed when all are completed, in progress when one is,
 * blocked when one is blocked (and none in progress), in progress when some are completed, else pending. A phase whose
 * tasks were all abandoned is abandoned; an empty phase is pending.
 */
export function phaseStatus(phase: TodoPhase): TodoStatus {
	const live = phase.tasks.filter(task => task.status !== "abandoned");
	if (live.length === 0) return phase.tasks.length > 0 ? "abandoned" : "pending";
	if (live.every(task => task.status === "completed")) return "completed";
	if (live.some(task => task.status === "in_progress")) return "in_progress";
	if (live.some(task => task.status === "blocked")) return "blocked";
	if (live.some(task => task.status === "completed")) return "in_progress";
	return "pending";
}
