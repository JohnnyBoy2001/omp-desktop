import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { SessionEntry } from "@omp-desktop/collab-client";
import { latestTodoPhases, phaseStatus, type TodoPhase, type TodoStatus } from "./todos.ts";

type RawPhase = { name: string; tasks: { content: string; status: TodoStatus }[] };

let nextId = 0;

function todoResult(phases: RawPhase[], opts: { op?: string; isError?: boolean } = {}): SessionEntry {
	return {
		type: "message",
		id: `e${nextId++}`,
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		message: {
			role: "toolResult",
			toolCallId: `c${nextId}`,
			toolName: "todo",
			content: [],
			details: { op: opts.op ?? "done", phases },
			isError: opts.isError ?? false,
			timestamp: 0,
		},
	} as SessionEntry;
}

function userEdit(phases: RawPhase[]): SessionEntry {
	return {
		type: "custom",
		id: `e${nextId++}`,
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		customType: "user_todo_edit",
		data: { phases },
	} as unknown as SessionEntry;
}

function statuses(phases: TodoPhase[] | null): string[][] {
	return (phases ?? []).map(phase => phase.tasks.map(task => `${task.content}:${task.status}`));
}

const PLAN: RawPhase[] = [
	{ name: "A", tasks: [{ content: "a1", status: "completed" }, { content: "a2", status: "in_progress" }] },
	{ name: "B", tasks: [{ content: "b1", status: "pending" }] },
];

describe("latestTodoPhases snapshot selection", () => {
	test("a user edit newer than the last todo result is the plan", () => {
		const edited: RawPhase[] = [{ name: "A", tasks: [{ content: "a1", status: "completed" }, { content: "a2", status: "completed" }, { content: "b1", status: "in_progress" }] }];
		assert.deepEqual(statuses(latestTodoPhases([todoResult(PLAN), userEdit(edited)])), [["a1:completed", "a2:completed", "b1:in_progress"]]);
	});

	test("a todo result newer than a user edit replaces it", () => {
		const edited: RawPhase[] = [{ name: "X", tasks: [{ content: "x1", status: "in_progress" }] }];
		assert.deepEqual(statuses(latestTodoPhases([userEdit(edited), todoResult(PLAN)])), [["a1:completed", "a2:in_progress"], ["b1:pending"]]);
	});

	test("view and failed results are skipped for the older committed plan", () => {
		const other: RawPhase[] = [{ name: "X", tasks: [{ content: "x1", status: "in_progress" }] }];
		const entries = [todoResult(PLAN), todoResult(other, { op: "view" }), todoResult(other, { isError: true })];
		assert.deepEqual(statuses(latestTodoPhases(entries)), [["a1:completed", "a2:in_progress"], ["b1:pending"]]);
	});

	test("no snapshot gives null", () => {
		assert.equal(latestTodoPhases([todoResult(PLAN, { isError: true })]), null);
	});
});

describe("latestTodoPhases active task", () => {
	test("only the first of several in-progress tasks stays active", () => {
		const plan: RawPhase[] = [
			{ name: "A", tasks: [{ content: "a1", status: "in_progress" }] },
			{ name: "B", tasks: [{ content: "b1", status: "in_progress" }] },
		];
		assert.deepEqual(statuses(latestTodoPhases([todoResult(plan)])), [["a1:in_progress"], ["b1:pending"]]);
	});

	test("with none active, the first pending task in plan order starts, past blocked ones", () => {
		const plan: RawPhase[] = [
			{ name: "A", tasks: [{ content: "a1", status: "completed" }, { content: "a2", status: "blocked" }] },
			{ name: "B", tasks: [{ content: "b1", status: "pending" }, { content: "b2", status: "pending" }] },
		];
		assert.deepEqual(statuses(latestTodoPhases([userEdit(plan)])), [["a1:completed", "a2:blocked"], ["b1:in_progress", "b2:pending"]]);
	});

	test("a finished plan has no active task", () => {
		const plan: RawPhase[] = [{ name: "A", tasks: [{ content: "a1", status: "completed" }, { content: "a2", status: "abandoned" }] }];
		assert.deepEqual(statuses(latestTodoPhases([todoResult(plan)])), [["a1:completed", "a2:abandoned"]]);
	});
});

describe("phaseStatus", () => {
	test("only the section holding the active task is in progress; a partly done one is pending", () => {
		const plan: RawPhase[] = [
			{ name: "A", tasks: [{ content: "a1", status: "completed" }, { content: "a2", status: "pending" }] },
			{ name: "B", tasks: [{ content: "b1", status: "completed" }, { content: "b2", status: "in_progress" }] },
			{ name: "C", tasks: [{ content: "c1", status: "completed" }, { content: "c2", status: "abandoned" }] },
			{ name: "D", tasks: [{ content: "d1", status: "blocked" }, { content: "d2", status: "pending" }] },
		];
		const phases = latestTodoPhases([todoResult(plan)]) ?? [];
		assert.deepEqual(phases.map(phaseStatus), ["pending", "in_progress", "completed", "blocked"]);
	});
});
