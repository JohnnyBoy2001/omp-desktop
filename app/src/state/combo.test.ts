// Unit tests of combo parsing and overlap: `npm test` in app/ (node --test; combo.ts is pure).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { bareModifierCombo, combosOverlap, isBareModifierCombo, normalizeCombo } from "./combo.ts";

describe("normalizeCombo", () => {
	test("canonical order and aliases", () => {
		assert.equal(normalizeCombo("shift+ctrl+p"), "Ctrl+Shift+P");
		assert.equal(normalizeCombo("ctrl++"), "Ctrl++");
		assert.equal(normalizeCombo("esc"), "Escape");
	});

	test("bare modifiers only for hold actions, and only two or more", () => {
		assert.equal(normalizeCombo("alt+ctrl"), null);
		assert.equal(normalizeCombo("alt+ctrl", { bareModifiers: true }), "Ctrl+Alt");
		assert.equal(normalizeCombo("ctrl", { bareModifiers: true }), null);
		assert.equal(normalizeCombo("F8", { bareModifiers: true }), "F8");
	});

	test("isBareModifierCombo", () => {
		assert.equal(isBareModifierCombo("Ctrl+Alt"), true);
		assert.equal(isBareModifierCombo("Ctrl+Alt+B"), false);
	});

	test("bareModifierCombo needs a pair", () => {
		assert.equal(bareModifierCombo({ ctrl: true, alt: true, shift: false, meta: false }), "Ctrl+Alt");
		assert.equal(bareModifierCombo({ ctrl: false, alt: true, shift: true, meta: false }), "Alt+Shift");
		assert.equal(bareModifierCombo({ ctrl: true, alt: false, shift: false, meta: false }), null);
	});
});

describe("combosOverlap", () => {
	test("same combo", () => {
		assert.equal(combosOverlap("Ctrl+K", "Ctrl+K"), true);
		assert.equal(combosOverlap("Ctrl+K", "Ctrl+L"), false);
	});

	test("bare modifiers overlap keyed combos holding them", () => {
		assert.equal(combosOverlap("Ctrl+Alt", "Ctrl+Alt+B"), true);
		assert.equal(combosOverlap("Ctrl+Alt+B", "Ctrl+Alt"), true);
		assert.equal(combosOverlap("Ctrl+Alt", "Ctrl+Alt+Shift+X"), true);
		assert.equal(combosOverlap("Ctrl+Alt", "Ctrl+B"), false);
		assert.equal(combosOverlap("Ctrl+Shift", "Ctrl+Alt+B"), false);
		assert.equal(combosOverlap("Ctrl+Alt", "Ctrl+Shift"), false);
	});
});
