//! Language server definitions: the built-in `typescript` and `csharp` servers, overridden or
//! extended by the `lsp.servers` app setting, and project-root detection from root markers.

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

use serde::Deserialize;

/// One language server definition after settings are applied.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ServerConfig {
    pub id: String,
    pub name: String,
    /// Program name (resolved on `PATH` with `PATHEXT`, plus the dotnet/npm global tool folders)
    /// or an absolute path.
    pub command: String,
    pub args: Vec<String>,
    /// Lowercase file extension without the dot → LSP `languageId`.
    pub extensions: BTreeMap<String, String>,
    /// Priority tiers of root markers: the first tier with a match anywhere between the file and
    /// the Files root wins; within a tier the nearest directory wins. Patterns may use `*`/`?`.
    pub root_markers: Vec<Vec<String>>,
    pub install_command: Option<String>,
    pub disabled: bool,
}

pub const TYPESCRIPT: &str = "typescript";
pub const CSHARP: &str = "csharp";

fn strings(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| (*s).to_owned()).collect()
}

fn extensions(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
    pairs
        .iter()
        .map(|(ext, lang)| ((*ext).to_owned(), (*lang).to_owned()))
        .collect()
}

pub fn builtins() -> Vec<ServerConfig> {
    vec![
        ServerConfig {
            id: TYPESCRIPT.into(),
            name: "TypeScript language server".into(),
            command: "typescript-language-server".into(),
            args: strings(&["--stdio"]),
            extensions: extensions(&[
                ("ts", "typescript"),
                ("mts", "typescript"),
                ("cts", "typescript"),
                ("tsx", "typescriptreact"),
                ("js", "javascript"),
                ("mjs", "javascript"),
                ("cjs", "javascript"),
                ("jsx", "javascriptreact"),
            ]),
            root_markers: vec![strings(&["tsconfig.json", "jsconfig.json", "package.json"])],
            // TypeScript 7 (the native port, npm `latest`) ships no `tsserver.js`, which
            // typescript-language-server needs ("Could not find a valid TypeScript installation").
            install_command: Some("npm install -g typescript-language-server typescript@6".into()),
            disabled: false,
        },
        ServerConfig {
            id: CSHARP.into(),
            name: "C# language server".into(),
            command: "roslyn-language-server".into(),
            args: strings(&["--stdio", "--autoLoadProjects"]),
            extensions: extensions(&[("cs", "csharp")]),
            root_markers: vec![strings(&["*.sln", "*.slnx"]), strings(&["*.csproj"])],
            install_command: Some(
                "dotnet tool install --global roslyn-language-server --prerelease".into(),
            ),
            disabled: false,
        },
    ]
}

/// A root-marker tier in settings: one pattern or a group of alternatives.
#[derive(Deserialize)]
#[serde(untagged)]
enum MarkerTier {
    One(String),
    Any(Vec<String>),
}

/// One `lsp.servers` entry: an override of the built-in with the same `id`, or a new server
/// (which needs `command` and `extensions`).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ServerSetting {
    id: String,
    name: Option<String>,
    command: Option<String>,
    args: Option<Vec<String>>,
    extensions: Option<BTreeMap<String, String>>,
    root_markers: Option<Vec<MarkerTier>>,
    install_command: Option<String>,
    disabled: Option<bool>,
}

fn normalize_extensions(map: BTreeMap<String, String>) -> BTreeMap<String, String> {
    map.into_iter()
        .map(|(ext, lang)| (ext.trim_start_matches('.').to_lowercase(), lang))
        .collect()
}

fn tiers(markers: Vec<MarkerTier>) -> Vec<Vec<String>> {
    markers
        .into_iter()
        .map(|tier| match tier {
            MarkerTier::One(pattern) => vec![pattern],
            MarkerTier::Any(patterns) => patterns,
        })
        .filter(|tier| !tier.is_empty())
        .collect()
}

/// Built-ins with the `lsp.servers` setting applied (`null`/absent = built-ins only). Servers the
/// setting adds come first, so they win an extension over a built-in.
pub fn effective(setting: Option<serde_json::Value>) -> Result<Vec<ServerConfig>, String> {
    let entries: Vec<ServerSetting> = match setting {
        None | Some(serde_json::Value::Null) => Vec::new(),
        Some(value) => serde_json::from_value(value).map_err(|e| format!("lsp.servers: {e}"))?,
    };
    let mut builtin = builtins();
    let mut added: Vec<ServerConfig> = Vec::new();
    for entry in entries {
        let id = entry.id.trim().to_owned();
        if id.is_empty() {
            return Err("lsp.servers: every entry needs an `id`".into());
        }
        let known = builtin
            .iter()
            .chain(added.iter())
            .any(|server| server.id == id);
        if !known {
            let command = entry.command.clone().filter(|c| !c.trim().is_empty());
            let has_extensions = entry.extensions.as_ref().is_some_and(|m| !m.is_empty());
            let (Some(command), true) = (command, has_extensions) else {
                return Err(format!(
                    "lsp.servers: new server {id:?} needs `command` and `extensions`"
                ));
            };
            added.push(ServerConfig {
                id: id.clone(),
                name: id.clone(),
                command,
                args: Vec::new(),
                extensions: BTreeMap::new(),
                root_markers: Vec::new(),
                install_command: None,
                disabled: false,
            });
        }
        let server = builtin
            .iter_mut()
            .chain(added.iter_mut())
            .find(|server| server.id == id)
            .expect("server present");
        if let Some(name) = entry.name.filter(|n| !n.trim().is_empty()) {
            server.name = name;
        }
        if let Some(command) = entry.command.filter(|c| !c.trim().is_empty()) {
            server.command = command;
        }
        if let Some(args) = entry.args {
            server.args = args;
        }
        if let Some(map) = entry.extensions {
            server.extensions = normalize_extensions(map);
        }
        if let Some(markers) = entry.root_markers {
            server.root_markers = tiers(markers);
        }
        if let Some(install) = entry.install_command {
            server.install_command = Some(install).filter(|c| !c.trim().is_empty());
        }
        if let Some(disabled) = entry.disabled {
            server.disabled = disabled;
        }
    }
    added.extend(builtin);
    Ok(added)
}

/// The enabled server handling `path`'s extension and the file's `languageId`.
pub fn for_file<'a>(
    servers: &'a [ServerConfig],
    path: &Path,
) -> Option<(&'a ServerConfig, &'a str)> {
    let ext = path.extension()?.to_str()?.to_lowercase();
    servers
        .iter()
        .filter(|server| !server.disabled)
        .find_map(|server| Some((server, server.extensions.get(&ext)?.as_str())))
}

/// Case-insensitive match of a file name against a pattern with `*` and `?` wildcards.
fn glob_match(pattern: &str, name: &str) -> bool {
    let pattern: Vec<char> = pattern.to_lowercase().chars().collect();
    let name: Vec<char> = name.to_lowercase().chars().collect();
    let (mut p, mut n) = (0, 0);
    let mut star: Option<(usize, usize)> = None;
    while n < name.len() {
        if p < pattern.len() && (pattern[p] == '?' || pattern[p] == name[n]) {
            p += 1;
            n += 1;
        } else if p < pattern.len() && pattern[p] == '*' {
            star = Some((p, n));
            p += 1;
        } else if let Some((sp, sn)) = star {
            p = sp + 1;
            n = sn + 1;
            star = Some((sp, sn + 1));
        } else {
            return false;
        }
    }
    pattern[p..].iter().all(|c| *c == '*')
}

/// Whether `dir` holds any marker of `tier`: a literal name as any entry (`.git` may be a folder
/// or a file), a wildcard pattern as a file name.
fn has_marker(dir: &Path, tier: &[String]) -> bool {
    let (patterns, literals): (Vec<&String>, Vec<&String>) =
        tier.iter().partition(|p| p.contains(['*', '?']));
    if literals.iter().any(|name| dir.join(name).exists()) {
        return true;
    }
    if patterns.is_empty() {
        return false;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return false;
    };
    entries.flatten().any(|entry| {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        patterns.iter().any(|pattern| glob_match(pattern, &name))
            && entry.file_type().is_ok_and(|t| t.is_file())
    })
}

/// Project root of `file`: walks up from its directory to the drive root through each marker
/// tier in priority order (a Files root inside a project still finds the project's markers);
/// `files_root` when nothing matches.
pub fn project_root(file: &Path, files_root: &Path, markers: &[Vec<String>]) -> PathBuf {
    for tier in markers {
        if let Some(dir) = file.ancestors().skip(1).find(|dir| has_marker(dir, tier)) {
            return dir.to_path_buf();
        }
    }
    files_root.to_path_buf()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("omp-lsp-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn file(&self, rel: &str) -> PathBuf {
            let path = self.0.join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, "").unwrap();
            path
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn solution_preferred_over_nearer_project() {
        let tmp = TempDir::new("sln");
        tmp.file("repo/All.sln");
        tmp.file("repo/src/App/App.csproj");
        let file = tmp.file("repo/src/App/Models/User.cs");
        let csharp = &builtins()[1];
        let root = tmp.0.join("repo");
        assert_eq!(
            project_root(&file, &root, &csharp.root_markers),
            tmp.0.join("repo")
        );
        std::fs::remove_file(tmp.0.join("repo/All.sln")).unwrap();
        tmp.file("repo/All.slnx");
        assert_eq!(
            project_root(&file, &root, &csharp.root_markers),
            tmp.0.join("repo")
        );
        std::fs::remove_file(tmp.0.join("repo/All.slnx")).unwrap();
        assert_eq!(
            project_root(&file, &root, &csharp.root_markers),
            tmp.0.join("repo/src/App")
        );
    }

    #[test]
    fn nearest_marker_wins_within_a_tier_and_walk_continues_above_files_root() {
        let tmp = TempDir::new("ts");
        tmp.file("repo/tsconfig.json");
        tmp.file("repo/packages/ui/package.json");
        let deep = tmp.file("repo/packages/ui/src/Button.tsx");
        let shallow = tmp.file("repo/scripts/x.ts");
        let ts = &builtins()[0];
        let repo = tmp.0.join("repo");
        assert_eq!(
            project_root(&deep, &repo, &ts.root_markers),
            repo.join("packages/ui")
        );
        assert_eq!(project_root(&shallow, &repo, &ts.root_markers), repo);
        // A Files root below the project (session cwd = a subfolder) still finds its markers.
        let scripts = repo.join("scripts");
        assert_eq!(project_root(&shallow, &scripts, &ts.root_markers), repo);
        // No marker up to the drive root: the Files root.
        let none = tmp.file("none/lib/y.unknownext");
        let marker = vec![vec!["omp-lsp-test-marker-that-does-not-exist".to_owned()]];
        let none_root = tmp.0.join("none");
        assert_eq!(project_root(&none, &none_root, &marker), none_root);
    }

    #[test]
    fn settings_override_builtins_and_add_servers_first() {
        let servers = effective(Some(json!([
            { "id": "csharp", "disabled": true },
            { "id": "typescript", "args": ["--stdio", "--log-level", "4"], "rootMarkers": ["tsconfig.json", ["package.json"]] },
            { "id": "py", "command": "pyright-langserver", "extensions": { ".PY": "python", "ts": "typescript" } },
        ])))
        .unwrap();
        assert_eq!(servers[0].id, "py");
        assert_eq!(servers[0].name, "py");
        let ts = servers.iter().find(|s| s.id == "typescript").unwrap();
        assert_eq!(ts.command, "typescript-language-server");
        assert_eq!(ts.args, ["--stdio", "--log-level", "4"]);
        assert_eq!(
            ts.root_markers,
            vec![
                vec!["tsconfig.json".to_owned()],
                vec!["package.json".to_owned()]
            ]
        );
        assert_eq!(
            for_file(&servers, Path::new(r"C:\a\b.py")).unwrap().1,
            "python"
        );
        assert_eq!(
            for_file(&servers, Path::new(r"C:\a\b.TS")).unwrap().0.id,
            "py"
        );
        assert!(for_file(&servers, Path::new(r"C:\a\b.cs")).is_none());
        assert!(for_file(&servers, Path::new(r"C:\a\Makefile")).is_none());

        assert!(effective(Some(json!([{ "id": "new" }]))).is_err());
        assert!(effective(Some(json!([{ "id": "typescript", "bogus": 1 }]))).is_err());
        assert_eq!(effective(None).unwrap(), builtins());
    }

    /// A literal directory marker still counts in a tier that also has wildcard alternatives.
    #[test]
    fn literal_markers_match_folders_in_mixed_tiers() {
        let tmp = TempDir::new("mixed");
        std::fs::create_dir_all(tmp.0.join("repo/.git")).unwrap();
        let file = tmp.file("repo/src/main.py");
        let tier = vec![vec![".git".to_owned(), "*.pyproj".to_owned()]];
        let files_root = tmp.0.join("repo/src");
        assert_eq!(project_root(&file, &files_root, &tier), tmp.0.join("repo"));
        // A folder named like a wildcard marker does not count.
        std::fs::create_dir_all(tmp.0.join("repo/src/x.pyproj")).unwrap();
        assert_eq!(project_root(&file, &files_root, &tier), tmp.0.join("repo"));
        tmp.file("repo/src/App.pyproj");
        assert_eq!(project_root(&file, &files_root, &tier), files_root);
    }

    #[test]
    fn glob_patterns() {
        assert!(glob_match("*.sln", "Big.Solution.SLN"));
        assert!(!glob_match("*.sln", "x.slnx"));
        assert!(glob_match("*.csproj", "a.csproj"));
        assert!(glob_match("a?c*", "abcdef"));
        assert!(!glob_match("tsconfig.json", "tsconfig.base.json"));
    }
}
