//! OMP Desktop host: tray process that discovers live omp sessions, serves the GUI over a local
//! WebSocket, authenticates omp-desktop-bridge extensions on a named pipe, owns ConPTY sessions,
//! and raises Windows toasts. See CONTRACTS.md.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod activation;
mod apply;
mod bridge;
mod broker;
mod config;
mod handoff;
mod hub;
mod integration;
mod ptys;
mod restore;
mod secrets;
mod sessions;
mod settings;
mod skills;
mod toast;
mod tray;
mod unread;
mod update_gate;
mod usage;
mod visibility;
mod win;
mod ws;

use std::path::Path;
use std::process::ExitCode;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context, Result};
use serde_json::{Value, json};
use tracing_subscriber::EnvFilter;
use tracing_subscriber::fmt::writer::MakeWriterExt;

use crate::config::{Args, EXIT_USAGE, Paths, test_flag_refusal};
use crate::hub::{HostConfig, Hub, Secrets};
use crate::restore::{RestorePhase, Taken};
use crate::secrets::{
    b64url_decode, random_b64url32, random_bytes, write_atomic, write_private_atomic,
};
use crate::settings::Settings;
use crate::win::{InstanceLock, UserOnlySecurity};

/// The real host's local Collab relay port: fixed, so terminal profiles can name it in
/// `collab.relayUrl` across host restarts (a test host binds an ephemeral port).
const DEFAULT_RELAY_PORT: u16 = 47862;
/// Binding the fixed relay port: a host that is being replaced may still hold it briefly.
const RELAY_BIND_ATTEMPTS: u32 = 10;
const RELAY_BIND_RETRY: Duration = Duration::from_millis(300);
const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;

fn main() -> ExitCode {
    let args = match Args::parse() {
        Ok(a) => a,
        // `--help`, `--version`, or a usage error.
        Err(exit) => return exit.emit(),
    };
    let paths = match Paths::resolve() {
        Ok(p) => p,
        Err(err) => {
            eprintln!("{err:#}");
            return ExitCode::from(EXIT_USAGE);
        }
    };
    if let Some(refusal) = test_flag_refusal(&args, &paths) {
        eprintln!("omp-desktop-host: {refusal}");
        return ExitCode::from(EXIT_USAGE);
    }
    if args.quit {
        // Before logging: an uninstaller runs this and must not recreate the data dir.
        let opts = activation::QuitOptions {
            restore: args.restore,
            detach: args.detach,
            wait_idle: Duration::from_secs(args.wait_idle_secs),
            if_busy: args.if_busy,
        };
        return activation::quit_exit(activation::run_quit(&paths.host_file, &opts), &opts).emit();
    }
    if let Some(stage) = &args.apply_update {
        // Before logging and the mutex: the applier stops and restarts the host it updates.
        let opts = apply::ApplyOptions {
            stage: stage.clone(),
            wait_idle: Duration::from_secs(args.wait_idle_secs),
            if_busy: args.if_busy,
            install_dir: args.install_dir.clone(),
            host_args: args.host_args.clone(),
            // Both are required by `Args::parse` with `--apply-update`.
            expect_commit: args.expect_commit.clone().unwrap_or_default(),
            expect_mode: args.expect_mode.unwrap_or(apply::Mode::Full),
        };
        return ExitCode::from(apply::run(&paths, &opts));
    }
    init_logging(&paths, args.headless, args.activate.is_some());

    if let Some(uri) = &args.activate {
        return match activation::run_activate(uri, &paths) {
            Ok(()) => ExitCode::SUCCESS,
            Err(err) => {
                tracing::warn!("activation failed: {err:#}");
                ExitCode::FAILURE
            }
        };
    }

    let lock = match InstanceLock::acquire(&paths.mutex_name()) {
        Ok(Some(lock)) => lock,
        Ok(None) => {
            tracing::info!("another host is running for this data dir");
            if args.open {
                forward_open(&paths);
            }
            return ExitCode::SUCCESS;
        }
        Err(err) => {
            tracing::error!("single-instance check failed: {err:#}");
            return ExitCode::FAILURE;
        }
    };
    match run_host(args, paths) {
        Ok(()) => {
            drop(lock);
            ExitCode::SUCCESS
        }
        Err(err) => {
            tracing::error!("host failed: {err:#}");
            eprintln!("omp-desktop-host: {err:#}");
            ExitCode::FAILURE
        }
    }
}

fn forward_open(paths: &Paths) {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build();
    if let Ok(rt) = rt {
        crate::win::allow_any_foreground();
        if let Err(err) = rt.block_on(activation::forward(&paths.host_file, None)) {
            tracing::warn!("cannot reach running host: {err:#}");
        }
    }
}

fn init_logging(paths: &Paths, stderr: bool, activation: bool) {
    let filter =
        EnvFilter::try_from_env("OMP_DESKTOP_LOG").unwrap_or_else(|_| EnvFilter::new("info"));
    let logs = paths.logs_dir();
    let _ = std::fs::create_dir_all(&logs);
    let name = if activation {
        "activation.log"
    } else {
        "host.log"
    };
    let file_path = logs.join(name);
    if std::fs::metadata(&file_path).is_ok_and(|m| m.len() > MAX_LOG_BYTES) {
        let _ = std::fs::rename(&file_path, logs.join(format!("{name}.1")));
    }
    let file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&file_path);
    let builder = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_ansi(false)
        .with_target(false);
    match (file, stderr) {
        (Ok(f), true) => builder
            .with_writer(Mutex::new(f).and(std::io::stderr))
            .init(),
        (Ok(f), false) => builder.with_writer(Mutex::new(f)).init(),
        (Err(_), _) => builder.with_writer(std::io::stderr).init(),
    }
}

fn run_host(args: Args, paths: Paths) -> Result<()> {
    std::fs::create_dir_all(&paths.data_dir)
        .with_context(|| format!("create {}", paths.data_dir.display()))?;
    // The instance mutex is keyed by the host-file path string; a second spelling of the same file
    // (short names, links) gets another mutex. Never replace the host.json of a host that runs.
    if let Some(pid) = live_owner(&paths.host_file) {
        anyhow::bail!(
            "{} belongs to running host pid {pid}; refusing to start a second host on it",
            paths.host_file.display()
        );
    }
    // A restore manifest is consumed (read, then deleted) before any PTY can exist.
    let taken = restore::take(&paths);
    let exe = std::env::current_exe().context("current_exe")?;
    let settings = Settings::load(paths.settings_file());

    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(16)
        .thread_keep_alive(Duration::from_secs(5))
        .enable_all()
        .build()?;

    // The relay port goes into the overlays, so the relay binds before they are written.
    let relay = rt.block_on(bind_relay(paths.test_mode, &settings));
    let relay_port = relay.as_ref().map(omp_relay::Relay::port);
    let overlay_resume = paths.data_dir.join("omp-overlay.yml");
    let overlay_new = paths.data_dir.join("omp-overlay-new.yml");
    write_if_changed(&overlay_resume, &omp_overlay(false, relay_port))?;
    write_if_changed(&overlay_new, &omp_overlay(true, relay_port))?;

    // Per-user shell integration belongs to the real host: a test host must not re-point the toast
    // AUMID or protocol handler at its own exe, nor add login autostart.
    if !paths.test_mode {
        let icon_png = paths.data_dir.join("omp-desktop.png");
        let icon_bytes: &[u8] = include_bytes!("../assets/icon-128.png");
        if std::fs::read(&icon_png).ok().as_deref() != Some(icon_bytes) {
            write_atomic(&icon_png, icon_bytes)?;
        }
        if let Err(err) = integration::register_toast_app(&exe, &icon_png) {
            tracing::warn!("toast registration failed: {err:#}");
        }
        first_run_autostart(&paths, &exe);
    }

    log_bundled_conpty(&exe);

    let bridge_secret = random_b64url32();
    let secrets = Secrets {
        token: random_b64url32(),
        bridge_pipe: format!("omp-desktop-bridge-{}", hex::encode(random_bytes::<8>())),
        bridge_key: b64url_decode(&bridge_secret)?,
        bridge_secret,
    };
    let cfg = HostConfig {
        paths: paths.clone(),
        args: args.clone(),
        base_config_root: omp_registry::paths::base_config_root(),
        overlay_resume,
        overlay_new,
    };
    let main_tid = tray::main_thread_id();
    let first_pty_id = taken.as_ref().map(Taken::first_pty_id);
    let (hub, adopted_live) = rt.block_on(start(cfg, secrets, settings, relay, first_pty_id, &exe))?;
    tracing::info!(
        pid = std::process::id(),
        test_mode = paths.test_mode,
        data_dir = %paths.data_dir.display(),
        adopted_live,
        "host ready"
    );
    if let Some(taken) = taken {
        if adopted_live > 0 {
            tracing::info!(
                adopted_live,
                "skipping restore manifest because surviving PTYs were adopted from omp-pty-holder-v1"
            );
            hub.restore.send_replace(RestorePhase::Done(None));
        } else {
            rt.spawn(restore::run(hub.clone(), taken));
        }
    }
    if args.open {
        hub.activate(None);
    }

    // Console signals and (headless) a `quit` stdin line trigger the same clean shutdown.
    {
        let hub = hub.clone();
        let headless = args.headless;
        rt.spawn(async move {
            let mut shutdown = hub.shutdown.subscribe();
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = ctrl_close() => {}
                _ = shutdown.changed() => {}
            }
            let _ = hub.shutdown.send(true);
            if !headless {
                tray::post_quit(main_tid);
            }
        });
    }
    if args.headless {
        spawn_stdin_commands(hub.clone());
    }

    if args.headless {
        rt.block_on(async {
            let mut shutdown = hub.shutdown.subscribe();
            let _ = shutdown.wait_for(|v| *v).await;
        });
    } else if let Err(err) = tray::run(hub.clone(), exe, !paths.test_mode) {
        tracing::error!("tray failed: {err:#}; continuing headless until a console signal");
        rt.block_on(async {
            let mut shutdown = hub.shutdown.subscribe();
            let _ = shutdown.wait_for(|v| *v).await;
        });
    }

    shutdown(&hub, &paths, &rt);
    rt.shutdown_timeout(Duration::from_secs(2));
    Ok(())
}

/// `first_pty_id`: a restore runs; PTY ids of the saving host stay unused (GUI panels hold them
/// until the restore remap), reserved before host.json lets anyone spawn.
async fn start(
    cfg: HostConfig,
    secrets: Secrets,
    settings: Settings,
    relay: Option<omp_relay::Relay>,
    first_pty_id: Option<u32>,
    exe: &Path,
) -> Result<(Arc<Hub>, usize)> {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .context("bind WebSocket listener")?;
    let port = listener.local_addr()?.port();

    let security = Arc::new(UserOnlySecurity::new()?);
    let pipe_name = format!(r"\\.\pipe\{}", secrets.bridge_pipe);
    let first_pipe = bridge::create_instance(&pipe_name, &security, true)
        .with_context(|| format!("create bridge pipe {pipe_name}"))?;

    let (ptys, live_exits) = connect_pty_holder(&cfg.paths.data_dir, exe);
    let adopted_live = live_exits.len();

    let registry = omp_registry::Registry::spawn(
        omp_registry::paths::collab_hosts_dir(),
        omp_registry::RegistryOptions::default(),
    );
    let toaster = Some(toast::Toaster::start());
    let hub = Hub::with_ptys(cfg, secrets, settings, registry, toaster, relay, ptys);

    // Re-adopt surviving PTYs before publishing sessions.changed or writing host.json.
    hub.adopt_ptys(live_exits);

    tokio::spawn(hub.clone().run_merger());
    tokio::spawn(ws::serve(hub.clone(), listener));
    tokio::spawn(bridge::serve(hub.clone(), first_pipe, security.clone()));
    tokio::spawn(broker::run(hub.clone()));
    match first_pty_id {
        Some(first) if adopted_live == 0 => hub.ptys.reserve_ids(first),
        _ => {
            hub.restore.send_replace(RestorePhase::Done(None));
        }
    }

    let host_json = json!({
        "v": 1,
        "pid": std::process::id(),
        "port": port,
        "token": hub.secrets.token,
        "bridgePipe": hub.secrets.bridge_pipe,
        "bridgeSecret": hub.secrets.bridge_secret,
        "startedAt": crate::ptys::now_ms(),
        "relayPort": hub.relay.as_ref().map(omp_relay::RelayHandle::port),
    });
    write_private_atomic(
        &hub.cfg.paths.host_file,
        host_json.to_string().as_bytes(),
        &security,
    )
    .context("write host.json")?;
    tracing::info!(port, host_file = %hub.cfg.paths.host_file.display(), "listening");
    Ok((hub, adopted_live))
}

/// Connect to (or spawn detached) `omp-pty-holder-v1.exe` next to the host exe. Falls back to
/// in-process `PtyManager` only if the holder executable is absent or cannot be started.
fn connect_pty_holder(
    data_dir: &Path,
    host_exe: &Path,
) -> (
    crate::ptys::PtyHost,
    Vec<(u32, tokio::sync::watch::Receiver<Option<Option<u32>>>)>,
) {
    let Some(holder_exe) = host_exe
        .parent()
        .map(|d| d.join(omp_pty_holder::HOLDER_EXE_NAME))
        .filter(|p| p.is_file())
    else {
        tracing::warn!(
            exe = %host_exe.display(),
            "omp-pty-holder-v1.exe not found next to host; falling back to in-process PTYs"
        );
        return (crate::ptys::PtyHost::default(), Vec::new());
    };
    match omp_pty_holder::client::HolderClient::connect_or_spawn(
        data_dir,
        &holder_exe,
        |exe, dir| {
            let args = vec![
                std::ffi::OsString::from("--data-dir"),
                dir.as_os_str().to_os_string(),
            ];
            let proc = crate::win::spawn_detached_process(exe, &args, dir, &[])?;
            Ok(proc.pid)
        },
    ) {
        Ok(client) => {
            let holder_pid = client.pid();
            match crate::ptys::PtyHost::with_holder(Arc::new(client)) {
                Ok((ptys, live_exits)) => {
                    tracing::info!(
                        holder_pid,
                        adopted = ptys.records().len(),
                        adopted_live = live_exits.len(),
                        "connected to omp-pty-holder-v1"
                    );
                    (ptys, live_exits)
                }
                Err(err) => {
                    tracing::warn!(
                        "failed to adopt PTYs from omp-pty-holder-v1: {err:#}; falling back to in-process PTYs"
                    );
                    (crate::ptys::PtyHost::default(), Vec::new())
                }
            }
        }
        Err(err) => {
            tracing::warn!(
                "cannot connect to omp-pty-holder-v1: {err:#}; falling back to in-process PTYs"
            );
            (crate::ptys::PtyHost::default(), Vec::new())
        }
    }
}

/// The local Collab relay, bound on `127.0.0.1` (real host: [`DEFAULT_RELAY_PORT`], retried while
/// a previous host may still hold it; test host: ephemeral). `None` runs the host without it.
async fn bind_relay(test_mode: bool, settings: &Settings) -> Option<omp_relay::Relay> {
    if !settings.local_relay_enabled() {
        tracing::warn!("local relay disabled: settings localRelay.enabled is false");
        return None;
    }
    let (port, attempts) = if test_mode {
        (0, 1)
    } else {
        (DEFAULT_RELAY_PORT, RELAY_BIND_ATTEMPTS)
    };
    let upstream = settings.local_relay_upstream();
    let mut attempt = 1;
    loop {
        let cfg = omp_relay::RelayConfig {
            port,
            allowed_origins: ws::relay_origins(),
            upstream_origin: omp_relay::DEFAULT_UPSTREAM.to_owned(),
            upstream_enabled: upstream,
        };
        match omp_relay::Relay::bind(cfg).await {
            Ok(relay) => {
                tracing::info!(port = relay.port(), upstream, "local relay listening");
                return Some(relay);
            }
            Err(err) if attempt < attempts => {
                tracing::debug!(port, attempt, "local relay bind failed: {err}; retrying");
                attempt += 1;
                tokio::time::sleep(RELAY_BIND_RETRY).await;
            }
            Err(err) => {
                tracing::warn!(
                    "local relay disabled: bind 127.0.0.1:{port} failed ({attempt} attempts): {err}"
                );
                return None;
            }
        }
    }
}

/// A host-written omp launch overlay (`--config`): Collab auto-starts with control access; `new`
/// launches skip omp's auto-resume; a running local relay hosts the room (`collab.relayUrl`).
fn omp_overlay(new: bool, relay_port: Option<u16>) -> String {
    let mut overlay = String::new();
    if new {
        overlay.push_str("autoResume: false\n");
    }
    overlay.push_str("collab:\n  autoStart: control\n");
    if let Some(port) = relay_port {
        overlay.push_str(&format!("  relayUrl: ws://127.0.0.1:{port}\n"));
    }
    overlay
}

/// How long shutdown waits for WebSocket clients to receive their last frames and the close.
const WS_DRAIN_TIMEOUT: Duration = Duration::from_secs(1);
/// How long shutdown waits for the local relay to close its sockets (guests `room-closed` +
/// 4001, hosts 1001, upstream 1000) and end its tasks before the runtime stops: its closes fit
/// one 2 s budget, plus scheduling slack.
const RELAY_DRAIN_TIMEOUT: Duration = Duration::from_millis(2500);

fn shutdown(hub: &Arc<Hub>, paths: &Paths, rt: &tokio::runtime::Runtime) {
    tracing::info!("shutting down");
    let _ = hub.shutdown.send(true);
    if hub.is_detach_shutdown() {
        hub.ptys.detach_holder();
    } else {
        // Explicit Quit / uninstall: end all PTYs and shut down the holder daemon.
        hub.ptys.shutdown_holder();
    }
    remove_host_file_if_ours(&paths.host_file);
    // The runtime's workers are still running: let the relay and the connections send their
    // close frames (`ui.quit` for GUIs). Runtime shutdown would drop those tasks mid-send.
    if let Some(relay) = &hub.relay
        && !wait_relay_closed(rt, relay, RELAY_DRAIN_TIMEOUT)
    {
        tracing::warn!("local relay did not close within {RELAY_DRAIN_TIMEOUT:?}");
    }
    let deadline = std::time::Instant::now() + WS_DRAIN_TIMEOUT;
    while hub.ws_conns() > 0 && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// From outside the runtime (shutdown runs on the main thread): waits until `relay` has closed
/// every socket and task, at most `limit`. `false` on timeout. Both futures are created inside
/// the runtime: `tokio::time::timeout` panics when constructed without one.
fn wait_relay_closed(
    rt: &tokio::runtime::Runtime,
    relay: &omp_relay::RelayHandle,
    limit: Duration,
) -> bool {
    rt.block_on(async { tokio::time::timeout(limit, relay.closed()).await.is_ok() })
}

/// Remove host.json only if it still describes this process (a newer host may own it).
fn remove_host_file_if_ours(path: &Path) {
    let ours = std::fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|v| v.get("pid").and_then(Value::as_u64))
        == Some(u64::from(std::process::id()));
    if ours {
        let _ = std::fs::remove_file(path);
    }
}

/// The pid of another running host that `path` names: the pid is alive and its port accepts a
/// connection (a dead host's pid may be reused, so the pid alone never blocks a start).
fn live_owner(path: &Path) -> Option<u32> {
    let info = serde_json::from_slice::<Value>(&std::fs::read(path).ok()?).ok()?;
    let pid = u32::try_from(info.get("pid")?.as_u64()?).ok()?;
    let port = u16::try_from(info.get("port")?.as_u64()?).ok()?;
    if pid == std::process::id() || crate::win::wait_process_exit(pid, Duration::ZERO) {
        return None;
    }
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(500)).ok()?;
    Some(pid)
}

fn write_if_changed(path: &Path, content: &str) -> Result<()> {
    if std::fs::read_to_string(path).ok().as_deref() != Some(content) {
        write_atomic(path, content.as_bytes())?;
    }
    Ok(())
}

/// One startup line: are the bundled `conpty.dll` + `OpenConsole.exe` (vendor/conpty) next to the host exe?
/// portable-pty loads `conpty.dll` by bare name (exe dir first); that DLL starts `OpenConsole.exe` from its own dir
/// (or `x64\`). With either missing, ConPTY silently falls back to the Windows inbox conhost.
fn log_bundled_conpty(exe: &Path) {
    let Some(dir) = exe.parent() else { return };
    let dll = dir.join("conpty.dll").is_file();
    let open_console =
        dir.join("OpenConsole.exe").is_file() || dir.join("x64").join("OpenConsole.exe").is_file();
    if dll && open_console {
        tracing::info!(dir = %dir.display(), "bundled ConPTY present (conpty.dll + OpenConsole.exe)");
    } else {
        tracing::warn!(
            dir = %dir.display(),
            conpty_dll = dll,
            open_console,
            "bundled ConPTY missing next to the host exe; PTYs fall back to the Windows inbox conhost"
        );
    }
}

/// First run (no host-state.json): enable login autostart by default.
fn first_run_autostart(paths: &Paths, exe: &Path) {
    let state_file = paths.state_file();
    let mut state = std::fs::read(&state_file)
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    if state.get("autostartInitialized").and_then(Value::as_bool) == Some(true) {
        return;
    }
    match integration::set_autostart(integration::RUN_VALUE, exe, true) {
        Ok(()) => tracing::info!("registered login autostart (first run)"),
        Err(err) => {
            tracing::warn!("cannot register login autostart: {err:#}");
            return;
        }
    }
    state["autostartInitialized"] = json!(true);
    if let Err(err) = write_atomic(&state_file, state.to_string().as_bytes()) {
        tracing::warn!("cannot persist host state: {err:#}");
    }
}

async fn ctrl_close() {
    match tokio::signal::windows::ctrl_close() {
        Ok(mut s) => {
            s.recv().await;
        }
        Err(_) => std::future::pending().await,
    }
}

/// Headless stdin lines: `quit`; test hosts only, `relay drop-upstream` (abruptly closes every
/// upstream relay connection, for reconnect tests).
fn spawn_stdin_commands(hub: Arc<Hub>) {
    let _ = std::thread::Builder::new()
        .name("stdin".into())
        .spawn(move || {
            let mut line = String::new();
            loop {
                line.clear();
                match std::io::stdin().read_line(&mut line) {
                    // EOF/no console: keep running; Ctrl+C and close still work.
                    Ok(0) | Err(_) => return,
                    Ok(_) if line.trim() == "quit" => {
                        let _ = hub.shutdown.send(true);
                        return;
                    }
                    Ok(_) if line.trim() == "detach" => {
                        hub.request_detach_shutdown();
                        let _ = hub.shutdown.send(true);
                        return;
                    }
                    Ok(_) if line.trim() == "relay drop-upstream" && hub.cfg.paths.test_mode => {
                        match &hub.relay {
                            Some(relay) => {
                                tracing::info!("stdin: dropping every upstream relay connection");
                                relay.drop_upstream_all();
                            }
                            None => tracing::warn!("stdin: relay drop-upstream: no local relay"),
                        }
                    }
                    Ok(_) => {}
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlays_name_the_relay_only_when_it_runs() {
        assert_eq!(omp_overlay(false, None), "collab:\n  autoStart: control\n");
        assert_eq!(
            omp_overlay(true, None),
            "autoResume: false\ncollab:\n  autoStart: control\n"
        );
        assert_eq!(
            omp_overlay(false, Some(47862)),
            "collab:\n  autoStart: control\n  relayUrl: ws://127.0.0.1:47862\n"
        );
        assert_eq!(
            omp_overlay(true, Some(51234)),
            "autoResume: false\ncollab:\n  autoStart: control\n  relayUrl: ws://127.0.0.1:51234\n"
        );
    }

    /// `shutdown`'s relay wait runs on the main thread, outside the runtime (as here): it must
    /// not panic, must time out while the relay serves, and must return once it has closed.
    #[test]
    fn relay_close_wait_works_from_outside_the_runtime() {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let relay = rt
            .block_on(omp_relay::Relay::bind(omp_relay::RelayConfig {
                port: 0,
                allowed_origins: Vec::new(),
                upstream_origin: "ws://127.0.0.1:9".into(),
                upstream_enabled: false,
            }))
            .unwrap();
        let (stop, stopped) = tokio::sync::watch::channel(false);
        let handle = {
            let _rt = rt.enter();
            relay.spawn(stopped)
        };
        assert!(!wait_relay_closed(&rt, &handle, Duration::from_millis(50)));
        let _ = stop.send(true);
        assert!(wait_relay_closed(&rt, &handle, RELAY_DRAIN_TIMEOUT));
    }
}
