//! Copies the vendored ConPTY (`vendor/conpty/conpty.dll` + `OpenConsole.exe`, x64) next to every binary that links
//! this crate: `target\<profile>\` (omp-desktop-host.exe, omp-test-session.exe) and `target\<profile>\deps\` (cargo
//! test binaries). portable-pty loads `conpty.dll` by bare name (exe dir first) and that DLL starts the
//! `OpenConsole.exe` beside itself; with either file missing, ConPTY silently falls back to the Windows inbox conhost.
//! Release installers ship the same files from `vendor/conpty` (app/src-tauri/tauri.release.conf.json).
//!
//! A destination is rewritten only when its content differs, so a running host (which holds both files open) does not
//! break a rebuild unless the vendored files actually changed.

use std::path::{Path, PathBuf};
use std::time::SystemTime;
use std::{env, fs};

const FILES: [&str; 2] = ["conpty.dll", "OpenConsole.exe"];

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    let arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();
    if arch != "x86_64" {
        println!(
            "cargo:warning=vendor/conpty is x64 only; a {arch} build uses the Windows inbox ConPTY"
        );
        return;
    }
    let manifest = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let vendor = manifest.join("../../vendor/conpty");
    let out_dir = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR"));
    let profile = profile_dir(&out_dir);
    for name in FILES {
        let src = vendor.join(name);
        println!("cargo:rerun-if-changed={}", src.display());
        let bytes =
            fs::read(&src).unwrap_or_else(|e| panic!("read vendored {}: {e}", src.display()));
        let mtime = fs::metadata(&src)
            .and_then(|m| m.modified())
            .unwrap_or_else(|e| panic!("stat vendored {}: {e}", src.display()));
        for dir in [profile.clone(), profile.join("deps")] {
            let dest = dir.join(name);
            // Also watched: a deleted or overwritten copy reruns this script (a missing path always does). The copy
            // keeps the vendored file's mtime, so it never looks newer than this run.
            println!("cargo:rerun-if-changed={}", dest.display());
            install(&bytes, mtime, &dest);
        }
    }
}

/// `target\<profile>` (or `target\<triple>\<profile>`): the parent of the `build` dir that holds OUT_DIR
/// (`…\<profile>\build\omp-pty-<hash>\out`). Assumes cargo's default build-dir (= target-dir).
fn profile_dir(out_dir: &Path) -> PathBuf {
    out_dir
        .ancestors()
        .find(|p| p.file_name().is_some_and(|n| n == "build"))
        .and_then(Path::parent)
        .unwrap_or_else(|| panic!("no `build` ancestor in OUT_DIR {}", out_dir.display()))
        .to_path_buf()
}

/// Write `bytes` to `dest` unless it already holds them. Written through a temp file and a rename, so a concurrent
/// build or a reader never sees a partial file. A locked destination (a running host or OpenConsole) only fails the
/// build when its content differs.
fn install(bytes: &[u8], mtime: SystemTime, dest: &Path) {
    if fs::read(dest).is_ok_and(|cur| cur == bytes) {
        return;
    }
    let dir = dest.parent().expect("dest has a parent");
    fs::create_dir_all(dir).unwrap_or_else(|e| panic!("create {}: {e}", dir.display()));
    let tmp = dest.with_extension(format!("tmp{}", std::process::id()));
    let written = fs::File::create(&tmp).and_then(|mut file| {
        std::io::Write::write_all(&mut file, bytes)?;
        file.set_modified(mtime)
    });
    if let Err(e) = written {
        let _ = fs::remove_file(&tmp);
        panic!("write {}: {e}", tmp.display());
    }
    if let Err(e) = fs::rename(&tmp, dest) {
        let _ = fs::remove_file(&tmp);
        // Another build may have installed the same bytes meanwhile.
        if !fs::read(dest).is_ok_and(|cur| cur == bytes) {
            panic!(
                "replace {} with the vendored copy: {e} (stop the host/omp-test-session using it, then rebuild)",
                dest.display()
            );
        }
    }
}
