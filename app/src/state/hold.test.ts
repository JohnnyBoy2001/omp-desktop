// Unit tests of the hold-to-dictate gesture: `npm test` in app/ (node --test; hold.ts is pure).
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { HoldGesture, type HoldKeyEvent } from "./hold.ts";

type Mods = { ctrl?: boolean; alt?: boolean; shift?: boolean; meta?: boolean };

function ev(key: string, code: string, mods: Mods, extra: Partial<HoldKeyEvent> = {}): HoldKeyEvent {
	return {
		key,
		code,
		ctrl: mods.ctrl ?? false,
		alt: mods.alt ?? false,
		shift: mods.shift ?? false,
		meta: mods.meta ?? false,
		altGraph: false,
		repeat: false,
		combo: null,
		...extra,
	};
}

let log: string[];
let pending: (() => void) | null;
let allowed: boolean;
let enabled: boolean;
let hold: HoldGesture;

beforeEach(() => {
	log = [];
	pending = null;
	allowed = true;
	enabled = true;
	hold = new HoldGesture({
		delayMs: 300,
		enabled: () => enabled,
		schedule: (_ms, cb) => {
			pending = cb;
			return () => {
				pending = null;
			};
		},
		canStart: () => allowed,
		onStart: () => log.push("start"),
		onEnd: () => log.push("end"),
	});
});

/** The armed delay elapses. */
function elapse(): void {
	const cb = pending;
	pending = null;
	cb?.();
}

const CTRL_DOWN = ev("Control", "ControlLeft", { ctrl: true });
const ALT_DOWN = ev("Alt", "AltLeft", { ctrl: true, alt: true });
const ALT_UP_CTRL_HELD = ev("Alt", "AltLeft", { ctrl: true });
const CTRL_UP = ev("Control", "ControlLeft", {});

describe("bare modifier binding (Ctrl+Alt)", () => {
	test("held for the delay starts; releasing a modifier ends", () => {
		hold.keydown(CTRL_DOWN, "Ctrl+Alt");
		hold.keydown(ALT_DOWN, "Ctrl+Alt");
		assert.deepEqual(log, []);
		elapse();
		assert.deepEqual(log, ["start"]);
		assert.equal(hold.active, true);
		hold.keyup(ALT_UP_CTRL_HELD);
		assert.deepEqual(log, ["start", "end"]);
		assert.equal(hold.active, false);
	});

	test("modifier autorepeat keeps it armed", () => {
		hold.keydown(CTRL_DOWN, "Ctrl+Alt");
		hold.keydown(ALT_DOWN, "Ctrl+Alt");
		hold.keydown({ ...ALT_DOWN, repeat: true }, "Ctrl+Alt");
		elapse();
		assert.deepEqual(log, ["start"]);
	});

	test("a tap released before the delay ends without starting (release stops what the binding controls)", () => {
		hold.keydown(CTRL_DOWN, "Ctrl+Alt");
		hold.keydown(ALT_DOWN, "Ctrl+Alt");
		hold.keyup(ALT_UP_CTRL_HELD);
		elapse();
		assert.deepEqual(log, ["end"]);
		assert.equal(hold.active, false);
	});

	test("releasing a cancelled gesture (Ctrl+Alt+B) ends nothing", () => {
		hold.keydown(CTRL_DOWN, "Ctrl+Alt");
		hold.keydown(ALT_DOWN, "Ctrl+Alt");
		hold.keydown(ev("b", "KeyB", { ctrl: true, alt: true }, { combo: "Ctrl+Alt+B" }), "Ctrl+Alt");
		hold.keyup(ev("b", "KeyB", { ctrl: true, alt: true }));
		hold.keyup(ALT_UP_CTRL_HELD);
		hold.keyup(CTRL_UP);
		elapse();
		assert.deepEqual(log, []);
	});

	test("AltGr tap ends nothing", () => {
		hold.keydown(CTRL_DOWN, "Ctrl+Alt");
		hold.keydown(ev("AltGraph", "AltRight", { ctrl: true, alt: true }, { altGraph: true }), "Ctrl+Alt");
		hold.keyup(ev("AltGraph", "AltRight", { ctrl: true }));
		hold.keyup(CTRL_UP);
		assert.deepEqual(log, []);
	});

	test("Ctrl+Alt+B before the delay cancels until a modifier is released, and B is not consumed", () => {
		hold.keydown(CTRL_DOWN, "Ctrl+Alt");
		hold.keydown(ALT_DOWN, "Ctrl+Alt");
		const consumed = hold.keydown(ev("b", "KeyB", { ctrl: true, alt: true }, { combo: "Ctrl+Alt+B" }), "Ctrl+Alt");
		assert.equal(consumed, false);
		elapse();
		hold.keyup(ev("b", "KeyB", { ctrl: true, alt: true }));
		// Still holding Ctrl+Alt: autorepeat must not re-arm it.
		hold.keydown({ ...ALT_DOWN, repeat: true }, "Ctrl+Alt");
		elapse();
		assert.deepEqual(log, []);
		// A fresh press after releasing Alt arms again.
		hold.keyup(ALT_UP_CTRL_HELD);
		hold.keydown(ALT_DOWN, "Ctrl+Alt");
		elapse();
		assert.deepEqual(log, ["start"]);
	});

	test("AltGr never arms", () => {
		hold.keydown(CTRL_DOWN, "Ctrl+Alt");
		hold.keydown(ev("AltGraph", "AltRight", { ctrl: true, alt: true }, { altGraph: true }), "Ctrl+Alt");
		elapse();
		assert.deepEqual(log, []);
	});

	test("a key already down blocks arming", () => {
		hold.keydown(ev("b", "KeyB", { ctrl: true }, { combo: "Ctrl+B" }), "Ctrl+Alt");
		hold.keydown(ALT_DOWN, "Ctrl+Alt");
		elapse();
		assert.deepEqual(log, []);
	});

	test("an extra modifier spoils it", () => {
		hold.keydown(CTRL_DOWN, "Ctrl+Alt");
		hold.keydown(ALT_DOWN, "Ctrl+Alt");
		hold.keydown(ev("Shift", "ShiftLeft", { ctrl: true, alt: true, shift: true }), "Ctrl+Alt");
		elapse();
		assert.deepEqual(log, []);
	});

	test("other keys while active pass through; window blur ends it", () => {
		hold.keydown(CTRL_DOWN, "Ctrl+Alt");
		hold.keydown(ALT_DOWN, "Ctrl+Alt");
		elapse();
		assert.equal(hold.keydown(ev("b", "KeyB", { ctrl: true, alt: true }, { combo: "Ctrl+Alt+B" }), "Ctrl+Alt"), false);
		assert.equal(hold.active, true);
		hold.blur();
		assert.deepEqual(log, ["start", "end"]);
	});

	test("not allowed when the delay ends: no start", () => {
		hold.keydown(CTRL_DOWN, "Ctrl+Alt");
		hold.keydown(ALT_DOWN, "Ctrl+Alt");
		allowed = false;
		elapse();
		assert.deepEqual(log, []);
	});

	test("unbound does nothing", () => {
		hold.keydown(CTRL_DOWN, null);
		hold.keydown(ALT_DOWN, null);
		elapse();
		hold.keyup(CTRL_UP);
		assert.deepEqual(log, []);
	});
});

describe("keyed binding (F8)", () => {
	const F8 = ev("F8", "F8", {}, { combo: "F8" });

	test("keydown starts at once, keyup ends; both consumed", () => {
		assert.equal(hold.keydown(F8, "F8"), true);
		assert.deepEqual(log, ["start"]);
		assert.equal(hold.keydown({ ...F8, repeat: true }, "F8"), true);
		assert.equal(hold.keyup(ev("F8", "F8", {})), true);
		assert.deepEqual(log, ["start", "end"]);
	});

	test("other keys are not consumed", () => {
		assert.equal(hold.keydown(ev("F9", "F9", {}, { combo: "F9" }), "F8"), false);
		assert.deepEqual(log, []);
	});
});

describe("action turned off (enabled false)", () => {
	test("Ctrl+Alt never arms (no timer) and a release ends nothing", () => {
		enabled = false;
		hold.keydown(CTRL_DOWN, "Ctrl+Alt");
		hold.keydown(ALT_DOWN, "Ctrl+Alt");
		assert.equal(pending, null);
		hold.keyup(ALT_UP_CTRL_HELD);
		hold.keyup(CTRL_UP);
		assert.deepEqual(log, []);
	});

	test("a keyed binding is neither started nor consumed", () => {
		enabled = false;
		const F8 = ev("F8", "F8", {}, { combo: "F8" });
		assert.equal(hold.keydown(F8, "F8"), false);
		assert.equal(hold.keyup(ev("F8", "F8", {})), false);
		assert.deepEqual(log, []);
	});

	test("turned off while armed: the delay starts nothing; turned on again it arms on a fresh press", () => {
		hold.keydown(CTRL_DOWN, "Ctrl+Alt");
		hold.keydown(ALT_DOWN, "Ctrl+Alt");
		enabled = false;
		elapse();
		assert.equal(hold.active, false);
		hold.keyup(ALT_UP_CTRL_HELD);
		hold.keyup(CTRL_UP);
		assert.deepEqual(log, []);
		enabled = true;
		hold.keydown(CTRL_DOWN, "Ctrl+Alt");
		hold.keydown(ALT_DOWN, "Ctrl+Alt");
		elapse();
		assert.deepEqual(log, ["start"]);
	});

	test("turned off while active: dropped without end, its key events pass through", () => {
		const F8 = ev("F8", "F8", {}, { combo: "F8" });
		assert.equal(hold.keydown(F8, "F8"), true);
		enabled = false;
		assert.equal(hold.keydown({ ...F8, repeat: true }, "F8"), false);
		assert.equal(hold.keyup(ev("F8", "F8", {})), false);
		assert.equal(hold.active, false);
		assert.deepEqual(log, ["start"]);
	});
});
