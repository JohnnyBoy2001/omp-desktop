//! Live host snapshot returned by the `snapshot` operation.

use serde::Serialize;
use serde_json::Value;

use crate::metadata::{as_integer, valid_instance_id};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Access {
    View,
    Control,
}

impl Access {
    pub fn as_str(self) -> &'static str {
        match self {
            Access::View => "view",
            Access::Control => "control",
        }
    }

    fn parse(v: &Value) -> Option<Self> {
        match v.as_str()? {
            "view" => Some(Access::View),
            "control" => Some(Access::Control),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Model {
    pub provider: String,
    pub id: String,
}

/// Non-capability host state (upstream `CollabHostSnapshot`), serialized in camelCase.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub instance_id: String,
    pub generation: u64,
    pub pid: u32,
    pub session_id: String,
    pub session_name: Option<String>,
    pub cwd: String,
    pub model: Option<Model>,
    pub started_at: f64,
    pub participants: f64,
    pub relay_connected: bool,
    pub input_required: bool,
    /// `None` when the host predates the field: unknown, not idle.
    pub busy: Option<bool>,
    pub access: Access,
}

/// Mirror of upstream `parseSnapshot` (registry.ts L218–L260).
pub fn parse_snapshot(raw: &Value) -> Option<Snapshot> {
    let host = raw.as_object()?;
    let instance_id = host.get("instanceId")?.as_str()?;
    if !valid_instance_id(instance_id) {
        return None;
    }
    let generation = as_integer(host.get("generation")?)?;
    if generation < 1 {
        return None;
    }
    let pid = as_integer(host.get("pid")?)?;
    let pid = u32::try_from(pid).ok()?;
    let session_id = host.get("sessionId")?.as_str()?;
    let session_name = match host.get("sessionName")? {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        _ => return None,
    };
    let cwd = host.get("cwd")?.as_str()?;
    let model = match host.get("model")? {
        Value::Null => None,
        Value::Object(m) => Some(Model {
            provider: m.get("provider")?.as_str()?.to_owned(),
            id: m.get("id")?.as_str()?.to_owned(),
        }),
        _ => return None,
    };
    let started_at = host.get("startedAt")?.as_f64()?;
    let participants = host.get("participants")?.as_f64()?;
    let relay_connected = host.get("relayConnected")?.as_bool()?;
    let input_required = host.get("inputRequired")?.as_bool()?;
    let busy = match host.get("busy") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => return None,
    };
    let access = Access::parse(host.get("access")?)?;
    Some(Snapshot {
        instance_id: instance_id.to_owned(),
        generation: generation as u64,
        pid,
        session_id: session_id.to_owned(),
        session_name,
        cwd: cwd.to_owned(),
        model,
        started_at,
        participants,
        relay_connected,
        input_required,
        busy,
        access,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn good() -> Value {
        json!({
            "instanceId": "0123abcd4567ef89", "generation": 2, "pid": 1234, "sessionId": "s-1",
            "sessionName": null, "cwd": "C:\\work", "model": {"provider": "github-copilot", "id": "gpt-5-mini"},
            "startedAt": 1_790_000_000_000u64, "participants": 1, "relayConnected": true,
            "inputRequired": false, "busy": false, "access": "control"
        })
    }

    #[test]
    fn parses_full_snapshot() {
        let s = parse_snapshot(&good()).unwrap();
        assert_eq!(s.generation, 2);
        assert_eq!(s.pid, 1234);
        assert_eq!(s.busy, Some(false));
        assert_eq!(s.access, Access::Control);
        assert_eq!(s.model.unwrap().id, "gpt-5-mini");
    }

    #[test]
    fn missing_busy_is_unknown_not_idle() {
        let mut v = good();
        v.as_object_mut().unwrap().remove("busy");
        assert_eq!(parse_snapshot(&v).unwrap().busy, None);
        v["busy"] = Value::Null;
        assert_eq!(parse_snapshot(&v).unwrap().busy, None);
        v["busy"] = json!("yes");
        assert!(parse_snapshot(&v).is_none());
    }

    #[test]
    fn rejects_bad_fields() {
        let cases: Vec<(&str, Value)> = vec![
            ("generation", json!(0)),
            ("generation", json!(1.5)),
            ("pid", json!(-1)),
            ("sessionId", json!(5)),
            ("sessionName", json!(5)),
            ("model", json!({"provider": "x"})),
            ("model", json!("x")),
            ("relayConnected", json!(1)),
            ("inputRequired", Value::Null),
            ("access", json!("admin")),
            ("instanceId", json!("bad id!")),
        ];
        for (k, bad) in cases {
            let mut v = good();
            v[k] = bad.clone();
            assert!(parse_snapshot(&v).is_none(), "{k}={bad}");
        }
        assert!(parse_snapshot(&json!(null)).is_none());
    }

    #[test]
    fn null_model_and_name_allowed() {
        let mut v = good();
        v["model"] = Value::Null;
        v["sessionName"] = json!("My session");
        let s = parse_snapshot(&v).unwrap();
        assert!(s.model.is_none());
        assert_eq!(s.session_name.as_deref(), Some("My session"));
    }
}
