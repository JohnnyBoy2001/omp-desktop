//! Root canonicalisation and confinement of UI-supplied relative paths.

use std::path::{Path, PathBuf};

use super::error::{CmdError, CmdResult};

/// Strips the `\\?\` verbatim prefix `canonicalize` adds on Windows when the path is expressible
/// without it, so paths work as process working directories and compare like user-facing paths.
pub fn simplify(path: PathBuf) -> PathBuf {
    let Some(s) = path.to_str() else {
        return path;
    };
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        let bytes = rest.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            return PathBuf::from(rest);
        }
    }
    path
}

pub(super) fn canonicalize(path: &Path) -> std::io::Result<PathBuf> {
    std::fs::canonicalize(path).map(simplify)
}

/// Canonical form of an explicit root directory supplied by the UI.
pub fn canonical_root(root: &str) -> CmdResult<PathBuf> {
    let path = Path::new(root);
    if root.is_empty() || !path.is_absolute() {
        return Err(CmdError::invalid(format!(
            "root must be an absolute path: {root:?}"
        )));
    }
    let canon = canonicalize(path).map_err(|e| CmdError::io(format!("root {root}"), e))?;
    if !canon.is_dir() {
        return Err(CmdError::invalid(format!(
            "root is not a directory: {root}"
        )));
    }
    Ok(canon)
}

const RESERVED_DEVICE_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

fn validate_component(component: &str, rel: &str) -> CmdResult<()> {
    let bad = |why: &str| CmdError::new("outside_root", format!("invalid path {rel:?}: {why}"));
    if component == "." || component == ".." {
        return Err(bad("relative traversal"));
    }
    if component
        .chars()
        .any(|c| c.is_control() || matches!(c, ':' | '<' | '>' | '"' | '|' | '?' | '*'))
    {
        return Err(bad("reserved character"));
    }
    let stem = component.split('.').next().unwrap_or_default().trim_end();
    if RESERVED_DEVICE_NAMES
        .iter()
        .any(|name| stem.eq_ignore_ascii_case(name))
    {
        return Err(bad("reserved device name"));
    }
    Ok(())
}

/// Joins a `/`- or `\`-separated relative path onto `root`, rejecting absolute paths, traversal,
/// drive/stream syntax and device names. `""` resolves to `root` itself.
pub fn join_relative(root: &Path, rel: &str) -> CmdResult<PathBuf> {
    let mut path = root.to_path_buf();
    if rel.starts_with(['/', '\\']) {
        return Err(CmdError::new(
            "outside_root",
            format!("path must be relative: {rel:?}"),
        ));
    }
    for component in rel.split(['/', '\\']).filter(|c| !c.is_empty()) {
        validate_component(component, rel)?;
        path.push(component);
    }
    Ok(path)
}

fn ensure_under(root: &Path, canon: &Path, rel: &str) -> CmdResult<()> {
    if canon.starts_with(root) {
        Ok(())
    } else {
        Err(CmdError::new(
            "outside_root",
            format!("{rel:?} resolves outside the workspace root"),
        ))
    }
}

/// Resolves `rel` under `root` (already canonical). Links are followed and the final target must
/// stay under `root`. Paths that do not exist yet (new files, deleted files) are checked through
/// their nearest existing ancestor and returned lexically joined.
pub fn resolve(root: &Path, rel: &str) -> CmdResult<PathBuf> {
    let joined = join_relative(root, rel)?;
    match canonicalize(&joined) {
        Ok(canon) => {
            ensure_under(root, &canon, rel)?;
            Ok(canon)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let mut ancestor = joined.parent();
            while let Some(dir) = ancestor {
                match canonicalize(dir) {
                    Ok(canon) => {
                        ensure_under(root, &canon, rel)?;
                        return Ok(joined);
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                        ancestor = dir.parent();
                    }
                    Err(err) => return Err(CmdError::io(rel, err)),
                }
            }
            Err(CmdError::new(
                "outside_root",
                format!("{rel:?} has no root"),
            ))
        }
        Err(err) => Err(CmdError::io(rel, err)),
    }
}

/// `/`-separated path of `path` relative to `root` (for UI display and round-tripping).
pub fn to_relative(root: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    let parts: Vec<_> = rel
        .components()
        .map(|c| c.as_os_str().to_string_lossy())
        .collect();
    Some(parts.join("/"))
}

/// Whether `path` is `root` or below it, comparing components case-insensitively (Windows paths
/// from language servers may differ from the UI's spelling in drive-letter or name case).
pub fn is_within(root: &Path, path: &Path) -> bool {
    let mut path = path.components();
    root.components().all(|r| {
        path.next().is_some_and(|p| {
            r.as_os_str()
                .to_string_lossy()
                .to_lowercase()
                .eq(&p.as_os_str().to_string_lossy().to_lowercase())
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_traversal_and_reserved_names() {
        let root = Path::new(r"C:\work");
        assert!(join_relative(root, "a/../b").is_err());
        assert!(join_relative(root, "..").is_err());
        assert!(join_relative(root, "/etc").is_err());
        assert!(join_relative(root, r"\Windows").is_err());
        assert!(join_relative(root, "C:/x").is_err());
        assert!(join_relative(root, "file.txt:stream").is_err());
        assert!(join_relative(root, "dir/nul.txt").is_err());
        assert!(join_relative(root, "dir/CON").is_err());
        assert_eq!(
            join_relative(root, "src\\a/b.rs").unwrap(),
            PathBuf::from(r"C:\work\src\a\b.rs")
        );
        assert_eq!(join_relative(root, "").unwrap(), PathBuf::from(r"C:\work"));
        assert!(join_relative(root, "console.log").is_ok());
    }

    #[test]
    fn simplifies_verbatim_paths() {
        assert_eq!(
            simplify(PathBuf::from(r"\\?\C:\work")),
            PathBuf::from(r"C:\work")
        );
        assert_eq!(
            simplify(PathBuf::from(r"\\?\UNC\srv\share\x")),
            PathBuf::from(r"\\srv\share\x")
        );
    }

    #[test]
    fn resolve_confines_to_root() {
        let dir = std::env::temp_dir().join(format!("omp-panes-paths-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("inner")).unwrap();
        std::fs::write(dir.join("inner").join("f.txt"), "x").unwrap();
        let root = canonical_root(dir.join("inner").to_str().unwrap()).unwrap();
        assert!(resolve(&root, "f.txt").is_ok());
        assert!(resolve(&root, "new/dir/file.txt").is_ok());
        assert!(resolve(&root, "../inner/f.txt").is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
