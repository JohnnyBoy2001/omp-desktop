// Unit tests of live-session recovery: `npm test` in app/ (node --test; runtimeCore.ts takes its dependencies injected).
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import type { GuestClient, GuestSnapshot } from "@omp-desktop/collab-client";
import type { LiveSession } from "../host/types.ts";
import { RECONNECT_GRACE_MS, type SessionLink, SessionRuntime, type SessionRuntimeView } from "./runtimeCore.ts";

/** Lets pending promise continuations run. */
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

const ENTRIES = [{ id: 1 }] as unknown as GuestSnapshot["entries"];

/** The parts of a Collab guest the runtime uses; snapshots change through {@link update}. */
class FakeGuest {
	snapshot = {
		phase: "connecting",
		endedReason: null,
		entries: [],
		loading: null,
		notices: [],
		readOnly: false,
	} as unknown as GuestSnapshot;
	welcomeCount = 0;
	closed = false;
	readonly #listeners = new Set<() => void>();

	getSnapshot(): GuestSnapshot {
		return this.snapshot;
	}

	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	close(): void {
		this.closed = true;
	}

	seedSubagents(): void {}

	update(patch: Partial<GuestSnapshot>): void {
		this.snapshot = { ...this.snapshot, ...patch };
		for (const listener of [...this.#listeners]) listener();
	}
}

let now: number;
let timers: Map<number, { at: number; run: () => void }>;
let nextTimer: number;
let frames: Array<() => void>;
/** `session.link` calls, resolved by the test (in call order). */
let links: Array<PromiseWithResolvers<SessionLink>>;
let guests: FakeGuest[];
let runtime: SessionRuntime;

beforeEach(() => {
	now = 0;
	timers = new Map();
	nextTimer = 1;
	frames = [];
	links = [];
	guests = [];
	runtime = new SessionRuntime("i1", {
		link: () => {
			const link = Promise.withResolvers<SessionLink>();
			links.push(link);
			return link.promise;
		},
		connect: () => {
			const guest = new FakeGuest();
			guests.push(guest);
			return guest as unknown as GuestClient;
		},
		subagents: async () => null,
		setTimer: (run, ms) => {
			const handle = nextTimer++;
			timers.set(handle, { at: now + ms, run });
			return handle;
		},
		clearTimer: handle => {
			timers.delete(handle);
		},
		requestFrame: run => {
			frames.push(run);
			return frames.length;
		},
		cancelFrame: () => {},
		now: () => now,
		log: () => {},
	});
});

/** Moves the clock forward, running due timers in order. */
function advance(ms: number): void {
	const end = now + ms;
	for (;;) {
		let due: number | null = null;
		for (const [handle, timer] of timers) {
			if (timer.at <= end && (due === null || timer.at < timers.get(due)!.at)) due = handle;
		}
		if (due === null) break;
		const timer = timers.get(due)!;
		timers.delete(due);
		now = timer.at;
		timer.run();
	}
	now = end;
}

/** The published view after the pending animation frames ran. */
function view(): SessionRuntimeView {
	while (frames.length > 0) frames.shift()!();
	return runtime.getView();
}

function row(patch: Partial<LiveSession> = {}): LiveSession {
	return {
		instanceId: "i1",
		generation: 1,
		sessionId: "s1",
		status: "live",
		relayConnected: true,
		bridge: null,
		...patch,
	} as unknown as LiveSession;
}

async function resolveLink(index: number, generation: number): Promise<void> {
	links[index].resolve({ url: "collab-test-link", access: "control", generation });
	await flush();
}

/** Opens the session (generation 1) and brings its guest live with a transcript. */
async function liveSession(): Promise<FakeGuest> {
	runtime.updateRegistry(row());
	runtime.open();
	await resolveLink(0, 1);
	const guest = guests[0];
	guest.update({ phase: "live", entries: ENTRIES });
	assert.equal(view().status, "live");
	return guest;
}

describe("reconnect grace", () => {
	test("does not rejoin while omp's relay link is down, then runs from the moment it is back", async () => {
		const current = await liveSession();
		current.update({ phase: "reconnecting" });
		advance(1_000);
		runtime.updateRegistry(row({ relayConnected: false }));
		advance(30_000);
		assert.equal(links.length, 1);

		runtime.updateRegistry(row());
		advance(RECONNECT_GRACE_MS - 1);
		assert.equal(links.length, 1);
		advance(1);
		assert.equal(links.length, 2);
	});

	test("does not rejoin while the snapshot is streaming, then runs once it stopped and the guest is still stuck", async () => {
		const current = await liveSession();
		current.update({ phase: "reconnecting" });
		advance(1_000);
		current.update({ loading: { received: 10, total: 500 } });
		for (let i = 0; i < 30; i++) {
			advance(1_000);
			current.update({ loading: { received: 10 + i, total: 500 } });
		}
		assert.equal(links.length, 1);

		current.update({ loading: null });
		advance(RECONNECT_GRACE_MS - 1);
		assert.equal(links.length, 1);
		advance(1);
		assert.equal(links.length, 2);
	});

	test("never restarts an in-flight link or kills the pending guest while the current guest keeps changing", async () => {
		const current = await liveSession();
		current.update({ phase: "reconnecting" });
		advance(RECONNECT_GRACE_MS);
		assert.equal(links.length, 2);

		// Link fetch in flight.
		for (let i = 0; i < 10; i++) {
			advance(1_000);
			current.update({ notices: [] });
		}
		assert.equal(links.length, 2);

		// Pending guest joining.
		await resolveLink(1, 1);
		const pending = guests[1];
		for (let i = 0; i < 20; i++) {
			advance(1_000);
			current.update({ notices: [] });
		}
		assert.equal(links.length, 2);
		assert.equal(pending.closed, false);
		assert.equal(view().status, "reconnecting");
	});
});

describe("redundant recovery join", () => {
	test("a pending guest for the same room is closed when the current guest is live again", async () => {
		const current = await liveSession();
		current.update({ phase: "reconnecting" });
		advance(RECONNECT_GRACE_MS);
		await resolveLink(1, 1);
		const pending = guests[1];

		current.update({ phase: "live" });
		assert.equal(pending.closed, true);
		const shown = view();
		assert.equal(shown.status, "live");
		assert.equal(shown.canMutate, true);
		assert.equal(shown.client, current as unknown as GuestClient);
	});

	test("an in-flight link is dropped once its reply shows the current guest's own room", async () => {
		const current = await liveSession();
		current.update({ phase: "reconnecting" });
		advance(RECONNECT_GRACE_MS);
		assert.equal(links.length, 2);

		current.update({ phase: "live" });
		const shown = view();
		assert.equal(shown.status, "live");
		assert.equal(shown.canMutate, true);
		await resolveLink(1, 1);
		assert.equal(guests.length, 1);
		advance(60_000);
		assert.equal(links.length, 2);
		assert.equal(view().status, "live");
	});

	test("an in-flight recovery link whose reply is a newer generation proceeds as a rotation", async () => {
		const current = await liveSession();
		current.update({ phase: "reconnecting" });
		advance(RECONNECT_GRACE_MS);
		assert.equal(links.length, 2);

		// The guest recovers before the reply; the host minted the link for generation 2 (row not pushed yet).
		current.update({ phase: "live" });
		assert.equal(view().status, "live");
		await resolveLink(1, 2);
		assert.equal(guests.length, 2);
		const pending = guests[1];
		assert.equal(pending.closed, false);
		assert.equal(view().status, "reconnecting");

		pending.update({ phase: "live", entries: ENTRIES });
		assert.equal(current.closed, true);
		assert.equal(view().client, pending as unknown as GuestClient);
	});

	test("a recovery pending whose link was for a newer generation is kept when the old guest recovers", async () => {
		const current = await liveSession();
		current.update({ phase: "reconnecting" });
		advance(RECONNECT_GRACE_MS);
		await resolveLink(1, 2);
		const pending = guests[1];

		current.update({ phase: "live" });
		assert.equal(pending.closed, false);
		assert.equal(view().status, "reconnecting");
		pending.update({ phase: "live", entries: ENTRIES });
		assert.equal(current.closed, true);
		assert.equal(view().status, "live");
	});

	test("a rotation pending is kept until it swaps in, and later rows do not restart it", async () => {
		const current = await liveSession();
		current.update({ phase: "reconnecting" });
		runtime.updateRegistry(row({ generation: 2 }));
		assert.equal(links.length, 2);
		runtime.updateRegistry(row({ generation: 2 }));
		assert.equal(links.length, 2);
		await resolveLink(1, 2);
		const pending = guests[1];

		current.update({ phase: "live" });
		assert.equal(pending.closed, false);
		assert.equal(view().status, "reconnecting");

		pending.update({ phase: "live", entries: ENTRIES });
		assert.equal(current.closed, true);
		const shown = view();
		assert.equal(shown.status, "live");
		assert.equal(shown.client, pending as unknown as GuestClient);
	});

	test("a sessionId change is a rotation too", async () => {
		const current = await liveSession();
		runtime.updateRegistry(row({ sessionId: "s2" }));
		assert.equal(links.length, 2);
		await resolveLink(1, 1);
		const pending = guests[1];
		current.update({ notices: [] });
		assert.equal(pending.closed, false);
		assert.equal(view().status, "reconnecting");
	});

	test("a sessionId change is a rotation when the session was opened before its first registry row", async () => {
		runtime.open();
		await resolveLink(0, 1);
		const current = guests[0];
		current.update({ phase: "live", entries: ENTRIES });
		runtime.updateRegistry(row());
		assert.equal(links.length, 1);

		runtime.updateRegistry(row({ sessionId: "s2" }));
		assert.equal(links.length, 2);
		await resolveLink(1, 1);
		const pending = guests[1];
		current.update({ notices: [] });
		assert.equal(pending.closed, false);
	});

	test("a sessionId change is a rotation when the first row arrives while the link is fetched", async () => {
		runtime.open();
		runtime.updateRegistry(row());
		await resolveLink(0, 1);
		guests[0].update({ phase: "live", entries: ENTRIES });
		runtime.updateRegistry(row({ sessionId: "s2" }));
		assert.equal(links.length, 2);
	});
});

describe("ended guest", () => {
	test("is rejoined once omp's relay link is back, not while it is down", async () => {
		const current = await liveSession();
		runtime.updateRegistry(row({ relayConnected: false }));
		current.update({ phase: "ended", endedReason: "room closed" });
		advance(60_000);
		assert.equal(links.length, 1);
		assert.equal(view().status, "reconnecting");

		runtime.updateRegistry(row());
		assert.equal(links.length, 2);
	});
});

describe("status", () => {
	test("a guest that never showed anything is joining, not reconnecting", async () => {
		runtime.updateRegistry(row());
		runtime.open();
		await resolveLink(0, 1);
		guests[0].update({ phase: "reconnecting" });
		assert.equal(view().status, "joining");
		guests[0].update({ phase: "ended", endedReason: "room closed" });
		assert.equal(view().status, "joining");
	});

	test("a guest that was live is reconnecting, even with an empty transcript", async () => {
		runtime.updateRegistry(row());
		runtime.open();
		await resolveLink(0, 1);
		guests[0].update({ phase: "live" });
		assert.equal(view().status, "live");
		guests[0].update({ phase: "reconnecting" });
		const shown = view();
		assert.equal(shown.status, "reconnecting");
		assert.equal(shown.canMutate, false);
	});
});
