//! Command line, paths, and launch-time configuration.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};

pub const HOST_FILE_ENV: &str = "OMP_DESKTOP_HOST_FILE";

pub const USAGE: &str = "\
usage: omp-desktop-host [--background] [--open] [--headless]
                        [--omp PATH] [--bridge PATH]
                        [--test-spawn-dir DIR] [--test-model MODEL] [--test-history-dir DIR]...
       omp-desktop-host --activate <omp-desktop-host:...>

  --background        started by the login Run entry (never opens the GUI; default)
  --open              open (or focus) the GUI once the host runs; forwarded to a running host
  --headless          no tray icon; quit with Ctrl+C or a `quit` line on stdin
  --omp PATH          omp executable (default: settings ompPath, %LOCALAPPDATA%\\omp\\omp.exe, PATH)
  --bridge PATH       omp-desktop-bridge.ts (default: settings bridgePath, next to the exe, repo bridge/)
  --test-spawn-dir D  TEST ONLY: host-spawned omp gets --no-extensions --no-skills --thinking off
                      --model <test-model> --session-dir D\\pty-<ms> (a resumed file under a test
                      dir keeps its own dir); D is also indexed as a history store (profile default)
  --test-model M      model for --test-spawn-dir launches (default github-copilot/gpt-5-mini)
  --test-history-dir D  TEST ONLY: extra history store (root of bucket dirs: D\\<bucket>\\*.jsonl)
  --activate URI      toast activation (protocol handler); forwards to the running host

env OMP_DESKTOP_HOST_FILE=<path\\host.json> isolates a test host: its data dir is that file's
directory, the single-instance mutex is per path, and login autostart is never registered.";

#[derive(Debug, Clone, Default)]
pub struct Args {
    pub open: bool,
    pub headless: bool,
    pub omp: Option<PathBuf>,
    pub bridge: Option<PathBuf>,
    pub test_spawn_dir: Option<PathBuf>,
    pub test_model: String,
    pub test_history_dirs: Vec<PathBuf>,
    pub activate: Option<String>,
}

impl Args {
    pub fn parse() -> Result<Args> {
        let mut args = Args {
            test_model: "github-copilot/gpt-5-mini".into(),
            ..Args::default()
        };
        let mut it = std::env::args_os().skip(1);
        while let Some(flag) = it.next() {
            let flag = flag.to_string_lossy().into_owned();
            match flag.as_str() {
                "--background" => {}
                "--open" => args.open = true,
                "--headless" => args.headless = true,
                "-h" | "--help" => {
                    println!("{USAGE}");
                    std::process::exit(0);
                }
                "--omp" | "--bridge" | "--test-spawn-dir" | "--test-model"
                | "--test-history-dir" | "--activate" => {
                    let value = it
                        .next()
                        .with_context(|| format!("{flag} needs a value\n{USAGE}"))?;
                    match flag.as_str() {
                        "--omp" => args.omp = Some(absolute(value.into())?),
                        "--bridge" => args.bridge = Some(absolute(value.into())?),
                        "--test-spawn-dir" => args.test_spawn_dir = Some(absolute(value.into())?),
                        "--test-model" => args.test_model = value.to_string_lossy().into_owned(),
                        "--test-history-dir" => {
                            args.test_history_dirs.push(absolute(value.into())?);
                        }
                        _ => args.activate = Some(value.to_string_lossy().into_owned()),
                    }
                }
                _ => bail!("unknown argument {flag}\n{USAGE}"),
            }
        }
        Ok(args)
    }
}

fn absolute(p: PathBuf) -> Result<PathBuf> {
    if p.is_absolute() {
        Ok(p)
    } else {
        Ok(std::env::current_dir()?.join(p))
    }
}

/// Where host.json lives; its directory is the host's data dir.
#[derive(Debug, Clone)]
pub struct Paths {
    pub host_file: PathBuf,
    pub data_dir: PathBuf,
    /// `OMP_DESKTOP_HOST_FILE` override in effect (isolated test host).
    pub test_mode: bool,
}

impl Paths {
    pub fn resolve() -> Result<Paths> {
        if let Some(file) = std::env::var_os(HOST_FILE_ENV).filter(|v| !v.is_empty()) {
            let host_file = absolute(PathBuf::from(file))?;
            let data_dir = host_file
                .parent()
                .context("OMP_DESKTOP_HOST_FILE has no parent directory")?
                .to_path_buf();
            return Ok(Paths {
                host_file,
                data_dir,
                test_mode: true,
            });
        }
        let data_dir = default_data_dir()?;
        Ok(Paths {
            host_file: data_dir.join("host.json"),
            data_dir,
            test_mode: false,
        })
    }

    pub fn settings_file(&self) -> PathBuf {
        self.data_dir.join("settings.json")
    }

    pub fn state_file(&self) -> PathBuf {
        self.data_dir.join("host-state.json")
    }

    pub fn logs_dir(&self) -> PathBuf {
        self.data_dir.join("logs")
    }

    /// Single-instance mutex name: global per user session, per host file in test mode.
    pub fn mutex_name(&self) -> String {
        if self.test_mode {
            format!(
                "Local\\OmpDesktopHost-{}",
                fnv1a(self.host_file.to_string_lossy().to_lowercase().as_bytes())
            )
        } else {
            "Local\\OmpDesktopHost".into()
        }
    }
}

pub fn default_data_dir() -> Result<PathBuf> {
    let local = std::env::var_os("LOCALAPPDATA")
        .filter(|v| !v.is_empty())
        .context("LOCALAPPDATA is not set")?;
    Ok(PathBuf::from(local).join("OmpDesktop"))
}

fn fnv1a(bytes: &[u8]) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{h:016x}")
}

/// First existing file among `candidates`.
pub fn first_file(candidates: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    candidates.into_iter().find(|p| p.is_file())
}

/// `name` on PATH (Windows `PATH` entries, exact file name).
pub fn search_path(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|dir| dir.join(name))
        .find(|p| p.is_file())
}

/// Directory containing the running executable.
pub fn exe_dir() -> Option<PathBuf> {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
}

/// The exe dir and its ancestors (dev layouts: `<repo>\target\debug`).
pub fn exe_ancestors() -> Vec<PathBuf> {
    exe_dir()
        .map(|d| d.ancestors().map(Path::to_path_buf).collect())
        .unwrap_or_default()
}
