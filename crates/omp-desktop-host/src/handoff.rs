//! Usage-limit handoff status relayed by the bridge (`handoff` event, payload of the usage-handoff extension's
//! `usage-handoff:status` channel). The latest status is kept per omp process (pid), because the handoff replaces
//! the session (`sessionId` changes) inside the same process; it rides on `LiveSession.handoff` so a GUI that
//! connects later still sees it, and each new status is also pushed as the `handoff.status` event.

use std::collections::HashMap;
use std::sync::Mutex;

use serde_json::Value;

use crate::hub::ToastKind;
use crate::sessions::LiveSession;

/// Phases of contract version 1, in the extension's order.
const PHASES: [&str; 9] = [
    "armed",
    "triggered",
    "freezing",
    "writing",
    "killing",
    "switching",
    "switched",
    "exhausted",
    "failed",
];

/// A version-1 status object with a known phase, else `None`.
pub fn validate(status: &Value) -> Option<&str> {
    let obj = status.as_object()?;
    if obj.get("v").and_then(Value::as_u64) != Some(1) {
        return None;
    }
    let phase = obj.get("phase")?.as_str()?;
    PHASES.contains(&phase).then_some(phase)
}

fn text<'a>(status: &'a Value, key: &str) -> Option<&'a str> {
    status
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

/// Windows toast for the outcomes a user must notice: success and the two terminal failures.
pub fn toast_for(status: &Value) -> Option<(ToastKind, String)> {
    match validate(status)? {
        "switched" => {
            let to = text(status, "toAccount")
                .or_else(|| text(status, "toModel"))
                .unwrap_or("another account");
            Some((
                ToastKind::Completion,
                format!("Handoff done: continuing on {to}"),
            ))
        }
        "exhausted" => Some((
            ToastKind::Error,
            "Usage limit: no account left, work stopped (handoff docs written)".to_owned(),
        )),
        "failed" => Some((
            ToastKind::Error,
            text(status, "error").map_or_else(
                || "Usage-limit handoff failed".to_owned(),
                |e| format!("Usage-limit handoff failed: {e}"),
            ),
        )),
        _ => None,
    }
}

#[derive(Default)]
pub struct Handoffs {
    by_pid: Mutex<HashMap<u32, Value>>,
}

impl Handoffs {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<u32, Value>> {
        self.by_pid.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Keep `status` as the latest of `pid`. False when invalid or identical to the kept one.
    pub fn record(&self, pid: u32, status: &Value) -> bool {
        if validate(status).is_none() {
            return false;
        }
        let mut map = self.lock();
        if map.get(&pid) == Some(status) {
            return false;
        }
        map.insert(pid, status.clone());
        true
    }

    /// Fill `LiveSession.handoff` and forget processes no longer listed.
    pub fn apply(&self, live: &mut [LiveSession]) {
        let mut map = self.lock();
        map.retain(|pid, _| live.iter().any(|s| s.pid == *pid));
        for s in live {
            s.handoff = map.get(&s.pid).cloned();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn status(phase: &str) -> Value {
        json!({"v": 1, "phase": phase, "rootAgentId": "0-Main", "provider": "anthropic",
               "threshold": 0.8, "window": "anthropic:5h", "toAccount": "b@x", "ts": 1})
    }

    #[test]
    fn validates_version_and_phase() {
        assert_eq!(validate(&status("writing")), Some("writing"));
        assert_eq!(validate(&json!({"v": 2, "phase": "armed"})), None);
        assert_eq!(validate(&json!({"v": 1, "phase": "dancing"})), None);
        assert_eq!(validate(&json!("armed")), None);
    }

    #[test]
    fn toasts_only_notable_phases() {
        assert!(toast_for(&status("armed")).is_none());
        assert!(toast_for(&status("writing")).is_none());
        assert!(toast_for(&status("triggered")).is_none());
        assert_eq!(
            toast_for(&status("switched")).unwrap().1,
            "Handoff done: continuing on b@x"
        );
        assert_eq!(toast_for(&status("exhausted")).unwrap().0, ToastKind::Error);
        let mut failed = status("failed");
        failed["error"] = json!("boom");
        assert!(toast_for(&failed).unwrap().1.ends_with("boom"));
    }

    #[test]
    fn keeps_latest_per_pid_and_prunes_gone_processes() {
        let h = Handoffs::default();
        assert!(h.record(7, &status("triggered")));
        assert!(!h.record(7, &status("triggered")));
        assert!(h.record(7, &status("switched")));
        assert!(!h.record(8, &json!({"v": 1})));
        let mut live = vec![crate::unread::tests::row("a", "s-new", None, true)];
        live[0].pid = 7;
        h.apply(&mut live);
        assert_eq!(live[0].handoff.as_ref().unwrap()["phase"], "switched");
        live[0].pid = 9;
        h.apply(&mut live);
        assert!(live[0].handoff.is_none());
        live[0].pid = 7;
        h.apply(&mut live);
        assert!(live[0].handoff.is_none(), "pruned when its process left");
    }
}
