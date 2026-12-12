//! OMP auth broker awareness: which profiles use a shared credential broker (`omp auth-broker
//! serve`), `GET /v1/healthz` probes, starting the `OMP Auth Broker` scheduled task before a
//! launch that needs a broker that is down, and the periodic status pushed to GUIs
//! (`broker.status`).

use std::collections::HashMap;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Notify;
use yaml_rust2::yaml::Hash;
use yaml_rust2::{Yaml, YamlLoader};

use crate::hub::{HostConfig, Hub, valid_profile};
use crate::ptys::now_ms;

/// Environment override of every profile's broker URL (omp's own precedence).
pub const URL_ENV: &str = "OMP_AUTH_BROKER_URL";
/// Broker the status indicator watches when the `authBrokerUrl` setting is absent.
pub const DEFAULT_URL: &str = "http://127.0.0.1:8765";
/// Windows scheduled task that owns the local broker process.
pub const TASK_NAME: &str = "OMP Auth Broker";
/// omp reads the first of these that exists in the profile's agent dir.
const CONFIG_FILES: [&str; 2] = ["config.yml", "config.yaml"];

/// One probe's deadline. A refused loopback connect takes about 2 s on Windows (SYN retries).
const PROBE_TIMEOUT: Duration = Duration::from_millis(2500);
/// After starting the task, a launch waits up to this long for the broker to answer. The task's
/// supervisor needs about 5-10 s to bring the broker up, and an omp whose broker is down (and has
/// no fresh snapshot cache) fails at startup, so waiting beats launching into that failure.
const START_WAIT: Duration = Duration::from_secs(15);
const START_POLL: Duration = Duration::from_millis(250);
/// A failed start is not retried for this long; launches in between only probe.
const START_COOLDOWN: Duration = Duration::from_secs(60);
/// A launch reuses a probe of the same URL younger than this (bursts such as a restore).
const PROBE_REUSE: Duration = Duration::from_secs(3);
/// Status poll interval while a GUI is connected.
const STATUS_INTERVAL: Duration = Duration::from_secs(15);
const SCHTASKS_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_RESPONSE: usize = 16 * 1024;

/// `broker.status` payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrokerStatus {
    /// `authBrokerMonitor` setting (default true). When false nothing is probed.
    pub enabled: bool,
    /// Watched URL: `authBrokerUrl` setting, else [`DEFAULT_URL`].
    pub url: String,
    /// `null` until the first probe (and while disabled).
    pub reachable: Option<bool>,
    /// Broker version from a healthy probe.
    pub version: Option<String>,
    /// Epoch ms of the last probe.
    pub checked_at: Option<u64>,
    /// Why the last probe failed.
    pub error: Option<String>,
    /// Profiles whose launches use a broker, with the URL each resolves to.
    pub profiles: Vec<ProfileBroker>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ProfileBroker {
    pub profile: String,
    pub url: String,
}

impl Default for BrokerStatus {
    fn default() -> BrokerStatus {
        BrokerStatus {
            enabled: true,
            url: DEFAULT_URL.to_owned(),
            reachable: None,
            version: None,
            checked_at: None,
            error: None,
            profiles: Vec::new(),
        }
    }
}

/// Outcome of one healthz probe.
#[derive(Debug, Clone)]
struct Probe {
    at: Instant,
    checked_at: u64,
    /// Ok(version) when healthy.
    result: Result<Option<String>, String>,
}

/// Broker state owned by the hub.
#[derive(Default)]
pub struct Broker {
    status: Mutex<BrokerStatus>,
    wake: Notify,
    /// Serializes pre-launch checks; per normalized URL: last probe and last failed start.
    launches: tokio::sync::Mutex<HashMap<String, LaunchState>>,
}

#[derive(Default)]
struct LaunchState {
    last_probe: Option<Probe>,
    start_failed: Option<Instant>,
}

impl Broker {
    pub fn status(&self) -> BrokerStatus {
        self.status
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Re-probe now (GUI connected, settings changed).
    pub fn wake(&self) {
        self.wake.notify_one();
    }

    fn publish(&self, hub: &Hub, status: BrokerStatus) {
        let mut current = self.status.lock().unwrap_or_else(|e| e.into_inner());
        if *current == status {
            return;
        }
        *current = status.clone();
        drop(current);
        hub.emit(
            "broker.status",
            serde_json::to_value(status).unwrap_or(Value::Null),
        );
    }

    /// A pre-launch probe of the watched URL updates the published status too.
    fn observe(&self, hub: &Hub, url: &str, probe: &Probe) {
        let mut status = self.status();
        if !status.enabled || !same_url(&status.url, url) {
            return;
        }
        apply_probe(&mut status, probe);
        self.publish(hub, status);
    }
}

fn apply_probe(status: &mut BrokerStatus, probe: &Probe) {
    status.checked_at = Some(probe.checked_at);
    match &probe.result {
        Ok(version) => {
            status.reachable = Some(true);
            status.version = version.clone();
            status.error = None;
        }
        Err(err) => {
            status.reachable = Some(false);
            status.version = None;
            status.error = Some(err.clone());
        }
    }
}

// ── profile configuration ─────────────────────────────────────────────────────────────────

/// `<base>/agent` for `default`, else `<base>/profiles/<name>/agent` (omp's profile layout).
pub fn agent_dir(base_config_root: &Path, profile: &str) -> PathBuf {
    if profile == "default" {
        base_config_root.join("agent")
    } else {
        base_config_root
            .join("profiles")
            .join(profile)
            .join("agent")
    }
}

/// `default` plus every `<base>/profiles/<name>` with an `agent` dir and a valid name, sorted.
pub fn list_profiles(base_config_root: &Path) -> Vec<String> {
    let mut named: Vec<String> = std::fs::read_dir(base_config_root.join("profiles"))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|name| name != "default" && valid_profile(name))
        .filter(|name| agent_dir(base_config_root, name).is_dir())
        .collect();
    named.sort();
    let mut all = vec!["default".to_owned()];
    all.extend(named);
    all
}

/// The broker URL an omp launch connects to, by omp's precedence (`resolveAuthBrokerConfig`):
/// `OMP_AUTH_BROKER_URL` when non-empty, else `auth.broker.url` of the first existing
/// `config.yml`/`config.yaml` in `agent_dir` (nested `auth: broker: url:` or the literal dotted
/// key; nested wins). A config value that names an environment variable resolves to its value; a
/// `!command` value is not run and counts as no broker. `env` reads the launch environment.
/// `Err` = the config file is unreadable or not a YAML mapping (omp itself refuses to start).
pub fn profile_broker_url(
    agent_dir: &Path,
    env: &dyn Fn(&str) -> Option<String>,
) -> Result<Option<String>, String> {
    if let Some(url) = env(URL_ENV).filter(|v| !v.is_empty()) {
        return Ok(Some(url));
    }
    for name in CONFIG_FILES {
        let path = agent_dir.join(name);
        let text = match std::fs::read_to_string(&path) {
            Ok(text) => text,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(err) => return Err(format!("{}: {err}", path.display())),
        };
        let raw = config_url(&text).map_err(|err| format!("{}: {err}", path.display()))?;
        return Ok(raw.and_then(|raw| resolve_value(&raw, env)));
    }
    Ok(None)
}

/// `auth.broker.url` of a config file's text (`None` when absent or not a string).
fn config_url(text: &str) -> Result<Option<String>, String> {
    let docs = YamlLoader::load_from_str(text).map_err(|e| format!("invalid YAML: {e}"))?;
    match docs.into_iter().next() {
        None | Some(Yaml::Null) => Ok(None),
        Some(Yaml::Hash(root)) => Ok(match dotted(&root, "auth.broker.url") {
            Some(Yaml::String(s)) => Some(s.clone()),
            _ => None,
        }),
        Some(_) => Err("must contain a YAML mapping".to_owned()),
    }
}

/// omp's `readDottedValue`: walk the nested path; when a segment is missing or a parent is not a
/// mapping, fall back to the literal dotted key at the root.
fn dotted<'a>(root: &'a Hash, key: &str) -> Option<&'a Yaml> {
    let literal = || root.get(&Yaml::String(key.to_owned()));
    let mut current = root;
    let mut segments = key.split('.').peekable();
    while let Some(segment) = segments.next() {
        let Some(value) = current.get(&Yaml::String(segment.to_owned())) else {
            return literal();
        };
        if segments.peek().is_none() {
            return Some(value);
        }
        match value {
            Yaml::Hash(next) => current = next,
            _ => return literal(),
        }
    }
    None
}

/// omp's default config-value resolver: `!command` stays unresolved, a variable name resolves to
/// its value, anything else is literal.
fn resolve_value(raw: &str, env: &dyn Fn(&str) -> Option<String>) -> Option<String> {
    if raw.starts_with('!') {
        return None;
    }
    let named = (!raw.contains(['=', '\0']))
        .then(|| env(raw))
        .flatten()
        .filter(|v| !v.is_empty());
    Some(named.unwrap_or_else(|| raw.to_owned())).filter(|v| !v.is_empty())
}

/// Environment lookup as an omp launch of this host sees it: a test host removes every
/// `OMP_*`/`PI_*` variable from launches (`hub::omp_env_remove`).
pub fn launch_env(cfg: &HostConfig) -> impl Fn(&str) -> Option<String> + use<> {
    let scrubbed = cfg.args.test_spawn_dir.is_some();
    move |key: &str| {
        let upper = key.to_ascii_uppercase();
        if scrubbed && (upper.starts_with("OMP_") || upper.starts_with("PI_")) {
            return None;
        }
        std::env::var(key).ok()
    }
}

/// Every profile that uses a broker, with its URL (unreadable configs are skipped).
fn broker_profiles(
    base_config_root: &Path,
    env: &dyn Fn(&str) -> Option<String>,
) -> Vec<ProfileBroker> {
    list_profiles(base_config_root)
        .into_iter()
        .filter_map(|profile| {
            let dir = agent_dir(base_config_root, &profile);
            match profile_broker_url(&dir, env) {
                Ok(Some(url)) => Some(ProfileBroker { profile, url }),
                Ok(None) => None,
                Err(err) => {
                    tracing::debug!(profile, %err, "auth broker config unreadable");
                    None
                }
            }
        })
        .collect()
}

/// URL equality for matching a launch to the watched broker: trailing slashes and ASCII case
/// ignored.
fn same_url(a: &str, b: &str) -> bool {
    a.trim()
        .trim_end_matches('/')
        .eq_ignore_ascii_case(b.trim().trim_end_matches('/'))
}

/// Per-URL key of the pre-launch bookkeeping and of `usage.accounts` credential stores (same
/// equivalence as [`same_url`]).
pub(crate) fn url_key(url: &str) -> String {
    url.trim().trim_end_matches('/').to_ascii_lowercase()
}

// ── healthz ───────────────────────────────────────────────────────────────────────────────

/// Where `GET <url>/v1/healthz` goes. Only `http://` URLs are probed.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Target {
    host: String,
    port: u16,
    /// `Host` header value.
    authority: String,
    /// Request path: the URL's path prefix + `/v1/healthz`.
    path: String,
    loopback: bool,
}

impl Target {
    fn parse(url: &str) -> Result<Target, String> {
        let url = url.trim();
        let rest = url
            .get(..7)
            .filter(|scheme| scheme.eq_ignore_ascii_case("http://"))
            .map(|_| &url[7..])
            .ok_or_else(|| "only http:// broker URLs are probed".to_owned())?;
        let rest = rest.split(['?', '#']).next().unwrap_or_default();
        let (authority, prefix) = rest.split_once('/').unwrap_or((rest, ""));
        let authority = authority.rsplit_once('@').map_or(authority, |(_, a)| a);
        let bad = || format!("invalid broker URL {url}");
        let (host, port) = match authority.strip_prefix('[') {
            Some(v6) => {
                let (host, after) = v6.split_once(']').ok_or_else(bad)?;
                (host, after.strip_prefix(':'))
            }
            None => match authority.rsplit_once(':') {
                Some((host, port)) => (host, Some(port)),
                None => (authority, None),
            },
        };
        let port = match port {
            Some(p) => p.parse::<u16>().map_err(|_| bad())?,
            None => 80,
        };
        if host.is_empty() {
            return Err(bad());
        }
        let prefix = prefix.trim_matches('/');
        let path = if prefix.is_empty() {
            "/v1/healthz".to_owned()
        } else {
            format!("/{prefix}/v1/healthz")
        };
        let loopback = host.eq_ignore_ascii_case("localhost")
            || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback());
        Ok(Target {
            host: host.to_owned(),
            port,
            authority: authority.to_owned(),
            path,
            loopback,
        })
    }
}

async fn probe_url(url: &str) -> Probe {
    let result = match Target::parse(url) {
        Ok(target) => healthz(&target, PROBE_TIMEOUT).await,
        Err(err) => Err(err),
    };
    Probe {
        at: Instant::now(),
        checked_at: now_ms(),
        result,
    }
}

/// `GET /v1/healthz` → the broker version (`Ok(None)` when it reports none).
async fn healthz(target: &Target, timeout: Duration) -> Result<Option<String>, String> {
    let exchange = async {
        let mut stream = tokio::net::TcpStream::connect((target.host.as_str(), target.port))
            .await
            .map_err(|e| match e.kind() {
                std::io::ErrorKind::ConnectionRefused => "connection refused".to_owned(),
                _ => format!("connect failed: {e}"),
            })?;
        let request = format!(
            "GET {} HTTP/1.1\r\nHost: {}\r\nAccept: application/json\r\nConnection: close\r\n\r\n",
            target.path, target.authority
        );
        stream
            .write_all(request.as_bytes())
            .await
            .map_err(|e| format!("send failed: {e}"))?;
        let mut response = Vec::with_capacity(512);
        let mut chunk = [0u8; 2048];
        loop {
            let n = stream
                .read(&mut chunk)
                .await
                .map_err(|e| format!("read failed: {e}"))?;
            if n == 0 {
                break;
            }
            response.extend_from_slice(&chunk[..n]);
            if response.len() > MAX_RESPONSE {
                return Err("healthz response too large".to_owned());
            }
            if response_complete(&response) {
                break;
            }
        }
        parse_healthz(&response)
    };
    tokio::time::timeout(timeout, exchange)
        .await
        .unwrap_or_else(|_| Err(format!("no answer within {:.1} s", timeout.as_secs_f32())))
}

/// Split at the end of the HTTP head.
fn split_head(raw: &[u8]) -> Option<(&str, &[u8])> {
    let end = raw.windows(4).position(|w| w == b"\r\n\r\n")?;
    let head = std::str::from_utf8(&raw[..end]).ok()?;
    Some((head, &raw[end + 4..]))
}

fn header<'a>(head: &'a str, name: &str) -> Option<&'a str> {
    head.split("\r\n").skip(1).find_map(|line| {
        let (key, value) = line.split_once(':')?;
        key.trim().eq_ignore_ascii_case(name).then(|| value.trim())
    })
}

fn is_chunked(head: &str) -> bool {
    header(head, "transfer-encoding").is_some_and(|v| v.to_ascii_lowercase().contains("chunked"))
}

/// Whether the whole response arrived (servers may keep the connection open regardless of
/// `Connection: close`).
fn response_complete(raw: &[u8]) -> bool {
    let Some((head, body)) = split_head(raw) else {
        return false;
    };
    if is_chunked(head) {
        return dechunk(body).is_some();
    }
    match header(head, "content-length").and_then(|v| v.parse::<usize>().ok()) {
        Some(len) => body.len() >= len,
        None => false,
    }
}

/// A complete chunked body, decoded; `None` while incomplete or malformed.
fn dechunk(mut body: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let line_end = body.windows(2).position(|w| w == b"\r\n")?;
        let size_text = std::str::from_utf8(&body[..line_end]).ok()?;
        let size_text = size_text.split(';').next()?.trim();
        let size = usize::from_str_radix(size_text, 16).ok()?;
        body = &body[line_end + 2..];
        if size == 0 {
            return Some(out);
        }
        if body.len() < size + 2 {
            return None;
        }
        out.extend_from_slice(&body[..size]);
        body = &body[size + 2..];
    }
}

/// A healthz HTTP response → the broker version. Healthy = status 200 with a JSON body whose
/// `ok` is `true` (omp's `HealthzResponse {ok, version?}`).
fn parse_healthz(raw: &[u8]) -> Result<Option<String>, String> {
    let (head, body) = split_head(raw).ok_or_else(|| "malformed HTTP response".to_owned())?;
    let status = head
        .split("\r\n")
        .next()
        .filter(|line| line.starts_with("HTTP/"))
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| "malformed HTTP response".to_owned())?;
    if status != 200 {
        return Err(format!("healthz returned HTTP {status}"));
    }
    let decoded;
    let body = if is_chunked(head) {
        decoded = dechunk(body).ok_or_else(|| "truncated healthz body".to_owned())?;
        &decoded[..]
    } else {
        match header(head, "content-length").and_then(|v| v.parse::<usize>().ok()) {
            Some(len) if body.len() >= len => &body[..len],
            Some(_) => return Err("truncated healthz body".to_owned()),
            None => body,
        }
    };
    let json: Value =
        serde_json::from_slice(body).map_err(|_| "healthz body is not JSON".to_owned())?;
    if json.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err("healthz reports ok: false".to_owned());
    }
    Ok(json
        .get("version")
        .and_then(Value::as_str)
        .map(str::to_owned))
}

// ── starting the broker ───────────────────────────────────────────────────────────────────

/// `schtasks /Run /TN "OMP Auth Broker"` (no console window).
async fn run_task() -> Result<(), String> {
    let system_root = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
    let exe = PathBuf::from(system_root)
        .join("System32")
        .join("schtasks.exe");
    let mut cmd = tokio::process::Command::new(exe);
    cmd.args(["/Run", "/TN", TASK_NAME])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = tokio::time::timeout(SCHTASKS_TIMEOUT, cmd.output())
        .await
        .map_err(|_| "schtasks timed out".to_owned())?
        .map_err(|e| format!("schtasks failed to start: {e}"))?;
    if out.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&out.stderr);
    let reason = stderr
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("exit code {:?}", out.status.code()));
    Err(reason)
}

/// Before an omp launch of `profile`: when it uses a broker that does not answer `healthz`, start
/// the scheduled task once (local URLs only; not again within a minute of a failed start) and wait
/// up to 15 s for it. The launch then proceeds either way; if the broker is still down a
/// `broker.warning` event tells the GUIs. Profiles without a broker return at once.
pub async fn before_launch(hub: &Arc<Hub>, profile: &str) {
    if !valid_profile(profile) {
        return; // the launch itself reports it
    }
    let dir = agent_dir(&hub.cfg.base_config_root, profile);
    let url = match profile_broker_url(&dir, &launch_env(&hub.cfg)) {
        Ok(Some(url)) => url,
        Ok(None) => return,
        Err(err) => {
            tracing::warn!(profile, %err, "auth broker config unreadable; not checking the broker");
            return;
        }
    };
    let target = match Target::parse(&url) {
        Ok(target) => target,
        Err(err) => {
            tracing::info!(profile, %err, "auth broker not checked before launch");
            return;
        }
    };
    let mut launches = hub.broker.launches.lock().await;
    let state = launches.entry(url_key(&url)).or_default();
    let probe = match state
        .last_probe
        .as_ref()
        .filter(|p| p.at.elapsed() < PROBE_REUSE)
    {
        Some(recent) => recent.clone(),
        None => {
            let fresh = probe_url(&url).await;
            hub.broker.observe(hub, &url, &fresh);
            fresh
        }
    };
    state.last_probe = Some(probe.clone());
    let Err(down) = probe.result else {
        state.start_failed = None;
        return;
    };
    let problem = if !target.loopback {
        format!("{down}; it is not a local broker, so OMP Desktop did not start it")
    } else if state
        .start_failed
        .is_some_and(|at| at.elapsed() < START_COOLDOWN)
    {
        format!("{down}; scheduled task \"{TASK_NAME}\" was already started less than a minute ago")
    } else {
        tracing::info!(profile, url, %down, "auth broker down; starting its scheduled task");
        match run_task().await {
            Err(err) => {
                state.start_failed = Some(Instant::now());
                format!("{down}; starting scheduled task \"{TASK_NAME}\" failed: {err}")
            }
            Ok(()) => {
                // New probes start until the deadline; each keeps its full timeout so the
                // reported cause stays accurate (a refused loopback connect takes ~2 s).
                let deadline = Instant::now() + START_WAIT;
                let last = loop {
                    tokio::time::sleep(START_POLL).await;
                    let probe = Probe {
                        result: healthz(&target, PROBE_TIMEOUT).await,
                        at: Instant::now(),
                        checked_at: now_ms(),
                    };
                    hub.broker.observe(hub, &url, &probe);
                    state.last_probe = Some(probe.clone());
                    match probe.result {
                        Ok(_) => {
                            tracing::info!(profile, url, "auth broker came up");
                            state.start_failed = None;
                            return;
                        }
                        Err(err) if Instant::now() >= deadline => break err,
                        Err(_) => {}
                    }
                };
                state.start_failed = Some(Instant::now());
                format!(
                    "{last}; still down {} s after starting scheduled task \"{TASK_NAME}\"",
                    START_WAIT.as_secs()
                )
            }
        }
    };
    drop(launches);
    tracing::warn!(
        profile,
        url,
        problem,
        "launching omp while its auth broker is down"
    );
    hub.emit(
        "broker.warning",
        json!({
            "profile": profile,
            "url": url,
            "message": format!(
                "Auth broker {url} is unreachable ({problem}). The session was started anyway \
                 and cannot use the shared credentials until the broker runs."
            ),
        }),
    );
}

// ── status poller ─────────────────────────────────────────────────────────────────────────

/// Polls the watched broker every 15 s while a GUI is connected (and on [`Broker::wake`]),
/// publishing `broker.status` when it changed.
pub async fn run(hub: Arc<Hub>) {
    let mut shutdown = hub.shutdown.subscribe();
    loop {
        if hub.gui_connected() {
            refresh(&hub).await;
        }
        tokio::select! {
            _ = tokio::time::sleep(STATUS_INTERVAL) => {}
            _ = hub.broker.wake.notified() => {}
            _ = shutdown.changed() => return,
        }
    }
}

async fn refresh(hub: &Arc<Hub>) {
    let enabled = hub.settings.auth_broker_monitor();
    let url = hub
        .settings
        .auth_broker_url()
        .unwrap_or_else(|| DEFAULT_URL.to_owned());
    let base = hub.cfg.base_config_root.clone();
    let env = launch_env(&hub.cfg);
    let profiles = tokio::task::spawn_blocking(move || broker_profiles(&base, &env))
        .await
        .unwrap_or_default();
    let mut status = BrokerStatus {
        enabled,
        url,
        reachable: None,
        version: None,
        checked_at: None,
        error: None,
        profiles,
    };
    if enabled {
        let probe = probe_url(&status.url).await;
        apply_probe(&mut status, &probe);
    }
    hub.broker.publish(hub, status);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::restore::tests::TempDir;

    fn env_of(vars: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let vars: HashMap<String, String> = vars
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        move |key: &str| vars.get(key).cloned()
    }

    fn agent(tmp: &TempDir, files: &[(&str, &str)]) -> PathBuf {
        let dir = tmp.0.join("agent");
        std::fs::create_dir_all(&dir).unwrap();
        for (name, text) in files {
            std::fs::write(dir.join(name), text).unwrap();
        }
        dir
    }

    #[test]
    fn profile_url_from_nested_or_dotted_keys() {
        let none = env_of(&[]);
        let cases: &[(&str, Option<&str>)] = &[
            (
                "auth:\n  broker:\n    url: http://127.0.0.1:8765\n",
                Some("http://127.0.0.1:8765"),
            ),
            ("auth.broker.url: http://h:1\n", Some("http://h:1")),
            ("\"auth.broker.url\": http://h:1\n", Some("http://h:1")),
            // Nested wins over the literal key.
            (
                "auth.broker.url: http://dotted\nauth:\n  broker:\n    url: http://nested\n",
                Some("http://nested"),
            ),
            // A nested parent without `url` falls back to the literal key.
            (
                "auth:\n  broker:\n    token: t\nauth.broker.url: http://dotted\n",
                Some("http://dotted"),
            ),
            (
                "auth:\n  broker: 5\nauth.broker.url: http://dotted\n",
                Some("http://dotted"),
            ),
            // Present but not a string, empty, or a command: no broker.
            ("auth:\n  broker:\n    url: 8765\n", None),
            ("auth:\n  broker:\n    url: \"\"\n", None),
            ("auth:\n  broker:\n    url: \"!op read x\"\n", None),
            ("theme: dark\n", None),
            ("# only a comment\n", None),
            ("", None),
        ];
        for (text, want) in cases {
            let tmp = TempDir::new("broker-cfg");
            let dir = agent(&tmp, &[("config.yml", text)]);
            assert_eq!(
                profile_broker_url(&dir, &none).unwrap().as_deref(),
                *want,
                "{text:?}"
            );
        }
    }

    #[test]
    fn profile_url_env_precedence_and_value_resolution() {
        let tmp = TempDir::new("broker-env");
        let dir = agent(
            &tmp,
            &[("config.yml", "auth:\n  broker:\n    url: BROKER_URL_VAR\n")],
        );
        // OMP_AUTH_BROKER_URL wins over the config file.
        let env = env_of(&[
            (URL_ENV, "http://env:1"),
            ("BROKER_URL_VAR", "http://var:2"),
        ]);
        assert_eq!(
            profile_broker_url(&dir, &env).unwrap().as_deref(),
            Some("http://env:1")
        );
        // An empty override is ignored; a value naming a variable resolves to it.
        let env = env_of(&[(URL_ENV, ""), ("BROKER_URL_VAR", "http://var:2")]);
        assert_eq!(
            profile_broker_url(&dir, &env).unwrap().as_deref(),
            Some("http://var:2")
        );
        // Otherwise the value is literal.
        assert_eq!(
            profile_broker_url(&dir, &env_of(&[])).unwrap().as_deref(),
            Some("BROKER_URL_VAR")
        );
        // The env override applies even without any config file.
        let missing = tmp.0.join("nowhere");
        assert_eq!(
            profile_broker_url(&missing, &env_of(&[(URL_ENV, "http://env:1")]))
                .unwrap()
                .as_deref(),
            Some("http://env:1")
        );
    }

    #[test]
    fn profile_url_config_file_selection_and_errors() {
        let none = env_of(&[]);
        let tmp = TempDir::new("broker-files");
        // Missing dir/files: no broker.
        assert_eq!(profile_broker_url(&tmp.0.join("nowhere"), &none), Ok(None));
        // config.yaml is the fallback.
        let dir = agent(&tmp, &[("config.yaml", "auth.broker.url: http://yaml\n")]);
        assert_eq!(
            profile_broker_url(&dir, &none).unwrap().as_deref(),
            Some("http://yaml")
        );
        // config.yml wins even without the key (omp reads only the first existing file).
        std::fs::write(dir.join("config.yml"), "theme: dark\n").unwrap();
        assert_eq!(profile_broker_url(&dir, &none), Ok(None));
        // Invalid YAML and a non-mapping root are errors.
        std::fs::write(dir.join("config.yml"), "auth: [unclosed\n").unwrap();
        assert!(profile_broker_url(&dir, &none).is_err());
        std::fs::write(dir.join("config.yml"), "- a\n- b\n").unwrap();
        assert!(profile_broker_url(&dir, &none).is_err());
    }

    #[test]
    fn profiles_and_agent_dirs() {
        let tmp = TempDir::new("broker-profiles");
        let base = &tmp.0;
        assert_eq!(agent_dir(base, "default"), base.join("agent"));
        assert_eq!(
            agent_dir(base, "work"),
            base.join("profiles").join("work").join("agent")
        );
        for name in ["work", "auth-broker", "Bad", "noagent"] {
            std::fs::create_dir_all(base.join("profiles").join(name)).unwrap();
        }
        for name in ["work", "auth-broker", "Bad"] {
            std::fs::create_dir_all(agent_dir(base, name)).unwrap();
        }
        assert_eq!(list_profiles(base), ["default", "auth-broker", "work"]);
        std::fs::write(
            agent_dir(base, "work").join("config.yml"),
            "auth:\n  broker:\n    url: http://127.0.0.1:8765\n",
        )
        .unwrap();
        assert_eq!(
            broker_profiles(base, &env_of(&[])),
            [ProfileBroker {
                profile: "work".into(),
                url: "http://127.0.0.1:8765".into()
            }]
        );
    }

    #[test]
    fn target_parsing() {
        let t = Target::parse("http://127.0.0.1:8765").unwrap();
        assert_eq!(
            (t.host.as_str(), t.port, t.path.as_str(), t.loopback),
            ("127.0.0.1", 8765, "/v1/healthz", true)
        );
        let t = Target::parse("HTTP://LocalHost:9/prefix/").unwrap();
        assert_eq!(
            (t.host.as_str(), t.port, t.path.as_str(), t.loopback),
            ("LocalHost", 9, "/prefix/v1/healthz", true)
        );
        let t = Target::parse("http://[::1]:8765/").unwrap();
        assert_eq!(
            (t.host.as_str(), t.authority.as_str(), t.loopback),
            ("::1", "[::1]:8765", true)
        );
        let t = Target::parse("http://broker.example").unwrap();
        assert_eq!((t.port, t.loopback), (80, false));
        assert!(Target::parse("https://127.0.0.1:8765").is_err());
        assert!(Target::parse("http://:80").is_err());
        assert!(Target::parse("http://h:notaport").is_err());
        assert!(same_url("http://127.0.0.1:8765/", "HTTP://127.0.0.1:8765"));
    }

    #[test]
    fn healthz_response_parsing() {
        let ok = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 34\r\n\r\n{\"ok\":true,\"version\":\"18.11.3\"}   ";
        assert!(response_complete(ok));
        assert_eq!(parse_healthz(ok), Ok(Some("18.11.3".into())));
        let no_version = b"HTTP/1.1 200 OK\r\ncontent-length: 11\r\n\r\n{\"ok\":true}";
        assert_eq!(parse_healthz(no_version), Ok(None));
        let chunked = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\n{\"ok\"\r\n6\r\n:true}\r\n0\r\n\r\n";
        assert!(response_complete(chunked));
        assert_eq!(parse_healthz(chunked), Ok(None));
        assert!(!response_complete(
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\n{\"ok\""
        ));
        assert!(!response_complete(
            b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{\"ok\""
        ));
        // EOF-delimited body (no length) parses when complete.
        assert_eq!(
            parse_healthz(b"HTTP/1.0 200 OK\r\n\r\n{\"ok\":true,\"version\":\"x\"}"),
            Ok(Some("x".into()))
        );
        assert_eq!(
            parse_healthz(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n"),
            Err("healthz returned HTTP 503".into())
        );
        assert_eq!(
            parse_healthz(b"HTTP/1.1 200 OK\r\nContent-Length: 12\r\n\r\n{\"ok\":false}"),
            Err("healthz reports ok: false".into())
        );
        assert_eq!(
            parse_healthz(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nnope"),
            Err("healthz body is not JSON".into())
        );
        assert_eq!(
            parse_healthz(b"garbage"),
            Err("malformed HTTP response".into())
        );
    }

    #[tokio::test]
    async fn healthz_against_local_servers() {
        // Healthy server.
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let n = s.read(&mut buf).await.unwrap();
            assert!(buf[..n].starts_with(b"GET /v1/healthz HTTP/1.1\r\n"));
            let body = r#"{"ok":true,"version":"9.9.9"}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
            // Keep the connection open: completion must come from Content-Length.
            s.write_all(resp.as_bytes()).await.unwrap();
            tokio::time::sleep(Duration::from_secs(5)).await;
        });
        let probe = probe_url(&format!("http://127.0.0.1:{port}/")).await;
        assert_eq!(probe.result, Ok(Some("9.9.9".into())));

        // Nothing listening.
        let closed = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = closed.local_addr().unwrap().port();
        drop(closed);
        let probe = probe_url(&format!("http://127.0.0.1:{port}")).await;
        assert!(probe.result.is_err());
    }
}
