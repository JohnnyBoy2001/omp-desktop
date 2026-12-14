// Exercise the shipped extension through its public hooks and authenticated NDJSON, without starting omp or a host.
// CLI dependencies are stateful test doubles; installed-CLI compatibility and real transcript delivery need the live smoke.
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const appRequire = createRequire(new URL("../../../app/package.json", import.meta.url));
const { transformWithOxc } = await import(pathToFileURL(appRequire.resolve("vite")).href);
const bridgeUrl = new URL("../../omp-desktop-bridge.ts", import.meta.url);
const { code: bridgeSource } = await transformWithOxc(readFileSync(bridgeUrl, "utf8"), fileURLToPath(bridgeUrl), { lang: "ts" });

const runtime = {};
globalThis.__desktopBridgeRuntime = runtime;
const modules = {
	"node:net": "export const createConnection = () => globalThis.__desktopBridgeRuntime.connect();",
	"@oh-my-pi/pi-coding-agent/registry/agent-lifecycle": "export const AgentLifecycleManager = {global: () => globalThis.__desktopBridgeRuntime.lifecycle};",
	"@oh-my-pi/pi-coding-agent/registry/persisted-agents": "export const sessionFileBelongsToRoot = (file, root) => globalThis.__desktopBridgeRuntime.owns(file, root);",
	"@oh-my-pi/pi-coding-agent/config/registry": "export const lookup = () => undefined;",
	"@oh-my-pi/pi-coding-agent/config/model-roles": "export const MODEL_ROLE_IDS = []; export const getKnownRoleIds = () => []; export const getRoleInfo = () => []; export const roleCandidatePool = () => [];",
	"@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry": "export const BUILTIN_SLASH_COMMAND_DEFS = []; export const BUILTIN_SLASH_COMMAND_RESERVED_NAMES = new Set();",
	"@oh-my-pi/pi-ai/usage/google-antigravity": "export const getAntigravityCounterKeyForModel = () => undefined; export const scopeAntigravityLimitsForModel = value => value;",
	"@oh-my-pi/pi-catalog/model-thinking": "export const getSupportedEfforts = () => [];",
	"@oh-my-pi/pi-tui/overlays/model-selector": "export const formatModelSelectorValue = () => '';",
	"@oh-my-pi/pi-tui/thinking": "export const concreteThinkingLevel = () => 'off'; export const parseConfiguredThinkingLevel = value => value;",
	"@oh-my-pi/pi-coding-agent/config/model-presets": "export const acquireModelRoleMutation = async () => () => {};",
	"@oh-my-pi/pi-coding-agent/config/model-resolver": "export const resolveModelRoleValue = () => undefined;",
	"@oh-my-pi/pi-coding-agent/slash-commands/helpers/active-oauth-account": "export const limitMatchesActiveAccount = () => false;",
	"@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor": "export const dropHeadlessTabs = async () => {};",
	"@oh-my-pi/pi-utils": `
		import path from "node:path";
		export const logger = {debug() {}, warn() {}};
		export const getBaseConfigRoot = () => globalThis.__desktopBridgeRuntime.dir;
		export const getAgentDir = () => globalThis.__desktopBridgeRuntime.agentDir ?? path.join(globalThis.__desktopBridgeRuntime.dir, "agent");
		export const getProjectAgentDir = cwd => path.join(cwd, ".omp");
		export const getActiveProfile = () => null;
		export const isEnoent = err => Boolean(err && typeof err === "object" && err.code === "ENOENT");
		export const parseFrontmatter = raw => {
			const match = /^---\\r?\\n([\\s\\S]*?)\\r?\\n---(?:\\r?\\n|$)([\\s\\S]*)$/.exec(raw);
			if (!match) return { frontmatter: {}, body: raw };
			const frontmatter = {};
			for (const line of match[1].split(/\\r?\\n/)) {
				const idx = line.indexOf(":");
				if (idx === -1) continue;
				const key = line.slice(0, idx).trim();
				const rawVal = line.slice(idx + 1).trim();
				if (!key) continue;
				if (rawVal.startsWith('"') && rawVal.endsWith('"')) {
					try { frontmatter[key] = JSON.parse(rawVal); continue; } catch {}
				}
				if (/^[+-]?\\d+$/.test(rawVal)) frontmatter[key] = Number.parseInt(rawVal, 10);
				else frontmatter[key] = rawVal;
			}
			return { frontmatter, body: match[2] };
		};
		export const getMCPConfigPath = (scope, cwd) => \`\${scope}:\${cwd}\`;
	`,
	"@oh-my-pi/pi-ai": "export const PASTE_CODE_LOGIN_PROVIDERS = globalThis.__desktopBridgeRuntime.pasteCodeProviders ?? new Set();",
	"@oh-my-pi/pi-ai/oauth": "export const getOAuthProviders = () => globalThis.__desktopBridgeRuntime.oauthProviders ?? []; export const isLoginListed = (p, c) => (globalThis.__desktopBridgeRuntime.isLoginListed ? globalThis.__desktopBridgeRuntime.isLoginListed(p, c) : true);",
	"@oh-my-pi/pi-coding-agent/mcp/config": "export const isMcpServerEnabled = (name, cfg, ov) => globalThis.__desktopBridgeRuntime.mcp.isEnabled(name, cfg, ov); export const mcpServerOverrideLists = u => u;",
	"@oh-my-pi/pi-coding-agent/mcp/config-writer": "export const readMCPConfigFile = p => globalThis.__desktopBridgeRuntime.mcp.read(p); export const addMCPServer = (p, n, c) => globalThis.__desktopBridgeRuntime.mcp.add(p, n, c); export const removeMCPServer = (p, n) => globalThis.__desktopBridgeRuntime.mcp.remove(p, n); export const setMcpServerEnabled = o => globalThis.__desktopBridgeRuntime.mcp.setEnabled(o);",
	"@oh-my-pi/pi-coding-agent/mcp/settings": "export const cfgMcpEnableProjectConfig = { get: () => true };",
	"@oh-my-pi/pi-coding-agent/mcp/client": "export const connectToServer = (n, c) => globalThis.__desktopBridgeRuntime.mcp.connect(n, c); export const disconnectServer = () => Promise.resolve(); export const listTools = conn => Promise.resolve(conn.tools); export const listResources = conn => Promise.resolve(conn.resources ?? []);",
	"@oh-my-pi/pi-coding-agent/mcp/manager": "export class MCPManager { setAuthStorage() {} async prepareConfig(c) { return c; } }",
};
registerHooks({
	resolve(specifier, context, nextResolve) {
		if (Object.hasOwn(modules, specifier)) return { url: `desktop-bridge-test:${specifier}`, shortCircuit: true };
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (url.startsWith("desktop-bridge-test:")) return { format: "module", source: modules[url.slice("desktop-bridge-test:".length)], shortCircuit: true };
		if (url.endsWith("/omp-desktop-bridge.ts")) {
			return { format: "module", source: bridgeSource, shortCircuit: true };
		}
		return nextLoad(url, context);
	},
});
const { default: extension } = await import("../../omp-desktop-bridge.ts");

export const flush = nextTurn;
export const image = (data = "AA==", mimeType = "image/png") => ({ type: "image", data, mimeType });

export function session(file, id = file) {
	const manager = {
		getSessionId: () => id,
		getSessionFile: () => file,
		getCwd: () => runtime.dir,
		getSessionName: () => null,
		getLastModelChangeRole: () => null,
		getLeafId: () => null,
		getBranch: () => [],
		getUsageStatistics: () => ({ cost: 0, premiumRequests: 0 }),
		onSessionNameChanged: () => () => {},
	};
	return {
		// Stateful command/template model: locally consumed commands admit but deliberately create no user image row.
		commands: new Map(),
		promptTemplates: new Map(),
		transcript: [],
		sessionManager: manager,
		subscribe: () => () => {},
		getQueuedMessages: () => ({ steering: [], followUp: [] }),
		configuredThinkingLevel: () => "off",
		autoResolvedThinkingLevel: () => null,
		getAvailableEffortSelectors: () => ["off"],
		fetchUsageReports: async () => [],
		async prompt(text, options = {}) {
			if (options.expandPromptTemplates !== false) {
				const command = text.startsWith("/") ? text.slice(1).split(/\s/, 1)[0] : undefined;
				if (options.runCommands !== false && this.commands.has(command)) {
					options.onPromptAdmitted?.();
					await this.commands.get(command)();
					return false;
				}
				text = this.promptTemplates.get(command) ?? text;
			}
			this.transcript.push({ role: "user", content: [{ type: "text", text }, ...(options.images ?? [])] });
			options.onPromptAdmitted?.();
			return true;
		},
	};
}

class HostSocket extends EventEmitter {
	destroyed = false;
	messages = [];
	constructor(key) {
		super();
		this.key = key;
	}
	setEncoding() {}
	unref() {}
	write(line, flushed) {
		const message = JSON.parse(line);
		this.messages.push(message);
		if (message.type === "hello") {
			const expected = createHmac("sha256", this.key).update(`bridge|${this.nonce}`).digest("hex");
			assert.equal(message.auth.mac, expected, "bridge must authenticate before requests are tested");
			const mac = createHmac("sha256", this.key).update(`host|${message.auth.nonce}`).digest("hex");
			this.receive(`${JSON.stringify({ type: "welcome", mac })}\n`);
		}
		flushed?.();
		return true;
	}
	receive(chunk) {
		if (!this.destroyed) this.emit("data", chunk);
	}
	destroy() {
		if (this.destroyed) return;
		this.destroyed = true;
		this.emit("close");
	}
}

export async function setup(t, { authenticate = true } = {}) {
	const dir = mkdtempSync(path.join(tmpdir(), "desktop-bridge-unit-"));
	const oldHostFile = process.env.OMP_DESKTOP_HOST_FILE;
	process.env.OMP_DESKTOP_HOST_FILE = path.join(dir, "host.json");
	const key = randomBytes(32);
	writeFileSync(process.env.OMP_DESKTOP_HOST_FILE, JSON.stringify({ v: 1, bridgePipe: "desktop-bridge-unit", bridgeSecret: key.toString("base64url") }));
	const refs = new Map();
	const rootFile = path.join(dir, "root.jsonl");
	const childFile = path.join(dir, "root", "Child.jsonl");
	const main = session(rootFile, "main-session");
	const child = session(childFile);
	const hooks = new Map();
	const roster = { get: id => refs.get(id), list: () => [...refs.values()] };
	refs.set("main", { id: "main", kind: "main", sessionFile: rootFile, session: main });
	refs.set("Child", { id: "Child", kind: "sub", sessionFile: childFile, session: child });
	let promptCalls = 0;
	const nativePrompt = child.prompt.bind(child);
	child.prompt = (text, options) => {
		promptCalls++;
		return nativePrompt(text, options);
	};
	let revivals = 0;
	runtime.dir = dir;
	runtime.agentDir = path.join(dir, "agent");
	// Model the CLI ownership predicate independently: the fixture explicitly grants files to each root.
	const ownership = new Map([[rootFile, new Set([rootFile, childFile])]]);
	runtime.owns = (file, root) => ownership.get(root)?.has(file) === true;
	runtime.lifecycle = { ensureLive: async id => { revivals++; return refs.get(id).session; } };
	let socket;
	runtime.connect = () => (socket = new HostSocket(key));
	const schema = new Proxy(() => {}, { get: () => schema, apply: () => schema });
	const pi = {
		on: (name, handler) => hooks.set(name, handler),
		events: { on() {} },
		registerCommand() {},
		registerTool() {},
		zod: schema,
		pi: { AgentRegistry: { global: () => roster } },
	};
	const ctx = { agent: { id: "main", kind: "main" }, mode: "tui", hasUI: true, sessionManager: main.sessionManager, ui: { setEditorComponent() {} } };
	extension(pi);
	t.after(async () => {
		hooks.get("session_shutdown")({}, ctx);
		await flush();
		if (oldHostFile === undefined) delete process.env.OMP_DESKTOP_HOST_FILE;
		else process.env.OMP_DESKTOP_HOST_FILE = oldHostFile;
		rmSync(dir, { recursive: true, force: true });
	});
	hooks.get("session_start")({}, ctx);
	socket.emit("connect");
	if (authenticate) {
		socket.nonce = randomBytes(32).toString("base64url");
		socket.receive(`${JSON.stringify({ type: "challenge", v: 1, nonce: socket.nonce })}\n`);
		assert.ok(socket.messages.some(message => message.type === "state"), "fixture must reach authenticated state");
	}
	await flush();
	let nextId = 0;
	return {
		refs, ownership, main, child, rootFile, childFile, hooks, ctx,
		get socket() { return socket; },
		get revivals() { return revivals; },
		get promptCalls() { return promptCalls; },
		set ensureLive(fn) { runtime.lifecycle.ensureLive = async id => { revivals++; return fn(id); }; },
		begin(params = { agentId: "Child", text: "", images: [image()] }, method = "subagents.prompt") {
			const id = ++nextId;
			socket.receive(`${JSON.stringify({ id, method, params })}\n`);
			return id;
		},
		response(id) { return socket.messages.find(message => message.type === "response" && message.id === id); },
		async request(params, method) {
			const id = this.begin(params, method);
			const deadline = Date.now() + 2_000;
			while (Date.now() < deadline) {
				await flush();
				const response = this.response(id);
				if (response) return response;
			}
			assert.fail("bridge must answer request");
		},
	};
}
