import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { CollabUiRequest } from "@omp-desktop/collab-client";
import { askDisplayFromArgs, splitTitleContext } from "./ask-context.ts";

describe("askDisplayFromArgs", () => {
	test("extracts top-level and fieldset context HTML from a matching HTML-form ask", () => {
		const html = `<form>
			<p>Sessions live in memory and are lost on restart.</p>
			<ul><li>SQLite: zero ops</li><li>Redis: shared across instances</li></ul>
			<fieldset>
				<legend>Session store</legend>
				<p>Pick the backing store for active sessions.</p>
				<label><input type="radio" name="store" value="sqlite" checked> SQLite: one file, no new service</label>
				<label><input type="radio" name="store" value="redis"> Redis: shared across instances</label>
			</fieldset>
			<fieldset>
				<legend>TTL policy</legend>
				<p>How long should idle sessions survive?</p>
				<label><input type="radio" name="ttl" value="1d"> 1 day</label>
			</fieldset>
		</form>`;
		const request: CollabUiRequest = {
			reqId: 1,
			kind: "select",
			title: "Session store",
			selectionMarker: "radio",
			options: ["SQLite: one file, no new service", "Redis: shared across instances", "Other (type your own)"],
		};
		const display = askDisplayFromArgs(request, [{ html }]);
		assert.equal(display.question, "Session store");
		assert.equal(display.context?.kind, "html");
		if (display.context?.kind === "html") {
			assert.match(display.context.html, /Sessions live in memory/);
			assert.match(display.context.html, /<ul><li>SQLite: zero ops<\/li>/);
			assert.match(display.context.html, /Pick the backing store/);
			// Other fieldset's context and interactive controls must not leak into this question's context.
			assert.doesNotMatch(display.context.html, /How long should idle sessions survive/);
			assert.doesNotMatch(display.context.html, /<input\b/i);
			assert.doesNotMatch(display.context.html, /<legend\b/i);
		}
	});

	test("drops duplicate heading/paragraph matching request title and returns null when no extra context exists", () => {
		const html = `<form>
			<p>Session store</p>
			<fieldset>
				<legend>Session store</legend>
				<label><input type="radio" name="store" value="sqlite"> SQLite</label>
			</fieldset>
		</form>`;
		const request: CollabUiRequest = {
			reqId: 2,
			kind: "select",
			title: "Session store (1/2)",
			selectionMarker: "radio",
			options: ["SQLite"],
		};
		const display = askDisplayFromArgs(request, [{ html }]);
		assert.deepEqual(display, { context: null, question: "Session store (1/2)" });
	});

	test("extracts booldeck top-level and per-card context without duplicating the card title", () => {
		const html = `<form>
			<p>Which findings should I fix?</p>
			<booldeck yes="Fix" no="Ignore">
				<card name="n_plus_one">
					<p>N+1 queries in /orders</p>
					<pre>SELECT * FROM items WHERE order_id = ?</pre>
				</card>
			</booldeck>
		</form>`;
		const request: CollabUiRequest = {
			reqId: 3,
			kind: "select",
			title: "N+1 queries in /orders",
			options: ["Fix", "Ignore", "Skip"],
		};
		const display = askDisplayFromArgs(request, [{ html }]);
		assert.equal(display.question, "N+1 queries in /orders");
		assert.equal(display.context?.kind, "html");
		if (display.context?.kind === "html") {
			assert.match(display.context.html, /Which findings should I fix/);
			assert.match(display.context.html, /SELECT \* FROM items/);
			assert.doesNotMatch(display.context.html, /N\+1 queries in \/orders/);
		}
	});

	test("picks the matching form when multiple pending asks exist", () => {
		const formA = `<form><p>Context A</p><fieldset><legend>Question A</legend><label><input type="radio" name="a" value="1"> One</label></fieldset></form>`;
		const formB = `<form><p>Context B</p><fieldset><legend>Question B</legend><label><input type="radio" name="b" value="2"> Two</label></fieldset></form>`;
		const request: CollabUiRequest = {
			reqId: 4,
			kind: "select",
			title: "Question B",
			options: ["Two"],
		};
		const display = askDisplayFromArgs(request, [{ html: formA }, { html: formB }]);
		assert.equal(display.context?.kind, "html");
		if (display.context?.kind === "html") {
			assert.match(display.context.html, /Context B/);
			assert.doesNotMatch(display.context.html, /Context A/);
		}
	});

	test("falls back to splitTitleContext when no HTML form context exists", () => {
		const request: CollabUiRequest = {
			reqId: 5,
			kind: "select",
			title: "We found 3 failing tests in auth.spec.ts.\n\nHow should we proceed?",
			options: ["Fix now", "Skip"],
		};
		assert.deepEqual(askDisplayFromArgs(request, []), {
			context: { kind: "text", text: "We found 3 failing tests in auth.spec.ts." },
			question: "How should we proceed?",
		});
	});
});

describe("splitTitleContext", () => {
	test("keeps single-paragraph titles and colon/question-headed titles unsplit", () => {
		assert.deepEqual(splitTitleContext("Pick a store?"), { context: null, question: "Pick a store?" });
		assert.deepEqual(splitTitleContext("Run command:\n\nnpm test?"), {
			context: null,
			question: "Run command:\n\nnpm test?",
		});
		assert.deepEqual(splitTitleContext("Approve bash command?\n\nrm -rf dist"), {
			context: null,
			question: "Approve bash command?\n\nrm -rf dist",
		});
	});
});
