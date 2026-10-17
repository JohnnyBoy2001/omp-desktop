//! Host-owned pseudo-terminals for OMP Desktop.
//!
//! A [`PtyManager`] runs each child (an OMP TUI or a shell) in a ConPTY owned by the host
//! process, keeps a byte ring of recent output, and lets any number of subscribers (GUI
//! terminal views) attach and detach without affecting the child. On attach a subscriber
//! receives the retained scrollback followed by live events with no gap or overlap. `launch`
//! finds omp (an executable or a launcher script) and builds the command that runs it.

mod env;
mod job;
mod launch;
mod manager;
pub mod query;
mod scrollback;

pub use env::{TuiEnv, omp_tui_env};
pub use launch::{OmpCommand, find_omp, omp_command, powershell, search_path};
pub use manager::{DEFAULT_SCROLLBACK_BYTES, PtyEvent, PtyId, PtyInfo, PtyManager, PtySpec};
pub use query::TermQuery;
pub use scrollback::Scrollback;
