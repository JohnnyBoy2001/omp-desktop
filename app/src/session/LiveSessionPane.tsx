/**
 * One live session: header, transcript (collab replica), todo strip, queue chips, ask panel or
 * composer, notices, and the session overlays (agents, snippets, model hub, model switcher, image viewer).
 * Rendered inside React <Activity>: while hidden its effects (subscriptions, key actions) are
 * torn down and its DOM is kept for instant switching.
 */
import type { CollabUiResponseValue } from "@omp-desktop/collab-client";
import { CornerDownRight, ListEnd, X } from "lucide-react";
import type { ReactNode } from "react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AgentDrawer } from "../collab-ui/agents/AgentDrawer";
import { AgentsPanel } from "../collab-ui/agents/AgentsPanel";
import { AskPanel } from "../collab-ui/shell/AskPanel";
import { Toasts } from "../collab-ui/shell/Toasts";
import type { ToolRenderHost } from "../collab-ui/tool-render";
import { Transcript } from "../collab-ui/transcript/Transcript";
import { bridgeCall, HostError } from "../host";
import { registerAction, useLiveSession } from "../state";
import {
	type AbortResult,
	applyPromptSnippets,
	type PromptResult,
	type StateResult,
	useBridgeCost,
	useBridgeUsage,
} from "./bridge";
import { Composer, type ComposerHandle, type SendMode } from "./Composer";
import { type ComposerDraft, EMPTY_DRAFT, loadDraft, saveDraft } from "./drafts";
import { ImageOverlay } from "./ImageOverlay";
import { describeError } from "./format";
import { interceptLinkClick } from "./links";
import { useModal } from "./modal";
import { ModelHub } from "./ModelHub";
import { ModelSwitcher } from "./ModelSwitcher";
import { sessionRuntimes } from "./runtime";
import { SessionHeader } from "./SessionHeader";
import { SnippetsPicker } from "./SnippetsPicker";
import { TodoPanel } from "./TodoPanel";

type Overlay = "agents" | "snippets" | "models" | "switch" | null;

function AgentsSheet(props: {
	children: ReactNode;
	onClose(): void;
}): ReactNode {
	useModal(true, props.onClose);
	return (
		<aside className="sv-agents" aria-label="Agents">
			<div className="sv-agents-head">
				<span>Agents</span>
				<button type="button" className="sv-iconbtn" aria-label="Close agents" onClick={props.onClose}>
					<X size={14} aria-hidden />
				</button>
			</div>
			{props.children}
		</aside>
	);
}

/** Esc closes the open subagent drawer (top of the Esc stack while open). */
function DrawerEsc({ onClose }: { onClose(): void }): null {
	useModal(true, onClose);
	return null;
}

export function LiveSessionPane({ instanceId }: { instanceId: string }): ReactNode {
	const runtime = sessionRuntimes.runtimeFor(instanceId);
	const view = useSyncExternalStore(runtime.subscribe, runtime.getView);
	const row = useLiveSession(instanceId);
	const bridge = row?.bridge ?? null;
	const snap = view.snapshot;
	const client = view.client;
	const cost = useBridgeCost(instanceId, bridge !== null);
	const usage = useBridgeUsage(instanceId, bridge !== null);

	const [overlay, setOverlay] = useState<Overlay>(null);
	const [agentId, setAgentId] = useState<string | null>(null);
	const [draft, setDraftState] = useState<ComposerDraft>(() => loadDraft(instanceId));
	const composerRef = useRef<ComposerHandle | null>(null);
	const draftRef = useRef(draft);
	draftRef.current = draft;

	useEffect(() => sessionRuntimes.acquire(instanceId), [instanceId]);

	const setDraft = useCallback(
		(next: ComposerDraft) => {
			draftRef.current = next;
			setDraftState(next);
			saveDraft(instanceId, next);
		},
		[instanceId],
	);

	const busy = (snap?.working ?? false) || (bridge?.busy ?? false);
	const writable = view.status === "live" && (bridge !== null || view.canMutate);
	const agents = snap?.agents ?? [];
	const subagents = agents.filter(a => a.kind === "sub");
	const request = view.canMutate ? (snap?.uiRequests[0] ?? null) : null;

	// Latest values for stable action handlers (registered once per visible period).
	const latest = useRef({ busy, bridge, client, canMutate: view.canMutate, overlay });
	latest.current = { busy, bridge, client, canMutate: view.canMutate, overlay };

	const abort = useCallback(() => {
		const { bridge: b, client: c, canMutate } = latest.current;
		const viaCollab = (): void => {
			if (c !== null && canMutate) c.abort();
			else runtime.notify("error", "Can't interrupt: no bridge and the collab connection isn't live");
		};
		if (b === null) {
			viaCollab();
			return;
		}
		bridgeCall<AbortResult>(instanceId, "abort").then(
			result => {
				// Like the TUI's Esc: messages still queued are withdrawn by the interrupt and come back
				// into the composer (ahead of anything already typed) instead of starting a new turn.
				const queued = [...(result.restored?.steering ?? []), ...(result.restored?.followUp ?? [])];
				if (queued.length === 0) return;
				const current = draftRef.current;
				const text = [...queued.map(message => message.text), current.text].filter(part => part.trim()).join("\n\n");
				const images = [...current.images, ...queued.flatMap(message => message.images ?? [])];
				setDraft({ ...current, text, images });
				runtime.notify("info", `Interrupted — ${queued.length} queued message(s) moved back to the composer`);
			},
			(err: unknown) => {
				runtime.notify("warning", `Bridge abort failed (${describeError(err)}); interrupting over collab`);
				viaCollab();
			},
		);
	}, [instanceId, runtime, setDraft]);

	const openSnippets = useCallback(() => {
		if (latest.current.bridge === null) runtime.notify("warning", "Snippets need the OMP Desktop bridge in this session");
		else setOverlay("snippets");
	}, [runtime]);
	const openModels = useCallback(() => {
		if (latest.current.bridge === null) runtime.notify("warning", "Model switching needs the OMP Desktop bridge in this session");
		else setOverlay("models");
	}, [runtime]);
	const openSwitcher = useCallback(() => {
		if (latest.current.bridge === null) runtime.notify("warning", "Model switching needs the OMP Desktop bridge in this session");
		else setOverlay("switch");
	}, [runtime]);
	const cycleThinking = useCallback(() => {
		bridgeCall<StateResult>(instanceId, "thinking.cycle").catch((err: unknown) =>
			runtime.notify("error", `Effort cycle failed: ${describeError(err)}`),
		);
	}, [instanceId, runtime]);
	const closeOverlay = useCallback(() => setOverlay(null), []);
	const closeAgent = useCallback(() => setAgentId(null), []);

	useEffect(() => {
		const offs = [
			registerAction("session.interrupt", () => {
				if (!latest.current.busy) return false;
				abort();
				return true;
			}),
			registerAction("snippets.open", () => {
				if (latest.current.overlay === "snippets") setOverlay(null);
				else openSnippets();
			}),
			registerAction("model.hub", () => {
				if (latest.current.overlay === "models") setOverlay(null);
				else openModels();
			}),
			// While open, the switcher's own registration takes this key (Task-mode toggle).
			registerAction("model.switch", () => {
				if (latest.current.overlay === "switch") return false;
				openSwitcher();
			}),
			registerAction("agents.open", () => setOverlay(o => (o === "agents" ? null : "agents"))),
			registerAction("composer.focus", () => composerRef.current?.focus()),
		];
		return () => {
			for (const off of offs) off();
		};
	}, [abort, openSnippets, openModels, openSwitcher]);

	const send = useCallback(
		async (mode: SendMode) => {
			const current = draft;
			const text = current.text.trim();
			if (!text && current.images.length === 0) return;
			const { bridge: b, client: c, canMutate, busy: isBusy } = latest.current;
			// A slash command sends only its text (images never take this path); selected snippets stay for the next prompt.
			const command = text.startsWith("/") && current.images.length === 0;
			const cleared = command ? { ...current, text: "" } : EMPTY_DRAFT;
			// Put the message back unless the user already started a new one.
			const restore = (): void => {
				if (draftRef.current === cleared) setDraft(current);
			};
			const failed = (what: string, err: unknown): void => {
				restore();
				if (err instanceof HostError && err.code === "composer_busy") {
					runtime.notify("warning", "The terminal has an unsent draft — clear it there, then run the command again");
				} else runtime.notify("error", `${what} failed: ${describeError(err)}`);
			};
			setDraft(cleared);

			if (command) {
				if (b !== null) {
					try {
						await bridgeCall(instanceId, "command.run", { text });
					} catch (err) {
						failed("Command", err);
					}
				} else if (c !== null && canMutate) {
					c.prompt(text);
					runtime.notify("info", "Sent as plain text — slash commands need the OMP Desktop bridge in this session");
				} else restore();
				return;
			}

			const message = applyPromptSnippets(text, current.snippets, new Set(current.snippets.map(s => s.id)));
			if (current.images.length > 0) {
				if (c !== null && canMutate) c.prompt(message, [...current.images]);
				else restore();
				return;
			}
			if (b !== null) {
				try {
					const result = await bridgeCall<PromptResult>(instanceId, "prompt", {
						text: message,
						streamingBehavior: mode === "followUp" && isBusy ? "followUp" : "steer",
					});
					if (result.error) runtime.notify("error", `Prompt failed: ${result.error}`);
				} catch (err) {
					failed("Prompt", err);
				}
			} else if (c !== null && canMutate) c.prompt(message);
			else restore();
		},
		[draft, instanceId, runtime, setDraft],
	);

	const answer = useCallback(
		(reqId: number, value?: CollabUiResponseValue) => client?.answerUiRequest(reqId, value),
		[client],
	);

	const agentIds = useMemo(() => new Set(agents.map(a => a.id)), [agents]);
	const toolHost = useMemo<ToolRenderHost>(
		() => ({
			hasAgent: id => agentIds.has(id),
			openAgent: id => {
				if (agentIds.has(id)) setAgentId(id);
			},
		}),
		[agentIds],
	);
	const drawerAgent = agentId !== null ? agents.find(a => a.id === agentId) : undefined;

	const queue = bridge?.queue ?? null;
	const queuedCount = queue ? queue.steering.length + queue.followUp.length : (snap?.state?.queuedMessageCount ?? 0);

	const placeholder =
		view.status === "gone"
			? "This session is no longer shared"
			: !writable
				? view.status === "live"
					? "Read-only session — watching only"
					: "Waiting for the session…"
				: busy
					? "Steer the agent… (Alt+Enter queues a follow-up)"
					: bridge
						? "Ask anything · / for commands"
						: "Message the agent";
	const modelLabel =
		(bridge?.model ? (bridge.model.name ?? bridge.model.id) : null) ?? snap?.state?.model?.name ?? row?.model?.id ?? null;
	const effortLevel = bridge?.thinking.effective ?? snap?.state?.thinkingLevel ?? null;
	const autoResolved = bridge?.thinking.autoResolved ?? null;
	const effortLabel = effortLevel === null ? null : autoResolved ? `${effortLevel} → ${autoResolved}` : effortLevel;

	return (
		<div className="sv-pane cu-root" onClick={interceptLinkClick}>
			<SessionHeader
				row={row}
				bridge={bridge}
				snapshot={snap}
				status={view.status}
				cost={cost}
				busy={busy}
				subagents={subagents.length}
				runningSubagents={subagents.filter(a => a.status === "running").length}
				onOpenAgents={() => setOverlay(o => (o === "agents" ? null : "agents"))}
			/>
			{(view.status === "reconnecting" || view.status === "error" || view.status === "gone") && (
				<div className={`sv-banner sv-banner--${view.status}`} role="status">
					{view.status === "reconnecting" && (
						<>
							<span className="sv-spinner" aria-hidden /> Reconnecting to the session — showing the last known state
						</>
					)}
					{view.status === "error" && <>Couldn't join the session{view.error ? `: ${view.error}` : ""} — retrying</>}
					{view.status === "gone" && <>This session is no longer shared — omp exited or stopped Collab</>}
				</div>
			)}
			<div className="sv-transcript">
				{snap === null || (snap.phase !== "live" && snap.entries.length === 0) ? (
					<div className="sv-joining">
						<span className="sv-spinner" aria-hidden />
						{row?.status === "starting"
							? "Starting omp…"
							: snap?.loading
								? `Loading transcript… ${snap.loading.received}/${snap.loading.total}`
								: view.status === "error"
									? "Couldn't join — retrying…"
									: "Joining session…"}
					</div>
				) : (
					<Transcript
						entries={snap.entries}
						stream={snap.stream}
						streamDone={snap.streamDone}
						activeTools={snap.activeTools}
						working={snap.working}
						host={toolHost}
						phase={snap.phase}
					/>
				)}
			</div>
			<div className="sv-dock">
				{snap && <TodoPanel entries={snap.entries} instanceId={instanceId} />}
				{queuedCount > 0 && (
					<div className="sv-queue" aria-label="Queued messages">
						{queue ? (
							<>
								{queue.steering.map((text, i) => (
									<span key={`s${i}`} className="sv-queue-chip" title={text}>
										<CornerDownRight size={11} aria-hidden /> <b>steer</b> {text}
									</span>
								))}
								{queue.followUp.map((text, i) => (
									<span key={`f${i}`} className="sv-queue-chip sv-queue-chip--follow" title={text}>
										<ListEnd size={11} aria-hidden /> <b>follow-up</b> {text}
									</span>
								))}
							</>
						) : (
							<span className="sv-queue-chip">{queuedCount} queued</span>
						)}
					</div>
				)}
				{request !== null ? (
					<AskPanel
						request={request}
						queued={(snap?.uiRequests.length ?? 1) - 1}
						busy={busy}
						onAnswer={answer}
						onAbort={abort}
					/>
				) : (
					<Composer
						handleRef={composerRef}
						draft={draft}
						onDraftChange={setDraft}
						canSend={writable}
						canAttach={view.canMutate}
						busy={busy}
						hasBridge={bridge !== null}
						placeholder={placeholder}
						model={modelLabel}
						role={bridge?.role ?? null}
						vendor={bridge?.model?.vendor ?? null}
						effort={effortLabel}
						usage={bridge !== null ? usage : null}
						onSend={send}
						onAbort={abort}
						onOpenSnippets={openSnippets}
						onOpenModels={openModels}
						onCycleThinking={cycleThinking}
					/>
				)}
			</div>
			<Toasts notices={view.notices} />
			{overlay === "agents" && snap && (
				<AgentsSheet onClose={closeOverlay}>
					<AgentsPanel
						agents={agents}
						progress={snap.progress}
						lifecycle={snap.lifecycle}
						selectedId={agentId}
						onSelect={setAgentId}
					/>
				</AgentsSheet>
			)}
			{drawerAgent && client && (
				<>
					<DrawerEsc onClose={closeAgent} />
					<div className="ag-drawer-backdrop" onClick={closeAgent} />
					<AgentDrawer
						agent={drawerAgent}
						progress={snap?.progress.get(drawerAgent.id)}
						client={client}
						readOnly={!view.canMutate}
						host={toolHost}
						onClose={closeAgent}
					/>
				</>
			)}
			{overlay === "snippets" && (
				<SnippetsPicker
					instanceId={instanceId}
					selected={draft.snippets}
					onApply={snippets => setDraft({ ...draft, snippets })}
					onClose={closeOverlay}
				/>
			)}
			{overlay === "models" && bridge && (
				<ModelHub
					instanceId={instanceId}
					bridge={bridge}
					onClose={closeOverlay}
					onError={message => runtime.notify("error", message)}
				/>
			)}
			{overlay === "switch" && bridge && (
				<ModelSwitcher
					instanceId={instanceId}
					bridge={bridge}
					onClose={closeOverlay}
					onNotify={(level, message) => runtime.notify(level, message)}
				/>
			)}
			<ImageOverlay />
		</div>
	);
}
