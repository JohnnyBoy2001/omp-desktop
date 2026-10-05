//! Per-file listing metadata: a port of OMP's `scanSessionFile` (`session-listing.ts` @ 2a2c6dcb,
//! `withStatus = true`, as used by `listAllSessions`) and `isEmptySession`, so the desktop list
//! hides exactly the 0-turn stubs OMP's picker hides.

use std::borrow::Cow;
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::Path;

use serde_json::Value;

use crate::record;

/// `SESSION_LIST_PREFIX_BYTES`: header / first-prompt window.
const PREFIX_BYTES: u64 = 4096;
/// `SESSION_LIST_SUFFIX_BYTES`: lifecycle-status window.
const SUFFIX_BYTES: u64 = 32_768;
/// OMP's `firstMessage` placeholder when no prompt was found.
const NO_MESSAGES: &str = "(no messages)";

/// OMP `SessionStatus`, derived from the last persisted message in the tail window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SessionStatus {
    Complete,
    Interrupted,
    Aborted,
    Error,
    Pending,
    Unknown,
}

/// The subset of OMP `SessionInfo` the desktop list needs.
#[derive(Debug)]
pub(crate) struct SessionScan {
    pub(crate) id: String,
    pub(crate) cwd: String,
    /// `header.title ?? compaction.shortSummary` (slot-folded, unsanitized).
    pub(crate) title: Option<String>,
    /// First user prompt text, or `"(no messages)"`.
    pub(crate) first_message: String,
    pub(crate) assistant_turns: usize,
    pub(crate) status: SessionStatus,
}

impl SessionScan {
    /// OMP `isEmptySession`.
    pub(crate) fn is_empty_session(&self) -> bool {
        matches!(self.status, SessionStatus::Pending | SessionStatus::Unknown)
            && self.assistant_turns == 0
            && sanitize_session_name(self.title.as_deref()).is_none()
            && sanitize_session_name(self.first_prompt()).is_none()
    }

    /// OMP `sessionDisplayName` minus the timestamp fallback: sanitized title, else sanitized first
    /// prompt.
    pub(crate) fn display_title(&self) -> Option<String> {
        sanitize_session_name(self.title.as_deref())
            .or_else(|| sanitize_session_name(self.first_prompt()))
    }

    fn first_prompt(&self) -> Option<&str> {
        (self.first_message != NO_MESSAGES).then_some(self.first_message.as_str())
    }
}

/// Scans one journal. `Ok(None)` = not a session (no recognizable header); I/O errors are returned
/// so the caller can retry on the next refresh instead of caching a negative result.
pub(crate) fn scan_session_file(path: &Path, size: u64) -> io::Result<Option<SessionScan>> {
    let mut file = File::open(path)?;
    let head = read_window(&mut file, 0, size.min(PREFIX_BYTES))?;
    let content = String::from_utf8_lossy(&head);
    let tail;
    let suffix: Cow<'_, str> = if size <= PREFIX_BYTES {
        // The whole file fits in the head window; OMP slices the tail from it.
        Cow::Borrowed(content.as_ref())
    } else {
        let len = size.min(SUFFIX_BYTES);
        tail = read_window(&mut file, size - len, len)?;
        String::from_utf8_lossy(&tail)
    };
    drop(file);

    let entries = parse_jsonl_lenient(&content);
    let Some(header) = parse_session_list_header(&content, &entries) else {
        return Ok(None);
    };

    let mut assistant_turns = 0usize;
    let mut first_message = String::new();
    let mut short_summary: Option<String> = None;
    for entry in entries.iter().skip(1) {
        let kind = entry.get("type").and_then(Value::as_str);
        if kind == Some("compaction")
            && let Some(summary) = entry.get("shortSummary").and_then(Value::as_str)
        {
            short_summary = Some(summary.to_owned());
        }
        if kind == Some("message")
            && let Some(message) = entry.get("message").filter(|m| is_truthy(m))
        {
            let role = message.get("role").and_then(Value::as_str);
            if role == Some("assistant") {
                assistant_turns += 1;
            }
            if first_message.is_empty() && role == Some("user") {
                first_message = text_content(message.get("content"), " ");
            }
        }
    }

    if first_message.is_empty() {
        first_message = extract_first_display_message_from_prefix(&content).unwrap_or_default();
    }
    // Either bounded window may hold the only assistant record; when both miss, scan every line.
    assistant_turns = assistant_turns
        .max(count_assistant_markers(&content))
        .max(count_assistant_markers(&suffix));
    if assistant_turns == 0 && has_assistant_turn(path).unwrap_or(false) {
        assistant_turns = 1;
    }

    Ok(Some(SessionScan {
        id: header.id,
        cwd: header.cwd.unwrap_or_default(),
        title: header.title.or(short_summary),
        first_message: if first_message.is_empty() {
            NO_MESSAGES.to_owned()
        } else {
            first_message
        },
        assistant_turns,
        status: derive_session_status(&suffix),
    }))
}

fn read_window(file: &mut File, offset: u64, len: u64) -> io::Result<Vec<u8>> {
    file.seek(SeekFrom::Start(offset))?;
    let mut buf = Vec::with_capacity(usize::try_from(len).unwrap_or(0));
    file.by_ref().take(len).read_to_end(&mut buf)?;
    Ok(buf)
}

/// `FileSessionStorage.hasAssistantTurn`: full line-boundary scan.
fn has_assistant_turn(path: &Path) -> io::Result<bool> {
    let mut reader = BufReader::with_capacity(256 * 1024, File::open(path)?);
    let mut line = Vec::new();
    loop {
        line.clear();
        if reader.read_until(b'\n', &mut line)? == 0 {
            return Ok(false);
        }
        let record = line.strip_suffix(b"\n").unwrap_or(&line);
        if record::is_assistant_message_line(record) {
            return Ok(true);
        }
    }
}

/// `parseJsonlLenient`: every LF-separated record that parses; malformed and blank lines skipped.
fn parse_jsonl_lenient(content: &str) -> Vec<Value> {
    content
        .split('\n')
        .filter(|line| !line.trim().is_empty())
        .filter_map(|line| record::parse_value(line.as_bytes()))
        .collect()
}

struct ListHeader {
    id: String,
    cwd: Option<String>,
    title: Option<String>,
}

/// Title-slot override: `None` = no slot (keep header title), `Some(None)` = blank slot (clears
/// it), `Some(Some(t))` = slot title wins.
type TitleOverride = Option<Option<String>>;

fn normalize_title_override(title: Option<String>) -> TitleOverride {
    title.map(|t| {
        if js_trim(&t).is_empty() {
            None
        } else {
            Some(t)
        }
    })
}

fn resolve_title(
    title_override: &TitleOverride,
    header_title: impl FnOnce() -> Option<String>,
) -> Option<String> {
    match title_override {
        Some(slot) => slot.clone(),
        None => header_title(),
    }
}

/// `parseSessionListHeader`: structured parse first, then a partial-line extraction fallback for
/// headers cut by the prefix window.
fn parse_session_list_header(content: &str, entries: &[Value]) -> Option<ListHeader> {
    let first = entries.first();
    let first_is_slot = first.and_then(|e| e.get("type")).and_then(Value::as_str) == Some("title");
    let slot_title = normalize_title_override(if first_is_slot {
        first
            .and_then(|e| e.get("title"))
            .and_then(Value::as_str)
            .map(str::to_owned)
    } else {
        None
    });
    if let Some(header) = header_from_record(entries.get(usize::from(first_is_slot)), &slot_title) {
        return Some(header);
    }

    let mut slot_title: TitleOverride = None;
    let mut first_non_empty = true;
    for raw in content.split('\n') {
        let line = js_trim(raw.strip_suffix('\r').unwrap_or(raw));
        if line.is_empty() {
            continue;
        }
        if first_non_empty && extract_string_property(line, "type", 0).as_deref() == Some("title") {
            slot_title = normalize_title_override(extract_string_property(line, "title", 0));
            first_non_empty = false;
            continue;
        }
        return header_from_line(line, &slot_title);
    }
    None
}

fn header_from_record(
    record: Option<&Value>,
    title_override: &TitleOverride,
) -> Option<ListHeader> {
    let record = record?;
    if record.get("type").and_then(Value::as_str) != Some("session") {
        return None;
    }
    let id = record.get("id").and_then(Value::as_str)?.to_owned();
    let string_field = |name: &str| record.get(name).and_then(Value::as_str).map(str::to_owned);
    Some(ListHeader {
        id,
        cwd: string_field("cwd"),
        title: resolve_title(title_override, || string_field("title")),
    })
}

fn header_from_line(line: &str, title_override: &TitleOverride) -> Option<ListHeader> {
    if extract_string_property(line, "type", 0).as_deref() != Some("session") {
        return None;
    }
    let id = extract_string_property(line, "id", 0).filter(|id| !id.is_empty())?;
    Some(ListHeader {
        id,
        cwd: extract_string_property(line, "cwd", 0),
        title: resolve_title(title_override, || extract_string_property(line, "title", 0)),
    })
}

/// `textContent(content, separator)`: a string verbatim, or the `text` blocks joined.
fn text_content(content: Option<&Value>, separator: &str) -> String {
    match content {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(blocks)) => {
            let mut text = String::new();
            let mut boundary = "";
            for block in blocks {
                if block.get("type").and_then(Value::as_str) != Some("text") {
                    continue;
                }
                text.push_str(boundary);
                text.push_str(block.get("text").and_then(Value::as_str).unwrap_or(""));
                boundary = separator;
            }
            text
        }
        _ => String::new(),
    }
}

/// JavaScript truthiness of a JSON value.
fn is_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// `deriveSessionStatus`: classify the last parseable `message` record of the tail window.
fn derive_session_status(suffix: &str) -> SessionStatus {
    if suffix.is_empty() {
        return SessionStatus::Unknown;
    }
    for line in suffix.split('\n').rev() {
        if !line.starts_with('{') {
            continue;
        }
        let Some(entry) = record::parse_value(line.as_bytes()) else {
            continue;
        };
        if entry.get("type").and_then(Value::as_str) == Some("message")
            && let Some(message) = entry.get("message").filter(|m| is_truthy(m))
        {
            return status_from_tail_message(message);
        }
    }
    SessionStatus::Unknown
}

fn status_from_tail_message(message: &Value) -> SessionStatus {
    match message.get("role").and_then(Value::as_str) {
        Some("assistant") => match message.get("stopReason").and_then(Value::as_str) {
            Some("error") => SessionStatus::Error,
            Some("aborted") => SessionStatus::Aborted,
            Some("length") => SessionStatus::Interrupted,
            _ => {
                let pending_tool_call = message
                    .get("content")
                    .and_then(Value::as_array)
                    .is_some_and(|blocks| {
                        blocks
                            .iter()
                            .any(|b| b.get("type").and_then(Value::as_str) == Some("toolCall"))
                    });
                if pending_tool_call {
                    SessionStatus::Interrupted
                } else {
                    SessionStatus::Complete
                }
            }
        },
        Some("toolResult") => SessionStatus::Interrupted,
        Some("user") => SessionStatus::Pending,
        _ => SessionStatus::Unknown,
    }
}

fn find_from(haystack: &str, needle: &str, from: usize) -> Option<usize> {
    haystack.get(from..)?.find(needle).map(|i| i + from)
}

/// `extractStringProperty`: the string value of the first `"name"` key at or after `start`,
/// tolerating a value cut off by the window. All anchors are ASCII, so byte offsets are always
/// char boundaries.
fn extract_string_property(source: &str, name: &str, start: usize) -> Option<String> {
    let bytes = source.as_bytes();
    let property_index = find_from(source, &format!("\"{name}\""), start)?;
    let colon_index = find_from(source, ":", property_index + name.len() + 2)?;
    let mut value_index = colon_index + 1;
    while matches!(bytes.get(value_index), Some(b' ' | b'\t' | b'\n' | b'\r')) {
        value_index += 1;
    }
    if bytes.get(value_index) != Some(&b'"') {
        return None;
    }
    let value_start = value_index + 1;
    let mut escaped = false;
    for (i, &b) in bytes.iter().enumerate().skip(value_start) {
        if escaped {
            escaped = false;
        } else if b == b'\\' {
            escaped = true;
        } else if b == b'"' {
            return Some(decode_json_string_fragment(&source[value_start..i]));
        }
    }
    Some(decode_json_string_fragment(&source[value_start..]))
}

/// `decodeJsonStringFragment`.
fn decode_json_string_fragment(value: &str) -> String {
    let safe = value.strip_suffix('\\').unwrap_or(value);
    record::parse_string_literal(safe).unwrap_or_else(|| {
        safe.replace("\\n", "\n")
            .replace("\\r", "\r")
            .replace("\\t", "\t")
            .replace("\\\"", "\"")
            .replace("\\\\", "\\")
    })
}

/// `countRoleMarkers(content, "assistant")`.
fn count_assistant_markers(content: &str) -> usize {
    const KEY: &str = "\"role\"";
    let mut count = 0;
    let mut index = 0;
    while index < content.len() {
        let Some(key_index) = find_from(content, KEY, index) else {
            break;
        };
        let Some(colon_index) = find_from(content, ":", key_index + KEY.len()) else {
            break;
        };
        if extract_string_property(content, "role", key_index).as_deref() == Some("assistant") {
            count += 1;
        }
        index = colon_index + 1;
    }
    count
}

/// `extractFirstDisplayMessageFromPrefix`: first user prompt text found by marker scanning (works
/// on a line cut by the prefix window), else the first developer/assistant text.
fn extract_first_display_message_from_prefix(content: &str) -> Option<String> {
    const KEY: &str = "\"role\"";
    let mut fallback = None;
    let mut index = content.find(KEY);
    while let Some(at) = index {
        let role = extract_string_property(content, "role", at);
        let text = extract_string_property(content, "content", at)
            .or_else(|| extract_string_property(content, "text", at));
        if let Some(text) = text.filter(|t| !t.is_empty()) {
            match role.as_deref() {
                Some("user") => return Some(text),
                Some("developer" | "assistant") if fallback.is_none() => fallback = Some(text),
                _ => {}
            }
        }
        index = find_from(content, KEY, at + KEY.len());
    }
    fallback
}

/// `sanitizeSessionName`: first line, control bytes stripped, trimmed; `None` when empty.
pub(crate) fn sanitize_session_name(value: Option<&str>) -> Option<String> {
    let value = value?;
    let first_line = match value.find('\n') {
        Some(end) => value[..end].strip_suffix('\r').unwrap_or(&value[..end]),
        None => value,
    };
    let stripped: String = first_line
        .chars()
        .filter(|&c| !matches!(c, '\u{0}'..='\u{1f}' | '\u{7f}'))
        .collect();
    let trimmed = js_trim(&stripped);
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

/// `String.prototype.trim` (Unicode whitespace plus BOM).
fn js_trim(value: &str) -> &str {
    value.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_matches_omp() {
        assert_eq!(
            sanitize_session_name(Some("  hi\r\nthere")).as_deref(),
            Some("hi")
        );
        assert_eq!(
            sanitize_session_name(Some("a\u{7}b\tc ")).as_deref(),
            Some("abc")
        );
        assert_eq!(sanitize_session_name(Some(" \u{feff}\u{a0} ")), None);
        assert_eq!(sanitize_session_name(Some("\nsecond")), None);
        assert_eq!(sanitize_session_name(None), None);
    }

    #[test]
    fn extract_string_property_handles_partial_values() {
        let line = r#"{"type":"session","id":"abc","cwd":"C:\\work\\x","title":"cut \"off"#;
        assert_eq!(
            extract_string_property(line, "type", 0).as_deref(),
            Some("session")
        );
        assert_eq!(
            extract_string_property(line, "cwd", 0).as_deref(),
            Some("C:\\work\\x")
        );
        assert_eq!(
            extract_string_property(line, "title", 0).as_deref(),
            Some("cut \"off")
        );
        assert_eq!(extract_string_property(line, "missing", 0), None);
        // Truncated escape: JSON decoding fails, so the manual unescape fallback applies.
        assert_eq!(
            decode_json_string_fragment(r"tab\there\u12"),
            "tab\there\\u12"
        );
    }

    #[test]
    fn first_display_message_prefers_user() {
        let prefix = r#"{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"hello"}]}}
{"type":"message","message":{"role":"user","content":"the prompt that is cu"#;
        assert_eq!(
            extract_first_display_message_from_prefix(prefix).as_deref(),
            Some("the prompt that is cu")
        );
        assert_eq!(count_assistant_markers(prefix), 1);
    }

    #[test]
    fn status_from_tail() {
        let user = r#"{"type":"message","message":{"role":"user","content":"x"}}"#;
        let tool =
            r#"{"type":"message","message":{"role":"assistant","content":[{"type":"toolCall"}]}}"#;
        let done = r#"{"type":"message","message":{"role":"assistant","content":[{"type":"text"}],"stopReason":"stop"}}"#;
        let meta = r#"{"type":"model_change","model":"a/b"}"#;
        assert_eq!(derive_session_status(""), SessionStatus::Unknown);
        assert_eq!(
            derive_session_status(&format!("{user}\n{meta}\n")),
            SessionStatus::Pending
        );
        assert_eq!(
            derive_session_status(&format!("{user}\n{tool}\n")),
            SessionStatus::Interrupted
        );
        assert_eq!(
            derive_session_status(&format!("{tool}\n{done}\n")),
            SessionStatus::Complete
        );
        assert_eq!(
            derive_session_status(&format!("partial\"}}\n{meta}\n")),
            SessionStatus::Unknown
        );
    }
}
