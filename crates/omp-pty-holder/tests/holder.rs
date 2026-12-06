use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use omp_pty::PtyEvent;
use omp_pty_holder::client::HolderClient;
use omp_pty_holder::protocol::{HolderDiscovery, SpawnParams};
use omp_pty_holder::security::{
    UserOnlySecurity, create_pipe_instance, random_b64url32, random_bytes, write_private_atomic,
};
use omp_pty_holder::server::{ServerConfig, serve};
use omp_pty_holder::{PROTOCOL_VERSION, full_pipe_path, holder_file, mutex_name, pipe_name};
use tokio::sync::watch;

fn temp_dir(label: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "omp-pty-holder-test-{label}-{}",
        hex::encode(random_bytes::<6>())
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

struct TestHolder {
    dir: std::path::PathBuf,
    discovery: HolderDiscovery,
    shutdown: watch::Sender<bool>,
    handle: tokio::task::JoinHandle<anyhow::Result<()>>,
}

impl TestHolder {
    fn start(label: &str, initial_grace: Duration, idle_debounce: Duration) -> Self {
        let dir = temp_dir(label);
        let security = Arc::new(UserOnlySecurity::new().unwrap());
        let suffix = hex::encode(random_bytes::<6>());
        let pipe = pipe_name(&dir, &suffix);
        let full = full_pipe_path(&pipe);
        let first = create_pipe_instance(&full, &security, true).unwrap();
        let token = random_b64url32();
        let discovery_path = holder_file(&dir);
        let discovery = HolderDiscovery {
            v: PROTOCOL_VERSION,
            pid: std::process::id(),
            pipe: pipe.clone(),
            token: token.clone(),
            started_at: 1,
        };
        write_private_atomic(
            &discovery_path,
            &serde_json::to_vec(&discovery).unwrap(),
            &security,
        )
        .unwrap();
        let mut cfg = ServerConfig::new(pipe, token, discovery_path);
        cfg.initial_grace = initial_grace;
        cfg.idle_debounce = idle_debounce;
        let (shutdown, rx) = watch::channel(false);
        let handle = tokio::spawn(serve(cfg, first, security, rx));
        Self {
            dir,
            discovery,
            shutdown,
            handle,
        }
    }
}

impl Drop for TestHolder {
    fn drop(&mut self) {
        let _ = self.shutdown.send(true);
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[test]
fn scope_names_isolate_distinct_data_dirs() {
    let a = Path::new(r"C:\j\omp-desktop\.spike-tmp\alpha");
    let b = Path::new(r"C:\j\omp-desktop\.spike-tmp\beta");
    let a_upper = Path::new(r"C:\J\OMP-DESKTOP\.SPIKE-TMP\ALPHA");
    assert_eq!(mutex_name(a), mutex_name(a_upper));
    assert_ne!(mutex_name(a), mutex_name(b));
    assert_ne!(pipe_name(a, "1234"), pipe_name(b, "1234"));
    assert_ne!(holder_file(a), holder_file(b));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rejects_wrong_token_and_accepts_valid_token() {
    let mut holder = TestHolder::start("auth", Duration::from_secs(60), Duration::from_secs(5));

    let mut bad = holder.discovery.clone();
    bad.token = random_b64url32();
    assert!(
        HolderClient::connect_discovery(bad).is_err(),
        "wrong token must be rejected"
    );

    let client = HolderClient::connect_discovery(holder.discovery.clone()).unwrap();
    assert_eq!(client.ping().unwrap(), std::process::id());
    client.shutdown().unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(3), &mut holder.handle).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pty_survives_client_disconnect_with_scrollback_and_resize() {
    let mut holder = TestHolder::start("survive", Duration::from_secs(60), Duration::from_secs(5));

    // Client 1 spawns a cmd.exe process, writes a marker, and disconnects (host restart).
    let client1 = HolderClient::connect_discovery(holder.discovery.clone()).unwrap();
    let (spawned, _exit1) = client1
        .spawn(SpawnParams {
            program: "cmd.exe".into(),
            args: vec!["/Q".into()],
            cwd: std::env::temp_dir().display().to_string(),
            env: Vec::new(),
            env_remove: Vec::new(),
            cols: 100,
            rows: 30,
            scrollback_bytes: 256 * 1024,
            scrollback_seed_b64: None,
            kind: "shell".into(),
            profile: None,
        })
        .unwrap();
    client1
        .write(spawned.pty_id, b"echo HOLDER_MARKER_ONE\r\n")
        .unwrap();

    // Wait until marker appears in snapshot.
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        let (snap, _) = client1.snapshot(spawned.pty_id).unwrap();
        if String::from_utf8_lossy(&snap).contains("HOLDER_MARKER_ONE") {
            break;
        }
        assert!(Instant::now() < deadline, "timed out waiting for marker 1");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // Disconnect client 1 without shutting down the holder.
    drop(client1);
    tokio::time::sleep(Duration::from_millis(100)).await;

    // Client 2 reconnects and re-adopts the surviving PTY.
    let client2 = HolderClient::connect_discovery(holder.discovery.clone()).unwrap();
    let list = client2.list().unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].pty_id, spawned.pty_id);
    assert_eq!(list[0].pid, spawned.pid);
    assert!(!list[0].exited);

    // Resize and subscribe (gap-free snapshot + live stream).
    client2.resize(spawned.pty_id, 120, 40).unwrap();
    let (snap, mut rx) = client2.subscribe(spawned.pty_id).unwrap();
    assert!(
        String::from_utf8_lossy(&snap).contains("HOLDER_MARKER_ONE"),
        "snapshot must retain pre-disconnect output"
    );

    // Write a second marker and observe it live over the stream.
    client2
        .write(spawned.pty_id, b"echo HOLDER_MARKER_TWO\r\n")
        .unwrap();
    let mut live = String::new();
    let deadline = Instant::now() + Duration::from_secs(8);
    while !live.contains("HOLDER_MARKER_TWO") && Instant::now() < deadline {
        if let Ok(Ok(PtyEvent::Output(bytes))) =
            tokio::time::timeout(Duration::from_millis(200), rx.recv()).await
        {
            live.push_str(&String::from_utf8_lossy(&bytes));
        }
    }
    assert!(
        live.contains("HOLDER_MARKER_TWO"),
        "live stream must deliver post-reconnect output; got: {live:?}"
    );

    client2.shutdown().unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(3), &mut holder.handle).await;
    assert!(
        !holder_file(&holder.dir).exists(),
        "shutdown must remove holder-v1.json"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn idle_self_exit_triggers_with_zero_ptys_and_zero_clients() {
    let mut holder = TestHolder::start(
        "idle",
        Duration::from_millis(150),
        Duration::from_millis(150),
    );
    let client = HolderClient::connect_discovery(holder.discovery.clone()).unwrap();
    assert_eq!(client.ping().unwrap(), std::process::id());
    drop(client);

    // Holder should self-exit shortly after the last client disconnects with 0 PTYs.
    let res = tokio::time::timeout(Duration::from_secs(5), &mut holder.handle).await;
    assert!(res.is_ok(), "holder should self-exit when idle");
    assert!(
        !holder_file(&holder.dir).exists(),
        "idle self-exit must remove holder-v1.json"
    );
}
