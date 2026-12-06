//! `omp-pty-holder-v1.exe`: out-of-process ConPTY holder daemon for OMP Desktop.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use omp_pty_holder::protocol::HolderDiscovery;
use omp_pty_holder::security::{
    InstanceLock, UserOnlySecurity, create_pipe_instance, random_b64url32, random_bytes,
    write_private_atomic,
};
use omp_pty_holder::server::{ServerConfig, serve};
use omp_pty_holder::{PROTOCOL_VERSION, full_pipe_path, holder_file, mutex_name, pipe_name};
use tokio::sync::watch;
use tracing_subscriber::EnvFilter;
use tracing_subscriber::fmt::writer::MakeWriterExt;

const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            tracing::error!("omp-pty-holder-v1 failed: {err:#}");
            eprintln!("omp-pty-holder-v1: {err:#}");
            ExitCode::FAILURE
        }
    }
}

fn parse_data_dir() -> Result<PathBuf> {
    let mut it = std::env::args_os().skip(1);
    while let Some(arg) = it.next() {
        let s = arg.to_string_lossy();
        match s.as_ref() {
            "--data-dir" => {
                let val = it.next().context("--data-dir requires a path")?;
                let p = PathBuf::from(val);
                if !p.is_absolute() {
                    bail!("--data-dir must be an absolute path: {}", p.display());
                }
                return Ok(p);
            }
            "-V" | "--version" => {
                println!(
                    "omp-pty-holder-v{PROTOCOL_VERSION} {}",
                    env!("CARGO_PKG_VERSION")
                );
                std::process::exit(0);
            }
            other => bail!("unknown argument: {other}"),
        }
    }
    if let Some(host_file) = std::env::var_os("OMP_DESKTOP_HOST_FILE").filter(|v| !v.is_empty()) {
        let p = PathBuf::from(host_file);
        if let Some(parent) = p.parent()
            && parent.is_absolute()
        {
            return Ok(parent.to_path_buf());
        }
        bail!(
            "OMP_DESKTOP_HOST_FILE must be an absolute path: {}",
            p.display()
        );
    }
    let local = std::env::var_os("LOCALAPPDATA")
        .filter(|v| !v.is_empty())
        .context("LOCALAPPDATA is not set")?;
    let p = PathBuf::from(local).join("OmpDesktop");
    if !p.is_absolute() {
        bail!("LOCALAPPDATA is not absolute: {}", p.display());
    }
    Ok(p)
}

fn init_logging(data_dir: &Path) {
    let filter =
        EnvFilter::try_from_env("OMP_DESKTOP_LOG").unwrap_or_else(|_| EnvFilter::new("info"));
    let logs = data_dir.join("logs");
    let _ = std::fs::create_dir_all(&logs);
    let file_path = logs.join(format!("pty-holder-v{PROTOCOL_VERSION}.log"));
    if std::fs::metadata(&file_path).is_ok_and(|m| m.len() > MAX_LOG_BYTES) {
        let _ = std::fs::rename(
            &file_path,
            logs.join(format!("pty-holder-v{PROTOCOL_VERSION}.log.1")),
        );
    }
    let file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&file_path);
    let builder = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_ansi(false)
        .with_target(false);
    match file {
        Ok(f) => builder
            .with_writer(Mutex::new(f).and(std::io::stderr))
            .init(),
        Err(_) => builder.with_writer(std::io::stderr).init(),
    }
}

fn run() -> Result<()> {
    let data_dir = parse_data_dir()?;
    std::fs::create_dir_all(&data_dir)
        .with_context(|| format!("create {}", data_dir.display()))?;
    init_logging(&data_dir);

    let mutex = mutex_name(&data_dir);
    let Some(_lock) = InstanceLock::acquire(&mutex)? else {
        tracing::info!(data_dir = %data_dir.display(), "another v{PROTOCOL_VERSION} holder already owns this scope");
        return Ok(());
    };
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()?;

    let security = Arc::new(UserOnlySecurity::new()?);
    let suffix = hex::encode(random_bytes::<6>());
    let pipe = pipe_name(&data_dir, &suffix);
    let full_pipe = full_pipe_path(&pipe);
    let first_pipe = {
        let _guard = rt.enter();
        create_pipe_instance(&full_pipe, &security, true)
            .with_context(|| format!("create holder pipe {full_pipe}"))?
    };

    let token = random_b64url32();
    let started_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64);
    let discovery_path = holder_file(&data_dir);
    let discovery = HolderDiscovery {
        v: PROTOCOL_VERSION,
        pid: std::process::id(),
        pipe: pipe.clone(),
        token: token.clone(),
        started_at,
    };
    let bytes = serde_json::to_vec(&discovery)?;
    write_private_atomic(&discovery_path, &bytes, &security)
        .with_context(|| format!("write {}", discovery_path.display()))?;

    tracing::info!(
        pid = std::process::id(),
        pipe = %pipe,
        discovery = %discovery_path.display(),
        "omp-pty-holder-v{PROTOCOL_VERSION} listening"
    );

    let (ext_tx, ext_rx) = watch::channel(false);
    rt.spawn(async move {
        let _ = tokio::signal::ctrl_c().await;
        let _ = ext_tx.send(true);
    });

    let cfg = ServerConfig::new(pipe, token, discovery_path);
    rt.block_on(serve(cfg, first_pipe, security, ext_rx))?;
    Ok(())
}
