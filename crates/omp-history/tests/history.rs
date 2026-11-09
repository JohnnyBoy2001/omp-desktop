use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, UNIX_EPOCH};

use omp_history::{
    HistoryIndex, ImageBlob, PreviousSession, Store, TranscriptOptions, TranscriptPage,
    discover_stores, read_image_blob, read_transcript,
};
use serde_json::{Value, json};

struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!(
            "omp-history-{tag}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// `<base>/agent/sessions` (default store).
fn default_root(base: &Path) -> PathBuf {
    let root = base.join("agent").join("sessions");
    fs::create_dir_all(&root).unwrap();
    root
}

/// Fixed-width 256-byte title slot line (without the trailing LF, which `write_journal` adds).
fn slot(title: &str, source: Option<&str>) -> String {
    let title = serde_json::to_string(title).unwrap();
    let source = source
        .map(|s| format!(",\"source\":\"{s}\""))
        .unwrap_or_default();
    let build = |pad: &str| {
        format!(
            "{{\"type\":\"title\",\"v\":1,\"title\":{title}{source},\"updatedAt\":\"2026-01-01T00:00:00.000Z\",\"pad\":\"{pad}\"}}"
        )
    };
    let pad = 255 - build("").len();
    let line = build(&" ".repeat(pad));
    assert_eq!(line.len() + 1, 256);
    line
}

fn header(id: &str, cwd: &str, extra: Value) -> String {
    let mut header = json!({
        "type": "session", "version": 3, "id": id,
        "timestamp": "2026-01-01T00:00:00.000Z", "cwd": cwd,
    });
    header
        .as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    header.to_string()
}

fn entry(id: &str, parent: Option<&str>, body: Value) -> String {
    let mut entry =
        json!({ "id": id, "parentId": parent, "timestamp": "2026-01-01T00:00:01.000Z" });
    entry
        .as_object_mut()
        .unwrap()
        .extend(body.as_object().unwrap().clone());
    entry.to_string()
}

fn user(id: &str, parent: Option<&str>, text: &str) -> String {
    entry(
        id,
        parent,
        json!({ "type": "message", "message": {
            "role": "user", "content": [{ "type": "text", "text": text }], "timestamp": 1 } }),
    )
}

fn assistant(id: &str, parent: Option<&str>, text: &str) -> String {
    entry(
        id,
        parent,
        json!({ "type": "message", "message": {
            "role": "assistant", "content": [{ "type": "text", "text": text }],
            "api": "x", "provider": "x", "model": "x", "stopReason": "stop", "timestamp": 2 } }),
    )
}

fn padding(id: &str, parent: Option<&str>, bytes: usize) -> String {
    entry(
        id,
        parent,
        json!({ "type": "custom", "customType": "pad", "data": { "fill": "x".repeat(bytes) } }),
    )
}

fn write_journal(dir: &Path, name: &str, lines: &[String]) -> PathBuf {
    fs::create_dir_all(dir).unwrap();
    let path = dir.join(name);
    let mut body = String::new();
    for line in lines {
        body.push_str(line);
        body.push('\n');
    }
    fs::write(&path, body).unwrap();
    path
}

fn set_mtime(path: &Path, secs: u64) {
    let file = fs::File::options().write(true).open(path).unwrap();
    file.set_modified(UNIX_EPOCH + Duration::from_secs(1_700_000_000 + secs))
        .unwrap();
}

fn refreshed(base: &Path) -> HistoryIndex {
    let mut index = HistoryIndex::new(base.to_owned());
    index.refresh();
    index
}

fn list_all(index: &HistoryIndex) -> Vec<PreviousSession> {
    index.list(None, &HashSet::new(), 0, usize::MAX).0
}

fn ids(rows: &[PreviousSession]) -> Vec<&str> {
    rows.iter().map(|r| r.session_id.as_str()).collect()
}

fn entry_ids(entries: &[Value]) -> Vec<&str> {
    entries.iter().map(|e| e["id"].as_str().unwrap()).collect()
}

#[test]
fn discovers_default_and_named_profile_stores() {
    let tmp = TempDir::new("stores");
    let base = tmp.path();
    default_root(base);
    fs::create_dir_all(base.join("profiles/zeta/agent/sessions")).unwrap();
    fs::create_dir_all(base.join("profiles/alpha/agent/sessions")).unwrap();
    fs::create_dir_all(base.join("profiles/no-sessions/agent")).unwrap();

    let stores = discover_stores(base);
    let profiles: Vec<&str> = stores.iter().map(|s| s.profile.as_str()).collect();
    assert_eq!(profiles, ["default", "alpha", "zeta"]);
    assert_eq!(stores[1].agent_dir, base.join("profiles/alpha/agent"));
    assert_eq!(
        stores[1].sessions_root,
        base.join("profiles/alpha/agent/sessions")
    );

    assert!(discover_stores(&base.join("missing")).is_empty());
}

#[test]
fn title_slot_wins_and_legacy_header_first_files_are_supported() {
    let tmp = TempDir::new("titles");
    let bucket = default_root(tmp.path()).join("-proj");
    let slotted = write_journal(
        &bucket,
        "a_s1.jsonl",
        &[
            slot("Slot Title", Some("user")),
            header(
                "s1",
                "C:\\proj",
                json!({ "title": "Header Title", "titleSource": "auto" }),
            ),
            user("u1", None, "prompt one"),
            assistant("a1", Some("u1"), "answer"),
        ],
    );
    let legacy = write_journal(
        &bucket,
        "b_s2.jsonl",
        &[
            header("s2", "C:\\proj", json!({ "title": "Legacy Title" })),
            user("u1", None, "prompt two"),
            assistant("a1", Some("u1"), "answer"),
        ],
    );
    let blank_slot = write_journal(
        &bucket,
        "c_s3.jsonl",
        &[
            slot("", None),
            header(
                "s3",
                "C:\\proj",
                json!({ "title": "Stale", "titleSource": "auto" }),
            ),
            user("u1", None, "  first prompt\nsecond line"),
            assistant("a1", Some("u1"), "answer"),
        ],
    );
    set_mtime(&slotted, 3);
    set_mtime(&legacy, 2);
    set_mtime(&blank_slot, 1);

    let index = refreshed(tmp.path());
    let rows = list_all(&index);
    let titles: Vec<Option<&str>> = rows.iter().map(|r| r.title.as_deref()).collect();
    assert_eq!(ids(&rows), ["s1", "s2", "s3"]);
    assert_eq!(
        titles,
        [
            Some("Slot Title"),
            Some("Legacy Title"),
            Some("first prompt")
        ]
    );
    assert_eq!(rows[0].cwd, "C:\\proj");
    assert_eq!(rows[0].profile, "default");
    assert_eq!(rows[0].size, fs::metadata(&slotted).unwrap().len());
    assert_eq!(rows[0].mtime, 1_700_000_003_000);

    let opts = TranscriptOptions::default();
    let t1 = read_transcript(&slotted, index.stores(), opts).unwrap();
    assert_eq!(t1.header["type"], "session");
    assert_eq!(t1.header["id"], "s1");
    assert_eq!(t1.header["title"], "Slot Title");
    assert_eq!(t1.header["titleSource"], "user");
    assert_eq!(entry_ids(&t1.entries), ["u1", "a1"]);

    let t2 = read_transcript(&legacy, index.stores(), opts).unwrap();
    assert_eq!(t2.header["title"], "Legacy Title");
    assert_eq!(entry_ids(&t2.entries), ["u1", "a1"]);

    let t3 = read_transcript(&blank_slot, index.stores(), opts).unwrap();
    assert!(t3.header.get("title").is_none());
    assert!(t3.header.get("titleSource").is_none());
}

#[test]
fn empty_stub_predicate_matches_omp_picker() {
    let tmp = TempDir::new("empty");
    let bucket = default_root(tmp.path()).join("-proj");
    let stub = |id: &str| [slot("", None), header(id, "C:\\p", json!({}))];

    write_journal(&bucket, "stub.jsonl", &stub("stub"));
    write_journal(
        &bucket,
        "named.jsonl",
        &[
            slot("Named draft", Some("user")),
            header("named", "C:\\p", json!({})),
        ],
    );
    let [s, h] = stub("user-only");
    write_journal(
        &bucket,
        "user-only.jsonl",
        &[s, h, user("u1", None, "hello there")],
    );
    let [s, h] = stub("answered");
    write_journal(
        &bucket,
        "answered.jsonl",
        &[
            s,
            h,
            user("u1", None, "q"),
            assistant("a1", Some("u1"), "a"),
        ],
    );
    // First assistant record lies beyond both the 4 KiB prefix and the 32 KiB tail windows and
    // there is no discoverable prompt: only the full-line scan proves it was answered.
    let [s, h] = stub("answered-middle");
    write_journal(
        &bucket,
        "answered-middle.jsonl",
        &[
            s,
            h,
            padding("p1", None, 5_000),
            assistant("a1", Some("p1"), "a"),
            padding("p2", Some("a1"), 40_000),
        ],
    );
    let [s, h] = stub("unanswered-middle");
    write_journal(
        &bucket,
        "unanswered-middle.jsonl",
        &[
            s,
            h,
            padding("p1", None, 5_000),
            padding("p2", Some("p1"), 40_000),
        ],
    );
    // A user-only session whose prompt never reaches the prefix window is an OMP stub too.
    let [s, h] = stub("late-prompt");
    write_journal(
        &bucket,
        "late-prompt.jsonl",
        &[
            s,
            h,
            padding("p1", None, 5_000),
            user("u1", Some("p1"), "late prompt"),
        ],
    );

    let index = refreshed(tmp.path());
    let mut listed: Vec<String> = list_all(&index).into_iter().map(|r| r.session_id).collect();
    listed.sort();
    assert_eq!(
        listed,
        ["answered", "answered-middle", "named", "user-only"]
    );
}

#[test]
fn lists_only_direct_bucket_journals() {
    let tmp = TempDir::new("depth");
    let root = default_root(tmp.path());
    let bucket = root.join("-proj");
    let answered = |id: &str| {
        [
            header(id, "C:\\p", json!({})),
            user("u1", None, "q"),
            assistant("a1", Some("u1"), "a"),
        ]
    };
    write_journal(&bucket, "2026_top.jsonl", &answered("top"));
    // Subagent journal inside the session's artifact directory.
    write_journal(
        &bucket.join("2026_top"),
        "0-Sub.jsonl",
        &answered("subagent"),
    );
    write_journal(
        &bucket.join("2026_top/deeper"),
        "x.jsonl",
        &answered("deeper"),
    );
    write_journal(&root, "root-level.jsonl", &answered("root-level"));
    write_journal(&bucket, ".hidden.jsonl", &answered("hidden"));
    write_journal(&root.join(".dotbucket"), "x.jsonl", &answered("dot-bucket"));
    write_journal(&bucket, "notes.json", &answered("not-jsonl"));

    let index = refreshed(tmp.path());
    assert_eq!(ids(&list_all(&index)), ["top"]);
}

#[test]
fn search_paging_and_exclusion() {
    let tmp = TempDir::new("search");
    let bucket = default_root(tmp.path()).join("-proj");
    let sessions = [
        ("s1", "Alpha one", "C:\\work\\ProjX"),
        ("s2", "Beta two", "C:\\work\\other"),
        ("s3", "alpha three", "C:\\work\\other"),
        ("s4", "Gamma four", "D:\\projx-mirror"),
        ("s5", "Delta five", "C:\\work\\other"),
    ];
    for (n, (id, title, cwd)) in sessions.iter().enumerate() {
        let path = write_journal(
            &bucket,
            &format!("{id}.jsonl"),
            &[
                slot(title, Some("auto")),
                header(id, cwd, json!({})),
                user("u1", None, "q"),
                assistant("a1", Some("u1"), "a"),
            ],
        );
        set_mtime(&path, n as u64);
    }
    let index = refreshed(tmp.path());
    let none = HashSet::new();

    let (all, total) = index.list(None, &none, 0, 100);
    assert_eq!(total, 5);
    assert_eq!(ids(&all), ["s5", "s4", "s3", "s2", "s1"]);

    let (rows, total) = index.list(Some("  ALPHA "), &none, 0, 100);
    assert_eq!((ids(&rows), total), (vec!["s3", "s1"], 2));

    let (rows, total) = index.list(Some("projx"), &none, 0, 100);
    assert_eq!((ids(&rows), total), (vec!["s4", "s1"], 2));

    let (rows, total) = index.list(Some("   "), &none, 0, 100);
    assert_eq!((rows.len(), total), (5, 5));

    let (rows, total) = index.list(None, &none, 1, 2);
    assert_eq!((ids(&rows), total), (vec!["s4", "s3"], 5));

    let (rows, total) = index.list(None, &none, 10, 2);
    assert_eq!((rows.len(), total), (0, 5));

    let live: HashSet<String> = ["s4".to_owned(), "s1".to_owned()].into();
    let (rows, total) = index.list(None, &live, 0, 100);
    assert_eq!((ids(&rows), total), (vec!["s5", "s3", "s2"], 3));
    let (rows, total) = index.list(Some("alpha"), &live, 0, 100);
    assert_eq!((ids(&rows), total), (vec!["s3"], 1));
}

#[test]
fn refresh_rescans_changed_files_and_drops_vanished_ones() {
    let tmp = TempDir::new("refresh");
    let bucket = default_root(tmp.path()).join("-proj");
    let lines = |title: &str, source: &str| {
        let mut lines = vec![slot(title, Some(source))];
        lines.extend([header("s1", "C:\\p", json!({})), user("u1", None, "q")]);
        lines
    };
    let first = write_journal(&bucket, "s1.jsonl", &lines("Before", "auto"));
    set_mtime(&first, 1);
    let mut index = HistoryIndex::new(tmp.path().to_owned());
    index.refresh();
    assert_eq!(list_all(&index)[0].title.as_deref(), Some("Before"));

    // In-place slot rewrite: same size, newer mtime.
    let size = fs::metadata(&first).unwrap().len();
    write_journal(&bucket, "s1.jsonl", &lines("After", "user"));
    assert_eq!(fs::metadata(&first).unwrap().len(), size);
    set_mtime(&first, 2);
    let second = write_journal(
        &bucket,
        "s2.jsonl",
        &[header("s2", "C:\\p", json!({})), user("u1", None, "new")],
    );
    set_mtime(&second, 3);
    index.refresh();
    let rows = list_all(&index);
    assert_eq!(ids(&rows), ["s2", "s1"]);
    assert_eq!(rows[1].title.as_deref(), Some("After"));

    fs::remove_file(&second).unwrap();
    index.refresh();
    assert_eq!(ids(&list_all(&index)), ["s1"]);
}

#[test]
fn invalid_headers_are_not_listed_and_fail_transcript_reads() {
    let tmp = TempDir::new("header");
    let bucket = default_root(tmp.path()).join("-proj");
    let no_header = write_journal(&bucket, "a.jsonl", &[user("u1", None, "q")]);
    let empty = write_journal(&bucket, "b.jsonl", &[]);
    let index = refreshed(tmp.path());
    assert!(list_all(&index).is_empty());
    assert!(read_transcript(&no_header, index.stores(), TranscriptOptions::default()).is_err());
    assert!(read_transcript(&empty, index.stores(), TranscriptOptions::default()).is_err());
}

#[test]
fn transcript_follows_active_branch_only() {
    let tmp = TempDir::new("branch");
    let bucket = default_root(tmp.path()).join("-proj");
    let path = write_journal(
        &bucket,
        "s.jsonl",
        &[
            slot("", None),
            header("s", "C:\\p", json!({})),
            user("a", None, "root"),
            assistant("b", Some("a"), "reply"),
            user("x1", Some("b"), "first try"),
            user("y1", Some("b"), "second try"),
            "{\"type\":\"message\",\"id\":\"bad\"".to_owned(),
            assistant("x2", Some("x1"), "first branch reply"),
            "not json at all".to_owned(),
            assistant("y2", Some("y1"), "second branch reply"),
            entry(
                "m",
                Some("y2"),
                json!({ "type": "model_change", "model": "p/m", "extra": [1, 2] }),
            ),
            entry(
                "q",
                Some("m"),
                json!({ "type": "future_kind", "payload": { "k": "v" } }),
            ),
        ],
    );
    // Incomplete trailing record (mid-append) is ignored.
    let mut bytes = fs::read(&path).unwrap();
    bytes.extend_from_slice(br#"{"type":"message","id":"z","parentId":"q","message":{"role":"#);
    fs::write(&path, bytes).unwrap();

    let index = refreshed(tmp.path());
    let transcript = read_transcript(&path, index.stores(), TranscriptOptions::default()).unwrap();
    assert_eq!(
        entry_ids(&transcript.entries),
        ["a", "b", "y1", "y2", "m", "q"]
    );
    assert_eq!(transcript.entries[4]["extra"], json!([1, 2]));
    assert_eq!(transcript.entries[5]["payload"]["k"], "v");
    assert_eq!(
        transcript.entries[2]["message"]["content"][0]["text"],
        "second try"
    );
}

#[test]
fn transcript_pages_walk_the_branch_from_the_tail() {
    let tmp = TempDir::new("page");
    let bucket = default_root(tmp.path()).join("-proj");
    let path = write_journal(
        &bucket,
        "s.jsonl",
        &[
            header("s", "C:\\p", json!({})),
            user("a", None, "one"),
            assistant("b", Some("a"), "two"),
            user("c", Some("b"), "three"),
            assistant("d", Some("c"), "four"),
            user("e", Some("d"), "five"),
        ],
    );
    let index = refreshed(tmp.path());
    let page = |before, limit| {
        read_transcript(
            &path,
            index.stores(),
            TranscriptOptions {
                page: Some(TranscriptPage { before, limit }),
                ..TranscriptOptions::default()
            },
        )
        .unwrap()
    };

    let whole = read_transcript(&path, index.stores(), TranscriptOptions::default()).unwrap();
    assert_eq!((whole.start, whole.total, whole.entries.len()), (0, 5, 5));

    let tail = page(None, 2);
    assert_eq!((tail.start, tail.total), (3, 5));
    assert_eq!(entry_ids(&tail.entries), ["d", "e"]);
    assert_eq!(tail.header["id"], "s");

    let earlier = page(Some(tail.start), 2);
    assert_eq!(earlier.start, 1);
    assert_eq!(entry_ids(&earlier.entries), ["b", "c"]);

    let first = page(Some(earlier.start), 2);
    assert_eq!(first.start, 0);
    assert_eq!(entry_ids(&first.entries), ["a"]);

    // `before` past the leaf clamps to the branch; an empty window is not an error.
    assert_eq!(entry_ids(&page(Some(99), 1).entries), ["e"]);
    let empty = page(Some(0), 3);
    assert_eq!((empty.start, empty.entries.len()), (0, 0));
}

#[test]
fn branch_walk_stops_on_cycles_and_missing_parents() {
    let tmp = TempDir::new("cycle");
    let bucket = default_root(tmp.path()).join("-proj");
    let cycle = write_journal(
        &bucket,
        "cycle.jsonl",
        &[
            header("c", "C:\\p", json!({})),
            user("e1", Some("e2"), "one"),
            user("e2", Some("e1"), "two"),
        ],
    );
    let orphan = write_journal(
        &bucket,
        "orphan.jsonl",
        &[
            header("o", "C:\\p", json!({})),
            user("a", Some("gone"), "one"),
            assistant("b", Some("a"), "two"),
        ],
    );
    let header_only = write_journal(
        &bucket,
        "header-only.jsonl",
        &[header("h", "C:\\p", json!({}))],
    );
    let index = refreshed(tmp.path());
    let opts = TranscriptOptions::default();
    let read = |p: &Path| read_transcript(p, index.stores(), opts).unwrap();
    assert_eq!(entry_ids(&read(&cycle).entries), ["e1", "e2"]);
    assert_eq!(entry_ids(&read(&orphan).entries), ["a", "b"]);
    assert!(read(&header_only).entries.is_empty());
}

#[test]
fn legacy_v1_entries_form_a_linear_chain() {
    let tmp = TempDir::new("v1");
    let bucket = default_root(tmp.path()).join("-proj");
    let path = write_journal(
        &bucket,
        "v1.jsonl",
        &[
            json!({ "type": "session", "id": "v1", "timestamp": "t", "cwd": "C:\\p" }).to_string(),
            json!({ "type": "message", "message": { "role": "user", "content": "hi" } })
                .to_string(),
            json!({ "type": "message", "message": { "role": "hookMessage", "content": "hook" } })
                .to_string(),
            json!({ "type": "message", "message": { "role": "assistant", "content": [] } })
                .to_string(),
        ],
    );
    let index = refreshed(tmp.path());
    assert_eq!(ids(&list_all(&index)), ["v1"]);
    let transcript = read_transcript(&path, index.stores(), TranscriptOptions::default()).unwrap();
    let roles: Vec<&str> = transcript
        .entries
        .iter()
        .map(|e| e["message"]["role"].as_str().unwrap())
        .collect();
    assert_eq!(roles, ["user", "custom", "assistant"]);
}

#[test]
fn resolves_blob_images_from_the_owning_store() {
    let tmp = TempDir::new("blobs");
    let base = tmp.path();
    default_root(base);
    let agent = base.join("profiles/work/agent");
    let bucket = agent.join("sessions/-proj");
    let blobs = agent.join("blobs");
    fs::create_dir_all(&blobs).unwrap();
    // A same-named blob in the default store must not be used.
    fs::create_dir_all(base.join("agent/blobs")).unwrap();

    let small = "a".repeat(64);
    let second = "b".repeat(64);
    let big = "c".repeat(64);
    let absent = "d".repeat(64);
    fs::write(blobs.join(&small), [1u8, 2, 3, 250, 251, 252]).unwrap();
    fs::write(blobs.join(&second), vec![7u8; 6]).unwrap();
    fs::write(blobs.join(&big), vec![9u8; 64]).unwrap();
    fs::write(base.join("agent/blobs").join(&absent), [1u8]).unwrap();
    fs::write(agent.join("secret"), b"top secret").unwrap();

    let image = |data: &str| json!({ "type": "image", "data": data, "mimeType": "image/png" });
    let blob = |hash: &str| image(&format!("blob:sha256:{hash}"));
    let path = write_journal(
        &bucket,
        "s.jsonl",
        &[
            header("s", "C:\\p", json!({})),
            entry(
                "u1",
                None,
                json!({ "type": "message", "message": { "role": "user", "content": [
                    { "type": "text", "text": "look" },
                    blob(&small),
                    image("aW5saW5l"),
                ] } }),
            ),
            entry(
                "t1",
                Some("u1"),
                json!({ "type": "message", "message": { "role": "toolResult", "toolCallId": "c",
                    "toolName": "read", "isError": false, "content": [
                    blob(&absent),
                    blob("../secret"),
                    blob(&small.to_uppercase()),
                    blob(""),
                ] } }),
            ),
            entry(
                "c1",
                Some("t1"),
                json!({ "type": "custom_message", "customType": "x", "display": true,
                    "content": [blob(&big)], "details": { "images": [blob(&small), blob(&second)] } }),
            ),
        ],
    );

    let index = refreshed(base);
    let opts = TranscriptOptions {
        max_image_bytes: 32,
        max_total_image_bytes: 15,
        page: None,
    };
    let transcript = read_transcript(&path, index.stores(), opts).unwrap();
    let user_content = &transcript.entries[0]["message"]["content"];
    assert_eq!(user_content[1]["data"], "AQID+vv8");
    assert_eq!(user_content[1]["mimeType"], "image/png");
    assert!(user_content[1].get("blob").is_none());
    assert_eq!(user_content[2]["data"], "aW5saW5l");

    let tool_content = &transcript.entries[1]["message"]["content"];
    assert_eq!(tool_content[0]["data"], "");
    assert_eq!(
        tool_content[0]["blob"],
        json!({ "hash": absent, "status": "missing" })
    );
    assert_eq!(tool_content[1]["data"], "blob:sha256:../secret");
    assert_eq!(
        tool_content[1]["blob"],
        json!({ "hash": "../secret", "status": "invalid" })
    );
    assert_eq!(tool_content[2]["blob"]["status"], "invalid");
    assert_eq!(
        tool_content[3]["blob"],
        json!({ "hash": null, "status": "invalid" })
    );

    let custom = &transcript.entries[2];
    assert_eq!(custom["content"][0]["data"], "");
    assert_eq!(
        custom["content"][0]["blob"],
        json!({ "hash": big, "status": "too_large", "size": 64 })
    );
    // Repeated references count against the total budget again: 6 + 6 of 15 bytes are used, so the
    // 6-byte `second` blob no longer fits.
    assert_eq!(custom["details"]["images"][0]["data"], "AQID+vv8");
    assert_eq!(custom["details"]["images"][1]["data"], "");
    assert_eq!(
        custom["details"]["images"][1]["blob"],
        json!({ "hash": second, "status": "budget_exceeded", "size": 6 })
    );
}

#[test]
fn rejects_paths_outside_known_stores() {
    let tmp = TempDir::new("paths");
    let base = tmp.path().join("omp");
    let root = default_root(&base);
    let bucket = root.join("-proj");
    let lines = [header("s", "C:\\p", json!({}))];
    let good = write_journal(&bucket, "s.jsonl", &lines);
    let outside = write_journal(&tmp.path().join("elsewhere/-proj"), "s.jsonl", &lines);
    let root_level = write_journal(&root, "s.jsonl", &lines);
    let nested = write_journal(&bucket.join("s"), "sub.jsonl", &lines);
    let not_jsonl = write_journal(&bucket, "s.json", &lines);

    let index = refreshed(&base);
    let stores: &[Store] = index.stores();
    let opts = TranscriptOptions::default();
    assert!(read_transcript(&good, stores, opts).is_ok());
    for bad in [
        outside.clone(),
        root_level,
        nested,
        not_jsonl,
        bucket.join("missing.jsonl"),
        bucket.join("..").join("-proj").join("s.jsonl"),
        root.join("-proj")
            .join("..")
            .join("..")
            .join("..")
            .join("elsewhere/-proj/s.jsonl"),
    ] {
        assert!(
            read_transcript(&bad, stores, opts).is_err(),
            "{}",
            bad.display()
        );
    }
    // A store list that does not include the owner rejects even valid journals.
    assert!(read_transcript(&good, &[], opts).is_err());
    let elsewhere_store = Store {
        profile: "x".into(),
        sessions_root: tmp.path().join("elsewhere"),
        agent_dir: tmp.path().to_owned(),
    };
    assert!(read_transcript(&outside, &[elsewhere_store], opts).is_ok());
}

#[test]
fn time_ordering_ties_are_deterministic() {
    let tmp = TempDir::new("ties");
    let bucket = default_root(tmp.path()).join("-proj");
    for id in ["a", "b", "c"] {
        let path = write_journal(
            &bucket,
            &format!("2026_{id}.jsonl"),
            &[header(id, "C:\\p", json!({})), user("u", None, "q")],
        );
        set_mtime(&path, 5);
    }
    let index = refreshed(tmp.path());
    assert_eq!(ids(&list_all(&index)), ["c", "b", "a"]);
}

#[test]
fn parallel_refresh_covers_every_file() {
    let tmp = TempDir::new("parallel");
    let root = default_root(tmp.path());
    for n in 0..150u64 {
        let id = format!("s{n:03}");
        let path = write_journal(
            &root.join(format!("-bucket{}", n % 7)),
            &format!("{id}.jsonl"),
            &[header(&id, "C:\\p", json!({})), user("u", None, "q")],
        );
        set_mtime(&path, n);
    }
    let mut index = refreshed(tmp.path());
    let rows = list_all(&index);
    assert_eq!(rows.len(), 150);
    assert_eq!(rows[0].session_id, "s149");
    assert_eq!(rows[149].session_id, "s000");
    index.refresh();
    assert_eq!(ids(&list_all(&index)), ids(&rows));
}

#[test]
fn finds_the_journal_of_a_session_id() {
    let tmp = TempDir::new("by-id");
    let bucket = default_root(tmp.path()).join("-proj");
    let older = write_journal(
        &bucket,
        "a.jsonl",
        &[header("dup", "C:\\p", json!({})), user("u1", None, "q")],
    );
    set_mtime(&older, 1);
    let newer = write_journal(
        &bucket,
        "b.jsonl",
        &[header("dup", "C:\\p", json!({})), user("u1", None, "q")],
    );
    set_mtime(&newer, 2);
    // A 0-turn stub is not listed but is still a resumable journal.
    let stub = write_journal(&bucket, "c.jsonl", &[header("stub", "C:\\p", json!({}))]);
    let mut index = HistoryIndex::new(tmp.path().to_owned());
    assert_eq!(index.path_for_session_id("dup"), None, "before refresh");
    index.refresh();
    assert_eq!(index.path_for_session_id("dup"), Some(newer));
    assert_eq!(index.path_for_session_id("stub"), Some(stub));
    assert_eq!(index.path_for_session_id("missing"), None);
}

#[test]
fn single_image_lookup_is_store_scoped_and_bounded() {
    let tmp = TempDir::new("image-lookup");
    let owner = tmp.path().join("owner");
    let other = tmp.path().join("other");
    fs::create_dir_all(owner.join("blobs")).unwrap();
    fs::create_dir_all(other.join("blobs")).unwrap();
    let hash = "a".repeat(64);
    fs::write(owner.join("blobs").join(&hash), [1, 2, 3, 250]).unwrap();
    fs::write(other.join("blobs").join(&hash), [9, 8, 7]).unwrap();
    assert!(matches!(read_image_blob(&owner, &hash).unwrap(),
        ImageBlob::Resolved { data } if data == "AQID+g=="));
    assert!(matches!(read_image_blob(&other, &hash).unwrap(),
        ImageBlob::Resolved { data } if data == "CQgH"));
    assert!(matches!(
        read_image_blob(&owner, &"b".repeat(64)).unwrap(),
        ImageBlob::Missing
    ));
    for invalid in [
        "../secret",
        "",
        &"A".repeat(64),
        &"a".repeat(63),
        &"0".repeat(65),
    ] {
        assert!(read_image_blob(&owner, invalid).is_err());
    }
    let limit = TranscriptOptions::default().max_image_bytes;
    let path = owner.join("blobs").join(&hash);
    let file = fs::File::create(&path).unwrap();
    file.set_len(limit).unwrap();
    let ImageBlob::Resolved { data } = read_image_blob(&owner, &hash).unwrap() else {
        panic!("the supported image boundary must resolve");
    };
    assert_eq!(data.len() as u64, limit.div_ceil(3) * 4);
    drop(data);
    file.set_len(limit + 1).unwrap();
    assert!(matches!(read_image_blob(&owner, &hash).unwrap(),
        ImageBlob::TooLarge { size } if size == limit + 1));
    drop(file);
    fs::remove_file(&path).unwrap();
    fs::create_dir(&path).unwrap();
    assert!(matches!(
        read_image_blob(&owner, &hash).unwrap(),
        ImageBlob::Missing
    ));
}

#[cfg(unix)]
#[test]
fn image_lookup_does_not_follow_a_blob_outside_its_store() {
    let tmp = TempDir::new("image-symlink");
    let agent = tmp.path().join("agent");
    fs::create_dir_all(agent.join("blobs")).unwrap();
    let secret = tmp.path().join("secret");
    fs::write(&secret, b"not an authorized blob").unwrap();
    let hash = "a".repeat(64);
    std::os::unix::fs::symlink(&secret, agent.join("blobs").join(&hash)).unwrap();
    assert!(matches!(
        read_image_blob(&agent, &hash).unwrap(),
        ImageBlob::Missing
    ));
}
