//! Live read-only smoke test over a real OMP base root (default `<home>\<PI_CONFIG_DIR or .omp>`, or
//! the first argument). Prints store counts, refresh timings and the newest rows; never writes.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Instant;

use anyhow::Context;
use omp_history::{HistoryIndex, TranscriptOptions, read_transcript};

fn main() -> anyhow::Result<()> {
    let base = match std::env::args_os().nth(1) {
        Some(arg) => PathBuf::from(arg),
        // Same root as `omp_registry::paths::base_config_root`.
        None => {
            let home = std::env::var_os("USERPROFILE")
                .or_else(|| std::env::var_os("HOME"))
                .context("neither USERPROFILE nor HOME is set")?;
            let dir = std::env::var_os("PI_CONFIG_DIR")
                .filter(|v| !v.is_empty())
                .unwrap_or_else(|| ".omp".into());
            PathBuf::from(home).join(dir)
        }
    };
    println!("base: {}", base.display());

    let mut index = HistoryIndex::new(base);
    let started = Instant::now();
    index.refresh();
    let cold = started.elapsed();
    let started = Instant::now();
    index.refresh();
    let warm = started.elapsed();

    let none = HashSet::new();
    let started = Instant::now();
    let (all, total) = index.list(None, &none, 0, usize::MAX);
    let list_all = started.elapsed();
    for store in index.stores() {
        let listed = all.iter().filter(|s| s.profile == store.profile).count();
        println!(
            "store {:<24} listed {:>5}  root {}",
            store.profile,
            listed,
            store.sessions_root.display()
        );
    }
    println!("total listed: {total}");
    println!("refresh cold: {cold:?}  warm: {warm:?}  list(all): {list_all:?}");

    let started = Instant::now();
    let (_, matches) = index.list(Some("omp"), &none, 0, 50);
    println!(
        "list(query \"omp\"): {matches} matches in {:?}",
        started.elapsed()
    );

    let (page, _) = index.list(None, &none, 0, 5);
    for row in &page {
        let title = row.title.as_deref().unwrap_or("<untitled>");
        println!(
            "  [{}] {:<60} | {} | mtime {}",
            row.profile,
            truncate(title, 60),
            row.cwd,
            row.mtime
        );
    }

    if let Some(newest) = page.first() {
        let started = Instant::now();
        let transcript = read_transcript(
            Path::new(&newest.path),
            index.stores(),
            TranscriptOptions::default(),
        )?;
        println!(
            "read_transcript(newest, {} bytes): branch len {}  header id {}  in {:?}",
            newest.size,
            transcript.entries.len(),
            transcript.header["id"],
            started.elapsed()
        );
    }

    if let Some(largest) = all.iter().max_by_key(|s| s.size) {
        let started = Instant::now();
        let transcript = read_transcript(
            Path::new(&largest.path),
            index.stores(),
            TranscriptOptions::default(),
        )?;
        println!(
            "read_transcript(largest, {} bytes): branch len {}  in {:?}",
            largest.size,
            transcript.entries.len(),
            started.elapsed()
        );
    }
    Ok(())
}

fn truncate(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((end, _)) => format!("{}…", &text[..end]),
        None => text.to_owned(),
    }
}
