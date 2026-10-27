//! Merge registry rows, bridge state, and host-owned PTYs into `LiveSession` rows.

use std::collections::HashSet;

use omp_registry::{Access, Snapshot};
use serde::Serialize;
use serde_json::Value;

use crate::bridge::{BridgeRow, select_bridge};
use crate::ptys::{PtyKind, PtyRecord};

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ModelRef {
    pub provider: String,
    pub id: String,
}

/// Wire shape of `LiveSession` (CONTRACTS.md). Starting rows (host-spawned omp not yet in the
/// registry) use `instanceId = "pty:<ptyId>"`, `generation = 0`, `sessionId = null`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveSession {
    pub instance_id: String,
    pub generation: u64,
    pub pid: u32,
    pub session_id: Option<String>,
    pub name: Option<String>,
    pub cwd: String,
    pub model: Option<ModelRef>,
    pub started_at: f64,
    pub participants: f64,
    pub relay_connected: bool,
    pub busy: Option<bool>,
    pub input_required: bool,
    pub access: &'static str,
    pub profile: String,
    pub bridge: Option<Value>,
    pub pty_id: Option<u32>,
    pub status: &'static str,
    /// The agent finished a turn no GUI has shown yet (set by `Unread::observe`).
    pub unread: bool,
    /// Latest usage-limit handoff status of this process (`handoff.rs`, set after the merge).
    pub handoff: Option<Value>,
    /// Bridge connection joined to this row (host-internal).
    #[serde(skip)]
    pub bridge_conn: Option<u64>,
}

pub fn starting_instance_id(pty_id: u32) -> String {
    format!("pty:{pty_id}")
}

fn bridge_profile(state: &Value) -> Option<String> {
    state
        .get("profile")
        .and_then(Value::as_str)
        .filter(|p| !p.is_empty())
        .map(str::to_owned)
}

fn bridge_model(state: &Value) -> Option<ModelRef> {
    let m = state.get("model")?;
    Some(ModelRef {
        provider: m.get("provider")?.as_str()?.to_owned(),
        id: m.get("id")?.as_str()?.to_owned(),
    })
}

/// Registry rows (sorted as given) followed by starting rows for unregistered host-owned omp.
pub fn merge(hosts: &[&Snapshot], bridges: &[BridgeRow], ptys: &[PtyRecord]) -> Vec<LiveSession> {
    let mut out = Vec::with_capacity(hosts.len() + ptys.len());
    let mut registered_pids = HashSet::new();
    for snap in hosts {
        registered_pids.insert(snap.pid);
        let bridge = select_bridge(bridges.iter(), snap.pid, Some(&snap.session_id));
        let pty = ptys
            .iter()
            .find(|p| p.kind == PtyKind::Omp && !p.exited && p.pid == snap.pid);
        let profile = bridge
            .and_then(|b| bridge_profile(&b.state))
            .or_else(|| pty.and_then(|p| p.profile.clone()))
            .unwrap_or_else(|| "default".into());
        // The bridge pushes immediately; the registry is polled. Prefer the fresher source.
        let busy = bridge
            .and_then(|b| b.state.get("busy").and_then(Value::as_bool))
            .or(snap.busy);
        let model = bridge.and_then(|b| bridge_model(&b.state)).or_else(|| {
            snap.model.as_ref().map(|m| ModelRef {
                provider: m.provider.clone(),
                id: m.id.clone(),
            })
        });
        let name = snap.session_name.clone().or_else(|| {
            bridge.and_then(|b| {
                b.state
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
        });
        out.push(LiveSession {
            instance_id: snap.instance_id.clone(),
            generation: snap.generation,
            pid: snap.pid,
            session_id: Some(snap.session_id.clone()),
            name,
            cwd: snap.cwd.clone(),
            model,
            started_at: snap.started_at,
            participants: snap.participants,
            relay_connected: snap.relay_connected,
            busy,
            input_required: snap.input_required,
            access: match snap.access {
                Access::View => "view",
                Access::Control => "control",
            },
            profile,
            bridge: bridge.map(|b| b.state.clone()),
            pty_id: pty.map(|p| p.pty_id),
            status: "live",
            unread: false,
            handoff: None,
            bridge_conn: bridge.map(|b| b.conn),
        });
    }
    for pty in ptys {
        if pty.kind != PtyKind::Omp || pty.exited || registered_pids.contains(&pty.pid) {
            continue;
        }
        let bridge = select_bridge(bridges.iter(), pty.pid, None);
        out.push(LiveSession {
            instance_id: starting_instance_id(pty.pty_id),
            generation: 0,
            pid: pty.pid,
            session_id: None,
            name: bridge.and_then(|b| {
                b.state
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            }),
            cwd: pty.cwd.clone(),
            model: bridge.and_then(|b| bridge_model(&b.state)),
            started_at: pty.started_at as f64,
            participants: 0.0,
            relay_connected: false,
            busy: bridge.and_then(|b| b.state.get("busy").and_then(Value::as_bool)),
            input_required: false,
            access: "control",
            profile: pty.profile.clone().unwrap_or_else(|| "default".into()),
            bridge: bridge.map(|b| b.state.clone()),
            pty_id: Some(pty.pty_id),
            status: "starting",
            unread: false,
            handoff: None,
            bridge_conn: bridge.map(|b| b.conn),
        });
    }
    out
}

/// `--test-only-own`: keep host-owned omp (starting or registered with a PTY child pid) and rows
/// whose process has a bridge authenticated to this host; every other registry row is dropped so
/// a test GUI can neither see nor link the user's real sessions.
pub fn retain_own(rows: &mut Vec<LiveSession>, bridges: &[BridgeRow]) {
    rows.retain(|s| s.pty_id.is_some() || bridges.iter().any(|b| b.pid == s.pid));
}

#[cfg(test)]
mod tests {
    use super::*;
    use omp_registry::Model;
    use serde_json::json;

    fn snap(instance: &str, pid: u32, session: &str) -> Snapshot {
        Snapshot {
            instance_id: instance.into(),
            generation: 1,
            pid,
            session_id: session.into(),
            session_name: None,
            cwd: "C:\\w".into(),
            model: Some(Model {
                provider: "p".into(),
                id: "registry-model".into(),
            }),
            started_at: 5.0,
            participants: 1.0,
            relay_connected: true,
            input_required: false,
            busy: None,
            access: Access::Control,
        }
    }

    fn pty(id: u32, pid: u32) -> PtyRecord {
        PtyRecord {
            pty_id: id,
            pid,
            omp_found: true,
            omp_contained: true,
            program: "C:\\omp\\omp.exe".into(),
            kind: PtyKind::Omp,
            cwd: "C:\\p".into(),
            profile: Some("work".into()),
            started_at: 7,
            exited: false,
            exit_code: None,
            remove_on_exit: false,
            exit_expected: false,
        }
    }

    fn bridge(conn: u64, seq: u64, pid: u32, session: &str) -> BridgeRow {
        BridgeRow {
            conn,
            seq,
            pid,
            session_id: session.into(),
            state: json!({"pid": pid, "sessionId": session, "profile": null, "busy": true,
                          "title": "bridge title", "model": {"provider": "p", "id": "bridge-model"}}),
        }
    }

    #[test]
    fn registry_row_joins_bridge_by_pid_and_session() {
        let s = snap("aaaaaaaa", 10, "s1");
        let rows = merge(
            &[&s],
            &[bridge(1, 1, 10, "s1"), bridge(2, 2, 10, "old")],
            &[],
        );
        assert_eq!(rows.len(), 1);
        let r = &rows[0];
        assert_eq!(r.bridge_conn, Some(1));
        assert_eq!(r.profile, "default");
        assert_eq!(r.busy, Some(true));
        assert_eq!(r.model.as_ref().unwrap().id, "bridge-model");
        assert_eq!(r.name.as_deref(), Some("bridge title"));
        assert_eq!(r.status, "live");
        let wire = serde_json::to_value(r).unwrap();
        assert!(wire.get("bridgeConn").is_none());
        assert_eq!(wire["sessionId"], "s1");
        assert_eq!(wire["ptyId"], Value::Null);
    }

    #[test]
    fn unbridged_row_uses_registry_values() {
        let mut s = snap("aaaaaaaa", 10, "s1");
        s.session_name = Some("named".into());
        let rows = merge(&[&s], &[bridge(1, 1, 10, "other-session")], &[]);
        assert!(rows[0].bridge.is_none());
        assert_eq!(rows[0].busy, None);
        assert_eq!(rows[0].model.as_ref().unwrap().id, "registry-model");
        assert_eq!(rows[0].name.as_deref(), Some("named"));
    }

    #[test]
    fn host_pty_is_starting_until_registered() {
        let p = pty(3, 42);
        let starting = merge(&[], &[], std::slice::from_ref(&p));
        assert_eq!(starting.len(), 1);
        assert_eq!(starting[0].instance_id, "pty:3");
        assert_eq!(starting[0].status, "starting");
        assert_eq!(starting[0].session_id, None);
        assert_eq!(starting[0].profile, "work");

        let s = snap("bbbbbbbb", 42, "s2");
        let live = merge(&[&s], &[], std::slice::from_ref(&p));
        assert_eq!(live.len(), 1);
        assert_eq!(live[0].instance_id, "bbbbbbbb");
        assert_eq!(live[0].pty_id, Some(3));
        assert_eq!(live[0].profile, "work");
        assert_eq!(live[0].status, "live");
    }

    #[test]
    fn exited_and_shell_ptys_are_not_rows() {
        let mut exited = pty(1, 5);
        exited.exited = true;
        let mut shell = pty(2, 6);
        shell.kind = PtyKind::Shell;
        assert!(merge(&[], &[], &[exited, shell]).is_empty());
    }

    #[test]
    fn only_own_keeps_host_ptys_and_bridged_processes() {
        let foreign = snap("ffffffff", 1, "real");
        let owned = snap("oooooooo", 42, "s-owned");
        // Bridged under a session id the registry does not show yet: the pid still counts.
        let bridged = snap("bbbbbbbb", 77, "s-bridged");
        let starting = pty(9, 99);
        let mut rows = merge(
            &[&foreign, &owned, &bridged],
            &[bridge(1, 1, 77, "s-newer")],
            &[pty(3, 42), starting],
        );
        assert_eq!(rows.len(), 4);
        retain_own(&mut rows, &[bridge(1, 1, 77, "s-newer")]);
        let ids: Vec<&str> = rows.iter().map(|r| r.instance_id.as_str()).collect();
        assert_eq!(ids, ["oooooooo", "bbbbbbbb", "pty:9"]);
    }
}
