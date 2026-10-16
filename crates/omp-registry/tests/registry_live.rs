//! Registry against mock endpoints speaking the upstream v1 NDJSON protocol (Windows pipes).
#![cfg(windows)]

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use omp_registry::{Access, LinkError, Registry, RegistryOptions, parse_metadata, query_snapshot};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::windows::named_pipe::ServerOptions;
use tokio::sync::{Mutex, watch};

static SEQ: AtomicU64 = AtomicU64::new(0);

fn unique(tag: &str) -> String {
    format!(
        "{tag}-{}-{}-{}",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    )
}

fn temp_dir() -> PathBuf {
    let dir = std::env::temp_dir().join(unique("omp-registry-test"));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

struct MockHost {
    endpoint: String,
    token: String,
    snapshot: Arc<Mutex<Value>>,
    /// While true, requests are read but never answered (a live omp whose JS thread stalls).
    stall: Arc<watch::Sender<bool>>,
    /// Requests received.
    requests: Arc<AtomicU64>,
    task: tokio::task::JoinHandle<()>,
}

impl MockHost {
    fn start(instance_id: &str, generation: u64) -> MockHost {
        let endpoint = format!(r"\\.\pipe\{}", unique("omp-collab-test"));
        let token = "a".repeat(64);
        let snapshot = Arc::new(Mutex::new(json!({
            "instanceId": instance_id, "generation": generation, "pid": std::process::id(),
            "sessionId": "session-1", "sessionName": null, "cwd": "C:\\work",
            "model": {"provider": "p", "id": "m"}, "startedAt": 1, "participants": 1,
            "relayConnected": true, "inputRequired": false, "busy": false, "access": "control"
        })));
        let mut server = ServerOptions::new()
            .first_pipe_instance(true)
            .create(&endpoint)
            .unwrap();
        let stall = Arc::new(watch::channel(false).0);
        let requests = Arc::new(AtomicU64::new(0));
        let (ep, tok, snap) = (endpoint.clone(), token.clone(), snapshot.clone());
        let (stall_tx, reqs) = (stall.clone(), requests.clone());
        let task = tokio::spawn(async move {
            loop {
                if server.connect().await.is_err() {
                    return;
                }
                let conn = server;
                server = ServerOptions::new().create(&ep).unwrap();
                let (tok, snap) = (tok.clone(), snap.clone());
                let (mut stalled, reqs) = (stall_tx.subscribe(), reqs.clone());
                tokio::spawn(async move {
                    let mut reader = BufReader::new(conn);
                    let mut line = String::new();
                    if reader.read_line(&mut line).await.is_err() {
                        return;
                    }
                    reqs.fetch_add(1, Ordering::Relaxed);
                    if *stalled.borrow_and_update() {
                        // Hold the connection unanswered until released, then drop it.
                        let _ = stalled.wait_for(|s| !*s).await;
                        return;
                    }
                    let req: Value = serde_json::from_str(line.trim()).unwrap_or(Value::Null);
                    let snap = snap.lock().await.clone();
                    let resp = if req["token"] != json!(tok) {
                        json!({"ok": false, "v": 1, "error": "authentication_failed"})
                    } else if req["op"] == "snapshot" {
                        json!({"ok": true, "v": 1, "snapshot": snap})
                    } else if req["generation"] != snap["generation"] {
                        json!({"ok": false, "v": 1, "error": "stale_generation"})
                    } else {
                        json!({"ok": true, "v": 1, "url": format!("https://example.invalid/#{}", req["access"].as_str().unwrap())})
                    };
                    let mut conn = reader.into_inner();
                    let _ = conn.write_all(format!("{resp}\n").as_bytes()).await;
                    let _ = conn.flush().await;
                });
            }
        });
        MockHost {
            endpoint,
            token,
            snapshot,
            stall,
            requests,
            task,
        }
    }

    fn metadata(&self, instance_id: &str, version: u64) -> String {
        json!({"version": version, "instanceId": instance_id, "pid": std::process::id(),
               "endpoint": self.endpoint, "createdAt": 1, "token": self.token})
        .to_string()
    }
}

async fn wait_for(
    registry: &Registry,
    within: Duration,
    pred: impl Fn(&[omp_registry::LiveHost]) -> bool,
) -> Duration {
    let start = Instant::now();
    let mut rx = registry.subscribe();
    loop {
        if pred(&rx.borrow_and_update()) {
            return start.elapsed();
        }
        let remaining = within
            .checked_sub(start.elapsed())
            .expect("condition not met in time");
        let _ = tokio::time::timeout(remaining, rx.changed()).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn publication_appears_updates_links_and_disappears() {
    let dir = temp_dir();
    let registry = Registry::spawn(dir.clone(), RegistryOptions::default());
    let host = MockHost::start("0123abcd4567ef89", 1);
    let file = dir.join("00112233aabbccdd.json");
    // Publication protocol: scratch file then rename; the .tmp must be ignored.
    std::fs::write(dir.join("00112233aabbccdd.json.tmp"), "{}").unwrap();
    std::fs::write(&file, host.metadata("0123abcd4567ef89", 1)).unwrap();

    let appeared = wait_for(&registry, Duration::from_secs(3), |h| h.len() == 1).await;
    assert!(
        appeared < Duration::from_secs(2),
        "listed after {appeared:?}"
    );
    let live = registry.hosts()[0].clone();
    assert_eq!(live.snapshot.session_id, "session-1");
    assert_eq!(live.snapshot.busy, Some(false));

    // Snapshot-only change (no file touch): an idle host is re-polled at the idle cadence (3 s).
    host.snapshot.lock().await["busy"] = json!(true);
    let picked = wait_for(&registry, Duration::from_secs(5), |h| {
        h.first().is_some_and(|x| x.snapshot.busy == Some(true))
    })
    .await;
    assert!(
        picked <= Duration::from_millis(3300),
        "busy seen after {picked:?}"
    );
    // A busy host is polled every second.
    host.snapshot.lock().await["inputRequired"] = json!(true);
    let picked = wait_for(&registry, Duration::from_secs(3), |h| {
        h.first().is_some_and(|x| x.snapshot.input_required)
    })
    .await;
    assert!(
        picked <= Duration::from_millis(1300),
        "inputRequired seen after {picked:?}"
    );

    let url = registry
        .link("0123abcd4567ef89", Access::Control, 1)
        .await
        .unwrap();
    assert!(url.ends_with("#control"));
    assert_eq!(
        registry.link("0123abcd4567ef89", Access::Control, 2).await,
        Err(LinkError::StaleGeneration)
    );
    assert_eq!(
        registry.link("ffffffffffffffff", Access::Control, 1).await,
        Err(LinkError::NotFound)
    );

    std::fs::remove_file(&file).unwrap();
    let gone = wait_for(&registry, Duration::from_secs(3), |h| h.is_empty()).await;
    assert!(gone < Duration::from_secs(2), "removed after {gone:?}");
    host.task.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn skips_dead_foreign_and_unauthenticated_entries_without_pruning() {
    let dir = temp_dir();
    let host = MockHost::start("1111aaaa2222bbbb", 1);
    // Dead: endpoint does not exist.
    let dead = json!({"version": 1, "instanceId": "deaddeaddeaddead", "pid": 1,
        "endpoint": format!(r"\\.\pipe\{}", unique("omp-collab-missing")), "createdAt": 1, "token": "x"});
    std::fs::write(dir.join("dead.json"), dead.to_string()).unwrap();
    // Foreign version: never queried.
    std::fs::write(
        dir.join("foreign.json"),
        host.metadata("1111aaaa2222bbbb", 2),
    )
    .unwrap();
    // Wrong token: authentication_failed is a skip.
    let wrong = host
        .metadata("1111aaaa2222bbbb", 1)
        .replace(&host.token, &"b".repeat(64));
    std::fs::write(dir.join("wrong.json"), wrong).unwrap();
    // Garbage.
    std::fs::write(dir.join("garbage.json"), "not json").unwrap();

    let registry = Registry::spawn(dir.clone(), RegistryOptions::default());
    tokio::time::sleep(Duration::from_millis(2500)).await;
    assert!(registry.hosts().is_empty());
    for name in ["dead.json", "foreign.json", "wrong.json", "garbage.json"] {
        assert!(dir.join(name).exists(), "{name} must never be pruned");
    }

    // Direct query sanity: the right token works.
    let meta = parse_metadata(host.metadata("1111aaaa2222bbbb", 1).as_bytes()).unwrap();
    let snap = query_snapshot(&meta, Duration::from_secs(1)).await.unwrap();
    assert_eq!(snap.instance_id, "1111aaaa2222bbbb");
    host.task.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stalled_endpoint_stays_listed_until_it_dies() {
    let dir = temp_dir();
    let host = MockHost::start("8888cccc9999dddd", 1);
    // Busy hosts are polled every second, so the failed polls accumulate quickly.
    host.snapshot.lock().await["busy"] = json!(true);
    std::fs::write(dir.join("x.json"), host.metadata("8888cccc9999dddd", 1)).unwrap();
    let registry = Registry::spawn(dir.clone(), RegistryOptions::default());
    wait_for(&registry, Duration::from_secs(3), |h| h.len() == 1).await;

    // omp answers on its JS main thread, which can stall for many seconds while its pipe,
    // metadata file and process stay alive: every snapshot query times out.
    let mut rx = registry.subscribe();
    rx.borrow_and_update();
    host.stall.send_replace(true);
    let before = host.requests.load(Ordering::Relaxed);
    let deadline = Instant::now() + Duration::from_secs(15);
    while host.requests.load(Ordering::Relaxed) < before + 6 {
        assert!(Instant::now() < deadline, "registry stopped polling");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    // Let the last unanswered query hit its deadline.
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(
        !rx.has_changed().unwrap(),
        "a slow endpoint must keep its last snapshot"
    );
    let hosts = registry.hosts();
    assert_eq!(hosts.len(), 1);
    assert_eq!(hosts[0].snapshot.instance_id, "8888cccc9999dddd");

    // Process exit closes every pipe instance: the endpoint is dead and the host is dropped.
    host.task.abort();
    host.stall.send_replace(false);
    wait_for(&registry, Duration::from_secs(5), |h| h.is_empty()).await;
    assert!(dir.join("x.json").exists(), "never pruned");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rotation_keeps_highest_generation() {
    let dir = temp_dir();
    let old = MockHost::start("2222cccc3333dddd", 1);
    let new = MockHost::start("2222cccc3333dddd", 2);
    std::fs::write(dir.join("old.json"), old.metadata("2222cccc3333dddd", 1)).unwrap();
    std::fs::write(dir.join("new.json"), new.metadata("2222cccc3333dddd", 1)).unwrap();
    let registry = Registry::spawn(dir.clone(), RegistryOptions::default());
    wait_for(&registry, Duration::from_secs(3), |h| {
        h.len() == 1 && h[0].snapshot.generation == 2
    })
    .await;
    old.task.abort();
    new.task.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn directory_created_after_start_is_picked_up() {
    let parent = temp_dir();
    let dir = parent.join("run").join("collab-hosts");
    let registry = Registry::spawn(dir.clone(), RegistryOptions::default());
    tokio::time::sleep(Duration::from_millis(300)).await;
    std::fs::create_dir_all(&dir).unwrap();
    let host = MockHost::start("4444eeee5555ffff", 1);
    std::fs::write(dir.join("x.json"), host.metadata("4444eeee5555ffff", 1)).unwrap();
    wait_for(&registry, Duration::from_secs(3), |h| h.len() == 1).await;
    host.task.abort();
    let _ = std::fs::remove_dir_all(&parent);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn first_scan_wait_sees_hosts_running_at_startup() {
    let dir = temp_dir();
    let host = MockHost::start("6666aaaa7777bbbb", 1);
    std::fs::write(dir.join("x.json"), host.metadata("6666aaaa7777bbbb", 1)).unwrap();
    let registry = Registry::spawn(dir.clone(), RegistryOptions::default());
    assert!(registry.wait_first_scan(Duration::from_secs(3)).await);
    assert_eq!(registry.hosts().len(), 1, "first pass already polled");
    // Later waits return immediately.
    let start = Instant::now();
    assert!(registry.wait_first_scan(Duration::from_secs(3)).await);
    assert!(start.elapsed() < Duration::from_millis(100));
    host.task.abort();
    let _ = std::fs::remove_dir_all(&dir);
}
