// Unit tests of the dictation lifecycle: `npm test` in app/ (node --test; dictationCore.ts is pure).
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { DictationCore, type DictationTarget } from "./dictationCore.ts";

/** Lets pending promise continuations run. */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

let calls: string[];
/** Pending `start` calls, resolved/rejected by the test (FIFO). */
let starts: Array<PromiseWithResolvers<void>>;
let modelState: "missing" | "downloading" | "ready";
let notes: string[];
let setupOpened: number;
let statusCalls: number;
let inserted: string[];
let core: DictationCore;

function target(sessionId: string): DictationTarget {
	return { insert: (text) => inserted.push(`${sessionId}:${text}`), focus: () => {} };
}

beforeEach(() => {
	calls = [];
	starts = [];
	modelState = "ready";
	notes = [];
	setupOpened = 0;
	statusCalls = 0;
	inserted = [];
	core = new DictationCore({
		backend: {
			status: async () => {
				statusCalls++;
				return { state: modelState };
			},
			start: (sessionId, _mic, idleTimeoutMs) => {
				calls.push(`start ${sessionId} ${idleTimeoutMs}`);
				const pending = Promise.withResolvers<void>();
				starts.push(pending);
				return pending.promise;
			},
			stop: async () => {
				calls.push("stop");
			},
			setIdleTimeout: async (ms) => {
				calls.push(`idle ${ms}`);
			},
		},
		publish: () => {},
		micId: () => null,
		openSetup: () => setupOpened++,
		note: (sessionId, tone, text) => notes.push(`${sessionId} ${tone}: ${text}`),
		fail: (title, message) => notes.push(`fail ${title}: ${message}`),
		errorText: (err) => String(err),
	});
	core.registerTarget("A", target("A"));
	core.registerTarget("B", target("B"));
});

/** Starts dictation into `sessionId` and lets the backend accept it. */
async function listen(sessionId: string, mode: "hold" | "toggle" = "toggle"): Promise<void> {
	void core.start(sessionId, mode);
	await flush();
	starts.shift()!.resolve();
	await flush();
	assert.equal(core.state.phase, "listening");
	assert.equal(core.state.sessionId, sessionId);
}

describe("start and stop", () => {
	test("toggle starts with the idle timeout, stop waits for stopped", async () => {
		await listen("A");
		assert.deepEqual(calls, ["start A 60000"]);
		core.toggle("A");
		assert.equal(core.state.phase, "stopping");
		assert.deepEqual(calls, ["start A 60000", "stop"]);
		core.onFinal("A", "hello");
		core.onStopped("A", "user", null);
		assert.equal(core.state.phase, "idle");
		assert.deepEqual(inserted, ["A:hello"]);
	});

	test("hold starts without an idle timeout", async () => {
		await listen("A", "hold");
		assert.deepEqual(calls, ["start A null"]);
	});

	test("model not installed: setup dialog, no start", async () => {
		modelState = "missing";
		await core.start("A", "toggle");
		assert.equal(setupOpened, 1);
		assert.equal(core.state.phase, "idle");
		assert.deepEqual(calls, []);
	});

	test("stop while the backend start is pending stops right after it is accepted", async () => {
		void core.start("A", "hold");
		await flush();
		core.stop();
		assert.deepEqual(calls, ["start A null"]);
		starts.shift()!.resolve();
		await flush();
		assert.equal(core.state.phase, "stopping");
		assert.deepEqual(calls, ["start A null", "stop"]);
		core.onStopped("A", "user", null);
		assert.equal(core.state.phase, "idle");
	});

	test("a rejected start shows the error and blocks nothing", async () => {
		void core.start("A", "toggle");
		await flush();
		starts.shift()!.reject("Microphone blocked");
		await flush();
		assert.equal(core.state.phase, "idle");
		assert.deepEqual(notes, ["A error: Microphone blocked"]);
		await listen("B");
	});

	test("silence and error stops leave a note", async () => {
		await listen("A");
		core.onStopped("A", "silence", null);
		await listen("A");
		core.onStopped("A", "error", "Device lost");
		assert.deepEqual(notes, ["A info: Dictation stopped: no speech for 60 s", "A error: Device lost"]);
	});
});

describe("serialized replacement", () => {
	test("starting B while A runs stops A and waits for its stopped before starting B", async () => {
		await listen("A");
		void core.start("B", "toggle");
		await flush();
		assert.deepEqual(calls, ["start A 60000", "stop"]);
		assert.equal(core.state.sessionId, "B");
		assert.equal(core.state.phase, "starting");
		// A's last segment still goes to A; B's composer shows no partial from A.
		core.onPartial("A", "late");
		assert.equal(core.state.partial, "");
		core.onFinal("A", "tail of A");
		core.onStopped("A", "user", null);
		await flush();
		assert.deepEqual(calls, ["start A 60000", "stop", "start B 60000"]);
		starts.shift()!.resolve();
		await flush();
		assert.equal(core.state.phase, "listening");
		assert.equal(core.state.sessionId, "B");
		assert.deepEqual(inserted, ["A:tail of A"]);
	});

	test("A stopping → B → back to A: the old A stopped does not end the new A request", async () => {
		await listen("A");
		core.stop();
		void core.start("B", "toggle");
		await flush();
		void core.start("A", "hold");
		await flush();
		assert.equal(core.state.sessionId, "A");
		assert.equal(core.state.phase, "starting");
		// The first A's stopped arrives late: it frees the backend for the new request instead of ending it.
		core.onStopped("A", "user", null);
		assert.equal(core.state.phase, "starting");
		await flush();
		assert.deepEqual(calls, ["start A 60000", "stop", "start A null"]);
		starts.shift()!.resolve();
		await flush();
		assert.equal(core.state.phase, "listening");
		// The superseded B request never reached the backend; releasing the hold stops the new A.
		core.stop();
		assert.deepEqual(calls, ["start A 60000", "stop", "start A null", "stop"]);
		core.onStopped("A", "user", null);
		assert.equal(core.state.phase, "idle");
	});

	test("a stopped with no backend dictation outstanding is ignored", async () => {
		void core.start("A", "toggle");
		await flush();
		core.onStopped("B", "user", null);
		starts.shift()!.resolve();
		await flush();
		assert.equal(core.state.phase, "listening");
	});
});

describe("hold takeover", () => {
	test("hold on a listening click-started dictation removes the idle timeout", async () => {
		await listen("A");
		await core.start("A", "hold");
		assert.equal(core.state.mode, "hold");
		assert.deepEqual(calls, ["start A 60000", "idle null"]);
	});

	test("hold while the click-started dictation is still starting applies once accepted", async () => {
		void core.start("A", "toggle");
		await flush();
		await core.start("A", "hold");
		assert.deepEqual(calls, ["start A 60000"]);
		starts.shift()!.resolve();
		await flush();
		assert.deepEqual(calls, ["start A 60000", "idle null"]);
	});
});

describe("finish (Send)", () => {
	test("nothing dictating: resolves true at once", async () => {
		assert.equal(await core.finish("A", 1000), true);
	});

	test("stops, waits for the final segment and stopped, then resolves true", async () => {
		await listen("A");
		let done: boolean | null = null;
		void core.finish("A", 1000).then((result) => (done = result));
		await flush();
		assert.equal(core.state.phase, "stopping");
		assert.equal(core.state.finishing, "A");
		assert.equal(done, null);
		core.onFinal("A", "last words");
		core.onStopped("A", "user", null);
		await flush();
		assert.equal(done, true);
		assert.deepEqual(inserted, ["A:last words"]);
		assert.equal(core.state.finishing, null);
	});

	test("before the backend accepted the start: waits for the start, the stop and stopped", async () => {
		void core.start("A", "toggle");
		await flush();
		let done: boolean | null = null;
		void core.finish("A", 1000).then((result) => (done = result));
		starts.shift()!.resolve();
		await flush();
		assert.deepEqual(calls, ["start A 60000", "stop"]);
		assert.equal(done, null);
		core.onStopped("A", "user", null);
		await flush();
		assert.equal(done, true);
	});

	test("a previous dictation into the same session still flushing is waited for", async () => {
		await listen("A");
		core.stop();
		void core.start("B", "toggle");
		await flush();
		let done: boolean | null = null;
		void core.finish("A", 1000).then((result) => (done = result));
		await flush();
		assert.equal(done, null);
		core.onStopped("A", "user", null);
		await flush();
		assert.equal(done, true);
	});

	test("no stopped within the timeout: resolves false", async () => {
		await listen("A");
		assert.equal(await core.finish("A", 20), false);
		assert.equal(core.state.finishing, null);
	});
});

describe("targets", () => {
	test("a composer that goes away mid-dictation still gets the last segment, then is dropped", async () => {
		const off = core.registerTarget("A", target("A"));
		await listen("A");
		off();
		assert.equal(core.state.phase, "stopping");
		assert.equal(core.shownTarget("A"), null);
		core.onFinal("A", "after unmount");
		core.onStopped("A", "user", null);
		core.onFinal("A", "too late");
		assert.deepEqual(inserted, ["A:after unmount"]);
	});

	test("switching the selection away stops dictation", async () => {
		await listen("A");
		core.selectionChanged("B");
		assert.equal(core.state.phase, "stopping");
	});
});

describe("turned off (speech.enabled false)", () => {
	test("mic button, toggle and hold start nothing: no status, no start, no setup dialog", async () => {
		modelState = "missing";
		core.setEnabled(false);
		core.toggle("A");
		await core.start("A", "hold");
		await flush();
		assert.equal(core.state.phase, "idle");
		assert.equal(statusCalls, 0);
		assert.equal(setupOpened, 0);
		assert.deepEqual(calls, []);
	});

	test("turning off while listening stops once; turning on again starts normally", async () => {
		await listen("A");
		core.setEnabled(false);
		assert.equal(core.state.phase, "stopping");
		core.setEnabled(false);
		core.toggle("A");
		assert.deepEqual(calls, ["start A 60000", "stop"]);
		core.onStopped("A", "user", null);
		assert.equal(core.state.phase, "idle");
		core.toggle("A");
		await flush();
		assert.deepEqual(calls, ["start A 60000", "stop"]);
		core.setEnabled(true);
		await listen("A");
		assert.deepEqual(calls, ["start A 60000", "stop", "start A 60000"]);
	});

	test("turning off while the model status is pending: no setup dialog, no start", async () => {
		modelState = "missing";
		void core.start("A", "toggle");
		core.setEnabled(false);
		await flush();
		assert.equal(core.state.phase, "idle");
		assert.equal(setupOpened, 0);
		assert.deepEqual(calls, []);
	});

	test("turning off while the backend start is pending stops right after it is accepted", async () => {
		void core.start("A", "hold");
		await flush();
		core.setEnabled(false);
		starts.shift()!.resolve();
		await flush();
		assert.equal(core.state.phase, "stopping");
		assert.deepEqual(calls, ["start A null", "stop"]);
		core.onStopped("A", "user", null);
		assert.equal(core.state.phase, "idle");
	});
});
