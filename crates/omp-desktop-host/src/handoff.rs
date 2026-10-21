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
const PHASES: [&str; 12] = [
    "armed",
    "reserve",
    "triggered",
    "freezing",
    "writing",
    "killing",
    "switching",
    "waiting",
    "switched",
    "cancelled",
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

fn percent(status: &Value, key: &str) -> Option<String> {
    let f = status.get(key)?.as_f64()?;
    Some(format!("{}%", (f * 100.0).round()))
}

/// `1 h 23 min`, `2 h`, `5 min` (rounded up to whole minutes, at least 1).
fn duration_text(ms: u64) -> String {
    let mins = ms.div_ceil(60_000).max(1);
    match (mins / 60, mins % 60) {
        (0, m) => format!("{m} min"),
        (h, 0) => format!("{h} h"),
        (h, m) => format!("{h} h {m} min"),
    }
}

/// Windows toast for what a user must notice: the reserve fallback, a wait for the reset and its cancellation,
/// success, and the two terminal failures. `now_ms` (epoch ms) turns `resumeAt` into a countdown.
pub fn toast_for(status: &Value, now_ms: u64) -> Option<(ToastKind, String)> {
    match validate(status)? {
        "reserve" => {
            let soft = percent(status, "soft").unwrap_or_else(|| "the soft limit".to_owned());
            let from = text(status, "fromAccount").unwrap_or("the current account");
            Some((
                ToastKind::Completion,
                format!("All accounts over {soft} — continuing on {from} in reserve"),
            ))
        }
        "waiting" => {
            let on = text(status, "toAccount").map_or_else(String::new, |a| format!(" on {a}"));
            let after = status
                .get("resumeAt")
                .and_then(Value::as_f64)
                .filter(|at| at.is_finite() && *at > now_ms as f64)
                .map_or_else(String::new, |at| {
                    format!(" in {}", duration_text(at as u64 - now_ms))
                });
            Some((
                ToastKind::Error,
                format!(
                    "Usage limit: every account is over the hard limit — waiting for the 5-hour reset \
                     to resume{on}{after}"
                ),
            ))
        }
        "cancelled" => Some((
            ToastKind::Completion,
            "Scheduled usage-limit resume cancelled".to_owned(),
        )),
        "switched" => {
            let to = text(status, "toAccount").unwrap_or("another account");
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
               "soft": 0.8, "hard": 0.98, "window": "anthropic:5h", "fromAccount": "a@x",
               "toAccount": "b@x", "ts": 1})
    }

    #[test]
    fn validates_version_and_phase() {
        assert_eq!(validate(&status("writing")), Some("writing"));
        for phase in PHASES {
            assert_eq!(validate(&status(phase)), Some(phase));
        }
        assert_eq!(validate(&json!({"v": 2, "phase": "armed"})), None);
        assert_eq!(validate(&json!({"v": 1, "phase": "dancing"})), None);
        assert_eq!(validate(&json!("armed")), None);
    }

    #[test]
    fn toasts_only_notable_phases() {
        for phase in ["armed", "triggered", "writing", "switching"] {
            assert!(toast_for(&status(phase), 0).is_none(), "{phase}");
        }
        assert_eq!(
            toast_for(&status("switched"), 0).unwrap(),
            (
                ToastKind::Completion,
                "Handoff done: continuing on b@x".to_owned()
            )
        );
        let mut unnamed = status("switched");
        unnamed.as_object_mut().unwrap().remove("toAccount");
        assert_eq!(
            toast_for(&unnamed, 0).unwrap().1,
            "Handoff done: continuing on another account"
        );
        assert_eq!(
            toast_for(&status("exhausted"), 0).unwrap().0,
            ToastKind::Error
        );
        let mut failed = status("failed");
        failed["error"] = json!("boom");
        assert!(toast_for(&failed, 0).unwrap().1.ends_with("boom"));
    }

    #[test]
    fn toasts_reserve_waiting_and_cancelled() {
        assert_eq!(
            toast_for(&status("reserve"), 0).unwrap(),
            (
                ToastKind::Completion,
                "All accounts over 80% — continuing on a@x in reserve".to_owned()
            )
        );
        let now = 1_000_000_u64;
        let mut waiting = status("waiting");
        waiting["resumeAt"] = json!(now + 83 * 60_000 - 30_000);
        assert_eq!(
            toast_for(&waiting, now).unwrap(),
            (
                ToastKind::Error,
                "Usage limit: every account is over the hard limit — waiting for the 5-hour reset \
                 to resume on b@x in 1 h 23 min"
                    .to_owned()
            )
        );
        waiting["resumeAt"] = json!(now - 1);
        waiting.as_object_mut().unwrap().remove("toAccount");
        assert_eq!(
            toast_for(&waiting, now).unwrap().1,
            "Usage limit: every account is over the hard limit — waiting for the 5-hour reset to resume"
        );
        assert_eq!(
            toast_for(&status("cancelled"), 0).unwrap(),
            (
                ToastKind::Completion,
                "Scheduled usage-limit resume cancelled".to_owned()
            )
        );
        assert_eq!(duration_text(1), "1 min");
        assert_eq!(duration_text(120 * 60_000), "2 h");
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
