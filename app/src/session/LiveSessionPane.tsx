/**
 * One live session: header, transcript (collab replica), todo strip, queue chips, ask panel, plan review or composer
 * (with a notice for a dialog only the omp terminal shows), notices, and the session overlays (Agent Hub, snippets,
 * model hub, model switcher, image and diagram viewers).
 * Rendered inside React <Activity>: while hidden its effects (subscriptions, key actions) are
 * torn down and its DOM is kept for instant switching.
 */
import type { CollabUiResponseValue, ImageContent } from "@omp-desktop/collab-client";
import { CornerDownRight, ListEnd } from "lucide-react";
import type { ReactNode, RefObject } from "react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AgentHub, type HubViewMode } from "../collab-ui/agents/AgentHub";
import { askDisplayFromArgs } from "../collab-ui/shell/ask-context";
import { askRecommendation, pendingAskArgs } from "../collab-ui/shell/ask-recommendation";
import { AskPanel } from "../collab-ui/shell/AskPanel";
import { Toasts } from "../collab-ui/shell/Toasts";
import type { ToolRenderHost } from "../collab-ui/tool-render";
import { ChatWorkspace } from "../collab-ui/transcript/chatImages";
import { interceptDiagramClick } from "../collab-ui/transcript/diagram-viewer";
import { Transcript } from "../collab-ui/transcript/Transcript";
import { bridgeCall, host, HostError, type ImageBlobResult, type TerminalInput } from "../host";
import {
	finishDictation,
	formatCombo,
	registerAction,
	useKeybindings,
	useLiveSession,
	useSessions,
	useTranscriptCondensed,
} from "../state";
import {
	type AbortResult,
	type PromptResult,
	promptSubagentImages,
	type StateResult,
	useBridgeCost,
	useBridgeUsage,
} from "./bridge";
import { recordSlashCommand } from "./commands";
import { Composer, type ComposerHandle, type SendMode } from "./Composer";
import { prepareComposerSubmission } from "./composerSubmission";
import { type ComposerDraft, loadDraft, saveDraft } from "./drafts";
import { DiagramOverlay } from "./DiagramOverlay";
import { ImageOverlay } from "./ImageOverlay";
import { describeError } from "./format";
import { HandoffBanner } from "./HandoffBanner";
import { interceptLinkClick } from "./links";
import { useModal } from "./modal";
import { ModelHub } from "./ModelHub";
import { ModelSwitcher } from "./ModelSwitcher";
import { recallLast, rememberSent } from "./recall";
import { entriesSinceClear, useResetBoundary } from "./resetBoundary";
import { type ConnectionStatus, sessionRuntimes } from "./runtime";
import { SessionHeader } from "./SessionHeader";
import { runSlashCommand } from "./slashRouter";
import { showTerminal } from "./terminal";
import {
	type PlanReviewAnswer,
	type PlanReviewInput,
	PlanReviewPanel,
	TERMINAL_NOTICE_GRACE_MS,
	TerminalInputNotice,
	useSettled,
} from "./TerminalInputPanel";
import { SnippetsPicker } from "./SnippetsPicker";
import { requireBridgePromptFits } from "./subagentPrompt";
import { TodoPanel } from "./TodoPanel";

type Overlay = "agents" | "snippets" | "models" | "switch" | null;
const NO_INPUT: readonly TerminalInput[] = [];

/**
 * A relay drop the guest recovers from by itself takes a few seconds: the banner and the header's connection state
 * show `reconnecting` only once it has lasted this long.
 */
const RECONNECT_DISPLAY_DELAY_MS = 3_000;

/**
 * `status` as displayed: `reconnecting` only after it has held for {@link RECONNECT_DISPLAY_DELAY_MS} without a
 * break; until then the status before it. What may be done (`canMutate`, sending) follows the real status.
 * The episode's start survives the pane being hidden (`<Activity>` reruns effects on reveal): revealed after the
 * delay, the pane shows `reconnecting` at once, else after the rest of it.
 */
function useDisplayStatus(status: ConnectionStatus): ConnectionStatus {
	const steady = useRef<ConnectionStatus>(status === "reconnecting" ? "joining" : status);
	/** When the ongoing `reconnecting` episode began (`Date.now()`); null outside one. */
	const since = useRef<number | null>(null);
	const [, setTick] = useState(0);
	if (status !== "reconnecting") {
		steady.current = status;
		since.current = null;
	} else since.current ??= Date.now();
	useEffect(() => {
		const start = since.current;
		if (status !== "reconnecting" || start === null) return;
		// Re-render when the delay is over (right away when it already is).
		const timer = window.setTimeout(() => setTick(tick => tick + 1), Math.max(0, start + RECONNECT_DISPLAY_DELAY_MS - Date.now()));
		return () => window.clearTimeout(timer);
	}, [status]);
	const held = since.current !== null && Date.now() - since.current >= RECONNECT_DISPLAY_DELAY_MS;
	return status === "reconnecting" && !held ? steady.current : status;
}

/**
 * The Agent Hub / agent view layer: covers the pane below the header and banner (the transcript's top edge)
 * down to the bottom, dock included. Esc peels one layer: agent view → hub (or transcript) → closed.
 */
function AgentHubLayer(props: {
	transcriptRef: RefObject<HTMLDivElement | null>;
	onEsc(): void;
	children: ReactNode;
}): ReactNode {
	useModal(true, props.onEsc);
	const [top, setTop] = useState<number | null>(null);
	useLayoutEffect(() => {
		const transcript = props.transcriptRef.current;
		if (!transcript) return;
		// A banner appearing or leaving resizes the transcript, which re-measures its top edge.
		const measure = (): void => setTop(transcript.offsetTop);
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(transcript);
		return () => observer.disconnect();
	}, [props.transcriptRef]);
	return (
		<div className="sv-agent-hub" style={top === null ? undefined : { top }}>
			{props.children}
		</div>
	);
}

export function LiveSessionPane({ instanceId, findOpen = false, findBar }: { instanceId: string; findOpen?: boolean; findBar?: ReactNode }): ReactNode {
	const runtime = sessionRuntimes.runtimeFor(instanceId);
	const view = useSyncExternalStore(runtime.subscribe, runtime.getView);
	const row = useLiveSession(instanceId);
	const bridge = row?.bridge ?? null;
	const snap = view.snapshot;
	const client = view.client;
	const cost = useBridgeCost(instanceId, bridge !== null);
	const usage = useBridgeUsage(instanceId, bridge !== null);
	const condensed = useTranscriptCondensed();
	/** This pane's diagram-viewer owner: only it renders a diagram opened from it. */
	const diagramOwner = useId();
	// After `/clear` the transcript starts over, like omp's terminal; `snap.entries` keeps the whole journal.
	const resetBoundary = useResetBoundary(bridge);
	const clearedThrough = resetBoundary?.lastHiddenId ?? null;
	const snapEntries = snap?.entries;
	const shownEntries = useMemo(
		() => (snapEntries === undefined ? null : entriesSinceClear(snapEntries, clearedThrough)),
		[snapEntries, clearedThrough],
	);

	const [overlay, setOverlay] = useState<Overlay>(null);
	const [agentId, setAgentId] = useState<string | null>(null);
	// Agent Hub roster state survives closing and reopening the hub within the pane.
	const [hubSelected, setHubSelected] = useState<string | null>(null);
	const [hubView, setHubView] = useState<HubViewMode>("flat");
	const [draft, setDraftState] = useState<ComposerDraft>(() => loadDraft(instanceId));
	const composerRef = useRef<ComposerHandle | null>(null);
	const transcriptRef = useRef<HTMLDivElement | null>(null);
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
	// Dialogs open in the omp terminal (bridge `input`): the plan review, which Collab never mirrors (answered through
	// the bridge), and asks/approvals with no Collab request here, which get a notice once the mirror grace ran out.
	const terminalInput = bridge?.input ?? NO_INPUT;
	const planReview = terminalInput.find((entry): entry is PlanReviewInput => entry.kind === "planReview") ?? null;
	const unmirrored = request === null ? terminalInput.filter(entry => entry.kind !== "planReview") : NO_INPUT;
	const terminalNotice = useSettled(
		unmirrored.length > 0 ? unmirrored.map(entry => `${entry.kind}:${entry.id}`).join(" ") : null,
		TERMINAL_NOTICE_GRACE_MS,
	);
	const shownStatus = useDisplayStatus(view.status);

	// A host-owned session always loads the bridge; until it connects, omp's Collab still refuses image prompts.
	const bridgeExpected = row?.ptyId != null && bridge === null;
	// Latest values for stable action handlers (registered once per visible period).
	const latest = useRef({ instanceId, busy, bridge, bridgeExpected, client, canMutate: view.canMutate, overlay, agentId });
	latest.current = { instanceId, busy, bridge, bridgeExpected, client, canMutate: view.canMutate, overlay, agentId };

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
	const closeSnippets = useCallback(() => {
		setOverlay(null);
		composerRef.current?.focus();
		requestAnimationFrame(() => composerRef.current?.focus());
	}, []);
	const closeAgent = useCallback(() => setAgentId(null), []);
	const openAgent = useCallback((id: string) => {
		setHubSelected(id);
		setAgentId(id);
	}, []);
	// Alt+A / header button: closes the hub together with an agent opened from it; from an agent opened off a
	// tool card it opens the hub on that agent.
	const toggleHub = useCallback(() => {
		const { overlay: current, agentId: open } = latest.current;
		if (current !== "agents" && open !== null) setHubSelected(open);
		setAgentId(null);
		setOverlay(current === "agents" ? null : "agents");
	}, []);

	useEffect(() => {
		const offs = [
			registerAction("session.interrupt", () => {
				if (!latest.current.busy) return false;
				abort();
				return true;
			}),
			registerAction("snippets.open", () => {
				if (latest.current.overlay === "snippets") closeSnippets();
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
			registerAction("agents.open", toggleHub),
			registerAction("composer.focus", () => composerRef.current?.focus()),
		];
		return () => {
			for (const off of offs) off();
		};
	}, [abort, closeSnippets, openSnippets, openModels, openSwitcher, toggleHub]);

	const send = useCallback(
		async (mode: SendMode) => {
			// Send stops dictation into this composer and waits for its last spoken segment, so it goes out too. If the
			// dictation doesn't finish in time, nothing is sent: the draft stays and the composer shows the error.
			if (!(await finishDictation(instanceId))) return;
			// The latest draft: the slash popup's Enter completes the command and sends in the same keypress.
			const current = draftRef.current;
			const { bridge: b, bridgeExpected: waitForBridge, client: c, canMutate, busy: isBusy } = latest.current;
			const { text, message, command, cleared } = prepareComposerSubmission(current, b !== null);
			if (!text && current.images.length === 0) return;
			// Images wait for the bridge (the composer shows "Session is still starting"); the draft stays.
			if (waitForBridge && current.images.length > 0) return;
			const promptParams = {
				text: message,
				images: current.images,
				streamingBehavior: mode === "followUp" && isBusy ? "followUp" : "steer",
			};
			if (!command && b !== null && current.images.length > 0) {
				try {
					requireBridgePromptFits(promptParams);
				} catch (err) {
					runtime.notify("error", describeError(err));
					return;
				}
			}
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
			// Up-arrow recall: remember the raw text (not the snippet-wrapped prompt) when it goes anywhere.
			if ((c !== null && canMutate) || b !== null) rememberSent(instanceId, text);
			setDraft(cleared);

			if (command) {
				if (b !== null) {
					recordSlashCommand(instanceId, text);
					const liveRow = useSessions.getState().live.find(s => s.instanceId === instanceId) ?? null;
					try {
						if (liveRow) await runSlashCommand(liveRow, message);
						else await bridgeCall(instanceId, "command.run", { text: message });
					} catch (err) {
						failed("Command", err);
					}
				} else if (c !== null && canMutate) {
					c.prompt(text);
					runtime.notify("info", "Sent as plain text — slash commands need the OMP Desktop bridge in this session");
				} else restore();
				return;
			}

			if (b !== null) {
				try {
					const result = await bridgeCall<PromptResult>(instanceId, "prompt", promptParams);
					if (result.error) runtime.notify("error", `Prompt failed: ${result.error}`);
				} catch (err) {
					failed("Prompt", err);
				}
			} else if (c !== null && canMutate) c.prompt(message, [...current.images]);
			else restore();
		},
		[instanceId, runtime, setDraft],
	);
	const sendAgentImages = useCallback(async (targetId: string, text: string, images: readonly ImageContent[]): Promise<void> => {
		const currentRow = useSessions.getState().live.find(session => session.instanceId === instanceId);
		const currentView = runtime.getView();
		const currentClient = currentView.client;
		const currentSnapshot = currentClient?.getSnapshot();
		if (latest.current.instanceId !== instanceId || latest.current.agentId !== targetId ||
			!currentRow || currentRow.sessionId !== row?.sessionId || currentRow.generation !== row?.generation ||
			currentRow.status !== "live" || currentRow.access !== "control" || currentRow.bridge === null ||
			!currentView.canMutate || currentClient === null || currentClient !== client ||
			currentSnapshot?.phase !== "live" || currentSnapshot.readOnly) {
			throw new Error("Images need the current conversation and a live, writable OMP Desktop bridge connection.");
		}
		if (!currentSnapshot.agents.some(agent => agent.id === targetId && agent.kind === "sub" && agent.hasSessionFile)) {
			throw new Error("This subagent conversation is no longer available for image messages.");
		}
		await promptSubagentImages(instanceId, targetId, text, images);
	}, [client, instanceId, row?.generation, row?.sessionId, runtime]);
	const resolveAgentImageBlob = useCallback(async (targetId: string, hash: string): Promise<ImageBlobResult> => {
		const requireCurrent = (): void => {
			const currentRow = useSessions.getState().live.find(session => session.instanceId === instanceId);
			const currentView = runtime.getView();
			const snapshot = currentView.client?.getSnapshot();
			if (latest.current.instanceId !== instanceId || latest.current.agentId !== targetId ||
				!currentRow || currentRow.sessionId !== row?.sessionId || currentRow.generation !== row?.generation ||
				currentRow.access !== row?.access || currentRow.status !== "live" || currentRow.bridge === null ||
				currentRow.bridge.agentDir !== row?.bridge?.agentDir || currentView.client !== client ||
				snapshot?.phase !== "live" ||
				!snapshot.agents.some(agent => agent.id === targetId && agent.kind === "sub" && agent.hasSessionFile)) {
				throw new Error("This subagent transcript image no longer belongs to the current conversation.");
			}
		};
		// Unlike sending images, reading them is also available to view-only sessions.
		requireCurrent();
		const image = await host.call<ImageBlobResult>("session.imageBlob", { instanceId, hash });
		requireCurrent();
		return image;
	}, [client, instanceId, row?.access, row?.bridge?.agentDir, row?.generation, row?.sessionId, runtime]);
	const recall = useCallback(
		() => recallLast(instanceId, runtime.getView().snapshot?.entries ?? []),
		[instanceId, runtime],
	);

	const answer = useCallback(
		(reqId: number, value?: CollabUiResponseValue) => client?.answerUiRequest(reqId, value),
		[client],
	);
	const answerPlanReview = useCallback(
		async (reviewId: string, answer: PlanReviewAnswer): Promise<void> => {
			try {
				await bridgeCall(instanceId, "planReview.resolve", { reviewId, ...answer });
			} catch (err) {
				runtime.notify("error", `Plan review answer failed: ${describeError(err)}`);
			}
		},
		[instanceId, runtime],
	);

	const agentIds = useMemo(() => new Set(agents.map(a => a.id)), [agents]);
	const toolHost = useMemo<ToolRenderHost>(
		() => ({
			hasAgent: id => agentIds.has(id),
			openAgent: id => {
				if (agentIds.has(id)) openAgent(id);
			},
		}),
		[agentIds, openAgent],
	);
	const shownAgent = agentId !== null ? agents.find(a => a.id === agentId) : undefined;
	const keys = useKeybindings();
	const hubKey = keys["agents.open"] ? formatCombo(keys["agents.open"]) : null;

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

	const pane = (
		<div
			className="sv-pane cu-root"
			onClick={e => {
				interceptLinkClick(e);
				interceptDiagramClick(e, diagramOwner);
			}}
		>
			<SessionHeader
				row={row}
				bridge={bridge}
				snapshot={snap}
				status={shownStatus}
				cost={cost}
				busy={busy}
				subagents={subagents.length}
				runningSubagents={subagents.filter(a => a.status === "running").length}
				onOpenAgents={toggleHub}
			/>
			{(shownStatus === "reconnecting" || shownStatus === "error" || shownStatus === "gone") && (
				<div className={`sv-banner sv-banner--${shownStatus}`} role="status">
					{shownStatus === "reconnecting" && (
						<>
							<span className="sv-spinner" aria-hidden /> Reconnecting to the session — showing the last known state
						</>
					)}
					{shownStatus === "error" && <>Couldn't join the session{view.error ? `: ${view.error}` : ""} — retrying</>}
					{shownStatus === "gone" && <>This session is no longer shared — omp exited or stopped Collab</>}
				</div>
			)}
			<HandoffBanner instanceId={instanceId} status={row?.handoff} />
			{findOpen && findBar}
			<div className="sv-transcript" ref={transcriptRef} data-find-active={findOpen} data-find-state={snap?.phase === "live" ? "ready" : "loading"}>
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
						key={resetBoundary?.id}
						entries={shownEntries ?? snap.entries}
						stream={snap.stream}
						streamDone={snap.streamDone}
						activeTools={snap.activeTools}
						working={snap.working}
						host={toolHost}
						phase={snap.phase}
						condensed={condensed}
						searchOpen={findOpen}
					/>
				)}
				{/* Inside the transcript region so the dialog resolves the chat palette (it is position: fixed). */}
				<DiagramOverlay owner={diagramOwner} />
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
						recommendation={askRecommendation(request, snap)}
						display={askDisplayFromArgs(request, snap ? pendingAskArgs(snap) : [])}
						onAnswer={answer}
						onAbort={abort}
					/>
				) : planReview !== null ? (
					<PlanReviewPanel
						key={planReview.id}
						review={planReview}
						onAnswer={answer => answerPlanReview(planReview.id, answer)}
					/>
				) : (
					<>
						{terminalNotice && (
							<TerminalInputNotice waiting={unmirrored} onShowTerminal={row ? () => void showTerminal(row) : null} />
						)}
						<Composer
							handleRef={composerRef}
							instanceId={instanceId}
							draft={draft}
							onDraftChange={setDraft}
							canSend={writable}
							canAttach={view.canMutate}
							busy={busy}
							hasBridge={bridge !== null}
							bridgeExpected={bridgeExpected}
							placeholder={placeholder}
							model={modelLabel}
							role={bridge?.role ?? null}
							vendor={bridge?.model?.vendor ?? null}
							effort={effortLabel}
							usage={bridge !== null ? usage : null}
							onSend={send}
							recallLast={recall}
							onAbort={abort}
							onOpenSnippets={openSnippets}
							onOpenModels={openModels}
							onCycleThinking={cycleThinking}
						/>
					</>
				)}
			</div>
			<Toasts notices={view.notices} />
			{snap && (overlay === "agents" || (shownAgent && client)) && (
				<AgentHubLayer transcriptRef={transcriptRef} onEsc={shownAgent && client ? closeAgent : closeOverlay}>
					<AgentHub
						agents={agents}
						progress={snap.progress}
						lifecycle={snap.lifecycle}
						hubOpen={overlay === "agents"}
						selectedId={hubSelected}
						onSelect={setHubSelected}
						viewMode={hubView}
						onViewMode={setHubView}
						openAgent={shownAgent}
						client={client}
						readOnly={!view.canMutate}
						canAttach={view.canMutate && bridge !== null && client !== null}
						onSendImages={sendAgentImages}
						resolveImageBlob={resolveAgentImageBlob}
						host={toolHost}
						toggleKey={hubKey}
						onOpen={openAgent}
						onBack={closeAgent}
					/>
				</AgentHubLayer>
			)}
			{overlay === "snippets" && (
				<SnippetsPicker
					instanceId={instanceId}
					selected={draft.snippets}
					onApply={snippets => setDraft({ ...draft, snippets })}
					onClose={closeSnippets}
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
	return <ChatWorkspace value={bridge?.cwd ?? row?.cwd ?? null}>{pane}</ChatWorkspace>;
}
