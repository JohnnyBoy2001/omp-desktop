//! "Open in VS Code" for the VS Code family (VS Code, VS Code Insiders, Cursor, VSCodium, Windsurf):
//! launches the editor's executable directly with an argument vector (no shell, no `.cmd`).

use std::{
    ffi::OsString,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

use super::{
    error::{CmdError, CmdResult},
    fs::blocking,
    paths::{canonical_root, resolve},
};

/// A VS Code-family editor: its `.cmd` launcher (in a `bin` folder inside the install), its executable (in the
/// install folder), and its default install folder name under `%LOCALAPPDATA%\Programs` (user setup) and
/// `%ProgramFiles%` (system setup).
struct Editor {
    name: &'static str,
    launcher: &'static str,
    exe: &'static str,
    folder: &'static str,
}

/// Discovery order; the first installed editor wins.
const EDITORS: &[Editor] = &[
    Editor {
        name: "VS Code",
        launcher: "code.cmd",
        exe: "Code.exe",
        folder: "Microsoft VS Code",
    },
    Editor {
        name: "VS Code Insiders",
        launcher: "code-insiders.cmd",
        exe: "Code - Insiders.exe",
        folder: "Microsoft VS Code Insiders",
    },
    Editor {
        name: "Cursor",
        launcher: "cursor.cmd",
        exe: "Cursor.exe",
        folder: "cursor",
    },
    Editor {
        name: "VSCodium",
        launcher: "codium.cmd",
        exe: "VSCodium.exe",
        folder: "VSCodium",
    },
    Editor {
        name: "Windsurf",
        launcher: "windsurf.cmd",
        exe: "Windsurf.exe",
        folder: "Windsurf",
    },
];

/// Install-folder levels above a launcher's folder: `<install>\bin` (VS Code) to `<install>\resources\app\bin` (Cursor).
const LAUNCHER_DEPTH: usize = 3;

/// Locates the first installed editor in [`EDITORS`] order: each via its launcher on `PATH`, then its user and
/// system install folders. A launcher without the editor's executable above it is skipped (Cursor also installs
/// a `code.cmd`). `env` reads environment variables (`PATH`, `LOCALAPPDATA`, `ProgramFiles`).
fn find_editor(env: impl Fn(&str) -> Option<OsString>) -> Option<(&'static Editor, PathBuf)> {
    let path_dirs: Vec<PathBuf> = env("PATH")
        .map(|path| std::env::split_paths(&path).collect())
        .unwrap_or_default();
    let roots: Vec<PathBuf> = [
        env("LOCALAPPDATA").map(|dir| PathBuf::from(dir).join("Programs")),
        env("ProgramFiles").map(PathBuf::from),
    ]
    .into_iter()
    .flatten()
    .collect();
    EDITORS.iter().find_map(|editor| {
        let on_path = path_dirs
            .iter()
            .filter(|dir| dir.join(editor.launcher).is_file())
            .flat_map(|dir| dir.ancestors().skip(1).take(LAUNCHER_DEPTH))
            .map(|install| install.join(editor.exe));
        let installed = roots
            .iter()
            .map(|root| root.join(editor.folder).join(editor.exe));
        on_path
            .chain(installed)
            .find(|exe| exe.is_file())
            .map(|exe| (editor, exe))
    })
}

fn find_installed_editor() -> Option<(&'static Editor, PathBuf)> {
    find_editor(|key| std::env::var_os(key))
}

fn launch(
    code: &Path,
    root: &Path,
    target: Option<(PathBuf, Option<u32>, Option<u32>)>,
) -> CmdResult<()> {
    let mut command = Command::new(code);
    // The folder first so the editor focuses (or opens) the window for this workspace.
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

/// Name of the editor `open_in_vscode` launches (e.g. `"Cursor"`), or `None` when none is installed.
#[tauri::command]
pub async fn find_vscode_editor() -> CmdResult<Option<&'static str>> {
    blocking(|| Ok(find_installed_editor().map(|(editor, _)| editor.name))).await
}

/// Opens `root` in the first installed VS Code-family editor, and `path` (relative to `root`) at
/// `line`/`column` when given.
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
        let (_, exe) = find_installed_editor()
            .ok_or_else(|| CmdError::new("vscode_missing", "No VS Code-compatible editor found"))?;
        launch(&exe, &root, target)
    })
    .await
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    struct Fixture {
        dir: PathBuf,
    }

    impl Fixture {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir()
                .join(format!("omp-panes-vscode-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self { dir }
        }

        /// Creates the empty file `rel` and returns its path.
        fn file(&self, rel: &str) -> PathBuf {
            let path = self.dir.join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, "").unwrap();
            path
        }

        /// Finds an editor with `PATH` = `path` (fixture-relative folders) and the fixture's
        /// `local\Programs` / `pf` as the user / system install roots.
        fn find(&self, path: &[&str]) -> Option<(&'static str, PathBuf)> {
            let path = std::env::join_paths(path.iter().map(|rel| self.dir.join(rel))).unwrap();
            let env = HashMap::from([
                ("PATH", path),
                ("LOCALAPPDATA", self.dir.join("local").into_os_string()),
                ("ProgramFiles", self.dir.join("pf").into_os_string()),
            ]);
            find_editor(|key| env.get(key).cloned()).map(|(editor, exe)| (editor.name, exe))
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn nothing_installed_finds_nothing() {
        let fx = Fixture::new("none");
        assert_eq!(fx.find(&["empty"]), None);
        assert_eq!(find_editor(|_| None).map(|(editor, _)| editor.name), None);
    }

    #[test]
    fn editors_are_found_in_order_from_path_and_install_folders() {
        let fx = Fixture::new("order");
        let windsurf = fx.file(r"pf\Windsurf\Windsurf.exe");
        assert_eq!(fx.find(&[]), Some(("Windsurf", windsurf)));
        let codium = fx.file(r"local\Programs\VSCodium\VSCodium.exe");
        assert_eq!(fx.find(&[]), Some(("VSCodium", codium)));
        // Cursor's launcher lives in `resources\app\bin`; it also ships a `code.cmd` shim, which must not
        // count as VS Code.
        fx.file(r"cursor\resources\app\bin\cursor.cmd");
        fx.file(r"cursor\resources\app\bin\code.cmd");
        let cursor = fx.file(r"cursor\Cursor.exe");
        assert_eq!(
            fx.find(&[r"cursor\resources\app\bin"]),
            Some(("Cursor", cursor))
        );
        let insiders = fx.file(r"local\Programs\Microsoft VS Code Insiders\Code - Insiders.exe");
        assert_eq!(
            fx.find(&[r"cursor\resources\app\bin"]),
            Some(("VS Code Insiders", insiders))
        );
        let code = fx.file(r"pf\Microsoft VS Code\Code.exe");
        assert_eq!(
            fx.find(&[r"cursor\resources\app\bin"]),
            Some(("VS Code", code))
        );
    }

    #[test]
    fn path_launcher_beats_install_folders() {
        let fx = Fixture::new("path");
        fx.file(r"local\Programs\Microsoft VS Code\Code.exe");
        fx.file(r"custom\bin\code.cmd");
        let custom = fx.file(r"custom\Code.exe");
        assert_eq!(
            fx.find(&["empty", r"custom\bin"]),
            Some(("VS Code", custom))
        );
        // A launcher with no executable above it falls through to the install folders.
        fx.file(r"stray\bin\code.cmd");
        let user = fx.dir.join(r"local\Programs\Microsoft VS Code\Code.exe");
        assert_eq!(fx.find(&[r"stray\bin"]), Some(("VS Code", user)));
    }
}
