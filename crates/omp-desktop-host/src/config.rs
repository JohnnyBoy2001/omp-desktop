//! Command line, paths, and launch-time configuration.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail, ensure};

pub const HOST_FILE_ENV: &str = "OMP_DESKTOP_HOST_FILE";

/// Exit code of a usage or environment error.
pub const EXIT_USAGE: u8 = 2;
/// Exit code of `--quit --if-busy abort` when sessions stayed busy (host left running).
pub const EXIT_BUSY: u8 = 3;
/// Exit code of `--quit --restore` when the host could not save its sessions (host left running).
pub const EXIT_NOT_SAVED: u8 = 4;

/// Build stamp from build.rs: 40 lowercase hex, or `unknown`.
const BUILD_COMMIT: &str = env!("OMP_DESKTOP_COMMIT");
/// Build stamp from build.rs: `true`, `false`, or `unknown`.
const BUILD_DIRTY: &str = env!("OMP_DESKTOP_DIRTY");

/// Commit this host was built from (`None` = unknown).
pub fn build_commit() -> Option<&'static str> {
    (BUILD_COMMIT != "unknown").then_some(BUILD_COMMIT)
}

/// Whether the build tree had uncommitted or untracked files (`None` = unknown).
pub fn build_dirty() -> Option<bool> {
    match BUILD_DIRTY {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    }
}

/// The one `--version` line.
pub fn version_line() -> String {
    format!(
        "omp-desktop-host {} commit={BUILD_COMMIT} dirty={BUILD_DIRTY}",
        env!("CARGO_PKG_VERSION")
    )
}

pub const USAGE: &str = "\
usage: omp-desktop-host [--background] [--open] [--headless]
                        [--omp PATH] [--bridge PATH]
                        [--test-spawn-dir DIR] [--test-model MODEL] [--test-history-dir DIR]...
                        [--test-only-own]
       omp-desktop-host --activate <omp-desktop-host:...>
       omp-desktop-host --quit [--restore] [--wait-idle SECS] [--if-busy quit|abort]
       omp-desktop-host --version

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
  --restore           with --quit: the host first saves its omp sessions and terminals; the next
                      host start restores them. If the save fails, the host keeps running (exit 4)
  --wait-idle SECS    with --quit: first wait up to SECS (default 0) until no host-owned omp
                      session is busy or waiting for input
  --if-busy quit|abort  with --quit: when sessions are still busy after the wait (with no wait:
                      busy now), quit anyway (default) or exit 3 and leave the host running
  -V, --version       print `omp-desktop-host <version> commit=<sha|unknown> dirty=<true|false|unknown>`

exit codes: 0 ok (also: no host running); 1 failure; 2 usage or environment error;
3 --if-busy abort: sessions still busy, host left running;
4 --restore: the sessions could not be saved, host left running

env OMP_DESKTOP_HOST_FILE=<absolute path\\host.json> isolates a test host: its data dir is that
file's directory, the single-instance mutex is per path, and neither login autostart nor the toast
AUMID/protocol handler is registered. Its toast clicks reach it only if that path is a local
<drive>:\\...\\host.json. A value naming the real host file (%LOCALAPPDATA%\\OmpDesktop\\host.json,
which every host-spawned omp and its child shells inherit) is the real host, not a test host, and
the TEST ONLY flags are then refused (exit 2).";

/// `--if-busy`: what `--quit` does when sessions are still busy after `--wait-idle`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum IfBusy {
    /// Quit anyway (busy turns are interrupted).
    #[default]
    Quit,
    /// Leave the host running and exit with [`EXIT_BUSY`].
    Abort,
}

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
    /// First TEST ONLY flag on the command line; refused unless the host file is a test one.
    pub test_flag: Option<String>,
    pub activate: Option<String>,
    /// Stop the running host for this data dir (installer upgrade/uninstall).
    pub quit: bool,
    /// `--quit --restore`: the stopped host saves its sessions for the next start.
    pub restore: bool,
    /// `--quit --wait-idle`: seconds to wait for busy host-owned sessions first.
    pub wait_idle_secs: u64,
    pub if_busy: IfBusy,
}

/// Process exit instead of running: a helper mode's output or a usage error.
#[derive(Debug, PartialEq, Eq)]
pub struct Exit {
    pub code: u8,
    pub text: String,
    /// Print to stderr (errors) rather than stdout.
    pub stderr: bool,
}

impl Exit {
    pub fn ok(text: impl Into<String>) -> Exit {
        Exit {
            code: 0,
            text: text.into(),
            stderr: false,
        }
    }

    pub fn emit(self) -> std::process::ExitCode {
        if self.stderr {
            eprintln!("{}", self.text);
        } else {
            println!("{}", self.text);
        }
        std::process::ExitCode::from(self.code)
    }
}

impl Args {
    /// The process command line. `--help` and `--version` print and exit 0 here, before any
    /// path, log, mutex or WebSocket work; a usage error exits [`EXIT_USAGE`].
    pub fn parse() -> Result<Args, Exit> {
        Args::parse_from(std::env::args_os().skip(1))
    }

    fn parse_from(argv: impl IntoIterator<Item = OsString>) -> Result<Args, Exit> {
        Args::parse_flags(argv).map_err(|err| Exit {
            code: EXIT_USAGE,
            text: format!("{err:#}"),
            stderr: true,
        })?
    }

    fn parse_flags(argv: impl IntoIterator<Item = OsString>) -> Result<Result<Args, Exit>> {
        let mut args = Args {
            test_model: "github-copilot/gpt-5-mini".into(),
            ..Args::default()
        };
        let mut quit_only = Vec::new();
        let mut it = argv.into_iter();
        while let Some(flag) = it.next() {
            let flag = flag.to_string_lossy().into_owned();
            match flag.as_str() {
                "--background" => {}
                "--open" => args.open = true,
                "--headless" => args.headless = true,
                "--test-only-own" => {
                    args.test_only_own = true;
                    args.test_flag.get_or_insert(flag);
                }
                "--quit" => args.quit = true,
                "--restore" => {
                    args.restore = true;
                    quit_only.push(flag);
                }
                "-h" | "--help" => return Ok(Err(Exit::ok(USAGE))),
                "-V" | "--version" => return Ok(Err(Exit::ok(version_line()))),
                "--omp" | "--bridge" | "--test-spawn-dir" | "--test-model"
                | "--test-history-dir" | "--activate" | "--wait-idle" | "--if-busy" => {
                    if flag.starts_with("--test-") {
                        args.test_flag.get_or_insert_with(|| flag.clone());
                    }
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
                        "--wait-idle" => {
                            args.wait_idle_secs = value
                                .to_str()
                                .and_then(|v| v.parse().ok())
                                .with_context(|| {
                                    format!("--wait-idle needs whole seconds\n{USAGE}")
                                })?;
                            quit_only.push(flag);
                        }
                        "--if-busy" => {
                            args.if_busy = match value.to_str() {
                                Some("quit") => IfBusy::Quit,
                                Some("abort") => IfBusy::Abort,
                                _ => bail!("--if-busy must be quit or abort\n{USAGE}"),
                            };
                            quit_only.push(flag);
                        }
                        _ => args.activate = Some(value.to_string_lossy().into_owned()),
                    }
                }
                _ => bail!("unknown argument {flag}\n{USAGE}"),
            }
        }
        if let Some(flag) = quit_only.first()
            && !args.quit
        {
            bail!("{flag} needs --quit\n{USAGE}");
        }
        Ok(Ok(args))
    }
}

/// Why this host must not start: TEST ONLY flags on the real host file. A test host needs its own
/// `OMP_DESKTOP_HOST_FILE`; an inherited real one (host-spawned omp passes it to every child shell)
/// or a mangled override must never turn a test run into a second real host.
pub fn test_flag_refusal(args: &Args, paths: &Paths) -> Option<String> {
    let flag = args.test_flag.as_deref()?;
    (!paths.test_mode).then(|| {
        format!(
            "{flag} is TEST ONLY, but the host file is the real one ({}). Set {HOST_FILE_ENV} to an \
             absolute test path such as C:\\...\\.spike-tmp\\<name>\\host.json in the same script \
             that starts the host.",
            paths.host_file.display()
        )
    })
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
    /// `OMP_DESKTOP_HOST_FILE` names a file other than the real host file (isolated test host).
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
    ///
    /// An override naming the default host file is the real host, not a test host. Every omp the
    /// real host spawns inherits exactly that override, so a host started from such a session must
    /// still contend for the real mutex; a per-path test mutex would let it overwrite the live
    /// host's `host.json` and strand it.
    fn from_env(
        host_file_env: Option<OsString>,
        local_app_data: Option<OsString>,
    ) -> Result<Paths> {
        let real = |data_dir: PathBuf| Paths {
            host_file: data_dir.join("host.json"),
            data_dir,
            test_mode: false,
        };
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
            // Host-spawned omp exports the real host file to every child process: a host started
            // from such a shell is the real host (real mutex, no test flags), never a test host
            // that could run beside it and replace its host.json.
            if let Ok(default_dir) = data_dir_under(local_app_data)
                && same_path(&host_file, &default_dir.join("host.json"))
            {
                return Ok(real(default_dir));
            }
            return Ok(Paths {
                host_file,
                data_dir,
                test_mode: true,
            });
        }
        Ok(real(data_dir_under(local_app_data)?))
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

/// Windows path equality: case-insensitive over the normalized absolute forms.
fn same_path(a: &Path, b: &Path) -> bool {
    a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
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

    /// Host-spawned omp inherits `OMP_DESKTOP_HOST_FILE=<default host.json>`. A host started from
    /// such a session took a per-path test mutex, overwrote the live host's host.json, and left it
    /// unreachable once it exited.
    #[test]
    fn default_host_file_override_is_the_real_host() {
        let real = paths(None).unwrap();
        for env in [
            r"C:\Users\u\AppData\Local\OmpDesktop\host.json",
            r"c:\users\U\AppData\Local\OmpDesktop\.\HOST.json",
        ] {
            let p = paths(Some(env)).unwrap();
            assert!(!p.test_mode, "{env}");
            assert_eq!(p.mutex_name(), real.mutex_name(), "{env}");
            assert_eq!(p.host_file, real.host_file, "{env}");
            assert_eq!(p.data_dir, real.data_dir, "{env}");
        }
        let other = paths(Some(r"C:\Users\u\AppData\Local\OmpDesktop\t\host.json")).unwrap();
        assert!(other.test_mode);
        assert_ne!(other.mutex_name(), real.mutex_name());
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

    /// The 2026-10 incident: an agent shell inherited the real host file from its host-spawned omp,
    /// a test host started there ran beside the real host and replaced its host.json.
    #[test]
    fn inherited_real_host_file_is_the_real_host_and_refuses_test_flags() {
        let real = paths(None).unwrap();
        for inherited in [
            r"C:\Users\u\AppData\Local\OmpDesktop\host.json",
            r"c:\users\U\appdata\local\ompdesktop\x\..\HOST.JSON",
        ] {
            let p = paths(Some(inherited)).unwrap();
            assert!(!p.test_mode, "{inherited}");
            assert_eq!(p.host_file, real.host_file);
            assert_eq!(p.data_dir, real.data_dir);
            assert_eq!(p.mutex_name(), real.mutex_name());
        }
        for argv in [
            &["--headless", "--test-only-own"][..],
            &["--test-spawn-dir", r"C:\t\spawn"],
            &["--test-history-dir", r"C:\t\h"],
            &["--test-model", "m"],
        ] {
            let args = parse(argv).unwrap();
            let refusal = test_flag_refusal(&args, &real).expect("refused on the real host file");
            assert!(refusal.starts_with(argv.iter().find(|a| a.starts_with("--test-")).unwrap()));
            let test = paths(Some(r"C:\j\x\.spike-tmp\t\host.json")).unwrap();
            assert_eq!(test_flag_refusal(&args, &test), None, "{argv:?}");
        }
        assert_eq!(
            test_flag_refusal(&parse(&["--headless"]).unwrap(), &real),
            None
        );
    }

    fn parse(argv: &[&str]) -> Result<Args, Exit> {
        Args::parse_from(argv.iter().map(OsString::from))
    }

    #[test]
    fn version_prints_one_stamp_line_and_exits_zero() {
        for flag in ["--version", "-V"] {
            // Wins over everything else on the line, like --help: no host work at all.
            let exit = parse(&["--headless", flag, "--bogus"]).unwrap_err();
            assert_eq!(exit.code, 0);
            assert!(!exit.stderr);
            assert_eq!(exit.text, version_line());
            assert!(!exit.text.contains('\n'));
        }
        let line = version_line();
        let rest = line
            .strip_prefix(&format!(
                "omp-desktop-host {} commit=",
                env!("CARGO_PKG_VERSION")
            ))
            .unwrap();
        let (commit, dirty) = rest.split_once(" dirty=").unwrap();
        assert!(
            commit == "unknown"
                || (commit.len() == 40
                    && commit
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))),
            "{commit}"
        );
        assert!(["true", "false", "unknown"].contains(&dirty), "{dirty}");
        assert_eq!(build_commit().is_some(), commit != "unknown");
        assert_eq!(
            build_dirty().map(|d| d.to_string()).as_deref(),
            Some(dirty).filter(|d| *d != "unknown")
        );
        assert_eq!(parse(&["-h"]).unwrap_err().code, 0);
    }

    #[test]
    fn quit_flags_parse_with_defaults() {
        let plain = parse(&["--quit"]).unwrap();
        assert!(plain.quit && !plain.restore);
        assert_eq!(plain.wait_idle_secs, 0);
        assert_eq!(plain.if_busy, IfBusy::Quit);
        let full = parse(&[
            "--restore",
            "--wait-idle",
            "600",
            "--if-busy",
            "abort",
            "--quit",
        ])
        .unwrap();
        assert!(full.quit && full.restore);
        assert_eq!(full.wait_idle_secs, 600);
        assert_eq!(full.if_busy, IfBusy::Abort);
        assert_eq!(
            parse(&["--quit", "--if-busy", "quit"]).unwrap().if_busy,
            IfBusy::Quit
        );
    }

    #[test]
    fn quit_flag_misuse_is_a_usage_error() {
        for argv in [
            &["--restore"][..],
            &["--wait-idle", "5"],
            &["--wait-idle", "0"],
            &["--if-busy", "quit"],
            &["--open", "--restore"],
            &["--quit", "--wait-idle"],
            &["--quit", "--wait-idle", "-1"],
            &["--quit", "--wait-idle", "1.5"],
            &["--quit", "--if-busy", "wait"],
            &["--quit", "--if-busy"],
            &["--quit", "--unknown"],
        ] {
            let exit = parse(argv).unwrap_err();
            assert_eq!(exit.code, EXIT_USAGE, "{argv:?}");
            assert!(exit.stderr, "{argv:?}");
            assert!(exit.text.contains("usage:"), "{argv:?}: {}", exit.text);
        }
        assert!(
            parse(&["--restore"])
                .unwrap_err()
                .text
                .starts_with("--restore needs --quit")
        );
    }
}
