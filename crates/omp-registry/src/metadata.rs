//! Discovery metadata files (`<entryId>.json`).

use std::fmt;

use serde_json::Value;

/// One publication's discovery metadata. `token` is a local IPC bearer secret: never log it
/// (the `Debug` impl redacts it).
#[derive(Clone, PartialEq, Eq)]
pub struct Metadata {
    pub version: u64,
    pub instance_id: String,
    pub pid: u32,
    pub endpoint: String,
    pub created_at: i64,
    pub token: String,
}

impl fmt::Debug for Metadata {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Metadata")
            .field("version", &self.version)
            .field("instance_id", &self.instance_id)
            .field("pid", &self.pid)
            .field("endpoint", &self.endpoint)
            .field("created_at", &self.created_at)
            .field("token", &"<redacted>")
            .finish()
    }
}

/// `^[a-z0-9-]{8,64}$` (upstream `INSTANCE_ID_PATTERN`).
pub(crate) fn valid_instance_id(id: &str) -> bool {
    (8..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// JS `Number.isInteger` for a JSON number.
pub(crate) fn as_integer(v: &Value) -> Option<i64> {
    if let Some(i) = v.as_i64() {
        return Some(i);
    }
    let f = v.as_f64()?;
    (f.is_finite() && f.fract() == 0.0 && f.abs() < 9.007_199_254_740_992e15).then_some(f as i64)
}

/// Parse a metadata file exactly as upstream's discovery parser does: object; numeric
/// `version`; `instanceId` matching the pattern; positive integer `pid`; non-empty `endpoint`;
/// numeric `createdAt`; non-empty `token`. Unknown fields are ignored. The version is *not*
/// checked here: a foreign version is a valid publication this client must skip, not query.
pub fn parse_metadata(bytes: &[u8]) -> Option<Metadata> {
    let value: Value = serde_json::from_slice(bytes).ok()?;
    let obj = value.as_object()?;
    let version = obj.get("version")?.as_f64()?;
    let instance_id = obj.get("instanceId")?.as_str()?;
    if !valid_instance_id(instance_id) {
        return None;
    }
    let pid = as_integer(obj.get("pid")?)?;
    if pid <= 0 || pid > i64::from(u32::MAX) {
        return None;
    }
    let endpoint = obj.get("endpoint")?.as_str().filter(|s| !s.is_empty())?;
    let created_at = obj.get("createdAt")?.as_f64()?;
    let token = obj.get("token")?.as_str().filter(|s| !s.is_empty())?;
    Some(Metadata {
        // A non-integer or negative version can never equal REGISTRY_VERSION.
        version: if version >= 0.0 && version.fract() == 0.0 {
            version as u64
        } else {
            u64::MAX
        },
        instance_id: instance_id.to_owned(),
        pid: pid as u32,
        endpoint: endpoint.to_owned(),
        created_at: created_at as i64,
        token: token.to_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const GOOD: &str = r#"{"version":1,"instanceId":"0123abcd4567ef89","pid":4242,"endpoint":"\\\\.\\pipe\\omp-collab-00112233aabbccdd","createdAt":1790000000000,"token":"secret","extra":true}"#;

    #[test]
    fn parses_upstream_shape() {
        let m = parse_metadata(GOOD.as_bytes()).unwrap();
        assert_eq!(m.version, 1);
        assert_eq!(m.instance_id, "0123abcd4567ef89");
        assert_eq!(m.pid, 4242);
        assert_eq!(m.endpoint, r"\\.\pipe\omp-collab-00112233aabbccdd");
        assert_eq!(m.created_at, 1_790_000_000_000);
        assert!(!format!("{m:?}").contains("secret"));
    }

    #[test]
    fn foreign_version_still_parses() {
        let raw = GOOD.replace(r#""version":1"#, r#""version":2"#);
        assert_eq!(parse_metadata(raw.as_bytes()).unwrap().version, 2);
    }

    #[test]
    fn rejects_invalid_fields() {
        for (from, to) in [
            (
                r#""instanceId":"0123abcd4567ef89""#,
                r#""instanceId":"SHORT""#,
            ),
            (
                r#""instanceId":"0123abcd4567ef89""#,
                r#""instanceId":"0123ABCD4567EF89""#,
            ),
            (r#""pid":4242"#, r#""pid":0"#),
            (r#""pid":4242"#, r#""pid":1.5"#),
            (r#""pid":4242"#, r#""pid":"4242""#),
            (r#""token":"secret""#, r#""token":"""#),
            (r#""createdAt":1790000000000"#, r#""createdAt":"x""#),
            (r#""version":1"#, r#""version":"1""#),
        ] {
            let raw = GOOD.replace(from, to);
            assert!(parse_metadata(raw.as_bytes()).is_none(), "{to}");
        }
        assert!(parse_metadata(b"[]").is_none());
        assert!(parse_metadata(b"{not json").is_none());
        let no_endpoint = GOOD.replace(
            r#""endpoint":"\\\\.\\pipe\\omp-collab-00112233aabbccdd""#,
            r#""endpoint":"""#,
        );
        assert!(parse_metadata(no_endpoint.as_bytes()).is_none());
    }

    #[test]
    fn integer_semantics_match_js() {
        assert_eq!(as_integer(&serde_json::json!(5.0)), Some(5));
        assert_eq!(as_integer(&serde_json::json!(5.5)), None);
        assert_eq!(as_integer(&serde_json::json!(-3)), Some(-3));
    }
}
