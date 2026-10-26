/**
 * Live todo strip above the composer: `done/total · current task` and a progress bar from the session's latest
 * successful `todo` result. Clicking it opens the right panel's Todos tab, which shows the whole plan. It is a
 * `role="button"` div, not a `<button>`, so the task text stays selectable.
 */
import type { SessionEntry } from "@omp-desktop/collab-client";
import { ListTodo } from "lucide-react";
import type { ReactNode } from "react";
import { useMemo } from "react";
import { selectableButtonProps } from "../collab-ui/lib/selection";
import { countTodos, latestTodoPhases } from "../collab-ui/todos/todos";
import { showPanelTab } from "../panes/store";
import { setRightCollapsed } from "../state";

export function TodoPanel({ entries, instanceId }: { entries: readonly SessionEntry[]; instanceId: string }): ReactNode {
	const counts = useMemo(() => {
		const phases = latestTodoPhases(entries);
		return phases === null ? null : countTodos(phases);
	}, [entries]);

	if (counts === null || counts.total === 0) return null;
	const showTodos = (): void => {
		showPanelTab({ kind: "live", instanceId }, "todos");
		setRightCollapsed(false);
	};
	return (
		<div
			className="sv-todo"
			{...selectableButtonProps(showTodos)}
			title="Show the plan in the Todos tab"
			aria-label={`Todos ${counts.done} of ${counts.total} done${counts.current ? `, now: ${counts.current}` : ""}. Show the plan`}
		>
			<ListTodo size={13} aria-hidden />
			<span className="sv-todo-count">
				{counts.done}/{counts.total}
			</span>
			{counts.current && (
				<>
					<span className="sv-todo-sep" aria-hidden>
						·
					</span>
					<span className="sv-todo-current">{counts.current}</span>
				</>
			)}
			<span className="sv-todo-bar" aria-hidden>
				<span style={{ width: `${(counts.done / counts.total) * 100}%` }} />
			</span>
		</div>
	);
}
