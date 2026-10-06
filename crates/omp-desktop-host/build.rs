// Common-Controls v6 dependency, same as tauri-build's default app manifest. A workspace build that includes the GUI
// (`cargo build -p omp-desktop -p omp-desktop-host`, `cargo build`/`cargo test --workspace`) unifies tauri's default
// `common-controls-v6` feature into the host's muda (via tray-icon), which then imports `TaskDialogIndirect` from
// comctl32.dll. Only the v6 side-by-side comctl32 exports it, so without this manifest the loader binds the System32
// v5.82 copy and the host dies at startup with 0xC0000139 STATUS_ENTRYPOINT_NOT_FOUND.
const APP_MANIFEST: &str = r#"<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <dependency>
    <dependentAssembly>
      <assemblyIdentity
        type="win32"
        name="Microsoft.Windows.Common-Controls"
        version="6.0.0.0"
        processorArchitecture="*"
        publicKeyToken="6595b64144ccf1df"
        language="*"
      />
    </dependentAssembly>
  </dependency>
</assembly>"#;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=assets/icon.ico");
    stamp();
    // Exe icon + version info: Explorer, Task Manager's Startup apps (login Run entry) and the toast protocol's
    // DefaultIcon (`"<exe>",0`) all show it. Tray and toast icons are embedded PNGs (see tray.rs, main.rs).
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        let mut res = tauri_winres::WindowsResource::new();
        res.set_icon("assets/icon.ico")
            .set_manifest(APP_MANIFEST)
            .set("ProductName", "OMP Desktop")
            .set("FileDescription", "OMP Desktop host")
            .set("OriginalFilename", "omp-desktop-host.exe")
            .set("InternalName", "omp-desktop-host");
        res.compile().expect("compile Windows resources");
    }
}

/// Build stamp for `--version` and `host.info`: `OMP_DESKTOP_COMMIT` (40 hex or `unknown`) and
/// `OMP_DESKTOP_DIRTY` (`true`/`false`/`unknown`). `scripts/build-release.ps1` exports the
/// authoritative values; dev builds ask git (dirty is best-effort there: build.rs reruns only when
/// HEAD or its ref moves, not on every worktree edit).
fn stamp() {
    println!("cargo:rerun-if-env-changed=OMP_DESKTOP_BUILD_COMMIT");
    println!("cargo:rerun-if-env-changed=OMP_DESKTOP_BUILD_DIRTY");
    let env_commit = std::env::var("OMP_DESKTOP_BUILD_COMMIT")
        .ok()
        .and_then(|c| valid_commit(&c));
    let (commit, dirty) = match env_commit {
        Some(commit) => {
            let dirty = match std::env::var("OMP_DESKTOP_BUILD_DIRTY").as_deref() {
                Ok("1") => "true",
                Ok("0") => "false",
                _ => "unknown",
            };
            (commit, dirty.to_owned())
        }
        None => git_stamp().unwrap_or_else(|| ("unknown".into(), "unknown".into())),
    };
    println!("cargo:rustc-env=OMP_DESKTOP_COMMIT={commit}");
    println!("cargo:rustc-env=OMP_DESKTOP_DIRTY={dirty}");
}

fn valid_commit(c: &str) -> Option<String> {
    let c = c.trim();
    (c.len() == 40 && c.bytes().all(|b| b.is_ascii_hexdigit())).then(|| c.to_ascii_lowercase())
}

/// `git` in the manifest dir; `None` without git or a repository.
fn git(args: &[&str]) -> Option<String> {
    let dir = std::env::var("CARGO_MANIFEST_DIR").ok()?;
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(&dir)
        .args(args)
        .output()
        .ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

fn git_stamp() -> Option<(String, String)> {
    let commit = valid_commit(&git(&["rev-parse", "HEAD"])?)?;
    let dirty = match git(&["status", "--porcelain"]) {
        Some(s) if s.is_empty() => "false",
        Some(_) => "true",
        None => "unknown",
    };
    // Rerun when HEAD moves. `--git-path` resolves a worktree's `.git` file and shared refs; only
    // existing paths are watched (a missing one would rerun build.rs on every build).
    let manifest_dir = std::path::PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").ok()?);
    let mut watched = vec!["HEAD".to_owned(), "packed-refs".to_owned()];
    if let Some(head_ref) = git(&["symbolic-ref", "-q", "HEAD"]).filter(|r| !r.is_empty()) {
        watched.push(head_ref);
    }
    for name in watched {
        if let Some(rel) = git(&["rev-parse", "--git-path", &name]) {
            let path = manifest_dir.join(rel);
            if path.exists() {
                println!("cargo:rerun-if-changed={}", path.display());
            }
        }
    }
    Some((commit, dirty.to_owned()))
}
