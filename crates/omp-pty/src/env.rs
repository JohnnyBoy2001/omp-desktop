//! Environment for an OMP TUI running inside a host-owned ConPTY rendered by xterm.js.
//!
//! Per research `cli-formats.md` §3: advertise a truthful xterm-compatible identity and strip
//! markers that describe whatever terminal the host itself was started from.

use std::collections::hash_map::RandomState;
use std::ffi::OsString;
use std::hash::{BuildHasher, Hasher};

/// Environment changes to apply to a spawned OMP TUI (`PtySpec::env` / `PtySpec::env_remove`).
#[derive(Debug, Clone, Default)]
pub struct TuiEnv {
    pub set: Vec<(OsString, OsString)>,
    pub remove: Vec<OsString>,
    /// The per-pane `TERM_SESSION_ID` placed in `set`.
    pub term_session_id: String,
}

/// Exact variable names that identify another terminal, multiplexer, or stale geometry.
const REMOVE_EXACT: &[&str] = &[
    "WT_SESSION",
    "WT_PROFILE_ID",
    "TERM_PROGRAM_VERSION",
    "TERM_FEATURES",
    "COLORFGBG",
    "LC_TERMINAL",
    "LC_TERMINAL_VERSION",
    "TERMINAL_EMULATOR",
    "KITTY_WINDOW_ID",
    "GHOSTTY_RESOURCES_DIR",
    "WEZTERM_PANE",
    "ITERM_SESSION_ID",
    "VSCODE_PID",
    "ALACRITTY_WINDOW_ID",
    "TMUX",
    "TMUX_PANE",
    "STY",
    "ZELLIJ",
    "PASEO_TERMINAL_ID",
    "HERDR_PANE_ID",
    "CMUX_SURFACE_ID",
    // The host is local; inherited SSH markers would disable win32-input-mode decoding.
    "SSH_TTY",
    "SSH_CONNECTION",
    "SSH_CLIENT",
    // Geometry comes from the PTY size, never from a stale parent value.
    "LINES",
    "COLUMNS",
];

/// Prefixes (case-insensitive) of terminal-specific variable families.
const REMOVE_PREFIXES: &[&str] = &[
    "WT_",
    "VSCODE_",
    "KITTY_",
    "GHOSTTY_",
    "WEZTERM_",
    "ITERM_",
    "ALACRITTY_",
    "TMUX_",
    "ZELLIJ_",
];

/// Environment for one OMP TUI pane. Each call mints a fresh `TERM_SESSION_ID`.
pub fn omp_tui_env() -> TuiEnv {
    let term_session_id = random_uuid();
    let set = [
        ("TERM", "xterm-256color"),
        ("COLORTERM", "truecolor"),
        ("TERM_PROGRAM", "omp-desktop"),
        ("TERM_SESSION_ID", term_session_id.as_str()),
        ("PI_FORCE_IMAGE_PROTOCOL", "none"),
    ]
    .into_iter()
    .map(|(k, v)| (OsString::from(k), OsString::from(v)))
    .collect();

    let mut remove: Vec<OsString> = REMOVE_EXACT.iter().map(OsString::from).collect();
    for (key, _) in std::env::vars_os() {
        let Some(name) = key.to_str() else { continue };
        let upper = name.to_ascii_uppercase();
        let matches_prefix = REMOVE_PREFIXES.iter().any(|p| upper.starts_with(p));
        let already = REMOVE_EXACT.iter().any(|e| e.eq_ignore_ascii_case(name));
        if matches_prefix && !already {
            remove.push(key);
        }
    }
    TuiEnv {
        set,
        remove,
        term_session_id,
    }
}

fn random_u64() -> u64 {
    let mut h = RandomState::new().build_hasher();
    h.write_u128(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default(),
    );
    h.finish()
}

/// RFC 4122 v4-shaped identifier from std's per-instance random hasher keys.
fn random_uuid() -> String {
    let hi = random_u64();
    let lo = random_u64();
    let hi = (hi & 0xffff_ffff_ffff_0fff) | 0x0000_0000_0000_4000;
    let lo = (lo & 0x3fff_ffff_ffff_ffff) | 0x8000_0000_0000_0000;
    format!(
        "{:08x}-{:04x}-{:04x}-{:04x}-{:012x}",
        hi >> 32,
        (hi >> 16) & 0xffff,
        hi & 0xffff,
        lo >> 48,
        lo & 0xffff_ffff_ffff
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sets_truthful_identity_and_unique_session_ids() {
        let a = omp_tui_env();
        let b = omp_tui_env();
        assert_ne!(a.term_session_id, b.term_session_id);
        let get = |k: &str| {
            a.set
                .iter()
                .find(|(key, _)| key == k)
                .map(|(_, v)| v.to_string_lossy().into_owned())
        };
        assert_eq!(get("TERM").as_deref(), Some("xterm-256color"));
        assert_eq!(get("COLORTERM").as_deref(), Some("truecolor"));
        assert_eq!(get("TERM_PROGRAM").as_deref(), Some("omp-desktop"));
        assert_eq!(get("PI_FORCE_IMAGE_PROTOCOL").as_deref(), Some("none"));
        assert_eq!(
            get("TERM_SESSION_ID").as_deref(),
            Some(a.term_session_id.as_str())
        );
        assert!(a.remove.iter().any(|k| k == "WT_SESSION"));
        assert!(a.remove.iter().any(|k| k == "TMUX"));
        assert_eq!(a.term_session_id.len(), 36);
    }
}
