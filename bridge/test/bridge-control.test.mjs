import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { flush, image, session, setup } from "./fixtures/bridge-runtime.mjs";

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_LINE_CHARS = 16 * 1024 * 1024;
const params = (overrides = {}) => ({ agentId: "Child", text: "", images: [image()], ...overrides });
const fails = (response, code) => {
	assert.equal(response.ok, false);
	assert.equal(response.error?.code, code);
	assert.equal(typeof response.error?.message, "string");
};

test("subagent prompts require supported, canonical, bounded image content before revival", async t => {
	const h = await setup(t);
	for (const value of [
		params({ agentId: " " }), params({ text: undefined }), params({ text: 1 }),
		params({ images: undefined }), params({ images: [] }), params({ images: {} }),
		params({ images: [null] }), params({ images: [{ ...image(), type: "text" }] }),
		params({ images: [image("AA==", "image/svg+xml")] }),
		...(["", "A", "AA", "AA=", "A===", "====", "AA==\n", "_w==", "data:image/png;base64,AA==", "AB==", "AAF="].map(data => params({ images: [image(data)] }))),
		params({ images: [image(Buffer.alloc(MAX_IMAGE_BYTES + 1).toString("base64"))] }),
	]) {
		fails(await h.request(value), "invalid_params");
	}
	assert.equal(h.revivals, 0, "invalid content must not open a session");
	assert.equal(h.promptCalls, 0);
});

test("image-only, text plus images, every allowed MIME and more than a handful of images are admitted", async t => {
	const h = await setup(t);
	for (const mime of ["image/png", "image/jpeg", "image/gif", "image/webp"]) {
		const response = await h.request(params({ images: [image("AA==", mime)] }));
		assert.deepEqual(response.result, { agentId: "Child", admitted: true });
	}
	assert.equal((await h.request(params({ text: "  Look at these  ", images: Array.from({ length: 20 }, () => image()) }))).ok, true);
	assert.equal(h.promptCalls, 5);
});

test("an inclusive 5 MiB image survives fragmented NDJSON input larger than the old residual limit", async t => {
	const h = await setup(t);
	const line = JSON.stringify({ id: "max-image", method: "subagents.prompt", params: params({ images: [image(Buffer.alloc(MAX_IMAGE_BYTES).toString("base64"))] }) });
	for (let offset = 0; offset < line.length; offset += 256 * 1024) h.socket.receive(line.slice(offset, offset + 256 * 1024));
	assert.equal(h.socket.destroyed, false);
	assert.equal(h.response("max-image"), undefined, "unterminated request must not execute");
	h.socket.receive("\n");
	await flush();
	assert.deepEqual(h.response("max-image")?.result, { agentId: "Child", admitted: true });
});

test("missing, advisor, main, root-file aliases and foreign targets are refused before lifecycle revival", async t => {
	const h = await setup(t);
	fails(await h.request(params({ agentId: "Missing" })), "subagent_unavailable");
	fails(await h.request(params({ agentId: "main" })), "subagent_forbidden");
	const ref = h.refs.get("Child");
	for (const changes of [
		{ kind: "advisor" },
		{ sessionFile: null },
		{ sessionFile: h.rootFile },
		{ sessionFile: path.join(path.dirname(h.rootFile), "other", "Child.jsonl") },
	]) {
		h.refs.set("Child", { ...ref, ...changes });
		fails(await h.request(params()), "subagent_forbidden");
	}
	assert.equal(h.revivals, 0);
	assert.equal(h.promptCalls, 0);
});

test("a legitimate killed-agent generation can reopen on the same transcript", async t => {
	const h = await setup(t);
	const before = h.refs.get("Child");
	h.refs.set("Child", { ...before, status: "aborted", session: null });
	h.ensureLive = async () => {
		h.refs.set("Child", { ...before, status: "idle" });
		return h.child;
	};
	assert.equal((await h.request(params())).ok, true);
	assert.equal(h.promptCalls, 1);
});

test("main identity, session id and root file are rechecked after awaited revival", async t => {
	for (const change of ["identity", "sessionId", "rootFile", "context"]) {
		await t.test(change, async t => {
			const h = await setup(t);
			const revival = Promise.withResolvers();
			h.ensureLive = () => revival.promise;
			const id = h.begin();
			await flush();
			if (change === "identity") h.refs.set("main", { ...h.refs.get("main"), session: session(h.rootFile, "main-session") });
			if (change === "sessionId") h.main.sessionManager.getSessionId = () => "new-session";
			if (change === "rootFile") h.main.sessionManager.getSessionFile = () => `${h.rootFile}.changed`;
			if (change === "context") {
				const other = session(`${h.rootFile}.other`, "other-session");
				h.hooks.get("session_switch")({}, { ...h.ctx, sessionManager: other.sessionManager });
			}
			revival.resolve(h.child);
			await flush();
			fails(h.response(id), "session_unavailable");
			assert.equal(h.promptCalls, 0);
		});
	}
});

test("revival cannot cross roots, become an advisor, swap transcript or dispatch a stale session", async t => {
	for (const change of ["foreign", "advisor", "file", "returnedSession", "sessionFile", "removed", "ownership"]) {
		await t.test(change, async t => {
			const h = await setup(t);
			const revival = Promise.withResolvers();
			h.ensureLive = () => revival.promise;
			const id = h.begin();
			await flush();
			const ref = h.refs.get("Child");
			if (change === "foreign") ref.sessionFile = `${h.childFile}.foreign`;
			if (change === "advisor") ref.kind = "advisor";
			if (change === "file") {
				ref.sessionFile = `${h.childFile}.replacement`;
				h.ownership.get(h.rootFile).add(ref.sessionFile);
			}
			if (change === "returnedSession") ref.session = session(h.childFile);
			if (change === "sessionFile") h.child.sessionManager.getSessionFile = () => `${h.childFile}.other`;
			if (change === "removed") h.refs.delete("Child");
			if (change === "ownership") h.ownership.get(h.rootFile).delete(h.childFile);
			revival.resolve(h.child);
			await flush();
			fails(h.response(id), ["foreign", "advisor", "ownership"].includes(change) ? "subagent_forbidden" : "subagent_unavailable");
			assert.equal(h.promptCalls, 0);
		});
	}
});

test("failed revival and a missing current root are structured errors", async t => {
	const h = await setup(t);
	h.ensureLive = async () => { throw new Error("transcript cannot be reopened"); };
	fails(await h.request(params()), "subagent_unavailable");
	h.main.sessionManager.getSessionFile = () => undefined;
	fails(await h.request(params()), "session_unavailable");
	assert.equal(h.revivals, 1);
	assert.equal(h.promptCalls, 0);
});

test("success waits for actual admission, not five seconds or model completion; late failure names the agent", async t => {
	const h = await setup(t);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const run = Promise.withResolvers();
	let admit;
	h.child.prompt = (_text, options) => { admit = options.onPromptAdmitted; return run.promise; };
	const id = h.begin();
	await flush();
	t.mock.timers.tick(5_001);
	await flush();
	assert.equal(h.response(id), undefined, "elapsed admission window is not acceptance");
	admit();
	await flush();
	assert.deepEqual(h.response(id)?.result, { agentId: "Child", admitted: true });
	run.reject(new Error("model failed after admission"));
	await flush();
	assert.ok(h.socket.messages.some(message => message.type === "event" && message.name === "prompt_error" && message.agentId === "Child" && message.message === "model failed after admission"));
});

test("pre-admission rejection and successful settlement without admission all fail", async t => {
	const h = await setup(t);
	for (const prompt of [
		() => Promise.reject(new Error("not admitted")),
		() => Promise.resolve(false),
		() => Promise.resolve(true),
	]) {
		h.child.prompt = prompt;
		fails(await h.request(params()), "prompt_failed");
	}
	assert.equal(h.socket.messages.filter(message => message.name === "prompt_error").length, 0);
});

test("failure immediately after admission is still a tagged event, never a pre-admission rejection", async t => {
	const h = await setup(t);
	h.child.prompt = (_text, options) => { options.onPromptAdmitted(); return Promise.reject(new Error("immediate late failure")); };
	assert.deepEqual((await h.request(params())).result, { agentId: "Child", admitted: true });
	assert.ok(h.socket.messages.some(message => message.name === "prompt_error" && message.agentId === "Child" && message.message === "immediate late failure"));
});

test("inbound line cap is inclusive and counts whitespace before trimming", async t => {
	const h = await setup(t);
	const request = JSON.stringify({ id: "exact-limit", method: "state.get" });
	h.socket.receive(`${request}${" ".repeat(MAX_LINE_CHARS - request.length)}\n`);
	await flush();
	assert.equal(h.socket.destroyed, false);
	assert.equal(h.response("exact-limit")?.ok, true);
});

test("a complete oversized line cannot bypass the input cap or execute the following request", async t => {
	const h = await setup(t);
	const request = JSON.stringify({ id: "oversized", method: "state.get" });
	h.socket.receive(`${request}${" ".repeat(MAX_LINE_CHARS + 1 - request.length)}\n${JSON.stringify({ id: "after", method: "state.get" })}\n`);
	await flush();
	assert.equal(h.socket.destroyed, true);
	assert.equal(h.response("oversized"), undefined);
	assert.equal(h.response("after"), undefined);
});

test("unterminated residual is bounded across chunks, including a line completed by its last chunk", async t => {
	for (const ending of ["", "\n"]) {
		await t.test(ending ? "terminated" : "unterminated", async t => {
			const h = await setup(t);
			const block = " ".repeat(1024 * 1024);
			for (let count = 0; count < 16; count++) h.socket.receive(block);
			assert.equal(h.socket.destroyed, false);
			h.socket.receive(` ${ending}`);
			assert.equal(h.socket.destroyed, true);
		});
	}
});

test("multiple individually valid lines are not rejected by their combined chunk size", async t => {
	const h = await setup(t);
	const request = JSON.stringify({ id: "batch", method: "state.get" });
	const line = `${request}${" ".repeat(MAX_LINE_CHARS / 2 - request.length)}\n`;
	h.socket.receive(line.repeat(3));
	await flush();
	assert.equal(h.socket.destroyed, false);
	assert.equal(h.socket.messages.filter(message => message.type === "response" && message.id === "batch").length, 3);
});

test("fragmented lines, batched complete lines and an unfinished residual retain independent boundaries", async t => {
	const h = await setup(t);
	const first = JSON.stringify({ id: "first", method: "state.get" });
	const second = JSON.stringify({ id: "second", method: "state.get" });
	const third = JSON.stringify({ id: "third", method: "state.get" });
	const fourth = JSON.stringify({ id: "fourth", method: "state.get" });
	h.socket.receive(first.slice(0, 7));
	h.socket.receive(`${first.slice(7)}\n${second}\n${third.slice(0, 11)}`);
	await flush();
	assert.equal(h.response("first")?.ok, true);
	assert.equal(h.response("second")?.ok, true);
	assert.equal(h.response("third"), undefined);
	h.socket.receive(`${third.slice(11)}\n${fourth}`);
	await flush();
	assert.equal(h.response("third")?.ok, true);
	assert.equal(h.response("fourth"), undefined);
	h.socket.receive("");
	h.socket.receive("\n");
	await flush();
	assert.equal(h.response("fourth")?.ok, true);
	assert.equal(h.socket.destroyed, false);
	assert.equal(h.socket.messages.filter(message => message.type === "response").length, 4);
});

test("fragmented exact-limit lines reset the residual count before the next request", async t => {
	const h = await setup(t);
	const first = JSON.stringify({ id: "fragment-limit", method: "state.get" });
	const block = " ".repeat(256 * 1024);
	h.socket.receive(first);
	let remaining = MAX_LINE_CHARS - first.length;
	while (remaining >= block.length) {
		h.socket.receive(block);
		remaining -= block.length;
	}
	h.socket.receive(" ".repeat(remaining));
	assert.equal(h.response("fragment-limit"), undefined);
	h.socket.receive(`\n${JSON.stringify({ id: "after-limit", method: "state.get" })}\n`);
	await flush();
	assert.equal(h.socket.destroyed, false);
	assert.equal(h.response("fragment-limit")?.ok, true);
	assert.equal(h.response("after-limit")?.ok, true);
});

test("an oversized fragmented residual after valid batched lines closes without dispatching it", async t => {
	for (const ending of ["", "\n"]) {
		await t.test(ending ? "complete" : "residual", async t => {
			const h = await setup(t);
			const first = JSON.stringify({ id: "before-large", method: "state.get" });
			const large = JSON.stringify({ id: "large-residual", method: "state.get" });
			h.socket.receive(`${first}\n${large}`);
			const block = " ".repeat(512 * 1024);
			let remaining = MAX_LINE_CHARS - large.length;
			while (remaining >= block.length) {
				h.socket.receive(block);
				remaining -= block.length;
			}
			h.socket.receive(" ".repeat(remaining));
			await flush();
			assert.equal(h.response("before-large")?.ok, true);
			assert.equal(h.socket.destroyed, false);
			h.socket.receive(` ${ending}${ending ? `${JSON.stringify({ id: "after-large", method: "state.get" })}\n` : ""}`);
			await flush();
			assert.equal(h.socket.destroyed, true);
			assert.equal(h.response("large-residual"), undefined);
			assert.equal(h.response("after-large"), undefined);
		});
	}
});

test("command-like and template text produces image-bearing user rows instead of local command admission", async t => {
	const h = await setup(t);
	let localCommands = 0;
	h.child.commands.set("consume", () => { localCommands++; });
	h.child.promptTemplates.set("template", "expanded template instruction");
	const attachment = image();
	// Establish the session model's dangerous default: a local command acknowledges but consumes no images.
	assert.equal(await h.child.prompt("/consume", { images: [attachment] }), false);
	assert.equal(localCommands, 1);
	assert.equal(h.child.transcript.length, 0);
	await h.child.prompt("/template", { images: [attachment] });
	assert.equal(h.child.transcript[0].content[0].text, "expanded template instruction");
	h.child.transcript.length = 0;
	for (const text of ["/consume", "/template"]) {
		assert.deepEqual((await h.request(params({ text, images: [attachment] }))).result, { agentId: "Child", admitted: true });
	}
	assert.equal(localCommands, 1, "bridge image chat must not execute the local command");
	assert.deepEqual(h.child.transcript, ["/consume", "/template"].map(text => ({
		role: "user", content: [{ type: "text", text }, attachment],
	})), "both requests must remain user messages with their images attached");
});

test("main prompt delivers images as a user prompt, allows image-only text and refuses bad input before dispatch", async t => {
	const h = await setup(t);
	const calls = [];
	const nativePrompt = h.main.prompt.bind(h.main);
	h.main.prompt = (text, options) => { calls.push([text, options]); return nativePrompt(text, options); };
	h.main.commands.set("consume", () => assert.fail("an image prompt must not run a local command"));
	const attachment = image();
	for (const text of ["/consume", ""]) {
		assert.equal((await h.request({ text, images: [attachment] }, "prompt")).result?.admitted, true);
	}
	for (const value of [{ text: "hi", images: {} }, { text: "hi", images: [image("AB==")] }, { text: " " }, { text: " ", images: [] }]) {
		fails(await h.request(value, "prompt"), "invalid_params");
	}
	assert.deepEqual(calls.map(([text, { images, runCommands, expandPromptTemplates }]) => [text, images, runCommands, expandPromptTemplates]), [
		["/consume", [attachment], false, false],
		["", [attachment], false, false],
	]);
	assert.deepEqual(h.main.transcript.map(row => row.content), [[{ type: "text", text: "/consume" }, attachment], [{ type: "text", text: "" }, attachment]]);
});

test("reconnect discards partial frames and authenticates a freshly fragmented challenge", async t => {
	const h = await setup(t);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const oldSocket = h.socket;
	oldSocket.receive('{"id":"stale","method":"subagents.prompt","params":');
	oldSocket.destroy();
	t.mock.timers.tick(5_000);
	assert.notEqual(h.socket, oldSocket);
	h.socket.emit("connect");
	h.socket.nonce = Buffer.alloc(32, 1).toString("base64url");
	const challenge = JSON.stringify({ type: "challenge", v: 1, nonce: h.socket.nonce });
	h.socket.receive(challenge.slice(0, 17));
	// A stale socket callback must not contribute bytes to the new authenticated connection.
	oldSocket.emit("data", '"text":"must not dispatch"}}\n');
	h.socket.receive(`${challenge.slice(17)}\n`);
	await flush();
	assert.ok(h.socket.messages.some(message => message.type === "state"), "fresh connection must finish authentication");
	assert.equal((await h.request(params())).ok, true);
	assert.equal(h.promptCalls, 1);
	assert.equal(h.response("stale"), undefined);
	assert.equal(h.socket.destroyed, false);
});

test("reply formatting guidance is appended to the main system prompt only while settings.json enables it", async t => {
	const h = await setup(t);
	const settingsFile = path.join(path.dirname(h.rootFile), "settings.json");
	const hook = h.hooks.get("before_agent_start");
	const prompt = () => hook({ systemPrompt: ["base prompt"] }, h.ctx);
	assert.equal(prompt(), undefined, "no settings.json: off");
	for (const value of [false, "true", 1, null]) {
		writeFileSync(settingsFile, JSON.stringify({ v: 1, replyFormatting: value }));
		assert.equal(prompt(), undefined, `replyFormatting ${JSON.stringify(value)}: off`);
	}
	writeFileSync(settingsFile, "{not json");
	assert.equal(prompt(), undefined, "malformed settings.json: off");
	writeFileSync(settingsFile, JSON.stringify({ v: 1, replyFormatting: true }));
	const result = prompt();
	assert.equal(result.systemPrompt.length, 2);
	assert.equal(result.systemPrompt[0], "base prompt", "existing blocks are kept in order");
	assert.match(result.systemPrompt[1], /\*\*Cause:\*\*/);
	assert.match(result.systemPrompt[1], /table/);
	assert.ok(result.systemPrompt[1].split(/\s+/).length < 150, "guidance stays short");
	const subagent = { ...h.ctx, agent: { id: "Child", kind: "sub" } };
	assert.equal(hook({ systemPrompt: ["base prompt"] }, subagent), undefined, "subagents get no guidance");
	writeFileSync(settingsFile, JSON.stringify({ v: 1 }));
	assert.equal(prompt(), undefined, "turning it off applies to the next prompt");
});

test("auth.providers lists OAuth providers with credential status and auth.login runs interactive OAuth + cancel", async t => {
	const h = await setup(t);
	let refreshedProvider = null;
	let lastPromptAnswer = null;
	globalThis.__desktopBridgeRuntime.pasteCodeProviders = new Set(["gitlab-duo"]);
	globalThis.__desktopBridgeRuntime.oauthProviders = [
		{ id: "github-copilot", name: "GitHub Copilot", available: true },
		{ id: "anthropic", name: "Anthropic (Claude Pro/Max)", available: true },
		{ id: "offline-provider", name: "Offline Provider", available: false },
	];
	h.main.refreshAfterLogin = async providerId => {
		refreshedProvider = providerId;
	};
	h.main.modelRegistry = {
		authStorage: {
			credentials: { has: id => id === "github-copilot" },
			keys: { source: id => (id === "github-copilot" ? { kind: "oauth" } : undefined) },
			oauth: {
				async login(providerId, ctrl) {
					ctrl.onAuth({
						url: "https://github.com/login/device",
						instructions: "Enter code: A1B2-C3D4",
					});
					ctrl.onProgress("Waiting for GitHub authorization…");
					lastPromptAnswer = await ctrl.onPrompt({
						message: "Enter workspace label:",
						placeholder: "work",
						secret: false,
					});
					return { type: "oauth", email: "user@example.com", orgName: "Acme" };
				},
			},
		},
	};

	const listRes = await h.request({}, "auth.providers");
	assert.equal(listRes.ok, true);
	assert.equal(listRes.result.providers.length, 3);
	assert.equal(listRes.result.providers[0].authenticated, true);
	assert.equal(listRes.result.providers[0].sourceLabel, "login");
	assert.equal(listRes.result.providers[1].authenticated, false);
	assert.equal(listRes.result.providers[2].available, false);

	const unavailableRes = await h.request({ providerId: "offline-provider" }, "auth.login.start");
	fails(unavailableRes, "provider_unavailable");

	const startRes = await h.request({ providerId: "github-copilot" }, "auth.login.start");
	assert.equal(startRes.ok, true);
	const { flowId } = startRes.result;
	assert.ok(typeof flowId === "string" && flowId.length > 0);

	await flush();
	const events = () => h.socket.messages.filter(m => m.type === "event" && m.name === "auth_login" && m.flowId === flowId);
	const authEv = events().find(e => e.kind === "auth");
	assert.equal(authEv?.url, "https://github.com/login/device");
	assert.equal(authEv?.deviceCode, "A1B2-C3D4");
	const promptEv = events().find(e => e.kind === "prompt");
	assert.ok(promptEv?.promptId);

	const respondRes = await h.request({ flowId, promptId: promptEv.promptId, value: "my-work" }, "auth.login.respond");
	assert.deepEqual(respondRes.result, { accepted: true });
	await flush();
	await flush();

	assert.equal(lastPromptAnswer, "my-work");
	assert.equal(refreshedProvider, "github-copilot");
	const completeEv = events().find(e => e.kind === "complete");
	assert.equal(completeEv?.providerId, "github-copilot");
	assert.equal(completeEv?.identity, "user@example.com (Acme)");

	// Verify cancel aborts an in-flight prompt cleanly.
	h.main.modelRegistry.authStorage.oauth.login = async (_providerId, ctrl) => {
		await ctrl.onPrompt({ message: "Paste API key:", secret: true });
		return { type: "api_key" };
	};
	const start2 = await h.request({ providerId: "anthropic" }, "auth.login.start");
	assert.equal(start2.ok, true);
	await flush();
	const cancelRes = await h.request({ flowId: start2.result.flowId }, "auth.login.cancel");
	assert.deepEqual(cancelRes.result, { cancelled: true });
	await flush();
	await flush();
	const errEv = h.socket.messages.find(
		m => m.type === "event" && m.name === "auth_login" && m.flowId === start2.result.flowId && m.kind === "error",
	);
	assert.equal(errEv?.cancelled, true);
});

test("auth.logout.list/remove and mcp.list/toggle/test/add/remove operate via bridge RPCs", async t => {
	const h = await setup(t);
	let signedOut = null;
	globalThis.__desktopBridgeRuntime.oauthProviders = [
		{ id: "github-copilot", name: "GitHub Copilot", available: true },
	];
	h.main.modelRegistry = {
		refreshProvider: async () => {},
		authStorage: {
			credentials: {
				reload: async () => {},
				list: id =>
					id === "github-copilot"
						? [{ id: 7, credential: { type: "oauth", email: "dev@example.com", orgName: "Acme" } }]
						: [],
				removeById: async () => true,
			},
			oauth: {
				identity: () => ({ email: "dev@example.com" }),
				signOut: async (provider, id) => {
					signedOut = { provider, id };
					return { removed: true };
				},
			},
			keys: { source: () => ({ kind: "oauth" }), describe: () => undefined },
		},
	};

	const logoutList = await h.request({}, "auth.logout.list");
	assert.equal(logoutList.ok, true);
	assert.equal(logoutList.result.providers.length, 1);
	assert.equal(logoutList.result.providers[0].accounts[0].credentialId, 7);
	assert.equal(logoutList.result.providers[0].accounts[0].active, true);

	const removeRes = await h.request({ providerId: "github-copilot", credentialId: 7 }, "auth.logout.remove");
	assert.deepEqual(removeRes.result, { removed: true, remainingSource: null, signOutError: null });
	assert.deepEqual(signedOut, { provider: "github-copilot", id: 7 });

	// MCP tests
	const stores = { project: { mcpServers: { docs: { type: "http", url: "https://docs.example/mcp" } } }, user: { mcpServers: {} } };
	const disabled = new Set();
	globalThis.__desktopBridgeRuntime.mcp = {
		read: async p => (p.startsWith("project:") ? stores.project : stores.user),
		isEnabled: name => !disabled.has(name),
		setEnabled: async ({ serverName, enabled }) => {
			if (enabled) disabled.delete(serverName);
			else disabled.add(serverName);
		},
		add: async (p, name, cfg) => {
			(p.startsWith("project:") ? stores.project : stores.user).mcpServers[name] = cfg;
		},
		remove: async (p, name) => {
			delete (p.startsWith("project:") ? stores.project : stores.user).mcpServers[name];
		},
		connect: async () => ({ tools: [{ name: "search_docs", description: "Search" }], resources: [] }),
	};

	const mcpList = await h.request({}, "mcp.list");
	assert.equal(mcpList.ok, true);
	assert.equal(mcpList.result.servers.length, 1);
	assert.equal(mcpList.result.servers[0].name, "docs");
	assert.equal(mcpList.result.servers[0].enabled, true);

	const mcpTest = await h.request({ name: "docs" }, "mcp.test");
	assert.equal(mcpTest.ok, true);
	assert.equal(mcpTest.result.tools[0].name, "search_docs");

	await h.request({ name: "docs", enabled: false }, "mcp.toggle");
	assert.equal((await h.request({}, "mcp.list")).result.servers[0].enabled, false);

	await h.request({ name: "local", scope: "user", transport: "stdio", command: "node", args: ["srv.js"] }, "mcp.add");
	assert.equal((await h.request({}, "mcp.list")).result.servers.length, 2);

	await h.request({ name: "local", scope: "user" }, "mcp.remove");
	assert.equal((await h.request({}, "mcp.list")).result.servers.length, 1);
	h.main.reloadMCPServers = async () => ({ connectedServers: ["docs"], errors: new Map() });
	const mcpRestart = await h.request({ name: "docs" }, "mcp.restart");
	assert.equal(mcpRestart.ok, true);
	assert.equal(mcpRestart.result.restarted, true);
	assert.deepEqual(mcpRestart.result.connectedServers, ["docs"]);
});

test("snippets.list ships built-in starter snippets out of the box", async t => {
	const h = await setup(t);
	const res = await h.request({}, "snippets.list");
	assert.equal(res.ok, true);
	const { snippets, dirs } = res.result;
	assert.equal(typeof dirs.builtin, "string");
	assert.ok(snippets.length >= 6, "expected bundled starter snippets");
	assert.ok(snippets.every(s => s.source === "builtin" && s.scope === "builtin"));
	assert.ok(snippets.some(s => s.name === "Plan First" && s.placement === "prepend"));
	assert.ok(snippets.some(s => s.name === "Verify Changes" && s.placement === "append"));
});

test("snippets.save and snippets.delete support create, edit, move, built-in override/reset, and reject unsafe targets", async t => {
	const h = await setup(t);
	const initial = await h.request({}, "snippets.list");
	const builtinPlan = initial.result.snippets.find(s => s.name === "Plan First");
	assert.ok(builtinPlan);

	// 1. Create a user snippet with YAML-special characters in name and description.
	const created = await h.request(
		{
			scope: "user",
			name: 'PR: Check #1 "strict"',
			description: "Colon: and #hash values round-trip cleanly",
			placement: "prepend",
			order: 5,
			body: "Always check error paths and report exact commands.",
		},
		"snippets.save",
	);
	assert.equal(created.ok, true);
	const saved = created.result.snippet;
	assert.equal(saved.source, "user");
	assert.equal(saved.scope, "user");
	assert.equal(saved.name, 'PR: Check #1 "strict"');
	assert.equal(saved.description, "Colon: and #hash values round-trip cleanly");
	assert.equal(saved.placement, "prepend");
	assert.equal(saved.order, 5);
	assert.equal(saved.body, "Always check error paths and report exact commands.");

	// 2. Duplicate name in the same scope is refused.
	fails(
		await h.request(
			{ scope: "user", name: 'PR: Check #1 "strict"', placement: "append", body: "Duplicate" },
			"snippets.save",
		),
		"snippet_exists",
	);

	// 3. Edit in place keeps the same file path and updates content.
	const edited = await h.request(
		{
			path: saved.path,
			scope: "user",
			name: "PR Check",
			description: "Updated",
			placement: "append",
			order: 15,
			body: "Updated body.",
		},
		"snippets.save",
	);
	assert.equal(edited.ok, true);
	assert.equal(edited.result.snippet.path, saved.path);
	assert.equal(edited.result.snippet.name, "PR Check");
	assert.equal(edited.result.snippet.placement, "append");

	// 4. Move from user to project scope moves the file and removes the old user file.
	const moved = await h.request(
		{
			path: saved.path,
			scope: "project",
			name: "PR Check",
			description: "Now project-scoped",
			placement: "append",
			order: 15,
			body: "Project body.",
		},
		"snippets.save",
	);
	assert.equal(moved.ok, true);
	assert.equal(moved.result.snippet.source, "project");
	assert.equal(moved.result.snippet.scope, "project");
	assert.notEqual(moved.result.snippet.path, saved.path);

	// 5. Override a built-in snippet in user scope, then delete the override to restore the built-in.
	const override = await h.request(
		{
			scope: "user",
			name: "Plan First",
			description: "My custom plan snippet",
			placement: "prepend",
			order: 1,
			body: "Custom plan instructions.",
		},
		"snippets.save",
	);
	assert.equal(override.ok, true);
	const activePlan = override.result.snippets.find(s => s.name === "Plan First");
	assert.equal(activePlan.source, "user");
	assert.equal(activePlan.body, "Custom plan instructions.");

	const reset = await h.request({ path: activePlan.path }, "snippets.delete");
	assert.equal(reset.ok, true);
	const restoredPlan = reset.result.snippets.find(s => s.name === "Plan First");
	assert.equal(restoredPlan.source, "builtin");
	assert.equal(restoredPlan.path, builtinPlan.path);

	// 6. Built-in and out-of-scope paths cannot be edited or deleted.
	fails(
		await h.request({ path: builtinPlan.path, scope: "user", name: "Plan First", placement: "prepend", body: "Nope" }, "snippets.save"),
		"snippet_forbidden",
	);
	fails(await h.request({ path: builtinPlan.path }, "snippets.delete"), "snippet_forbidden");
	fails(await h.request({ path: path.join(initial.result.dirs.user, "..", "escape.md") }, "snippets.delete"), "snippet_forbidden");
	fails(await h.request({ path: path.join(initial.result.dirs.user, "missing.md") }, "snippets.delete"), "not_found");

	// 7. Invalid params are rejected.
	for (const bad of [
		{ scope: "builtin", name: "X", placement: "prepend", body: "Y" },
		{ scope: "user", name: "   ", placement: "prepend", body: "Y" },
		{ scope: "user", name: "Line1\nLine2", placement: "prepend", body: "Y" },
		{ scope: "user", name: "X", placement: "middle", body: "Y" },
		{ scope: "user", name: "X", placement: "prepend", body: "   " },
	]) {
		fails(await h.request(bad, "snippets.save"), "invalid_params");
	}

	// 8. Delete the project snippet cleanly.
	const deletedProject = await h.request({ path: moved.result.snippet.path }, "snippets.delete");
	assert.equal(deletedProject.ok, true);
	assert.equal(deletedProject.result.snippets.some(s => s.name === "PR Check"), false);
});
