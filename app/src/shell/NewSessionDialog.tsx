/** New Session: folder (picker or typed) + recent folders + profile (with its accounts' usage limits) ⇒ `pty.spawnOmp`. */
import { FolderOpen, FolderSearch, LoaderCircle } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { PreviousSession } from "../host";
import { inTauri } from "../host";
import { listProfiles, longPaths, pickFolder, tempFolder } from "../host/platform";
import {
  baseName,
  closeModal,
  cwdKey,
  describeError,
  fetchRecentSessions,
  fullUpdateRunning,
  launchSession,
  refreshUsageLimits,
  selectedLiveSession,
  useHostStatus,
  useLiveSessions,
  useUpdates,
  useUsageLimits,
} from "../state";
import { Modal } from "./Modal";
import { ProfileAccountsTable, TICK_MS } from "./UsageLimitsTab";
import { shortPath } from "./format";
import { profileLimits } from "./profileLimits";

const MAX_RECENT = 8;
// Shown on the OS temp folder's row, which is always listed (appended when not among the recents).
const TEMP_BADGE = "temp";

type Recent = { cwd: string; profile: string; at: number };

/**
 * The profile's accounts and their 5-hour/7-day windows, only when one of them has such a limit (re-read on open and on
 * reconnect; hidden while disconnected or after a failed read, so a stale result never passes for current).
 */
function ProfileLimits({ profile }: { profile: string }) {
  const connected = useHostStatus().state === "connected";
  const { result, loading, error } = useUsageLimits();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (connected) void refreshUsageLimits();
  }, [connected]);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), TICK_MS);
    return () => window.clearInterval(timer);
  }, []);
  const accounts = connected && !error ? profileLimits(result, profile) : null;
  if (!accounts) return connected && loading ? <div className="st-hint">Loading usage limits…</div> : null;
  return (
    <>
      <div className="ns-label">Usage limits</div>
      <ProfileAccountsTable accounts={accounts} now={now} />
    </>
  );
}

export function NewSessionDialog() {
  const live = useLiveSessions();
  const externalLaunch = useUpdates((s) => fullUpdateRunning(s.run));
  const [history, setHistory] = useState<PreviousSession[]>([]);
  const [profiles, setProfiles] = useState<string[]>(["default"]);
  const [cwd, setCwd] = useState(() => {
    const current = selectedLiveSession();
    return current?.bridge?.cwd ?? current?.cwd ?? "";
  });
  const [profile, setProfile] = useState("default");
  // Until the user picks one, the profile follows the folder (its most recent session's profile, else default).
  const [profileTouched, setProfileTouched] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);
  // 8.3 aliases (`C:\Users\LONGNA~1\…`) → long spelling, so one folder is listed once.
  const [longForms, setLongForms] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [temp, setTemp] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    listProfiles()
      .then((list) => !cancelled && setProfiles(list.length ? list : ["default"]))
      .catch(() => {});
    fetchRecentSessions()
      .then((items) => !cancelled && setHistory(items))
      .catch(() => {});
    tempFolder()
      .then((dir) => !cancelled && setTemp(dir))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const aliases = useMemo(
    () => [...new Set([...live.map((s) => s.bridge?.cwd ?? s.cwd), ...history.map((h) => h.cwd)])].filter((c) => c.includes("~")),
    [live, history],
  );
  useEffect(() => {
    const missing = aliases.filter((c) => !longForms.has(c));
    if (!missing.length) return;
    let cancelled = false;
    longPaths(missing)
      .then((resolved) => {
        if (cancelled) return;
        setLongForms((prev) => new Map([...prev, ...missing.map((c, i) => [c, resolved[i] ?? c] as const)]));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [aliases, longForms]);
  const canonical = useCallback((path: string) => longForms.get(path) ?? path, [longForms]);

  const recents = useMemo(() => {
    const all: Recent[] = [
      ...live.map((s) => ({ cwd: canonical(s.bridge?.cwd ?? s.cwd), profile: s.profile, at: s.startedAt })),
      ...history.map((h) => ({ cwd: canonical(h.cwd), profile: h.profile, at: h.mtime })),
    ].sort((a, b) => b.at - a.at);
    const seen = new Set<string>();
    const out: Recent[] = [];
    for (const r of all) {
      const key = cwdKey(r.cwd);
      if (!r.cwd || seen.has(key)) continue;
      seen.add(key);
      out.push(r);
      if (out.length >= MAX_RECENT) break;
    }
    return out;
  }, [live, history, canonical]);
  const tempKey = temp ? cwdKey(temp) : null;
  // Recents plus the temp folder (default profile) when it is not already one of them; prefill still uses `recents`.
  const rows = useMemo(
    () => (temp && !recents.some((r) => cwdKey(r.cwd) === tempKey) ? [...recents, { cwd: temp, profile: "default", at: 0 }] : recents),
    [recents, temp, tempKey],
  );
  const cwdMatch = cwdKey(canonical(cwd.trim()));

  // Profiles also include any seen in sessions (e.g. created after the directory scan).
  const profileOptions = useMemo(() => {
    const set = new Set(profiles);
    for (const r of recents) set.add(r.profile);
    return [...set];
  }, [profiles, recents]);

  // Prefill with the most recent folder until the user edits the field.
  useEffect(() => {
    if (!touched && !cwd && recents[0]) setCwd(recents[0].cwd);
  }, [touched, cwd, recents]);

  useEffect(() => {
    if (profileTouched) return;
    setProfile(recents.find((r) => cwdKey(r.cwd) === cwdMatch)?.profile ?? "default");
  }, [profileTouched, recents, cwdMatch]);

  const browse = async () => {
    const picked = await pickFolder(cwd || undefined).catch((err) => {
      setError(describeError(err));
      return null;
    });
    if (picked) setCwd(picked);
  };

  const start = async () => {
    const target = cwd.trim();
    if (!target) {
      setError("Choose a folder for the session.");
      return;
    }
    setStarting(true);
    setError(null);
    try {
      await launchSession({ cwd: target, profile });
      closeModal();
    } catch (err) {
      setError(describeError(err));
      setStarting(false);
    }
  };

  return (
    <Modal
      title="New session"
      onClose={closeModal}
      width={560}
      footer={
        <>
          <button type="button" className="btn" onClick={closeModal}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" disabled={starting || !cwd.trim()} onClick={() => void start()}>
            {starting && <LoaderCircle size={14} className="spin" />}
            Start session
          </button>
        </>
      }
    >
      <form
        className="ns-form"
        onSubmit={(e) => {
          e.preventDefault();
          void start();
        }}
      >
        {externalLaunch && (
          <div className="st-hint">An OMP Desktop update is in progress: this session opens in its own terminal window.</div>
        )}
        <label className="ns-label" htmlFor="ns-cwd">
          Folder
        </label>
        <div className="ns-row">
          <input
            id="ns-cwd"
            className="field ns-cwd"
            value={cwd}
            spellCheck={false}
            placeholder="C:\path\to\project"
            onChange={(e) => {
              setTouched(true);
              setCwd(e.target.value);
            }}
            autoFocus
          />
          <button type="button" className="btn" onClick={() => void browse()} disabled={!inTauri} title={inTauri ? "Choose folder" : "Folder picker needs the desktop app"}>
            <FolderSearch size={14} />
            Browse…
          </button>
        </div>
        {rows.length > 0 && (
          <>
            <div className="ns-label">Recent folders</div>
            <div className="ns-recents">
              {rows.map((r) => (
                <button
                  type="button"
                  key={cwdKey(r.cwd)}
                  className={`ns-recent${cwdKey(r.cwd) === cwdMatch ? " is-active" : ""}`}
                  title={r.cwd}
                  onClick={() => {
                    setCwd(r.cwd);
                    setProfile(r.profile);
                    setProfileTouched(false);
                  }}
                  onDoubleClick={() => void start()}
                >
                  <FolderOpen size={14} className="faint" />
                  <span className="ns-recent-name">{baseName(r.cwd)}</span>
                  <span className="ns-recent-path faint">{shortPath(r.cwd)}</span>
                  {r.profile !== "default" && <span className="badge">{r.profile}</span>}
                  {cwdKey(r.cwd) === tempKey && <span className="badge">{TEMP_BADGE}</span>}
                </button>
              ))}
            </div>
          </>
        )}
        <label className="ns-label" htmlFor="ns-profile">
          Profile
        </label>
        <select
          id="ns-profile"
          className="field"
          value={profile}
          onChange={(e) => {
            setProfileTouched(true);
            setProfile(e.target.value);
          }}
        >
          {profileOptions.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
        <ProfileLimits profile={profile} />
        {error && <div className="ns-error">{error}</div>}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}
