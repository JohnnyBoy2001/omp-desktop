/**
 * Live todo state: the board from the session's most recent successful `todo` tool result,
 * shown as a collapsible strip above the composer.
 */
import type { SessionEntry } from "@omp-desktop/collab-client";
import { ChevronRight, ListTodo } from "lucide-react";
import type { ReactNode } from "react";
import { useMemo, useState } from "react";
import { TodoBoard } from "../collab-ui/tool-render/tools/todo";

interface TodoTask {
	status?: unknown;
	content?: unknown;
}

interface TodoPhase {
	tasks?: unknown;
}

/** Phases of the latest `todo` result, or null when the session never used the todo tool. */
function latestTodoPhases(entries: readonly SessionEntry[]): TodoPhase[] | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
		const message = entry.message;
		if (message.toolName !== "todo" || message.isError) continue;
		const details = message.details as { phases?: unknown } | undefined;
		if (details && Array.isArray(details.phases)) return details.phases as TodoPhase[];
	}
	return null;
}

export function TodoPanel({ entries }: { entries: readonly SessionEntry[] }): ReactNode {
	const [open, setOpen] = useState(false);
	const phases = useMemo(() => latestTodoPhases(entries), [entries]);
	const counts = useMemo(() => {
		let done = 0;
		let total = 0;
		let current: string | null = null;
		for (const phase of phases ?? []) {
			if (!Array.isArray(phase.tasks)) continue;
			for (const task of phase.tasks as TodoTask[]) {
				if (task.status === "abandoned") continue;
				total++;
				if (task.status === "completed") done++;
				else if (task.status === "in_progress" && current === null && typeof task.content === "string") current = task.content;
			}
		}
		return { done, total, current };
	}, [phases]);

	if (phases === null || counts.total === 0) return null;
	return (
		<div className={`sv-todo${open ? " sv-todo--open" : ""}`}>
			<button type="button" className="sv-todo-head" onClick={() => setOpen(v => !v)} aria-expanded={open}>
				<ChevronRight size={12} className="sv-chev" aria-hidden />
				<ListTodo size={13} aria-hidden />
				<span className="sv-todo-count">
					Todos {counts.done}/{counts.total}
				</span>
				{counts.current && <span className="sv-todo-current">{counts.current}</span>}
				<span className="sv-todo-bar" aria-hidden>
					<span style={{ width: `${(counts.done / counts.total) * 100}%` }} />
				</span>
			</button>
			{open && (
				<div className="sv-todo-body">
					<TodoBoard phases={phases} />
				</div>
			)}
		</div>
	);
}
