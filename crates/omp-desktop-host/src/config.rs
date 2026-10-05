//! Command line, paths, and launch-time configuration.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail, ensure};

pub const HOST_FILE_ENV: &str = "OMP_DESKTOP_HOST_FILE";

pub const USAGE: &str = "\
usage: omp-desktop-host [--background] [--open] [--headless]
                        [--omp PATH] [--bridge PATH]
                        [--test-spawn-dir DIR] [--test-model MODEL] [--test-history-dir DIR]...
                        [--test-only-own]
       omp-desktop-host --activate <omp-desktop-host:...>
       omp-desktop-host --quit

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
  --test-only-own     TEST ONLY: list (and link/toast) only host-owned omp PTY sessions and sessions
                      whose bridge authenticated to this host; the user's other sessions stay invisible
  --activate URI      toast activation (protocol handler); forwards to the running host
  --quit              stop the running host like tray Quit (connected GUIs exit too) and wait for
                      it to exit; exit code 0 also when none runs (installer/uninstaller)

env OMP_DESKTOP_HOST_FILE=<absolute path\\host.json> isolates a test host: its data dir is that
file's directory, the single-instance mutex is per path, and neither login autostart nor the toast
AUMID/protocol handler is registered. Its toast clicks reach it only if that path is a local
<drive>:\\...\\host.json.";

#[derive(Debug, Clone, Default)]
pub struct Args {
    pub open: bool,
    pub headless: bool,
    pub omp: Option<PathBuf>,
    pub bridge: Option<PathBuf>,
    pub test_spawn_dir: Option<PathBuf>,
    pub test_model: String,
    pub test_history_dirs: Vec<PathBuf>,
    /// Live rows limited to host-owned PTY sessions and sessions bridged to this host.
    pub test_only_own: bool,
    pub activate: Option<String>,
    /// Stop the running host for this data dir (installer upgrade/uninstall).
    pub quit: bool,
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
                "--test-only-own" => args.test_only_own = true,
                "--quit" => args.quit = true,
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

/// Absolute form of a command-line path (relative and drive-relative `C:x` resolve against the
/// current directory of that drive).
fn absolute(p: PathBuf) -> Result<PathBuf> {
    std::path::absolute(&p).with_context(|| format!("resolve {}", p.display()))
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
        Paths::from_env(
            std::env::var_os(HOST_FILE_ENV),
            std::env::var_os("LOCALAPPDATA"),
        )
    }

    /// `host_file_env` = `OMP_DESKTOP_HOST_FILE`, `local_app_data` = `LOCALAPPDATA`. Every data
    /// file is written under `data_dir`, so both must be fully absolute: a relative or
    /// drive-relative value (e.g. `C:jx\host.json` after a shell ate the backslashes) would scatter
    /// overlays and logs into whatever directory the host was started from.
    fn from_env(
        host_file_env: Option<OsString>,
        local_app_data: Option<OsString>,
    ) -> Result<Paths> {
        if let Some(file) = host_file_env.filter(|v| !v.is_empty()) {
            let raw = PathBuf::from(file);
            ensure!(
                raw.is_absolute(),
                "{HOST_FILE_ENV} must be an absolute path like C:\\dir\\host.json (got {}; \
                 quote it so the shell keeps the backslashes)",
                raw.display()
            );
            let host_file = absolute(raw)?;
            let data_dir = match (host_file.parent(), host_file.file_name()) {
                (Some(dir), Some(_)) if dir.has_root() => dir.to_path_buf(),
                _ => bail!(
                    "{HOST_FILE_ENV} must name a file inside a directory (got {})",
                    host_file.display()
                ),
            };
            return Ok(Paths {
                host_file,
                data_dir,
                test_mode: true,
            });
        }
        let data_dir = data_dir_under(local_app_data)?;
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

/// The real host's data dir, `%LOCALAPPDATA%\OmpDesktop`.
pub fn default_data_dir() -> Result<PathBuf> {
    data_dir_under(std::env::var_os("LOCALAPPDATA"))
}

/// `<local_app_data>\OmpDesktop`; `local_app_data` must be absolute.
fn data_dir_under(local_app_data: Option<OsString>) -> Result<PathBuf> {
    let local = PathBuf::from(
        local_app_data
            .filter(|v| !v.is_empty())
            .context("LOCALAPPDATA is not set")?,
    );
    ensure!(
        local.is_absolute(),
        "LOCALAPPDATA is not an absolute path ({})",
        local.display()
    );
    Ok(absolute(local)?.join("OmpDesktop"))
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

#[cfg(test)]
mod tests {
    use super::*;

    fn paths(host_file: Option<&str>) -> Result<Paths> {
        Paths::from_env(
            host_file.map(OsString::from),
            Some(OsString::from(r"C:\Users\u\AppData\Local")),
        )
    }

    #[test]
    fn default_data_dir_is_under_local_app_data() {
        let p = paths(None).unwrap();
        assert!(!p.test_mode);
        assert_eq!(
            p.data_dir,
            Path::new(r"C:\Users\u\AppData\Local\OmpDesktop")
        );
        assert_eq!(p.host_file, p.data_dir.join("host.json"));
        assert_eq!(paths(Some("")).unwrap().data_dir, p.data_dir);
    }

    #[test]
    fn host_file_override_is_absolute_and_normalized() {
        let p = paths(Some(r"C:\j\x\.spike-tmp\t\..\host.json")).unwrap();
        assert!(p.test_mode);
        assert_eq!(p.host_file, Path::new(r"C:\j\x\.spike-tmp\host.json"));
        assert_eq!(p.data_dir, Path::new(r"C:\j\x\.spike-tmp"));
        assert!(p.data_dir.join("omp-overlay.yml").is_absolute());
        assert!(p.logs_dir().is_absolute());
    }

    /// The stray `omp-overlay*.yml` / `omp-desktop.png` / `logs\` in the repo root came from
    /// `OMP_DESKTOP_HOST_FILE=C:\j\omp-desktop\.spike-tmp\tray-test\host.json` passed unquoted
    /// through bash: `C:jomp-desktop.spike-tmptray-testhost.json` has data dir `C:` = the cwd.
    #[test]
    fn relative_and_drive_relative_host_files_are_rejected() {
        for bad in [
            "C:jomp-desktop.spike-tmptray-testhost.json",
            "host.json",
            r".spike-tmp\host.json",
            r"\j\host.json",
            "C:",
            r"C:\",
        ] {
            let err = paths(Some(bad)).unwrap_err().to_string();
            assert!(err.contains(HOST_FILE_ENV), "{bad}: {err}");
        }
    }

    #[test]
    fn relative_local_app_data_is_rejected() {
        assert!(Paths::from_env(None, Some(OsString::from(r"AppData\Local"))).is_err());
        assert!(Paths::from_env(None, Some(OsString::from("C:AppData"))).is_err());
        assert!(Paths::from_env(None, None).is_err());
    }
}
