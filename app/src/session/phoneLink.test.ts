// Unit tests of the Collab link forms the phone dialog handles: `npm test` in app/ (node --test).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseCollabLink, phoneLink } from "@omp-desktop/collab-client";

const ROOM = "AbC-def_123XYZ";
const KEY = new Uint8Array(32).map((_, i) => i + 1);
const TOKEN = new Uint8Array(16).map((_, i) => 200 + i);
const VIEW = Buffer.from(KEY).toString("base64url");
const CONTROL = Buffer.from([...KEY, ...TOKEN]).toString("base64url");

describe("parseCollabLink", () => {
	test("parses omp's loopback-relay browser link", () => {
		const parsed = parseCollabLink(`http://127.0.0.1:47862/#ws://127.0.0.1:47862/r/${ROOM}.${CONTROL}`);
		assert.ok(!("error" in parsed));
		assert.equal(parsed.wsUrl, `ws://127.0.0.1:47862/r/${ROOM}`);
		assert.equal(parsed.roomId, ROOM);
		assert.deepEqual([...parsed.key], [...KEY]);
		assert.deepEqual([...(parsed.writeToken ?? [])], [...TOKEN]);
	});

	test("rejects the IPv6 loopback relay explicitly (the GUI CSP cannot allow IPv6 literals)", () => {
		for (const link of [
			`ws://[::1]:47862/r/${ROOM}.${VIEW}`,
			`http://[::1]:47862/#ws://[::1]:47862/r/${ROOM}.${VIEW}`,
		]) {
			const parsed = parseCollabLink(link);
			assert.ok("error" in parsed);
			assert.match(parsed.error, /IPv6 loopback/);
			assert.ok(!parsed.error.includes(ROOM) && !parsed.error.includes(VIEW));
		}
		// wss:// to any host stays allowed.
		assert.ok(!("error" in parseCollabLink(`wss://[::1]:47862/r/${ROOM}.${VIEW}`)));
	});

	test("still parses the default-relay browser link", () => {
		const parsed = parseCollabLink(`https://my.omp.sh/#${ROOM}.${VIEW}`);
		assert.ok(!("error" in parsed));
		assert.equal(parsed.wsUrl, `wss://my.omp.sh/r/${ROOM}`);
	});

	test("rejects plain ws to a non-loopback host", () => {
		assert.ok("error" in parseCollabLink(`http://example.com/#ws://example.com/r/${ROOM}.${VIEW}`));
	});
});

describe("phoneLink", () => {
	test("maps a loopback-relay link to the public viewer with the same room and secret", () => {
		assert.equal(
			phoneLink(`http://127.0.0.1:47862/#ws://127.0.0.1:47862/r/${ROOM}.${CONTROL}`),
			`https://my.omp.sh/#${ROOM}.${CONTROL}`,
		);
		assert.equal(phoneLink(`ws://localhost:9/r/${ROOM}.${VIEW}`), `https://my.omp.sh/#${ROOM}.${VIEW}`);
		assert.equal(phoneLink(`http://[::1]:5/#ws://[::1]:5/r/${ROOM}.${VIEW}`), null);
	});

	test("normalizes default-relay links to the browser form", () => {
		const expected = `https://my.omp.sh/#${ROOM}.${VIEW}`;
		assert.equal(phoneLink(expected), expected);
		assert.equal(phoneLink(`${ROOM}.${VIEW}`), expected);
		assert.equal(phoneLink(`wss://my.omp.sh/r/${ROOM}.${VIEW}`), expected);
		assert.equal(phoneLink(`https://my.omp.sh/#wss://my.omp.sh/r/${ROOM}#${VIEW}`), expected);
	});

	test("honors a custom upstream web origin", () => {
		assert.equal(
			phoneLink(`ws://127.0.0.1:1/r/${ROOM}.${VIEW}`, "https://relay.example/"),
			`https://relay.example/#${ROOM}.${VIEW}`,
		);
		assert.equal(phoneLink(`wss://relay.example/r/${ROOM}.${VIEW}`, "https://relay.example"), `https://relay.example/#${ROOM}.${VIEW}`);
	});

	test("returns null for other relays, bad links and bad origins", () => {
		assert.equal(phoneLink(`wss://other.example/r/${ROOM}.${VIEW}`), null);
		assert.equal(phoneLink(`wss://my.omp.sh:8443/r/${ROOM}.${VIEW}`), null);
		assert.equal(phoneLink("not a link"), null);
		assert.equal(phoneLink(`${ROOM}.short`), null);
		assert.equal(phoneLink(`ws://127.0.0.1:1/r/${ROOM}.${VIEW}`, "not a url"), null);
		assert.equal(phoneLink(`ws://127.0.0.1:1/r/${ROOM}.${VIEW}`, "http://my.omp.sh"), null);
	});
});
