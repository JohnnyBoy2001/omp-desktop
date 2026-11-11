/**
 * Todos tab: the session's todo plan (latest canonical snapshot, `latestTodoPhases`) as a tree. Live sessions read the
 * transcript the session view already holds (`sessionRuntimes`, no second Collab connection) and update as todo
 * results commit; previous sessions read their journal through `history.transcript`, newest page first, going back
 * until a snapshot turns up.
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import type { SessionEntry } from "@omp-desktop/collab-client";
import { ListTodo, LoaderCircle, TriangleAlert } from "lucide-react";
import { TodoTree } from "../../collab-ui/todos/TodoTree";
import { countTodos, latestTodoPhases } from "../../collab-ui/todos/todos";
import type { TodoPhase } from "../../collab-ui/todos/todos";
import { host, HostError } from "../../host";
import type { SessionRef } from "../../host";
import { sessionRuntimes } from "../../session/runtime";
import { useLiveSession } from "../../state";
import { errorMessage } from "../api";
import { PaneEmpty } from "../PaneEmpty";

/** Entries per `history.transcript` request (same page size as the previous-session transcript view). */
const PAGE = 300;

type TranscriptPage = { entries: SessionEntry[]; start: number };

type PreviousState = { kind: "loading" } | { kind: "error"; message: string } | { kind: "ready"; phases: TodoPhase[] | null };

function Plan({ phases, empty, working = false }: { phases: TodoPhase[] | null; empty: string; working?: boolean }) {
  const counts = useMemo(() => (phases === null ? null : countTodos(phases)), [phases]);
  if (phases === null || counts === null || phases.length === 0) return <PaneEmpty icon={<ListTodo size={22} />} title={empty} />;
  return (
    <div className="rp-todos">
      <div className="rp-todos-head">
        <span>Tasks</span>
        <span className="rp-todos-count" title={`${counts.done} of ${counts.total} tasks done`}>
          {counts.done}/{counts.total}
        </span>
      </div>
      <TodoTree phases={phases} working={working} />
    </div>
  );
}

function LiveTodos({ instanceId }: { instanceId: string }) {
  const runtime = sessionRuntimes.runtimeFor(instanceId);
  const view = useSyncExternalStore(runtime.subscribe, runtime.getView);
  const snap = view.snapshot;
  const entries = snap?.entries ?? null;
  const phases = useMemo(() => (entries === null ? null : latestTodoPhases(entries)), [entries]);
  const bridgeBusy = useLiveSession(instanceId)?.bridge?.busy ?? false;
  // Same `busy` as the session pane (LiveSessionPane): Collab `working` or the bridge's own busy flag.
  const working = (snap?.working ?? false) || bridgeBusy;

  useEffect(() => sessionRuntimes.acquire(instanceId), [instanceId]);

  if (snap === null || (snap.phase !== "live" && snap.entries.length === 0)) {
    return <PaneEmpty icon={<LoaderCircle size={22} className="spin" />} title="Joining session…" />;
  }
  return <Plan phases={phases} empty="No plan yet" working={working} />;
}

function PreviousTodos({ path }: { path: string }) {
  const [state, setState] = useState<PreviousState>({ kind: "loading" });

  useEffect(() => {
    let cancelled = false;
    setState({ kind: "loading" });
    // Pages run newest first; the latest todo result may sit in any earlier page.
    void (async () => {
      let before: number | null = null;
      for (;;) {
        const page: TranscriptPage = await host.call<TranscriptPage>(
          "history.transcript",
          before === null ? { path, limit: PAGE } : { path, before, limit: PAGE },
        );
        if (cancelled) return;
        const phases = latestTodoPhases(page.entries);
        if (phases !== null || page.start <= 0 || (before !== null && page.start >= before)) {
          setState({ kind: "ready", phases });
          return;
        }
        before = page.start;
      }
    })().catch((err: unknown) => {
      if (cancelled) return;
      const message =
        err instanceof HostError && err.code === "not_found" ? "The session's journal no longer exists." : errorMessage(err);
      setState({ kind: "error", message });
    });
    return () => {
      cancelled = true;
    };
  }, [path]);

  if (state.kind === "loading") {
    return <PaneEmpty icon={<LoaderCircle size={22} className="spin" />} title="Loading the plan…" />;
  }
  if (state.kind === "error") {
    return (
      <PaneEmpty icon={<TriangleAlert size={22} />} title="Couldn't load the plan">
        <span className="rp-error">{state.message}</span>
      </PaneEmpty>
    );
  }
  return <Plan phases={state.phases} empty="This session had no plan" />;
}

export function TodosTab({ sessionRef }: { sessionRef: SessionRef }): ReactNode {
  return sessionRef.kind === "live" ? (
    <LiveTodos instanceId={sessionRef.instanceId} />
  ) : (
    <PreviousTodos path={sessionRef.path} />
  );
}
