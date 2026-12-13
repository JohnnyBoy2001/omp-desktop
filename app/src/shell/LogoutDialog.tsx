/** Native `/logout` modal — lists providers with stored credentials and removes selected accounts via the bridge. */
import { ArrowLeft, CheckCircle2, ChevronRight, Loader2, LogOut, Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { bridgeCall } from "../host";
import type { LoginSource } from "../state";
import { closeModal, describeError, notify } from "../state";
import { ProviderGlyph } from "./LoginDialog";
import { Modal } from "./Modal";

type LogoutAccount = {
  credentialId: number;
  label: string;
  detail: string;
  type: "oauth" | "api_key";
  active: boolean;
};

type LogoutProvider = {
  id: string;
  name: string;
  storeCredentialsAs: string;
  accounts: LogoutAccount[];
};

type LogoutRemoveResult = {
  removed: boolean;
  remainingSource: string | null;
  signOutError: string | null;
};

export function LogoutDialog({ source }: { source: LoginSource }) {
  const instanceId = source.session.instanceId;
  const [providers, setProviders] = useState<LogoutProvider[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [activeProviderId, setActiveProviderId] = useState<string | null>(null);
  const [busyAccountId, setBusyAccountId] = useState<number | null>(null);
  const [doneMessage, setDoneMessage] = useState<string | null>(null);
  const autoJumpedRef = useRef(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await bridgeCall<{ providers: LogoutProvider[] }>(instanceId, "auth.logout.list", {});
      setProviders(res.providers ?? []);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setLoading(false);
    }
  }, [instanceId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (loading || autoJumpedRef.current || !source.initialProvider || providers.length === 0) return;
    autoJumpedRef.current = true;
    const needle = source.initialProvider.trim().toLowerCase();
    if (!needle) return;
    const exact = providers.find(
      (p) => p.id.toLowerCase() === needle || p.storeCredentialsAs.toLowerCase() === needle || p.name.toLowerCase() === needle,
    );
    if (exact) {
      setActiveProviderId(exact.id);
      return;
    }
    const matches = providers.filter(
      (p) => p.id.toLowerCase().includes(needle) || p.name.toLowerCase().includes(needle),
    );
    if (matches.length === 1) {
      setActiveProviderId(matches[0].id);
      return;
    }
    setQuery(source.initialProvider.trim());
  }, [loading, providers, source.initialProvider]);

  const activeProvider = useMemo(
    () => providers.find((p) => p.id === activeProviderId) ?? null,
    [providers, activeProviderId],
  );

  const visibleProviders = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return providers;
    return providers.filter((p) => `${p.name} ${p.id}`.toLowerCase().includes(q));
  }, [providers, query]);

  useEffect(() => {
    if (visibleProviders.length === 0) {
      setSelectedId(null);
      return;
    }
    if (!selectedId || !visibleProviders.some((p) => p.id === selectedId)) {
      setSelectedId(visibleProviders[0].id);
    }
  }, [visibleProviders, selectedId]);

  const removeAccount = async (provider: LogoutProvider, account: LogoutAccount, localOnly = false) => {
    setBusyAccountId(account.credentialId);
    setError(null);
    try {
      const res = await bridgeCall<LogoutRemoveResult>(instanceId, "auth.logout.remove", {
        providerId: provider.id,
        credentialId: account.credentialId,
        localOnly,
      });
      if (!res.removed) {
        notify("info", "Logout skipped", `${account.label} is no longer stored for ${provider.name}.`);
      } else {
        const extra = res.remainingSource ? ` Still authenticated via ${res.remainingSource}.` : "";
        const msg = `Signed out ${account.label} from ${provider.name}.${extra}`;
        setDoneMessage(msg);
        notify("info", "Signed out", msg);
      }
      if (res.signOutError) {
        notify("error", "Upstream sign-out warning", `Local credential removed, but upstream revoke failed: ${res.signOutError}`);
      }
      await load();
      // If that was the last account for this provider, return to the provider list.
      if (provider.accounts.length <= 1) setActiveProviderId(null);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusyAccountId(null);
    }
  };

  const handlePickerKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (visibleProviders.length === 0) return;
      e.preventDefault();
      const idx = visibleProviders.findIndex((p) => p.id === selectedId);
      const next = (idx + (e.key === "ArrowDown" ? 1 : -1) + visibleProviders.length) % visibleProviders.length;
      setSelectedId(visibleProviders[next].id);
      return;
    }
    if (e.key === "Enter") {
      const cur = visibleProviders.find((p) => p.id === selectedId);
      if (cur) {
        e.preventDefault();
        setActiveProviderId(cur.id);
      }
    }
  };

  const title = activeProvider ? `Sign out of ${activeProvider.name}` : "Sign out of a provider";

  const footer = (
    <div className="login-foot">
      {activeProvider && (
        <button type="button" className="btn" onClick={() => setActiveProviderId(null)}>
          <ArrowLeft size={13} /> Providers
        </button>
      )}
      <span className="login-foot-spacer" />
      <button type="button" className="btn" onClick={closeModal}>
        Close
      </button>
      {!activeProvider && (
        <button
          type="button"
          className="btn btn-primary"
          disabled={!selectedId}
          onClick={() => selectedId && setActiveProviderId(selectedId)}
        >
          Manage accounts
        </button>
      )}
    </div>
  );

  return (
    <Modal title={title} onClose={closeModal} width={660} footer={footer} className="login-modal">
      {doneMessage && (
        <div className="logout-banner">
          <CheckCircle2 size={14} />
          <span>{doneMessage}</span>
        </div>
      )}

      {loading && (
        <div className="login-loading">
          <Loader2 size={15} className="login-spin" />
          <span>Loading stored credentials…</span>
        </div>
      )}

      {error && <p className="login-error-text">{error}</p>}

      {!loading && !activeProvider && (
        <div className="login-picker" onKeyDown={handlePickerKeyDown}>
          {providers.length > 0 && (
            <div className="login-search-wrap">
              <Search size={14} className="login-search-icon" />
              <input
                type="text"
                className="login-search"
                placeholder="Search signed-in providers…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                autoFocus
              />
            </div>
          )}

          {visibleProviders.length === 0 ? (
            <p className="login-empty">
              {providers.length === 0 ? "No stored provider credentials to sign out." : "No matching providers."}
            </p>
          ) : (
            <div className="login-list" role="listbox" aria-label="Signed-in providers">
              {visibleProviders.map((provider) => {
                const isSelected = provider.id === selectedId;
                const count = provider.accounts.length;
                return (
                  <button
                    key={provider.id}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={`login-row${isSelected ? " is-selected" : ""}`}
                    onMouseEnter={() => setSelectedId(provider.id)}
                    onClick={() => setActiveProviderId(provider.id)}
                  >
                    <ProviderGlyph provider={provider} />
                    <span className="login-row-main">
                      <span className="login-row-name">{provider.name}</span>
                      <span className="login-row-detail is-auth">
                        <span className="login-dot is-auth" />
                        {count === 1 ? provider.accounts[0].label : `${count} stored accounts`}
                      </span>
                    </span>
                    <span className="login-row-end">
                      <ChevronRight size={14} />
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {!loading && activeProvider && (
        <div className="logout-accounts">
          {activeProvider.accounts.map((account) => {
            const busy = busyAccountId === account.credentialId;
            return (
              <div key={account.credentialId} className="logout-account-row">
                <div className="logout-account-info">
                  <div className="logout-account-title">
                    <span>{account.label}</span>
                    {account.active && <span className="ins-pill is-active">Active</span>}
                  </div>
                  <span className="logout-account-detail">{account.detail}</span>
                </div>
                <div className="logout-account-actions">
                  {account.type === "oauth" && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy}
                      title="Remove only from local store without revoking upstream"
                      onClick={() => void removeAccount(activeProvider, account, true)}
                    >
                      Local only
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    disabled={busy}
                    onClick={() => void removeAccount(activeProvider, account, false)}
                  >
                    {busy ? <Loader2 size={12} className="login-spin" /> : <LogOut size={12} />}
                    Sign out
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </Modal>
  );
}
