// Unit tests of the Open on phone dialog's logic: `npm test` in app/ (node --test; phoneLinkView.ts is pure).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { LocalRelayStatus } from "../host/types.ts";
import type { SessionLink } from "../session/runtimeCore.ts";
import { type CollabIdentity, linkIsCurrent, phoneLinkView } from "./phoneLinkView.ts";

const ROOM = "AbC-def_123XYZ";
const VIEW = Buffer.alloc(32, 7).toString("base64url");
const CONTROL = Buffer.concat([Buffer.alloc(32, 7), Buffer.alloc(16, 9)]).toString("base64url");
const RELAY: LocalRelayStatus = {
	port: 47862,
	upstreamEnabled: true,
	upstreamOrigin: "wss://my.omp.sh",
	rooms: 1,
	upstreamConnected: 1,
};

const link = (url: string, access: SessionLink["access"] = "view", generation = 3): SessionLink => ({ url, access, generation });
const loopback = (port: number, secret = VIEW) => `http://127.0.0.1:${port}/#ws://127.0.0.1:${port}/r/${ROOM}.${secret}`;

describe("linkIsCurrent", () => {
	const identity: CollabIdentity = { instanceId: "i1", generation: 3, sessionId: "s1" };

	test("accepts an answer for the room the row still stands for", () => {
		assert.equal(linkIsCurrent(identity, { ...identity }, link(loopback(47862))), true);
		// A link newer than a lagging registry row is still this session's.
		assert.equal(linkIsCurrent(identity, { ...identity }, link(loopback(47862), "view", 4)), true);
	});

	test("rejects an answer that resolves after a rotation", () => {
		// The request went out for generation 3; the row moved to a new room (generation 4) before it resolved.
		assert.equal(linkIsCurrent(identity, { ...identity, generation: 4 }, link(loopback(47862), "view", 3)), false);
		// Same room generation, but the omp process now runs another session.
		assert.equal(linkIsCurrent(identity, { ...identity, sessionId: "s2" }, link(loopback(47862))), false);
		// Another instance, or the row is gone / no longer live.
		assert.equal(linkIsCurrent(identity, { ...identity, instanceId: "i2" }, link(loopback(47862))), false);
		assert.equal(linkIsCurrent(identity, null, link(loopback(47862))), false);
	});

	test("rejects a link older than the row's generation", () => {
		assert.equal(linkIsCurrent(identity, { ...identity }, link(loopback(47862), "view", 2)), false);
	});
});

describe("phoneLinkView", () => {
	test("bridges a session on the host's relay port", () => {
		assert.deepEqual(phoneLinkView(link(loopback(47862)), RELAY), {
			kind: "phone",
			phone: `https://my.omp.sh/#${ROOM}.${VIEW}`,
			local: true,
			copyable: true,
		});
	});

	test("does not bridge a loopback relay on another port", () => {
		assert.deepEqual(phoneLinkView(link(loopback(47863)), RELAY), { kind: "unbridged" });
		assert.deepEqual(phoneLinkView(link(`ws://localhost:47863/r/${ROOM}.${VIEW}`), RELAY), { kind: "unbridged" });
	});

	test("never bridges a TLS loopback relay, even on the host's relay port", () => {
		for (const host of ["localhost", "127.0.0.1"]) {
			for (const port of [47862, 47863]) {
				for (const url of [`wss://${host}:${port}/r/${ROOM}.${VIEW}`, `https://${host}:${port}/#wss://${host}:${port}/r/${ROOM}.${VIEW}`]) {
					for (const relay of [RELAY, null]) {
						assert.deepEqual(phoneLinkView(link(url), relay), { kind: "unbridged" }, `${url} relay=${relay !== null}`);
					}
				}
			}
		}
	});

	test("does not bridge any loopback relay while the host runs none", () => {
		assert.deepEqual(phoneLinkView(link(loopback(47862)), null), { kind: "unbridged" });
	});

	test("explains a disabled upstream for the host's relay only", () => {
		const off = { ...RELAY, upstreamEnabled: false };
		assert.deepEqual(phoneLinkView(link(loopback(47862)), off), { kind: "upstream-off" });
		assert.deepEqual(phoneLinkView(link(loopback(47863)), off), { kind: "unbridged" });
	});

	test("never makes a control link copyable", () => {
		const view = phoneLinkView(link(loopback(47862, CONTROL), "control"), RELAY);
		assert.equal(view.kind, "phone");
		assert.equal(view.kind === "phone" && view.copyable, false);
		const direct = phoneLinkView(link(`https://my.omp.sh/#${ROOM}.${CONTROL}`, "control"), null);
		assert.equal(direct.kind === "phone" && direct.copyable, false);
	});

	test("uses a my.omp.sh link as is, whatever the local relay's upstream", () => {
		const mockUpstream = { ...RELAY, upstreamOrigin: "ws://127.0.0.1:9" };
		for (const relay of [RELAY, mockUpstream, null]) {
			assert.deepEqual(phoneLinkView(link(`https://my.omp.sh/#${ROOM}.${VIEW}`), relay), {
				kind: "phone",
				phone: `https://my.omp.sh/#${ROOM}.${VIEW}`,
				local: false,
				copyable: true,
			});
		}
	});

	test("refuses other relays and unparseable links", () => {
		assert.deepEqual(phoneLinkView(link(`wss://relay.example/r/${ROOM}.${VIEW}`), RELAY), { kind: "other-relay" });
		assert.deepEqual(phoneLinkView(link("not a link"), RELAY), { kind: "other-relay" });
		// A local relay whose upstream is not a public wss relay gives no phone link.
		assert.deepEqual(phoneLinkView(link(loopback(47862)), { ...RELAY, upstreamOrigin: "ws://127.0.0.1:9" }), {
			kind: "other-relay",
		});
	});
});
