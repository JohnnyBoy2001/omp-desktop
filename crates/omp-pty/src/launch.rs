//! Finding omp and the command that runs it. omp may be installed as `omp.exe` or only as a
//! launcher on PATH (an npm/bun `omp.cmd`/`omp.bat` shim, `omp.ps1`), and `ompPath`/`--omp` may
//! name any such script. A launcher's own process is not omp: [`crate::PtyManager::find_in_tree`]
//! finds the omp it started.

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};

/// Variable that hands a `.cmd`/`.bat` launcher's command line to `cmd.exe` (see
/// [`omp_command`]). The launched omp inherits it.
pub const LAUNCH_LINE_ENV: &str = "OMP_DESKTOP_LAUNCH_LINE";

/// A program, its arguments, and variables to set on top of the inherited environment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OmpCommand {
    pub program: PathBuf,
    pub args: Vec<OsString>,
    pub env: Vec<(OsString, OsString)>,
}

/// The omp to run: `explicit` if it is a file, else `%LOCALAPPDATA%\omp\omp.exe`, else `omp`
/// on PATH (in each directory `omp.exe`, `omp.cmd`, `omp.bat`), else `omp.ps1` on PATH.
pub fn find_omp(explicit: Option<PathBuf>) -> Option<PathBuf> {
    explicit
        .filter(|p| p.is_file())
        .or_else(|| {
            std::env::var_os("LOCALAPPDATA")
                .map(|d| PathBuf::from(d).join("omp").join("omp.exe"))
                .filter(|p| p.is_file())
        })
        .or_else(|| search_path_first(&["omp.exe", "omp.cmd", "omp.bat"]))
        .or_else(|| search_path("omp.ps1"))
}

/// How to run `omp args`: an executable directly, a `.cmd`/`.bat` through `cmd.exe`, a `.ps1`
/// through PowerShell.
pub fn omp_command(omp: &Path, args: Vec<OsString>) -> Result<OmpCommand> {
    let ext = omp
        .extension()
        .and_then(OsStr::to_str)
        .map(str::to_ascii_lowercase);
    match ext.as_deref() {
        Some("cmd" | "bat") => {
            // cmd.exe would mangle a command line passed as arguments (quote stripping, `%`
            // expansion, `&`/`^` outside quotes). One `%VAR%` reference is expanded exactly
            // once and its value is not rescanned, so every argument arrives as quoted here.
            let mut line = cmd_quote(omp.as_os_str())?;
            for arg in &args {
                line.push(' ');
                line.push_str(&cmd_quote(arg)?);
            }
            Ok(OmpCommand {
                program: comspec().context("cmd.exe not found")?,
                args: vec![
                    "/d".into(),
                    "/v:off".into(),
                    "/c".into(),
                    format!("%{LAUNCH_LINE_ENV}%").into(),
                ],
                env: vec![(LAUNCH_LINE_ENV.into(), line.into())],
            })
        }
        Some("ps1") => {
            let mut ps_args: Vec<OsString> = [
                "-NoLogo",
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
            ]
            .map(OsString::from)
            .into();
            ps_args.push(omp.into());
            ps_args.extend(args);
            Ok(OmpCommand {
                program: powershell()
                    .with_context(|| format!("PowerShell not found to run {}", omp.display()))?,
                args: ps_args,
                env: Vec::new(),
            })
        }
        _ => Ok(OmpCommand {
            program: omp.to_owned(),
            args,
            env: Vec::new(),
        }),
    }
}

/// PowerShell 7 (`pwsh.exe`) on PATH, else Windows PowerShell on PATH or in `%SystemRoot%`.
pub fn powershell() -> Option<PathBuf> {
    search_path("pwsh.exe")
        .or_else(|| search_path("powershell.exe"))
        .or_else(|| system32(r"WindowsPowerShell\v1.0\powershell.exe"))
}

/// `name` on PATH (exact file name).
pub fn search_path(name: &str) -> Option<PathBuf> {
    search_path_first(&[name])
}

/// The first of `names` found walking PATH: every name in a directory before the next one.
fn search_path_first(names: &[&str]) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .flat_map(|dir| names.iter().map(move |name| dir.join(name)))
        .find(|p| p.is_file())
}

fn comspec() -> Option<PathBuf> {
    std::env::var_os("ComSpec")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute() && p.is_file())
        .or_else(|| system32("cmd.exe"))
}

fn system32(rel: &str) -> Option<PathBuf> {
    std::env::var_os("SystemRoot")
        .map(|root| PathBuf::from(root).join("System32").join(rel))
        .filter(|p| p.is_file())
}

/// `arg` in double quotes, split back by the MSVC rules (trailing backslashes doubled). Inside
/// quotes cmd.exe takes `&|<>^()` literally; a quote or line break cannot be passed.
fn cmd_quote(arg: &OsStr) -> Result<String> {
    let s = arg
        .to_str()
        .with_context(|| format!("{arg:?} is not valid Unicode"))?;
    if s.contains(['"', '\r', '\n', '\0']) {
        bail!("{s:?} cannot be passed to a .cmd/.bat launcher (quote or line break)");
    }
    let trailing = s.len() - s.trim_end_matches('\\').len();
    Ok(format!("\"{s}{}\"", "\\".repeat(trailing)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exe_runs_directly() {
        let cmd = omp_command(Path::new(r"C:\omp\omp.exe"), vec!["launch".into()]).unwrap();
        assert_eq!(cmd.program, Path::new(r"C:\omp\omp.exe"));
        assert_eq!(cmd.args, vec![OsString::from("launch")]);
        assert!(cmd.env.is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn cmd_launcher_line_quotes_every_argument() {
        let cmd = omp_command(
            Path::new(r"C:\x y\omp.CMD"),
            vec![
                "launch".into(),
                r"C:\a&b\100%PATH%^".into(),
                r"C:\".into(),
                "".into(),
            ],
        )
        .unwrap();
        assert!(cmd.program.ends_with("cmd.exe"));
        assert_eq!(
            cmd.args,
            ["/d", "/v:off", "/c", "%OMP_DESKTOP_LAUNCH_LINE%"].map(OsString::from)
        );
        assert_eq!(
            cmd.env,
            vec![(
                OsString::from(LAUNCH_LINE_ENV),
                OsString::from(r#""C:\x y\omp.CMD" "launch" "C:\a&b\100%PATH%^" "C:\\" """#)
            )]
        );
    }

    #[test]
    fn cmd_launcher_refuses_a_quote() {
        let err = omp_command(Path::new(r"C:\omp.bat"), vec![r#"a"b"#.into()]).unwrap_err();
        assert!(format!("{err:#}").contains("cannot be passed"), "{err:#}");
    }

    #[cfg(windows)]
    #[test]
    fn ps1_launcher_runs_through_powershell_file() {
        let cmd = omp_command(Path::new(r"C:\npm\omp.ps1"), vec!["launch".into()]).unwrap();
        let exe = cmd.program.file_name().unwrap().to_ascii_lowercase();
        assert!(exe == "pwsh.exe" || exe == "powershell.exe", "{exe:?}");
        assert_eq!(
            cmd.args,
            [
                "-NoLogo",
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                r"C:\npm\omp.ps1",
                "launch"
            ]
            .map(OsString::from)
        );
    }
}
