//! "Open in VS Code": launches `Code.exe` directly with an argument vector (no shell, no `.cmd`).

use std::{
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

use super::{
    error::{CmdError, CmdResult},
    fs::blocking,
    paths::{canonical_root, resolve},
};

/// `<install>\bin\<launcher>.cmd` → `<install>\<exe>` for stable and Insiders builds.
const LAUNCHERS: &[(&str, &str)] = &[
    ("code.cmd", "Code.exe"),
    ("code-insiders.cmd", "Code - Insiders.exe"),
];

/// Locates the VS Code executable from the `code` launcher on PATH, then default install dirs.
fn find_code_exe() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            for (launcher, exe) in LAUNCHERS {
                if dir.join(launcher).is_file()
                    && let Some(install) = dir.parent()
                {
                    let candidate = install.join(exe);
                    if candidate.is_file() {
                        return Some(candidate);
                    }
                }
            }
        }
    }
    let roots = ["LOCALAPPDATA", "ProgramFiles"]
        .into_iter()
        .filter_map(std::env::var_os)
        .map(PathBuf::from);
    roots
        .flat_map(|root| {
            [
                root.join("Programs")
                    .join("Microsoft VS Code")
                    .join("Code.exe"),
                root.join("Microsoft VS Code").join("Code.exe"),
            ]
        })
        .find(|candidate| candidate.is_file())
}

fn launch(
    code: &Path,
    root: &Path,
    target: Option<(PathBuf, Option<u32>, Option<u32>)>,
) -> CmdResult<()> {
    let mut command = Command::new(code);
    // The folder first so VS Code focuses (or opens) the window for this workspace.
    command.arg(root);
    if let Some((file, line, column)) = target {
        let mut goto = file.into_os_string();
        if let Some(line) = line {
            goto.push(format!(":{line}"));
            if let Some(column) = column {
                goto.push(format!(":{column}"));
            }
        }
        command.arg("--goto").arg(goto);
    }
    command
        .env_remove("ELECTRON_RUN_AS_NODE")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(drop)
        .map_err(|e| CmdError::io(format!("launch {}", code.display()), e))
}

/// Opens `root` in VS Code, and `path` (relative to `root`) at `line`/`column` when given.
#[tauri::command]
pub async fn open_in_vscode(
    root: String,
    path: Option<String>,
    line: Option<u32>,
    column: Option<u32>,
) -> CmdResult<()> {
    blocking(move || {
        let root = canonical_root(&root)?;
        let target = match path.as_deref() {
            Some(rel) if !rel.is_empty() => Some((resolve(&root, rel)?, line, column)),
            _ => None,
        };
        let code = find_code_exe()
            .ok_or_else(|| CmdError::new("vscode_missing", "VS Code (code) was not found"))?;
        launch(&code, &root, target)
    })
    .await
}
