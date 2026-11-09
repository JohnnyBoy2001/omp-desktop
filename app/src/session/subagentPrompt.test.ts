import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isSubagentDeliveryUnknown, MAX_SUBAGENT_PROMPT_PARAMS_BYTES, prepareSubagentPrompt, requireSubagentAdmission } from "./subagentPrompt.ts";

const image = { type: "image" as const, mimeType: "image/png", data: "AQ==" };

describe("subagent image bridge admission", () => {
	test("only actual admission for the requested agent permits the draft to clear", () => {
		assert.doesNotThrow(() => requireSubagentAdmission({ agentId: "Painter", admitted: true }, "Painter"));
		for (const result of [null, {}, { agentId: "Painter", admitted: false, settled: false },
			{ agentId: "Painter", settled: true }, { agentId: "Other", admitted: true },
			{ agentId: "Painter", admitted: "true" }]) {
			assert.throws(() => requireSubagentAdmission(result, "Painter"), Error);
		}
	});

	test("lost transport acknowledgements are delivery-unknown for Error rejections carrying the host code", () => {
		for (const code of ["timeout", "bridge_closed", "disconnected"]) {
			const rejection = Object.assign(new Error("The bridge acknowledgement was lost"), { name: "HostError", code });
			assert.equal(isSubagentDeliveryUnknown(rejection), true);
		}
	});

	test("pre-admission rejection codes are not confused with unknown delivery", () => {
		for (const code of ["invalid_params", "prompt_failed", "forbidden", "unknown_method"]) {
			const rejection = Object.assign(new Error("Image prompt rejected"), { name: "HostError", code });
			assert.equal(isSubagentDeliveryUnknown(rejection), false);
		}
	});

	test("uncertainty comes from the rejection code, never text or an admission result field", () => {
		for (const rejection of [null, undefined, "timeout", new Error("disconnected after timeout"),
			{ agentId: "Painter", admitted: false }, { code: "prompt_failed", message: "bridge_closed" }]) {
			assert.equal(isSubagentDeliveryUnknown(rejection), false);
		}
	});

	test("the serialized UTF-8 byte limit is inclusive and reserves the envelope before transport", () => {
		const encoder = new TextEncoder();
		const base = encoder.encode(JSON.stringify(prepareSubagentPrompt("Painter", "", [image]))).byteLength;
		const text = "x".repeat(MAX_SUBAGENT_PROMPT_PARAMS_BYTES - base);
		assert.equal(encoder.encode(JSON.stringify(prepareSubagentPrompt("Painter", text, [image]))).byteLength, MAX_SUBAGENT_PROMPT_PARAMS_BYTES);
		assert.throws(() => prepareSubagentPrompt("Painter", `${text}x`, [image]), Error);
	});

	test("JSON escaping counts toward the request budget, not only raw text and base64 lengths", () => {
		const text = "\n".repeat(Math.floor(MAX_SUBAGENT_PROMPT_PARAMS_BYTES / 2));
		assert.ok(text.length < MAX_SUBAGENT_PROMPT_PARAMS_BYTES);
		assert.throws(() => prepareSubagentPrompt("Painter", text, [image]), Error);
	});

	test("multibyte text cannot fit the character budget while overflowing a host WebSocket frame", () => {
		const encoder = new TextEncoder();
		const overhead = encoder.encode(JSON.stringify(prepareSubagentPrompt("Painter", "", [image]))).byteLength;
		const count = Math.floor((MAX_SUBAGENT_PROMPT_PARAMS_BYTES - overhead) / 3);
		const text = "€".repeat(count);
		const admitted = prepareSubagentPrompt("Painter", text, [image]);
		assert.equal(encoder.encode(JSON.stringify(admitted)).byteLength, overhead + count * 3);
		assert.ok(text.length < MAX_SUBAGENT_PROMPT_PARAMS_BYTES);
		assert.throws(() => prepareSubagentPrompt("Painter", `${text}€`, [image]), Error);
	});
});
