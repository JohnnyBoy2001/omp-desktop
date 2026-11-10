import assert from "node:assert/strict";
import { test } from "node:test";
import { formAnswersOf, formChoiceGroups, formOutline } from "./ask-form.ts";

const STORE_FORM = `<form><p>Sessions live in memory and are lost on restart.</p>
  <fieldset><legend>Session store</legend>
    <label><input type="radio" name="store" value="sqlite"> SQLite: one file, no new service</label>
    <label><input type="radio" name="store" value="redis" checked> Redis &amp; friends</label>
  </fieldset>
  <label>Session lifetime (days) <input type="number" name="ttl_days" value="30" min="1"></label></form>`;

test("outline lists fieldset legends and counts named controls once", () => {
	assert.deepEqual(formOutline(STORE_FORM), { headings: ["Session store"], fields: 2 });
});

test("outline without legends falls back to the caption before the first control", () => {
	const html = `<form><label>Deploy &quot;prod&quot; now? <input type="checkbox" name="go"></label><input type="hidden" name="id" value="1"></form>`;
	assert.deepEqual(formOutline(html), { headings: ['Deploy "prod" now?'], fields: 1 });
});

test("outline of a form still streaming in uses the partial caption", () => {
	assert.deepEqual(formOutline("<form><p>Which database should"), { headings: ["Which database should"], fields: 0 });
});

test("answers keep well-formed entries; non-form details yield null", () => {
	const details = {
		answers: [{ name: "store", question: "Session store", answer: "Redis" }, { name: "x", question: 1 }, "junk"],
	};
	assert.deepEqual(formAnswersOf(details), [{ question: "Session store", answer: "Redis" }]);
	assert.equal(formAnswersOf({ results: [], selectedOptions: ["A"] }), null);
	assert.equal(formAnswersOf(null), null);
});

test("radio groups take wrapping, for= and value labels and only an explicit checked", () => {
	const html = `<form>
		${STORE_FORM}
		<input type="radio" id="a" name="mode" value="fast"><label for="a">Fast path</label>
		<input type="radio" name="mode" value="slow" disabled>
		<input type="radio" name="mode" value="safe" data-x="checked">
		<label><input type="checkbox" name="extras" value="logs" checked> Logs</label>
	</form>`;
	assert.deepEqual(formChoiceGroups(html), [
		{ labels: ["SQLite: one file, no new service", "Redis & friends"], checked: 1 },
		{ labels: ["Fast path", "safe"], checked: null },
	]);
});

test("single selects mark only an explicit selected option; multiple selects are skipped", () => {
	const html = `<select name="region"><option value="us">US East</option><option disabled>Retired</option><option value="eu" selected>EU West</option></select>
		<select name="tier"><option>Free</option><option>Pro</option></select>
		<select name="tags" multiple><option selected>a</option></select>`;
	assert.deepEqual(formChoiceGroups(html), [
		{ labels: ["US East", "EU West"], checked: 1 },
		{ labels: ["Free", "Pro"], checked: null },
	]);
});
