/** Native `/login` modal (Layout A: Focused Single-Column Sheet) — mirrors OMP CLI's OAuth & API-key login flow. */
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  ExternalLink,
  KeyRound,
  Link2,
  Loader2,
  Search,
  Cloud,
  Cpu,
  GitBranch,
  Globe,
  Sparkles,
  Terminal,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { bridgeCall, host } from "../host";
import type { AuthLoginEvent, BridgeEvent } from "../host";
import { openExternal } from "../session/links";
import type { LoginSource } from "../state";
import { VendorLogo } from "../session/VendorLogo";
import { closeModal, describeError, notify } from "../state";
import { Modal } from "./Modal";

type AuthProviderItem = {
  id: string;
  name: string;
  available: boolean;
  storeCredentialsAs: string | null;
  loginGroup: { title: string; label: string; order: number } | null;
  authenticated: boolean;
  sourceKind: string | null;
  sourceLabel: string | null;
};

type AuthProvidersResponse = {
  providers: AuthProviderItem[];
  activeFlow: { flowId: string; providerId: string; providerName: string } | null;
};

type LoginGroupEntry = {
  kind: "group";
  id: string;
  title: string;
  label: string;
  members: AuthProviderItem[];
};

type ProviderEntry =
  | { kind: "provider"; provider: AuthProviderItem }
  | LoginGroupEntry;

type AnsweredPrompt = {
  id: string;
  label: string;
  answer: string;
};

type ActivePrompt = {
  promptId: string;
  message: string;
  placeholder: string | null;
  secret: boolean;
  manualInput: boolean;
  riskAcknowledgement: boolean;
  error: string | null;
};

type AuthChallenge = {
  url: string;
  launchUrl: string | null;
  instructions: string | null;
  deviceCode: string | null;
};

type FlowPhase =
  | { stage: "picker" }
  | {
      stage: "active";
      flowId: string | null;
      providerId: string;
      providerName: string;
      auth: AuthChallenge | null;
      answered: AnsweredPrompt[];
      prompt: ActivePrompt | null;
      progress: string[];
    }
  | {
      stage: "done";
      providerId: string;
      providerName: string;
      identity: string | null;
      accessOff: boolean;
    }
  | {
      stage: "error";
      providerId: string;
      providerName: string;
      cancelled: boolean;
      message: string;
    };

const PRESS_KEY_SUFFIX = /,?\s*then press\s+\S+\s*:?\s*$/i;
const PROGRESS_PROBLEM = /\b(?:fail(?:ed|ure)?|error|unavailable|in use|could ?n[o']t|unable)\b/i;

/** Maps an OMP OAuth provider id/storeCredentialsAs to a `VendorLogo` vendor key when one is bundled. */
function vendorKeyForProvider(providerId: string, storeCredentialsAs: string | null): string | null {
  const key = (storeCredentialsAs ?? providerId).toLowerCase();
  if (key.includes("openai") || key.includes("chatgpt") || key.includes("codex")) return "openai";
  if (key.includes("anthropic") || key.includes("claude")) return "anthropic";
  if (key.includes("google") || key.includes("gemini") || key.includes("antigravity") || key.includes("vertex")) return "gemini";
  if (key.includes("zai") || key.includes("zhipu") || key.includes("glm")) return "glm";
  if (key.includes("kimi") || key.includes("moonshot")) return "kimi";
  if (key.includes("alibaba") || key.includes("qwen") || key.includes("dashscope")) return "qwen";
  if (key.includes("deepseek")) return "deepseek";
  if (key.includes("mistral")) return "mistral";
  if (key.includes("minimax")) return "minimax";
  if (key.includes("xai") || key.includes("grok")) return "xai";
  if (key.includes("meta") || key.includes("llama")) return "meta";
  if (key.includes("aws") || key.includes("bedrock")) return "amazon";
  if (key.includes("cohere")) return "cohere";
  if (key.includes("baidu")) return "baidu";
  if (key.includes("bytedance") || key.includes("doubao")) return "bytedance";
  if (key.includes("xiaomi") || key.includes("mimo")) return "mimo";
  if (key.includes("stepfun")) return "stepfun";
  if (key.includes("ai21")) return "ai21";
  return null;
}

/** Crisp brand logo or icon tile for every login provider option. */
export function ProviderGlyph({ provider }: { provider: { id: string; name: string; storeCredentialsAs?: string | null } }) {
  const vendor = vendorKeyForProvider(provider.id, provider.storeCredentialsAs ?? null);
  if (vendor) {
    return (
      <span className="login-glyph" aria-hidden="true">
        <VendorLogo vendor={vendor} size={18} />
      </span>
    );
  }
  const key = `${provider.id} ${provider.name}`.toLowerCase();
  if (key.includes("github") || key.includes("copilot")) {
    return (
      <span className="login-glyph is-github" aria-hidden="true">
        <svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor">
          <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
        </svg>
      </span>
    );
  }
  if (key.includes("openrouter")) {
    return (
      <span className="login-glyph is-openrouter" aria-hidden="true">
        <GitBranch size={15} />
      </span>
    );
  }
  if (key.includes("cursor")) {
    return (
      <span className="login-glyph is-cursor" aria-hidden="true">
        <svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor">
          <path d="M3 1.5 13.5 7.2 8.7 8.8 7.1 13.6 3 1.5Z" />
        </svg>
      </span>
    );
  }
  if (key.includes("devin") || key.includes("windsurf")) {
    return (
      <span className="login-glyph is-devin" aria-hidden="true">
        <Sparkles size={15} />
      </span>
    );
  }
  if (key.includes("gitlab")) {
    return (
      <span className="login-glyph is-gitlab" aria-hidden="true">
        <svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor">
          <path d="M15.6 6.4 13.7.8a.4.4 0 0 0-.75 0L11.2 6H4.8L2.95.8a.4.4 0 0 0-.75 0L.4 6.4a.8.8 0 0 0 .29.9L8 12.6l7.31-5.3a.8.8 0 0 0 .29-.9Z" />
        </svg>
      </span>
    );
  }
  if (key.includes("cloudflare") || key.includes("coreweave") || key.includes("azure")) {
    return (
      <span className="login-glyph is-cloud" aria-hidden="true">
        <Cloud size={15} />
      </span>
    );
  }
  if (key.includes("ollama") || key.includes("local") || key.includes("factory") || key.includes("kilo")) {
    return (
      <span className="login-glyph is-local" aria-hidden="true">
        <Terminal size={15} />
      </span>
    );
  }
  if (key.includes("api key") || key.includes("api_key")) {
    return (
      <span className="login-glyph is-key" aria-hidden="true">
        <KeyRound size={15} />
      </span>
    );
  }
  return (
    <span className="login-glyph" aria-hidden="true">
      {key.includes("http") || key.includes("web") ? <Globe size={15} /> : <Cpu size={15} />}
    </span>
  );
}
const RETRY_MESSAGE = "Couldn't complete sign-in with that. Paste the address from your browser or the code it shows.";
const BROWSER_WAIT = "Waiting for you to finish in the browser…";

function cleanPromptLabel(message: string): string {
  return message.trim().replace(PRESS_KEY_SUFFIX, "").replace(/:$/, "");
}

function providerDetail(p: AuthProviderItem): string {
  if (!p.available) return "Unavailable in this environment";
  if (!p.sourceLabel) return "Not configured";
  if (p.sourceKind === "oauth") return `Signed in · ${p.sourceLabel}`;
  return `API key · ${p.sourceLabel}`;
}

function buildRootEntries(providers: AuthProviderItem[]): ProviderEntry[] {
  const groups = new Map<string, LoginGroupEntry>();
  const entries: ProviderEntry[] = [];
  for (const provider of providers) {
    if (!provider.loginGroup) {
      entries.push({ kind: "provider", provider });
      continue;
    }
    let group = groups.get(provider.loginGroup.title);
    if (!group) {
      group = {
        kind: "group",
        id: `group:${provider.loginGroup.title}`,
        title: provider.loginGroup.title,
        label: provider.loginGroup.label,
        members: [],
      };
      groups.set(provider.loginGroup.title, group);
      entries.push(group);
    }
    group.members.push(provider);
  }
  for (const group of groups.values()) {
    group.members.sort((a, b) => (a.loginGroup?.order ?? 0) - (b.loginGroup?.order ?? 0));
  }
  return entries.map((entry) =>
    entry.kind === "group" && entry.members.length === 1
      ? { kind: "provider", provider: entry.members[0] }
      : entry,
  );
}

function entryId(entry: ProviderEntry): string {
  return entry.kind === "group" ? entry.id : entry.provider.id;
}

function entryLead(entry: ProviderEntry): AuthProviderItem {
  if (entry.kind === "provider") return entry.provider;
  return entry.members.find((m) => m.authenticated) ?? entry.members[0];
}

function entrySearchText(entry: ProviderEntry): string {
  if (entry.kind === "provider") {
    const p = entry.provider;
    return `${p.name} ${p.id} ${p.sourceLabel ?? ""} ${p.authenticated ? "logged in signed in" : ""}`.toLowerCase();
  }
  return `${entry.label} ${entry.title} ${entry.members.map((m) => `${m.name} ${m.id}`).join(" ")}`.toLowerCase();
}

export function LoginDialog({ source }: { source: LoginSource }) {
  const instanceId = source.session.instanceId;
  const [providers, setProviders] = useState<AuthProviderItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [openGroupId, setOpenGroupId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [pickerNotice, setPickerNotice] = useState<string | null>(null);
  const [phase, setPhase] = useState<FlowPhase>({ stage: "picker" });
  const [inputValue, setInputValue] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [copiedTarget, setCopiedTarget] = useState<"code" | "url" | null>(null);

  const activeFlowIdRef = useRef<string | null>(null);
  const startingFlowRef = useRef(false);
  const bufferedEventsRef = useRef<AuthLoginEvent[]>([]);
  const openedUrlsRef = useRef<Set<string>>(new Set());
  const autoJumpedRef = useRef(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const promptInputRef = useRef<HTMLInputElement>(null);

  const applyLoginEvent = useCallback((ev: AuthLoginEvent) => {
    if (ev.kind === "auth") {
      if (ev.url && !openedUrlsRef.current.has(ev.url)) {
        openedUrlsRef.current.add(ev.url);
        openExternal(ev.url);
      }
      setPhase((prev) => {
        if (prev.stage !== "active") return prev;
        return {
          ...prev,
          auth: {
            url: ev.url,
            launchUrl: ev.launchUrl,
            instructions: ev.instructions,
            deviceCode: ev.deviceCode,
          },
        };
      });
      return;
    }

    if (ev.kind === "progress") {
      setPhase((prev) => {
        if (prev.stage !== "active") return prev;
        return { ...prev, progress: [...prev.progress, ev.message] };
      });
      return;
    }

    if (ev.kind === "prompt") {
      setInputValue("");
      setSubmitting(false);
      setPhase((prev) => {
        if (prev.stage !== "active") return prev;
        return {
          ...prev,
          prompt: {
            promptId: ev.promptId,
            message: ev.message,
            placeholder: ev.placeholder,
            secret: ev.secret,
            manualInput: ev.manualInput,
            riskAcknowledgement: Boolean(ev.riskAcknowledgement),
            error: ev.retry ? RETRY_MESSAGE : null,
          },
        };
      });
      return;
    }

    if (ev.kind === "prompt_closed") {
      setPhase((prev) => {
        if (prev.stage !== "active" || prev.prompt?.promptId !== ev.promptId) return prev;
        return { ...prev, prompt: null };
      });
      return;
    }

    if (ev.kind === "complete") {
      activeFlowIdRef.current = null;
      setPhase({
        stage: "done",
        providerId: ev.providerId,
        providerName: ev.providerName,
        identity: ev.identity,
        accessOff: ev.accessOff,
      });
      notify(
        "info",
        `Signed in to ${ev.providerName}`,
        ev.identity ? `Authenticated as ${ev.identity}.` : "Credentials saved.",
      );
      return;
    }

    if (ev.kind === "error") {
      activeFlowIdRef.current = null;
      setPhase((prev) => {
        const providerId = prev.stage === "active" ? prev.providerId : "";
        const providerName = prev.stage === "active" ? prev.providerName : "Provider";
        return {
          stage: "error",
          providerId,
          providerName,
          cancelled: ev.cancelled,
          message: ev.message,
        };
      });
    }
  }, []);

  useEffect(() => {
    return host.on("bridge.event", ({ instanceId: id, event }: { instanceId: string; event: BridgeEvent }) => {
      if (id !== instanceId || event.name !== "auth_login") return;
      if (startingFlowRef.current) {
        bufferedEventsRef.current.push(event);
        return;
      }
      if (!activeFlowIdRef.current || event.flowId !== activeFlowIdRef.current) return;
      applyLoginEvent(event);
    });
  }, [instanceId, applyLoginEvent]);

  const cancelActiveFlow = useCallback(() => {
    const flowId = activeFlowIdRef.current;
    if (!flowId) return;
    activeFlowIdRef.current = null;
    void bridgeCall(instanceId, "auth.login.cancel", { flowId }).catch(() => {});
  }, [instanceId]);

  useEffect(() => cancelActiveFlow, [cancelActiveFlow]);

  const loadProviders = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await bridgeCall<AuthProvidersResponse>(instanceId, "auth.providers", {});
      setProviders(res.providers ?? []);
    } catch (err) {
      setLoadError(describeError(err));
    } finally {
      setLoading(false);
    }
  }, [instanceId]);

  useEffect(() => {
    void loadProviders();
  }, [loadProviders]);

  const startLogin = useCallback(
    async (provider: AuthProviderItem) => {
      if (!provider.available) {
        setPickerNotice("Provider unavailable in this environment.");
        return;
      }
      setPickerNotice(null);
      setInputValue("");
      setSubmitting(false);
      openedUrlsRef.current.clear();
      bufferedEventsRef.current = [];
      startingFlowRef.current = true;
      setPhase({
        stage: "active",
        flowId: null,
        providerId: provider.id,
        providerName: provider.name,
        auth: null,
        answered: [],
        prompt: null,
        progress: [],
      });
      try {
        const started = await bridgeCall<{ flowId: string; providerId: string; providerName: string }>(
          instanceId,
          "auth.login.start",
          { providerId: provider.id },
        );
        activeFlowIdRef.current = started.flowId;
        startingFlowRef.current = false;
        setPhase((prev) => (prev.stage === "active" ? { ...prev, flowId: started.flowId, providerName: started.providerName } : prev));
        const buffered = bufferedEventsRef.current.filter((e) => e.flowId === started.flowId);
        bufferedEventsRef.current = [];
        for (const ev of buffered) applyLoginEvent(ev);
      } catch (err) {
        startingFlowRef.current = false;
        bufferedEventsRef.current = [];
        setPhase({
          stage: "error",
          providerId: provider.id,
          providerName: provider.name,
          cancelled: false,
          message: describeError(err),
        });
      }
    },
    [instanceId, applyLoginEvent],
  );

  // Direct `/login <provider>` jump on initial load.
  useEffect(() => {
    if (loading || autoJumpedRef.current || !source.initialProvider || providers.length === 0) return;
    autoJumpedRef.current = true;
    const needle = source.initialProvider.trim().toLowerCase();
    if (!needle) return;
    const exact = providers.find((p) => p.id.toLowerCase() === needle || p.name.toLowerCase() === needle);
    if (exact && exact.available) {
      void startLogin(exact);
      return;
    }
    const matches = providers.filter(
      (p) => p.available && (p.id.toLowerCase().includes(needle) || p.name.toLowerCase().includes(needle)),
    );
    if (matches.length === 1) {
      void startLogin(matches[0]);
      return;
    }
    setQuery(source.initialProvider.trim());
  }, [loading, providers, source.initialProvider, startLogin]);

  const rootEntries = useMemo(() => buildRootEntries(providers), [providers]);
  const openGroup = useMemo(
    () => rootEntries.find((e): e is LoginGroupEntry => e.kind === "group" && e.id === openGroupId) ?? null,
    [rootEntries, openGroupId],
  );
  const currentEntries = useMemo<ProviderEntry[]>(() => {
    if (openGroup) return openGroup.members.map((provider) => ({ kind: "provider", provider }));
    return rootEntries;
  }, [openGroup, rootEntries]);

  const visibleEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return currentEntries;
    return currentEntries.filter((entry) => entrySearchText(entry).includes(q));
  }, [currentEntries, query]);

  useEffect(() => {
    if (visibleEntries.length === 0) {
      setSelectedId(null);
      return;
    }
    if (!selectedId || !visibleEntries.some((e) => entryId(e) === selectedId)) {
      setSelectedId(entryId(visibleEntries[0]));
    }
  }, [visibleEntries, selectedId]);

  // Focus active prompt input whenever a prompt arrives.
  const activePromptId = phase.stage === "active" ? phase.prompt?.promptId ?? null : null;
  useEffect(() => {
    if (activePromptId) promptInputRef.current?.focus();
  }, [activePromptId]);

  const activateEntry = useCallback(
    (entry: ProviderEntry) => {
      if (entry.kind === "group") {
        setOpenGroupId(entry.id);
        setQuery("");
        setPickerNotice(null);
        searchInputRef.current?.focus();
        return;
      }
      void startLogin(entry.provider);
    },
    [startLogin],
  );

  const handleClose = useCallback(() => {
    cancelActiveFlow();
    closeModal();
  }, [cancelActiveFlow]);

  const handlePickerKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (visibleEntries.length === 0) return;
      e.preventDefault();
      const idx = visibleEntries.findIndex((entry) => entryId(entry) === selectedId);
      const delta = e.key === "ArrowDown" ? 1 : -1;
      const next = (idx + delta + visibleEntries.length) % visibleEntries.length;
      setSelectedId(entryId(visibleEntries[next]));
      setPickerNotice(null);
      return;
    }
    if (e.key === "Enter") {
      const current = visibleEntries.find((entry) => entryId(entry) === selectedId);
      if (current) {
        e.preventDefault();
        activateEntry(current);
      }
      return;
    }
    if (e.key === "Escape" && openGroup) {
      e.preventDefault();
      e.stopPropagation();
      setOpenGroupId(null);
      setQuery("");
      setPickerNotice(null);
    }
  };

  const handleSubmitPrompt = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (phase.stage !== "active" || !phase.flowId || !phase.prompt || submitting) return;
    const prompt = phase.prompt;
    const val = inputValue;
    setSubmitting(true);
    try {
      await bridgeCall(instanceId, "auth.login.respond", {
        flowId: phase.flowId,
        promptId: prompt.promptId,
        value: val,
      });
      setInputValue("");
      setPhase((prev) => {
        if (prev.stage !== "active" || prev.prompt?.promptId !== prompt.promptId) return prev;
        return {
          ...prev,
          answered: [
            ...prev.answered,
            {
              id: prompt.promptId,
              label: cleanPromptLabel(prompt.message),
              answer: prompt.secret ? "••••••••" : val.trim() || "—",
            },
          ],
          prompt: null,
        };
      });
    } catch (err) {
      notify("error", "Could not submit login input", describeError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const copyText = (text: string, target: "code" | "url") => {
    void navigator.clipboard.writeText(text).then(() => {
      setCopiedTarget(target);
      window.setTimeout(() => setCopiedTarget((cur) => (cur === target ? null : cur)), 1600);
    });
  };

  const returnToPicker = () => {
    cancelActiveFlow();
    setPhase({ stage: "picker" });
    setOpenGroupId(null);
    setPickerNotice(null);
    void loadProviders();
  };

  const selectedEntry = visibleEntries.find((e) => entryId(e) === selectedId) ?? null;

  const title =
    phase.stage === "picker"
      ? openGroup
        ? openGroup.title
        : "Sign in to a provider"
      : `Sign in to ${phase.providerName}`;

  const footer = (() => {
    if (phase.stage === "picker") {
      return (
        <div className="login-foot">
          {openGroup && (
            <button
              type="button"
              className="btn"
              onClick={() => {
                setOpenGroupId(null);
                setQuery("");
                setPickerNotice(null);
              }}
            >
              <ArrowLeft size={13} /> Back
            </button>
          )}
          <span className="login-foot-spacer" />
          <button type="button" className="btn" onClick={handleClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!selectedEntry || (selectedEntry.kind === "provider" && !selectedEntry.provider.available)}
            onClick={() => selectedEntry && activateEntry(selectedEntry)}
          >
            {selectedEntry?.kind === "group" ? "Continue" : "Sign in"}
          </button>
        </div>
      );
    }

    if (phase.stage === "active") {
      const hasPrompt = phase.prompt !== null;
      const authUrl = phase.auth?.url ?? null;
      return (
        <div className="login-foot">
          {hasPrompt && authUrl && (
            <button type="button" className="btn" onClick={() => openExternal(authUrl)}>
              <ExternalLink size={13} /> Open sign-in page
            </button>
          )}
          <span className="login-foot-spacer" />
          <button type="button" className="btn" onClick={returnToPicker}>
            Cancel
          </button>
          {hasPrompt ? (
            <button
              type="button"
              className="btn btn-primary"
              disabled={submitting}
              onClick={() => void handleSubmitPrompt()}
            >
              Continue
            </button>
          ) : (
            authUrl && (
              <button type="button" className="btn btn-primary" onClick={() => openExternal(authUrl)}>
                <ExternalLink size={13} /> Open sign-in page
              </button>
            )
          )}
        </div>
      );
    }

    if (phase.stage === "done") {
      return (
        <div className="login-foot">
          <button type="button" className="btn" onClick={returnToPicker}>
            Sign in to another
          </button>
          <span className="login-foot-spacer" />
          <button type="button" className="btn btn-primary" onClick={handleClose}>
            Done
          </button>
        </div>
      );
    }

    // error
    const retryTarget = providers.find((p) => p.id === phase.providerId);
    return (
      <div className="login-foot">
        <button type="button" className="btn" onClick={returnToPicker}>
          <ArrowLeft size={13} /> Providers
        </button>
        <span className="login-foot-spacer" />
        <button type="button" className="btn" onClick={handleClose}>
          Close
        </button>
        {retryTarget && retryTarget.available && (
          <button type="button" className="btn btn-primary" onClick={() => void startLogin(retryTarget)}>
            Try again
          </button>
        )}
      </div>
    );
  })();

  return (
    <Modal title={title} onClose={handleClose} width={660} footer={footer} className="login-modal">
      {phase.stage === "picker" && (
        <div className="login-picker" onKeyDown={handlePickerKeyDown}>
          <div className="login-search-wrap">
            <Search size={14} className="login-search-icon" />
            <input
              ref={searchInputRef}
              type="text"
              className="login-search"
              placeholder={openGroup ? `Search ${openGroup.label} methods…` : "Search providers…"}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setPickerNotice(null);
              }}
              autoFocus
            />
          </div>

          {loading && (
            <div className="login-loading">
              <Loader2 size={15} className="login-spin" />
              <span>Loading providers…</span>
            </div>
          )}

          {loadError && <p className="login-error-text">{loadError}</p>}

          {!loading && !loadError && visibleEntries.length === 0 && (
            <p className="login-empty">
              {providers.length === 0 ? "No sign-in methods available." : "No matching providers."}
            </p>
          )}

          {!loading && !loadError && visibleEntries.length > 0 && (
            <div className="login-list" role="listbox" aria-label="Providers">
              {visibleEntries.map((entry) => {
                const id = entryId(entry);
                const lead = entryLead(entry);
                const isSelected = id === selectedId;
                const disabled = entry.kind === "provider" && !entry.provider.available;
                const label = entry.kind === "group" ? entry.label : entry.provider.name;
                return (
                  <button
                    key={id}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={`login-row${isSelected ? " is-selected" : ""}${disabled ? " is-disabled" : ""}`}
                    onMouseEnter={() => setSelectedId(id)}
                    onClick={() => activateEntry(entry)}
                  >
                    <ProviderGlyph provider={lead} />
                    <span className="login-row-main">
                      <span className="login-row-name">{label}</span>
                      <span className={`login-row-detail${lead.authenticated ? " is-auth" : ""}`}>
                        <span className={`login-dot${lead.authenticated ? " is-auth" : ""}`} />
                        {providerDetail(lead)}
                      </span>
                    </span>
                    <span className="login-row-end">
                      {entry.kind === "group" ? (
                        <ChevronRight size={14} />
                      ) : isSelected && !disabled ? (
                        <span className="login-enter-hint">Enter ↵</span>
                      ) : null}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {pickerNotice && <p className="login-notice">{pickerNotice}</p>}
        </div>
      )}

      {phase.stage === "active" && (
        <div className="login-flow">
          {phase.auth && (
            <>
              <p className="login-lead">
                {phase.auth.deviceCode
                  ? "Enter this code on the sign-in page to connect your account."
                  : phase.auth.instructions
                    ? phase.auth.instructions
                    : "Continue in your browser. If it didn't open, open or copy the link below."}
              </p>

              {phase.auth.deviceCode && (
                <button
                  type="button"
                  className="login-code-pill"
                  title="Copy device code"
                  onClick={() => phase.auth?.deviceCode && copyText(phase.auth.deviceCode, "code")}
                >
                  <span className="login-code-value">{phase.auth.deviceCode}</span>
                  <span className="login-code-copy">
                    {copiedTarget === "code" ? <Check size={13} /> : <Copy size={13} />}
                    {copiedTarget === "code" ? "Copied" : "Copy"}
                  </span>
                </button>
              )}

              <div className="login-url-row">
                <Link2 size={14} className="login-url-icon" />
                <a
                  href={phase.auth.url}
                  className="login-url-text"
                  title={phase.auth.url}
                  onClick={(e) => {
                    e.preventDefault();
                    openExternal(phase.auth!.url);
                  }}
                >
                  {phase.auth.url}
                </a>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => copyText(phase.auth!.url, "url")}
                >
                  {copiedTarget === "url" ? "Copied" : "Copy"}
                </button>
              </div>

              {phase.auth.launchUrl && (
                <div className="login-shortcut">
                  <span className="login-shortcut-label">On this machine:</span>
                  <a
                    href={phase.auth.launchUrl}
                    className="login-shortcut-link"
                    onClick={(e) => {
                      e.preventDefault();
                      openExternal(phase.auth!.launchUrl!);
                    }}
                  >
                    {phase.auth.launchUrl}
                  </a>
                </div>
              )}
            </>
          )}

          {phase.answered.length > 0 && (
            <div className="login-answered">
              {phase.answered.map((item) => (
                <div key={item.id} className="login-answered-row">
                  <span className="login-answered-label">{item.label}</span>
                  <span className="login-answered-val">{item.answer}</span>
                </div>
              ))}
            </div>
          )}

          {phase.prompt && (
            <form className="login-prompt" onSubmit={(e) => void handleSubmitPrompt(e)}>
              <label className={`login-prompt-label${phase.prompt.riskAcknowledgement ? " is-warn" : ""}`}>
                {phase.prompt.riskAcknowledgement && <AlertTriangle size={14} className="login-warn-icon" />}
                <span>{cleanPromptLabel(phase.prompt.message)}</span>
              </label>
              <input
                ref={promptInputRef}
                type={phase.prompt.secret ? "password" : "text"}
                className="login-prompt-input"
                placeholder={phase.prompt.placeholder ?? ""}
                value={inputValue}
                onChange={(e) => setInputValue(e.target.value)}
                disabled={submitting}
                autoFocus
              />
              {phase.prompt.error && <p className="login-error-text">{phase.prompt.error}</p>}
            </form>
          )}

          <div className="login-stages">
            {phase.progress.map((msg, idx) => {
              const isLast = idx === phase.progress.length - 1;
              const isProblem = PROGRESS_PROBLEM.test(msg);
              const isLive = isLast && !phase.prompt && !isProblem;
              return (
                <div
                  key={`${idx}:${msg}`}
                  className={`login-stage${isProblem ? " is-warn" : isLive ? " is-live" : " is-done"}`}
                >
                  {isLive ? (
                    <Loader2 size={13} className="login-spin" />
                  ) : isProblem ? (
                    <AlertTriangle size={13} />
                  ) : (
                    <Check size={13} />
                  )}
                  <span>{msg}</span>
                </div>
              );
            })}

            {!phase.prompt && phase.progress.length === 0 && (
              <div className="login-stage is-live">
                <Loader2 size={13} className="login-spin" />
                <span>{phase.auth ? BROWSER_WAIT : `Starting sign-in for ${phase.providerName}…`}</span>
              </div>
            )}
          </div>
        </div>
      )}

      {phase.stage === "done" && (
        <div className="login-result is-success">
          <CheckCircle2 size={28} className="login-result-icon is-success" />
          <div className="login-result-body">
            <p className="login-result-title">
              Signed in to {phase.providerName}
              {phase.identity ? ` as ${phase.identity}` : ""}
            </p>
            <p className="login-result-sub">
              Credentials are saved and this session&apos;s available models have been refreshed.
            </p>
            {phase.accessOff && (
              <p className="login-warn-note">
                <AlertTriangle size={13} /> Account access appears restricted for this scope. Check your provider
                subscription settings if model calls fail.
              </p>
            )}
          </div>
        </div>
      )}

      {phase.stage === "error" && (
        <div className="login-result is-error">
          {phase.cancelled ? (
            <KeyRound size={24} className="login-result-icon is-muted" />
          ) : (
            <AlertTriangle size={24} className="login-result-icon is-error" />
          )}
          <div className="login-result-body">
            <p className="login-result-title">{phase.cancelled ? "Sign-in cancelled" : "Sign-in failed"}</p>
            <p className="login-result-sub">{phase.message}</p>
          </div>
        </div>
      )}
    </Modal>
  );
}
