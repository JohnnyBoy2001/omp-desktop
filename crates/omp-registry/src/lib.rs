//! Read-only client for OMP's Collab local discovery registry.
//!
//! Every interactive omp process with Collab hosting publishes `<entryId>.json` under
//! `<base config root>/run/collab-hosts` and serves one-shot NDJSON requests (`snapshot`, `link`)
//! on the named pipe recorded in that file (registry protocol v1, see research
//! `collab-wire.md` §6). This crate parses those artifacts, queries endpoints with short
//! deadlines, and keeps a live, change-notified host list ([`Registry`]). It never writes,
//! prunes, or repairs registry files: stale artifacts belong to omp.

mod client;
mod metadata;
pub mod paths;
mod registry;
mod snapshot;

pub use client::{QueryError, query_link, query_snapshot};
pub use metadata::{Metadata, parse_metadata};
pub use registry::{LinkError, LiveHost, Registry, RegistryOptions};
pub use snapshot::{Access, Model, Snapshot, parse_snapshot};

/// Discovery metadata / IPC protocol version this client speaks.
pub const REGISTRY_VERSION: u64 = 1;
