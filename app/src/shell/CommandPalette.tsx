/** Command palette (cmdk): app/session actions, live sessions, and the selected session's slash commands. */
import { Command } from "cmdk";
import { CornerDownLeft, LoaderCircle, SquareTerminal } from "lucide-react";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { bridgeCall } from "../host";
import type { BridgeCommand, LiveSession } from "../host";
import {
  ACTIONS,
  actionDef,
  allActions,
  baseName,
  closeModal,
  describeError,
  formatCombo,
  getRegistryVersion,
  hasHandler,
  onRegistryChange,
  runAction,
  selectSession,
  sessionTitle,
  useKeybindings,
  useLiveSession,
  useLiveSessions,
  useSelectedSession,
  useUi,
} from "../state";

const COMMANDS_TTL_MS = 30_000;
const commandCache = new Map<string, { at: number; commands: BridgeCommand[] }>();

const SOURCE_HEADINGS: Record<string, string> = {
  builtin: "Built-in commands",
  extension: "Extension commands",
  prompt: "Prompt templates",
  skill: "Skills",
  file: "File commands",
};
const HIDDEN_ACTIONS = new Set(["palette.open", ...ACTIONS.filter((a) => a.id.startsWith("session.goto")).map((a) => a.id)]);

/** Every whitespace-separated token of `needle` occurs in `hay` (case-insensitive). */
function matches(hay: string, needle: string): boolean {
  const h = hay.toLowerCase();
  return needle
    .toLowerCase()
    .split(/\s+/)
    .every((token) => !token || h.includes(token));
}

function useSessionCommands(session: LiveSession | undefined) {
  const [state, setState] = useState<{ commands: BridgeCommand[]; loading: boolean; error: string | null }>({
    commands: [],
    loading: false,
    error: null,
  });
  const instanceId = session?.bridge ? session.instanceId : null;
  useEffect(() => {
    if (!instanceId) {
      setState({ commands: [], loading: false, error: null });
      return;
    }
    const cached = commandCache.get(instanceId);
    if (cached && Date.now() - cached.at < COMMANDS_TTL_MS) {
      setState({ commands: cached.commands, loading: false, error: null });
      return;
    }
    let cancelled = false;
    setState((s) => ({ ...s, loading: true, error: null }));
    bridgeCall<{ commands: BridgeCommand[] }>(instanceId, "commands.list")
      .then(({ commands }) => {
        commandCache.set(instanceId, { at: Date.now(), commands });
        if (!cancelled) setState({ commands, loading: false, error: null });
      })
      .catch((err) => !cancelled && setState({ commands: [], loading: false, error: describeError(err) }));
    return () => {
      cancelled = true;
    };
  }, [instanceId]);
  return state;
}

export function CommandPalette() {
  const seed = useUi((s) => s.paletteSeed);
  const [query, setQuery] = useState(seed);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selected = useSelectedSession();
  const session = useLiveSession(selected?.kind === "live" ? selected.instanceId : null);
  const live = useLiveSessions();
  const keys = useKeybindings();
  const registry = useSyncExternalStore(onRegistryChange, getRegistryVersion);
  const { commands, loading, error: listError } = useSessionCommands(session);

  useEffect(() => setQuery(seed), [seed]);
  useEffect(() => setError(null), [query]);

  const slash = query.startsWith("/");
  const typedName = slash ? query.slice(1).split(/\s/)[0] : "";
  const hasArgs = slash && /\s/.test(query.slice(1));
  const canRun = Boolean(session?.bridge);

  const actions = useMemo(
    () =>
      allActions().filter(
        (a) => !HIDDEN_ACTIONS.has(a.id) && hasHandler(a.id) && (slash ? false : matches(`${a.title} ${a.category}`, query)),
      ),
    // `registry` bumps whenever a handler (un)registers, which changes `hasHandler`.
    [query, slash, registry],
  );

  const sessions = useMemo(
    () => (slash ? [] : live.filter((s) => matches(`${sessionTitle(s)} ${s.bridge?.cwd ?? s.cwd} ${s.profile}`, query))),
    [live, query, slash],
  );

  const commandGroups = useMemo(() => {
    const filtered = commands.filter((c) => {
      if (slash) {
        if (hasArgs) return c.name === typedName || c.aliases.includes(typedName);
        return [c.name, ...c.aliases].some((n) => n.toLowerCase().startsWith(typedName.toLowerCase()));
      }
      return query.trim() !== "" && matches(`${c.name} ${c.aliases.join(" ")} ${c.description ?? ""}`, query);
    });
    const groups = new Map<string, BridgeCommand[]>();
    for (const c of filtered) {
      const list = groups.get(c.source) ?? [];
      list.push(c);
      groups.set(c.source, list);
    }
    return [...groups.entries()];
  }, [commands, query, slash, hasArgs, typedName]);

  // Raw "Run" only for complete input: args typed, an exact command name, or nothing listed matches (file
  // commands/templates are not in commands.list). A partial name picks from the list instead.
  const exact = commands.some((c) => c.name === typedName || c.aliases.includes(typedName));
  const showRun =
    slash && canRun && typedName.length > 0 && (hasArgs || exact || (!loading && commandGroups.length === 0));

  const run = async (text: string) => {
    if (!session) return;
    setRunning(true);
    setError(null);
    try {
      await bridgeCall(session.instanceId, "command.run", { text });
      closeModal();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setRunning(false);
    }
  };

  const pickCommand = (c: BridgeCommand) => {
    if (c.allowArgs && !hasArgs) setQuery(`/${c.name} `);
    else void run(slash && hasArgs ? query.trim() : `/${c.name}`);
  };

  const sessionLabel = session ? sessionTitle(session) : null;

  return (
    <div className="modal-backdrop pal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && closeModal()}>
      <Command
        className="pal"
        label="Command palette"
        shouldFilter={false}
        loop
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            if (slash && query !== "/") setQuery("");
            else closeModal();
          }
        }}
      >
        <Command.Input
          className="pal-input"
          value={query}
          onValueChange={setQuery}
          placeholder={canRun ? "Search actions and sessions, or type / for session commands" : "Search actions and sessions"}
          autoFocus
          spellCheck={false}
        />
        {(error || running) && (
          <div className={`pal-banner${error ? " is-error" : ""}`}>
            {running ? (
              <>
                <LoaderCircle size={13} className="spin" /> Running…
              </>
            ) : (
              error
            )}
          </div>
        )}
        <Command.List className="pal-list">
          <Command.Empty className="pal-empty">
            {slash && !canRun ? "Select a live session with the OMP Desktop bridge to run slash commands." : "No results"}
          </Command.Empty>
          {showRun && (
            <Command.Group heading={`Run in ${sessionLabel}`}>
              <Command.Item value={`run:${query}`} onSelect={() => void run(query.trim())} className="pal-item">
                <SquareTerminal size={14} className="pal-icon" />
                <span className="pal-title">
                  Run <code>{query.trim()}</code>
                </span>
                <CornerDownLeft size={13} className="faint" />
              </Command.Item>
            </Command.Group>
          )}
          {actions.length > 0 && (
            <Command.Group heading="Actions">
              {actions.map((a) => (
                <Command.Item
                  key={a.id}
                  value={`action:${a.id}`}
                  className="pal-item"
                  onSelect={() => {
                    closeModal();
                    runAction(a.id);
                  }}
                >
                  <span className="pal-title">{actionDef(a.id)?.title ?? a.id}</span>
                  <span className="pal-cat faint">{a.category}</span>
                  {keys[a.id] && <span className="kbd">{formatCombo(keys[a.id]!)}</span>}
                </Command.Item>
              ))}
            </Command.Group>
          )}
          {sessions.length > 0 && (
            <Command.Group heading="Sessions">
              {sessions.map((s) => (
                <Command.Item
                  key={s.instanceId}
                  value={`session:${s.instanceId}`}
                  className="pal-item"
                  onSelect={() => {
                    selectSession({ kind: "live", instanceId: s.instanceId });
                    closeModal();
                  }}
                >
                  <span className="pal-title">{sessionTitle(s)}</span>
                  <span className="pal-cat faint" title={s.bridge?.cwd ?? s.cwd}>
                    {baseName(s.bridge?.cwd ?? s.cwd)}
                  </span>
                </Command.Item>
              ))}
            </Command.Group>
          )}
          {canRun &&
            commandGroups.map(([source, list]) => (
              <Command.Group key={source} heading={SOURCE_HEADINGS[source] ?? `${source[0]?.toUpperCase()}${source.slice(1)} commands`}>
                {list.map((c) => (
                  <Command.Item key={`${source}:${c.name}`} value={`cmd:${source}:${c.name}`} className="pal-item" onSelect={() => pickCommand(c)}>
                    <span className="pal-title">
                      <code>/{c.name}</code>
                      {c.aliases.length > 0 && <span className="faint"> ({c.aliases.map((a) => `/${a}`).join(", ")})</span>}
                    </span>
                    {c.description && <span className="pal-desc faint">{c.description}</span>}
                  </Command.Item>
                ))}
              </Command.Group>
            ))}
          {slash && canRun && loading && <div className="pal-empty">Loading commands…</div>}
          {slash && listError && <div className="pal-empty">{listError}</div>}
        </Command.List>
        <div className="pal-foot faint">
          <span>{sessionLabel ? `Session: ${sessionLabel}` : "No live session selected"}</span>
          <span>
            <span className="kbd">↵</span> select <span className="kbd">Esc</span> close
          </span>
        </div>
      </Command>
    </div>
  );
}
