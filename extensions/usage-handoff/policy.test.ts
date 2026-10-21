// Unit tests of the rotation policy: `bun test` in this directory (policy.ts has no OMP imports).
import { describe, expect, test } from "bun:test";
import { type AccountState, type PolicyThresholds, classifyWindow, decide, decideResume, isUsable, shortLong } from "./policy";

const NOW = Date.UTC(2026, 9, 21, 12, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const T: PolicyThresholds = { soft: 0.8, hard: 0.98, maxWaitMs: 6 * HOUR, resumeBufferMs: MIN };

function account(label: string, short: number | undefined, long: number | undefined, resetInMs?: number): AccountState {
	return { key: label, label, short, long, shortResetsAt: resetInMs === undefined ? undefined : NOW + resetInMs };
}

describe("classifyWindow", () => {
	test("Anthropic windows by id", () => {
		expect(classifyWindow("anthropic:5h")).toBe("short");
		expect(classifyWindow("anthropic:7d")).toBe("long");
		expect(classifyWindow("anthropic:7d:fable")).toBe("long");
		expect(classifyWindow("anthropic:5h", 5 * HOUR)).toBe("short");
	});

	test("Codex primary/secondary by window length, else by key", () => {
		expect(classifyWindow("openai-codex:primary", 300 * MIN)).toBe("short");
		expect(classifyWindow("openai-codex:secondary", 10_080 * MIN)).toBe("long");
		// Plans whose only window is weekly report it as primary: the length wins over the name.
		expect(classifyWindow("openai-codex:primary", 10_080 * MIN)).toBe("long");
		expect(classifyWindow("openai-codex:primary")).toBe("short");
		expect(classifyWindow("openai-codex:secondary")).toBe("long");
		expect(classifyWindow("openai-codex:spark:primary", 300 * MIN)).toBe("short");
	});

	test("other windows are ignored", () => {
		expect(classifyWindow("zai:monthly")).toBeUndefined();
		expect(classifyWindow("openai-codex:primary", 60 * MIN)).toBeUndefined();
	});

	test("shortLong reduces Codex header windows", () => {
		const view = shortLong([
			{ window: "openai-codex:primary", usedFraction: 0.85, durationMs: 300 * MIN, resetsAt: NOW + HOUR },
			{ window: "openai-codex:secondary", usedFraction: 0.4, durationMs: 10_080 * MIN, resetsAt: NOW + 72 * HOUR },
		]);
		expect(view).toEqual({
			short: 0.85,
			shortWindow: "openai-codex:primary",
			shortResetsAt: NOW + HOUR,
			long: 0.4,
			longWindow: "openai-codex:secondary",
		});
	});

	test("shortLong takes the fullest weekly window (model-scoped included)", () => {
		const view = shortLong([
			{ window: "anthropic:5h", usedFraction: 0.3 },
			{ window: "anthropic:7d", usedFraction: 0.5 },
			{ window: "anthropic:7d:fable", usedFraction: 0.9 },
		]);
		expect(view.long).toBe(0.9);
		expect(view.longWindow).toBe("anthropic:7d:fable");
	});
});

describe("decide", () => {
	test("below soft: nothing", () => {
		expect(decide({ current: account("a", 0.79, 0.5), others: [account("b", 0.1, 0.1)], thresholds: T, now: NOW })).toEqual({ action: "none" });
	});

	test("soft with a free account: switch to the lowest 5-hour usage", () => {
		const decision = decide({
			current: account("a", 0.85, 0.3),
			others: [account("b", 0.5, 0.1), account("c", 0.3, 0.6), account("d", 0.82, 0.1)],
			thresholds: T,
			now: NOW,
		});
		expect(decision).toMatchObject({ action: "switch", level: "soft", target: { key: "c" } });
	});

	test("ties on the 5-hour window go to the lower weekly usage", () => {
		const decision = decide({ current: account("a", 0.8, 0.3), others: [account("b", 0.2, 0.7), account("c", 0.2, 0.4)], thresholds: T, now: NOW });
		expect(decision).toMatchObject({ action: "switch", target: { key: "c" } });
	});

	test("soft with nobody below soft: reserve", () => {
		const decision = decide({ current: account("a", 0.85, 0.3), others: [account("b", 0.82, 0.1), account("c", 0.95, 0.1)], thresholds: T, now: NOW });
		expect(decision).toEqual({ action: "reserve", level: "soft" });
	});

	test("soft: an account below soft but with a full weekly window does not count", () => {
		const decision = decide({ current: account("a", 0.85, 0.3), others: [account("b", 0.1, 1)], thresholds: T, now: NOW });
		expect(decision).toEqual({ action: "reserve", level: "soft" });
	});

	test("hard: switch to an account between soft and hard", () => {
		const decision = decide({ current: account("a", 0.98, 0.3), others: [account("b", 0.95, 0.2), account("c", 0.9, 0.5)], thresholds: T, now: NOW });
		expect(decision).toMatchObject({ action: "switch", level: "hard", target: { key: "c" } });
	});

	test("weekly at 99 % is still usable", () => {
		expect(isUsable(account("b", 0.1, 0.99))).toBe(true);
		const decision = decide({ current: account("a", 0.85, 0.3), others: [account("b", 0.1, 0.99)], thresholds: T, now: NOW });
		expect(decision).toMatchObject({ action: "switch", target: { key: "b" } });
	});

	test("current account's weekly window full: hard even with a low 5-hour window", () => {
		const decision = decide({ current: account("a", 0.1, 1), others: [account("b", 0.9, 0.2)], thresholds: T, now: NOW });
		expect(decision).toMatchObject({ action: "switch", level: "hard", target: { key: "b" } });
	});

	test("hard with nobody below hard: wait for the earliest reset among usable accounts", () => {
		const decision = decide({
			current: account("a", 0.99, 0.3, 2 * HOUR),
			others: [
				account("b", 0.985, 0.5, 1 * HOUR),
				// Resets first, but its weekly window is full: neither a switch target nor a wait target.
				account("c", 0.99, 1, 10 * MIN),
			],
			thresholds: T,
			now: NOW,
		});
		expect(decision).toMatchObject({ action: "wait", level: "hard", target: { key: "b" }, resumeAt: NOW + HOUR + MIN });
	});

	test("the current account's own reset counts for the wait", () => {
		const decision = decide({ current: account("a", 0.99, 0.3, 20 * MIN), others: [account("b", 0.99, 0.3, 3 * HOUR)], thresholds: T, now: NOW });
		expect(decision).toMatchObject({ action: "wait", target: { key: "a" }, resumeAt: NOW + 21 * MIN });
	});

	test("a reset already in the past resumes after the buffer", () => {
		const decision = decide({ current: account("a", 0.99, 0.3, -5 * MIN), others: [], thresholds: T, now: NOW });
		expect(decision).toMatchObject({ action: "wait", resumeAt: NOW + MIN });
	});

	test("exhausted when every weekly window is full", () => {
		const decision = decide({ current: account("a", 0.5, 1, HOUR), others: [account("b", 0.1, 1, HOUR)], thresholds: T, now: NOW });
		expect(decision.action).toBe("exhausted");
	});

	test("exhausted when the earliest reset is beyond the wait limit", () => {
		const decision = decide({ current: account("a", 0.99, 0.3, 7 * HOUR), others: [account("b", 0.99, 0.3, 8 * HOUR)], thresholds: T, now: NOW });
		expect(decision.action).toBe("exhausted");
	});

	test("exhausted when no reset time is known", () => {
		const decision = decide({ current: account("a", 0.99, 0.3), others: [account("b", 0.99, 0.3)], thresholds: T, now: NOW });
		expect(decision.action).toBe("exhausted");
	});

	test("accounts without usage reports never become targets", () => {
		const decision = decide({ current: account("a", 0.85, 0.3), others: [account("b", undefined, undefined)], thresholds: T, now: NOW });
		expect(decision).toEqual({ action: "reserve", level: "soft" });
	});

	test("forceHard decides as at the hard limit", () => {
		const decision = decide({ current: account("a", 0.5, 0.3), others: [account("b", 0.9, 0.2)], thresholds: T, now: NOW, forceHard: true });
		expect(decision).toMatchObject({ action: "switch", level: "hard", target: { key: "b" } });
	});
});

describe("decideResume", () => {
	test("picks the lowest 5-hour usage of the whole pool, the previous account included", () => {
		const decision = decideResume([account("a", 0.05, 0.3, 5 * HOUR), account("b", 0.6, 0.2, 2 * HOUR)], T, NOW);
		expect(decision).toMatchObject({ action: "switch", level: "soft", target: { key: "a" } });
	});

	test("waits again while every account is still over hard", () => {
		const decision = decideResume([account("a", 0.99, 0.3, 30 * MIN), account("b", 0.99, 0.2, 2 * HOUR)], T, NOW);
		expect(decision).toMatchObject({ action: "wait", target: { key: "a" }, resumeAt: NOW + 31 * MIN });
	});
});
