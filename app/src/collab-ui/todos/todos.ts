/**
 * The session's todo plan, as omp's todo HUD reads it: the latest canonical snapshot, which is either a user's edit
 * (a `custom` entry with `customType` `user_todo_edit`, `data.phases`) or the `details.phases` of a successful `todo`
 * tool result that is not a pure `view`. Parsed defensively from the untyped details. Shared by the todo strip, the
 * right panel's Todos tab and the `todo` tool card.
 */
import type { SessionEntry } from "@omp-desktop/collab-client";
import { isRecord, str } from "../tool-render/util.ts";

/** omp's `customType` for a todo list the user edited (omp `tools/todo.ts` `USER_TODO_EDIT_CUSTOM_TYPE`). */
const USER_TODO_EDIT = "user_todo_edit";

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

/**
 * The raw phases of a canonical todo snapshot entry, mirroring omp's `canonicalTodoPhases`: a user edit's
 * `data.phases`, or a successful non-`view` `todo` result's `details.phases`. `custom` entries are outside the
 * Collab-rendered `SessionEntry` union (the live feed drops them; history transcripts keep them), so they are read
 * untyped.
 */
function snapshotPhases(entry: SessionEntry): unknown {
	const raw: unknown = entry;
	if (isRecord(raw) && raw.type === "custom" && raw.customType === USER_TODO_EDIT) {
		return isRecord(raw.data) ? raw.data.phases : undefined;
	}
	if (entry.type !== "message" || entry.message.role !== "toolResult") return undefined;
	const message = entry.message;
	if (message.toolName !== "todo" || message.isError) return undefined;
	const details: unknown = message.details;
	if (!isRecord(details) || details.op === "view") return undefined;
	return details.phases;
}

/**
 * omp's single-active-task rule (`normalizeInProgressTask`), applied in place: only the first in-progress task stays
 * in progress, and when none is, the first pending task starts.
 */
export function normalizeActiveTask(phases: readonly TodoPhase[]): void {
	let active: TodoTask | null = null;
	let firstPending: TodoTask | null = null;
	for (const phase of phases) {
		for (const task of phase.tasks) {
			if (task.status === "in_progress") {
				if (active === null) active = task;
				else task.status = "pending";
			} else if (task.status === "pending" && firstPending === null) firstPending = task;
		}
	}
	if (active === null && firstPending !== null) firstPending.status = "in_progress";
}

/** Phases of the latest canonical todo snapshot in `entries`, with one active task; null when there is none. */
export function latestTodoPhases(entries: readonly SessionEntry[]): TodoPhase[] | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		const phases = parseTodoPhases(snapshotPhases(entries[i]));
		if (phases === null) continue;
		normalizeActiveTask(phases);
		return phases;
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
 * A phase's status from its tasks (abandoned ones ignored): completed when all are completed, in progress only when it
 * holds the active task, blocked when one is blocked (and none in progress), else pending, including a phase partly
 * done (its `done/total` shows the progress). With {@link latestTodoPhases}' single active task, at most one phase is
 * in progress. A phase whose tasks were all abandoned is abandoned; an empty phase is pending.
 */
export function phaseStatus(phase: TodoPhase): TodoStatus {
	const live = phase.tasks.filter(task => task.status !== "abandoned");
	if (live.length === 0) return phase.tasks.length > 0 ? "abandoned" : "pending";
	if (live.every(task => task.status === "completed")) return "completed";
	if (live.some(task => task.status === "in_progress")) return "in_progress";
	if (live.some(task => task.status === "blocked")) return "blocked";
	return "pending";
}
