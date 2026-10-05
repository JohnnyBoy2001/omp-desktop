//! Lenient parsing of single JSONL records, shared by the listing scan and the transcript reader.
//!
//! OMP reads journals with `JSON.parse` over lossily decoded UTF-8, which accepts lone UTF-16
//! surrogate escapes (`\ud800`) and invalid UTF-8 bytes (decoded to U+FFFD). serde_json rejects
//! both, so on failure a record is repaired for exactly those two cases and parsed once more;
//! anything else stays malformed.

use std::borrow::Cow;
use std::fmt;

use serde::de::{DeserializeSeed, Deserializer, IgnoredAny, MapAccess, Visitor};
use serde_json::Value;

/// Parses one record into a full JSON value.
pub(crate) fn parse_value(bytes: &[u8]) -> Option<Value> {
    parse_lenient(bytes, |b| serde_json::from_slice(b))
}

/// Parses the body of a JSON string literal (without the surrounding quotes).
pub(crate) fn parse_string_literal(body: &str) -> Option<String> {
    let quoted = format!("\"{body}\"");
    parse_lenient(quoted.as_bytes(), |b| serde_json::from_slice(b))
}

/// Parses a JSON object, materializing only the values of `keys` (later duplicates win, as with
/// `JSON.parse`); every other value is skipped without allocation. Non-objects are rejected.
pub(crate) fn pick_keys<const N: usize>(
    bytes: &[u8],
    keys: &[&str; N],
) -> Option<[Option<Value>; N]> {
    parse_lenient(bytes, |b| {
        let mut de = serde_json::Deserializer::from_slice(b);
        let picked = PickKeys(keys).deserialize(&mut de)?;
        de.end()?;
        Ok(picked)
    })
}

/// OMP `isAssistantMessageLine`: a complete `type:"message"` record whose `message.role` is
/// `"assistant"`. Only `type` and `message.role` are materialized.
pub(crate) fn is_assistant_message_line(line: &[u8]) -> bool {
    if line.first() != Some(&b'{') {
        return false;
    }
    parse_lenient(line, |b| {
        let mut de = serde_json::Deserializer::from_slice(b);
        let found = AssistantProbe.deserialize(&mut de)?;
        de.end()?;
        Ok(found)
    })
    .unwrap_or(false)
}

fn parse_lenient<T>(bytes: &[u8], parse: impl Fn(&[u8]) -> serde_json::Result<T>) -> Option<T> {
    if let Ok(value) = parse(bytes) {
        return Some(value);
    }
    let repaired = repair(bytes)?;
    parse(&repaired).ok()
}

/// A repaired copy when `bytes` holds invalid UTF-8 or lone surrogate escapes; `None` when there
/// is nothing to repair (the record is genuinely malformed).
fn repair(bytes: &[u8]) -> Option<Vec<u8>> {
    let text = String::from_utf8_lossy(bytes);
    let lossy = matches!(text, Cow::Owned(_));
    match replace_lone_surrogates(text.as_bytes()) {
        Some(fixed) => Some(fixed),
        None if lossy => Some(text.into_owned().into_bytes()),
        None => None,
    }
}

/// Rewrites `\uD800`–`\uDFFF` escapes that are not part of a valid surrogate pair to `\ufffd`.
/// Backslashes only occur inside JSON strings, so escape scanning needs no string tracking.
fn replace_lone_surrogates(bytes: &[u8]) -> Option<Vec<u8>> {
    let mut out: Option<Vec<u8>> = None;
    let mut copied = 0;
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'\\' {
            i += 1;
            continue;
        }
        if bytes.get(i + 1) != Some(&b'u') {
            i += 2;
            continue;
        }
        let Some(unit) = hex4(bytes, i + 2) else {
            i += 2;
            continue;
        };
        let lone = match unit {
            0xD800..=0xDBFF => {
                let paired = bytes.get(i + 6) == Some(&b'\\')
                    && bytes.get(i + 7) == Some(&b'u')
                    && matches!(hex4(bytes, i + 8), Some(0xDC00..=0xDFFF));
                if paired {
                    i += 12;
                    continue;
                }
                true
            }
            0xDC00..=0xDFFF => true,
            _ => false,
        };
        if lone {
            let buf = out.get_or_insert_with(|| Vec::with_capacity(bytes.len()));
            buf.extend_from_slice(&bytes[copied..i]);
            buf.extend_from_slice(b"\\ufffd");
            copied = i + 6;
        }
        i += 6;
    }
    let mut buf = out?;
    buf.extend_from_slice(&bytes[copied..]);
    Some(buf)
}

fn hex4(bytes: &[u8], at: usize) -> Option<u32> {
    bytes.get(at..at + 4)?.iter().try_fold(0u32, |acc, &b| {
        char::from(b).to_digit(16).map(|digit| acc * 16 + digit)
    })
}

struct PickKeys<'a, const N: usize>(&'a [&'a str; N]);

impl<'de, const N: usize> DeserializeSeed<'de> for PickKeys<'_, N> {
    type Value = [Option<Value>; N];

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_map(self)
    }
}

impl<'de, const N: usize> Visitor<'de> for PickKeys<'_, N> {
    type Value = [Option<Value>; N];

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a JSON object")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        let mut picked: [Option<Value>; N] = std::array::from_fn(|_| None);
        while let Some(key) = map.next_key::<String>()? {
            match self.0.iter().position(|k| *k == key) {
                Some(slot) => picked[slot] = Some(map.next_value()?),
                None => {
                    map.next_value::<IgnoredAny>()?;
                }
            }
        }
        Ok(picked)
    }
}

/// Yields whether a record is `type:"message"` with `message.role == "assistant"`. A non-object
/// `message` fails the parse, which callers treat as "not an assistant record" — the same answer
/// `JSON.parse` + property access gives.
struct AssistantProbe;

impl<'de> DeserializeSeed<'de> for AssistantProbe {
    type Value = bool;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<bool, D::Error> {
        deserializer.deserialize_map(self)
    }
}

impl<'de> Visitor<'de> for AssistantProbe {
    type Value = bool;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a JSON object")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<bool, A::Error> {
        let mut is_message = false;
        let mut is_assistant = false;
        while let Some(key) = map.next_key::<String>()? {
            match key.as_str() {
                "type" => is_message = map.next_value::<Value>()?.as_str() == Some("message"),
                "message" => {
                    let [role] = map.next_value_seed(PickKeys(&["role"]))?;
                    is_assistant = role.as_ref().and_then(Value::as_str) == Some("assistant");
                }
                _ => {
                    map.next_value::<IgnoredAny>()?;
                }
            }
        }
        Ok(is_message && is_assistant)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lone_surrogates_and_invalid_utf8_are_repaired() {
        let lone = br#"{"t":"a\ud800b","u":"\udc00","ok":"\ud83d\ude00","esc":"\\ud800"}"#;
        let value = parse_value(lone).expect("repaired");
        assert_eq!(value["t"], "a\u{fffd}b");
        assert_eq!(value["u"], "\u{fffd}");
        assert_eq!(value["ok"], "\u{1f600}");
        assert_eq!(value["esc"], "\\ud800");

        let mut invalid = br#"{"t":"x"#.to_vec();
        invalid.push(0xff);
        invalid.extend_from_slice(br#""}"#);
        assert_eq!(parse_value(&invalid).expect("lossy")["t"], "x\u{fffd}");

        assert!(parse_value(br#"{"t":"#).is_none());
    }

    #[test]
    fn pick_keys_rejects_non_objects() {
        let [ty, id] = pick_keys(
            br#"{"type":"message","id":"a1","big":[1,2,{"x":3}]}"#,
            &["type", "id"],
        )
        .expect("object");
        assert_eq!(ty.unwrap(), "message");
        assert_eq!(id.unwrap(), "a1");
        assert!(pick_keys(br#"["type","id"]"#, &["type", "id"]).is_none());
    }

    #[test]
    fn assistant_probe_matches_omp() {
        assert!(is_assistant_message_line(
            br#"{"type":"message","message":{"content":[],"role" : "assistant"}}"#
        ));
        assert!(!is_assistant_message_line(
            br#"{"type":"message","message":{"role":"user"}}"#
        ));
        assert!(!is_assistant_message_line(
            br#"{"type":"message","message":["assistant"]}"#
        ));
        assert!(!is_assistant_message_line(
            br#"{"type":"custom","message":{"role":"assistant"}}"#
        ));
        assert!(!is_assistant_message_line(
            br#" {"type":"message","message":{"role":"assistant"}}"#
        ));
        assert!(!is_assistant_message_line(
            br#"{"type":"message","message":{"role":"assistant""#
        ));
    }
}
