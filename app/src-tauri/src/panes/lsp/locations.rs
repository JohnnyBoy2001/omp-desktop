//! Turning server results into `LspLocation`s: LSP `Location`/`LocationLink` results, tsserver
//! `fileReferences` bodies and C# type symbols for file-level references.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
};

use serde::Serialize;
use serde_json::Value;

use super::uri;
use crate::panes::{fs::MAX_TEXT_BYTES, paths::is_within, text};

/// Longest preview sent to the UI, in characters.
const MAX_PREVIEW_CHARS: usize = 240;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Range {
    pub line: u32,
    pub character: u32,
    pub end_line: u32,
    pub end_character: u32,
}

/// A result position before previews and root membership are filled in.
#[derive(Debug, PartialEq, Eq)]
pub struct RawLocation {
    pub path: PathBuf,
    pub range: Range,
    /// Line text the server already supplied (tsserver `lineText`).
    pub line_text: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LspLocation {
    pub path: String,
    pub line: u32,
    pub character: u32,
    pub end_line: u32,
    pub end_character: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
    pub in_root: bool,
}

fn as_u32(value: Option<&Value>) -> u32 {
    value
        .and_then(Value::as_u64)
        .map_or(0, |n| u32::try_from(n).unwrap_or(u32::MAX))
}

fn lsp_range(range: &Value) -> Option<Range> {
    let start = range.get("start")?;
    let end = range.get("end")?;
    Some(Range {
        line: as_u32(start.get("line")),
        character: as_u32(start.get("character")),
        end_line: as_u32(end.get("line")),
        end_character: as_u32(end.get("character")),
    })
}

/// One `Location` or `LocationLink`; links point at their `targetSelectionRange` (the name).
fn one_location(item: &Value) -> Option<RawLocation> {
    let (uri, range) = match item.get("targetUri") {
        Some(target) => (
            target.as_str()?,
            item.get("targetSelectionRange")
                .or_else(|| item.get("targetRange"))?,
        ),
        None => (item.get("uri")?.as_str()?, item.get("range")?),
    };
    Some(RawLocation {
        // Non-`file:` documents (source-generated, decompiled metadata) cannot be opened here.
        path: uri::to_path(uri)?,
        range: lsp_range(range)?,
        line_text: None,
    })
}

/// `Location | Location[] | LocationLink[] | null` → locations on disk.
pub fn parse_locations(result: &Value) -> Vec<RawLocation> {
    match result {
        Value::Array(items) => items.iter().filter_map(one_location).collect(),
        Value::Object(_) => one_location(result).into_iter().collect(),
        _ => Vec::new(),
    }
}

/// tsserver `{line, offset}` (both 1-based) → 0-based line/character.
fn ts_position(position: Option<&Value>) -> (u32, u32) {
    let line = as_u32(position.and_then(|p| p.get("line")));
    let offset = as_u32(position.and_then(|p| p.get("offset")));
    (line.saturating_sub(1), offset.saturating_sub(1))
}

/// The references of a `typescript.tsserverRequest` `fileReferences` response
/// (`{ body: { refs: [{ file, start, end, lineText? }] } }`).
pub fn tsserver_file_references(response: &Value) -> Result<Vec<RawLocation>, String> {
    if response.get("success").and_then(Value::as_bool) == Some(false) {
        let message = response
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("tsserver could not list the file's references");
        return Err(message.to_owned());
    }
    let Some(refs) = response
        .get("body")
        .and_then(|body| body.get("refs"))
        .and_then(Value::as_array)
    else {
        return Ok(Vec::new());
    };
    Ok(refs
        .iter()
        .filter_map(|item| {
            let file = item.get("file")?.as_str()?;
            let (line, character) = ts_position(item.get("start"));
            let (end_line, end_character) = ts_position(item.get("end"));
            Some(RawLocation {
                path: uri::native_path(file),
                range: Range {
                    line,
                    character,
                    end_line,
                    end_character,
                },
                line_text: item
                    .get("lineText")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            })
        })
        .collect())
}

/// `SymbolKind`s of C# type declarations: Class (records too), Interface, Enum, Struct.
const TYPE_KINDS: [u64; 4] = [5, 11, 10, 23];

/// Name positions (`selectionRange.start`) of every type declared in a hierarchical
/// `textDocument/documentSymbol` result, nested types and types inside namespaces included.
/// Flat `SymbolInformation` results carry no name position and are skipped.
pub fn type_symbol_positions(symbols: &Value) -> Vec<(u32, u32)> {
    fn walk(items: &[Value], out: &mut Vec<(u32, u32)>) {
        for item in items {
            let is_type = item
                .get("kind")
                .and_then(Value::as_u64)
                .is_some_and(|kind| TYPE_KINDS.contains(&kind));
            if is_type && let Some(range) = item.get("selectionRange").and_then(lsp_range) {
                out.push((range.line, range.character));
            }
            if let Some(children) = item.get("children").and_then(Value::as_array) {
                walk(children, out);
            }
        }
    }
    let mut out = Vec::new();
    if let Some(items) = symbols.as_array() {
        walk(items, &mut out);
    }
    out
}

/// Lines of files read for previews, read at most once per result set.
#[derive(Default)]
struct Lines(HashMap<PathBuf, Option<Vec<String>>>);

fn split_lines(text: &str) -> Vec<String> {
    text.split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line).to_owned())
        .collect()
}

fn read_lines(path: &Path) -> Option<Vec<String>> {
    if std::fs::metadata(path).ok()?.len() > MAX_TEXT_BYTES {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    Some(split_lines(&text::decode(&bytes)?.text))
}

fn preview(line: &str) -> Option<String> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.chars().take(MAX_PREVIEW_CHARS).collect())
}

/// Final locations: duplicates dropped, locations inside `exclude` (the queried file) dropped,
/// previews from the server, the open document (`open_text`) or the file on disk, sorted by
/// path then position.
pub fn finish(
    raw: Vec<RawLocation>,
    files_root: &Path,
    exclude: Option<&Path>,
    open_text: impl Fn(&Path) -> Option<String>,
) -> Vec<LspLocation> {
    let mut seen = HashSet::new();
    let mut lines = Lines::default();
    let mut out: Vec<(String, LspLocation)> = Vec::new();
    for item in raw {
        let key = item.path.to_string_lossy().to_lowercase();
        if exclude.is_some_and(|ex| ex.to_string_lossy().to_lowercase() == key) {
            continue;
        }
        if !seen.insert((key.clone(), item.range)) {
            continue;
        }
        let line_text = match item.line_text {
            Some(text) => Some(text),
            None => lines
                .0
                .entry(item.path.clone())
                .or_insert_with(|| {
                    open_text(&item.path)
                        .map(|text| split_lines(&text))
                        .or_else(|| read_lines(&item.path))
                })
                .as_ref()
                .and_then(|lines| lines.get(item.range.line as usize).cloned()),
        };
        out.push((
            key,
            LspLocation {
                in_root: is_within(files_root, &item.path),
                path: item.path.to_string_lossy().into_owned(),
                line: item.range.line,
                character: item.range.character,
                end_line: item.range.end_line,
                end_character: item.range.end_character,
                preview: line_text.as_deref().and_then(preview),
            },
        ));
    }
    out.sort_by(|(a, x), (b, y)| {
        a.cmp(b)
            .then(x.line.cmp(&y.line))
            .then(x.character.cmp(&y.character))
    });
    out.into_iter().map(|(_, location)| location).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn tsserver_positions_become_zero_based() {
        let refs = tsserver_file_references(&json!({
            "success": true,
            "body": { "symbolName": "\"a\"", "refs": [
                { "file": "c:/repo/src/b.ts", "start": { "line": 3, "offset": 21 },
                  "end": { "line": 3, "offset": 26 }, "lineText": "  import x from './a';" },
                { "file": "c:/repo/src/c.ts", "start": { "line": 1, "offset": 1 },
                  "end": { "line": 1, "offset": 6 } },
            ]},
        }))
        .unwrap();
        assert_eq!(refs[0].path, PathBuf::from(r"C:\repo\src\b.ts"));
        assert_eq!(
            refs[0].range,
            Range {
                line: 2,
                character: 20,
                end_line: 2,
                end_character: 25
            }
        );
        assert_eq!(refs[1].range.line, 0);
        assert_eq!(refs[1].range.character, 0);
        assert!(refs[1].line_text.is_none());

        assert!(
            tsserver_file_references(&json!({ "success": false, "message": "No Project." }))
                .is_err()
        );
        assert!(tsserver_file_references(&Value::Null).unwrap().is_empty());
    }

    #[test]
    fn csharp_type_symbols_include_nested_and_skip_members() {
        let symbol = |name: &str, kind: u64, line: u32, children: Value| {
            json!({
                "name": name, "kind": kind,
                "range": { "start": { "line": line, "character": 0 }, "end": { "line": line + 5, "character": 1 } },
                "selectionRange": { "start": { "line": line, "character": 13 }, "end": { "line": line, "character": 17 } },
                "children": children,
            })
        };
        let symbols = json!([symbol(
            "App.Models",
            3,
            0,
            json!([
                symbol(
                    "User",
                    5,
                    2,
                    json!([
                        symbol("Name", 7, 4, json!([])),
                        symbol("Save", 6, 5, json!([])),
                        symbol("Role", 10, 8, json!([])),
                        symbol("Inner", 23, 12, json!([])),
                    ])
                ),
                symbol("IUser", 11, 20, json!([])),
            ])
        )]);
        assert_eq!(
            type_symbol_positions(&symbols),
            [(2, 13), (8, 13), (12, 13), (20, 13)]
        );
        // Flat SymbolInformation (no selectionRange) yields nothing usable.
        assert!(
            type_symbol_positions(&json!([{ "name": "User", "kind": 5,
                "location": { "uri": "file:///c%3A/x.cs", "range": {} } }]))
            .is_empty()
        );
    }

    #[test]
    fn merged_references_are_deduped_filtered_and_sorted() {
        let at = |path: &str, line: u32, character: u32| RawLocation {
            path: PathBuf::from(path),
            range: Range {
                line,
                character,
                end_line: line,
                end_character: character + 4,
            },
            line_text: Some(format!("  line {line}  ")),
        };
        let raw = vec![
            at(r"C:\repo\b.cs", 9, 4),
            at(r"C:\repo\a.cs", 3, 1),
            at(r"c:\REPO\B.cs", 9, 4),    // same location, other spelling
            at(r"C:\repo\User.cs", 1, 1), // the queried file itself
            at(r"C:\repo\b.cs", 2, 0),
            at(r"C:\other\c.cs", 0, 0),
        ];
        let out = finish(
            raw,
            Path::new(r"C:\repo"),
            Some(Path::new(r"C:\repo\user.cs")),
            |_| None,
        );
        let got: Vec<_> = out
            .iter()
            .map(|l| (l.path.as_str(), l.line, l.in_root))
            .collect();
        assert_eq!(
            got,
            [
                (r"C:\other\c.cs", 0, false),
                (r"C:\repo\a.cs", 3, true),
                (r"C:\repo\b.cs", 2, true),
                (r"C:\repo\b.cs", 9, true),
            ]
        );
        assert_eq!(out[1].preview.as_deref(), Some("line 3"));
    }

    #[test]
    fn location_links_and_non_file_uris() {
        let result = json!([
            { "targetUri": "file:///c%3A/repo/a.ts",
              "targetRange": { "start": { "line": 1, "character": 0 }, "end": { "line": 9, "character": 1 } },
              "targetSelectionRange": { "start": { "line": 1, "character": 6 }, "end": { "line": 1, "character": 9 } } },
            { "uri": "roslyn-source-generated://x/Gen.cs",
              "range": { "start": { "line": 0, "character": 0 }, "end": { "line": 0, "character": 1 } } },
        ]);
        let raw = parse_locations(&result);
        assert_eq!(raw.len(), 1);
        assert_eq!(raw[0].path, PathBuf::from(r"C:\repo\a.ts"));
        assert_eq!(raw[0].range.character, 6);
        assert!(parse_locations(&Value::Null).is_empty());
    }
}
