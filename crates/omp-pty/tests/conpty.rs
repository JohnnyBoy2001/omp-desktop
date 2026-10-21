//! Live ConPTY tests with a trivial `cmd.exe` child (not omp).
#![cfg(windows)]

use std::time::Duration;

use omp_pty::{PtyEvent, PtyManager, PtySpec};
use tokio::sync::broadcast::Receiver;
use tokio::time::timeout;

fn cmd(args: &[&str]) -> PtySpec {
    let mut spec = PtySpec::new("cmd.exe", std::env::temp_dir());
    spec.args = args.iter().map(Into::into).collect();
    spec.cols = 80;
    spec.rows = 24;
    spec
}

/// Collect output until `Exit`, returning (output, exit code).
async fn drain(mut rx: Receiver<PtyEvent>) -> (Vec<u8>, Option<u32>) {
    let mut out = Vec::new();
    loop {
        match timeout(Duration::from_secs(20), rx.recv()).await {
            Ok(Ok(PtyEvent::Output(b))) => out.extend_from_slice(&b),
            Ok(Ok(PtyEvent::Exit(code))) => return (out, code),
            Ok(Err(e)) => panic!("recv: {e}"),
            Err(_) => panic!("timed out; got {:?}", String::from_utf8_lossy(&out)),
        }
    }
}

fn contains(hay: &[u8], needle: &[u8]) -> bool {
    hay.windows(needle.len()).any(|w| w == needle)
}

#[tokio::test(flavor = "multi_thread")]
async fn subscribe_after_output_replays_scrollback() {
    let mgr = PtyManager::new();
    let id = mgr
        .spawn(cmd(&["/c", "echo replay-marker-1&& echo replay-marker-2"]))
        .unwrap();
    // Let the child print and exit with nobody subscribed.
    let mut exited = false;
    for _ in 0..200 {
        if mgr.list().iter().any(|i| i.id == id && i.exited) {
            exited = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(exited, "child did not exit");
    let info = mgr.list().into_iter().find(|i| i.id == id).unwrap();
    assert_eq!(info.exit_code, Some(0));

    let (snapshot, rx) = mgr.subscribe(id).unwrap();
    assert!(
        contains(&snapshot, b"replay-marker-1"),
        "{:?}",
        String::from_utf8_lossy(&snapshot)
    );
    assert!(contains(&snapshot, b"replay-marker-2"));
    // A late subscriber still learns the exit.
    let (rest, code) = drain(rx).await;
    assert!(rest.is_empty());
    assert_eq!(code, Some(0));
}

#[tokio::test(flavor = "multi_thread")]
async fn snapshot_and_live_stream_have_no_gap() {
    let mgr = PtyManager::new();
    // `ping -n 3` spaces two markers ~2 s apart so we subscribe in between.
    let id = mgr
        .spawn(cmd(&[
            "/c",
            "echo early-marker&& ping -n 3 127.0.0.1 >nul && echo late-marker",
        ]))
        .unwrap();
    let (_, mut first) = mgr.subscribe(id).unwrap();
    // Wait until the early marker is visible to a live subscriber, then drop it (GUI detach).
    let mut seen = Vec::new();
    while !contains(&seen, b"early-marker") {
        match timeout(Duration::from_secs(20), first.recv()).await {
            Ok(Ok(PtyEvent::Output(b))) => seen.extend_from_slice(&b),
            other => panic!("unexpected {other:?}"),
        }
    }
    drop(first);
    assert!(!mgr.list()[0].exited);

    let (snapshot, rx) = mgr.subscribe(id).unwrap();
    assert!(contains(&snapshot, b"early-marker"));
    let (live, code) = drain(rx).await;
    assert!(
        contains(&live, b"late-marker"),
        "{:?}",
        String::from_utf8_lossy(&live)
    );
    assert!(
        !contains(&live, b"early-marker"),
        "overlap between snapshot and live stream"
    );
    assert_eq!(code, Some(0));
}

#[tokio::test(flavor = "multi_thread")]
async fn kill_reports_exit_and_closes_input() {
    let mgr = PtyManager::new();
    let id = mgr.spawn(cmd(&["/k"])).unwrap();
    let (_, rx) = mgr.subscribe(id).unwrap();
    mgr.write(id, b"echo typed-marker\r").unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;
    mgr.kill(id).unwrap();
    let (out, code) = drain(rx).await;
    assert!(contains(&out, b"typed-marker"));
    assert_eq!(code, Some(1));
    assert!(mgr.write(id, b"x").is_err());
    assert!(mgr.list()[0].exited);
}

#[tokio::test(flavor = "multi_thread")]
async fn conpty_startup_cursor_query_is_answered_headless() {
    let mgr = PtyManager::new();
    let id = mgr.spawn(cmd(&["/c", "echo hello-headless"])).unwrap();
    let (snapshot, rx) = mgr.subscribe(id).unwrap();
    let (live, _) = drain(rx).await;
    let all = [snapshot, live].concat();
    assert!(contains(&all, b"hello-headless"));
    let seen = mgr.queries_seen(id).unwrap();
    assert!(
        seen.iter()
            .any(|(q, answered)| *q == omp_pty::TermQuery::CursorPosition && *answered),
        "{seen:?}"
    );
}

/// Documents the stall the headless responder exists for: with nobody answering ConPTY's
/// startup `CSI 6n`, the child's output is held; one cursor report releases it.
#[tokio::test(flavor = "multi_thread")]
async fn unanswered_startup_cursor_query_stalls_output() {
    let mgr = PtyManager::new();
    let id = mgr.spawn(cmd(&["/c", "echo stall-marker"])).unwrap();
    mgr.set_emulator_attached(id, true).unwrap();
    tokio::time::sleep(Duration::from_secs(2)).await;
    let seen = mgr.queries_seen(id).unwrap();
    if seen.first().is_some_and(|(_, answered)| *answered) {
        eprintln!("reader answered before the flag was set; inconclusive");
        return;
    }
    let (held, rx) = mgr.subscribe(id).unwrap();
    assert!(!contains(&held, b"stall-marker"), "output was not held");
    // Act as the attached emulator.
    mgr.write(id, b"\x1b[1;1R").unwrap();
    let (live, code) = drain(rx).await;
    assert!(contains(&live, b"stall-marker"));
    assert_eq!(code, Some(0));
}

/// The bundled OpenConsole (vendor/conpty; omp-pty's build.rs copies it next to this test exe) asks DA1 (`CSI c`) at
/// startup and holds the child's output for about 3 s until it is answered. Headless, the host answers it. The inbox
/// conhost never asks, so this also fails when the bundled ConPTY was not loaded.
#[cfg(target_arch = "x86_64")]
#[tokio::test(flavor = "multi_thread")]
async fn bundled_conpty_startup_da1_is_answered_headless() {
    let exe = std::env::current_exe().unwrap();
    let dir = exe.parent().unwrap();
    assert!(
        dir.join("conpty.dll").is_file() && dir.join("OpenConsole.exe").is_file(),
        "bundled ConPTY not next to {}",
        exe.display()
    );
    let mgr = PtyManager::new();
    let id = mgr.spawn(cmd(&["/c", "echo hello-da1"])).unwrap();
    let (snapshot, rx) = mgr.subscribe(id).unwrap();
    let (live, _) = drain(rx).await;
    assert!(contains(&[snapshot, live].concat(), b"hello-da1"));
    let seen = mgr.queries_seen(id).unwrap();
    assert!(
        seen.iter().any(|(q, answered)| {
            *q == omp_pty::TermQuery::PrimaryDeviceAttributes && *answered
        }),
        "{seen:?}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn env_removals_apply_before_sets() {
    let mgr = PtyManager::new();
    let mut spec = cmd(&["/c", "echo [%OS%] [%OMP_PTY_TEST_VAR%] [%USERNAME%]"]);
    // `OS` is inherited on every Windows host; removing it leaves cmd's literal `%OS%`.
    spec.env_remove = vec!["OS".into(), "OMP_PTY_TEST_VAR".into(), "USERNAME".into()];
    spec.env = vec![("omp_pty_test_var".into(), "set-wins".into())];
    let id = mgr.spawn(spec).unwrap();
    let (snapshot, rx) = mgr.subscribe(id).unwrap();
    let (live, _) = drain(rx).await;
    let out = String::from_utf8_lossy(&[snapshot, live].concat()).into_owned();
    assert!(out.contains("[%OS%]"), "{out:?}");
    assert!(out.contains("[set-wins]"), "{out:?}");
    assert!(out.contains("[%USERNAME%]"), "{out:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn scrollback_seed_is_replayed_before_child_output() {
    let mgr = PtyManager::new();
    let mut spec = cmd(&["/c", "echo new-output-marker"]);
    spec.scrollback_seed = b"saved-marker\r\n-- separator-marker --\r\n".to_vec();
    let id = mgr.spawn(spec).unwrap();
    let (snapshot, rx) = mgr.subscribe(id).unwrap();
    let (live, code) = drain(rx).await;
    assert_eq!(code, Some(0));
    let all = [snapshot, live].concat();
    let at = |needle: &[u8]| {
        all.windows(needle.len())
            .position(|w| w == needle)
            .unwrap_or_else(|| panic!("{:?} missing", String::from_utf8_lossy(needle)))
    };
    // The seed is the very start of the ring, ahead of the child's first byte.
    assert!(all.starts_with(b"saved-marker\r\n"), "{all:?}");
    assert!(at(b"saved-marker") < at(b"separator-marker"));
    assert!(at(b"separator-marker") < at(b"new-output-marker"));
    // Counted like output: a late `snapshot` still starts with it.
    let (retained, total) = mgr.snapshot(id).unwrap();
    assert!(retained.starts_with(b"saved-marker"));
    assert_eq!(total, retained.len() as u64);
}

#[tokio::test(flavor = "multi_thread")]
async fn reserved_ids_start_above_the_previous_run() {
    let mgr = PtyManager::new();
    assert_eq!(mgr.next_id(), 1);
    mgr.reserve_ids(17);
    assert_eq!(mgr.next_id(), 17);
    // Reserving below the current next id never moves it back.
    mgr.reserve_ids(5);
    assert_eq!(mgr.next_id(), 17);
    let id = mgr.spawn(cmd(&["/c", "exit 0"])).unwrap();
    assert_eq!(id, 17);
    assert_eq!(mgr.next_id(), 18);
    mgr.kill(id).unwrap();
}

/// A `.cmd` launcher (like an npm `omp.cmd` shim) gets every argument verbatim through
/// `omp_command`, `find_in_tree` finds the program it started (not the launcher, not an
/// unrelated process), and `kill` takes that program down too.
#[tokio::test(flavor = "multi_thread")]
async fn cmd_launcher_args_arrive_verbatim_and_its_child_is_found() {
    let dir = std::env::temp_dir().join(format!("omp-pty-launcher {}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let launcher = dir.join("fake-omp.cmd");
    std::fs::write(
        &launcher,
        "@echo off\r\necho [%1][%2]\r\n\"%SystemRoot%\\System32\\PING.EXE\" -n 30 127.0.0.1 >nul\r\n",
    )
    .unwrap();
    let command = omp_pty::omp_command(&launcher, vec!["a b".into(), "c&d%PATH%^".into()]).unwrap();
    let mut spec = PtySpec::new(command.program, &dir);
    spec.args = command.args;
    spec.env = command.env;
    let mgr = PtyManager::new();
    let id = mgr.spawn(spec).unwrap();
    let (snapshot, rx) = mgr.subscribe(id).unwrap();
    let child = mgr.list()[0].pid.unwrap();
    let mut found = None;
    for _ in 0..50 {
        found = mgr.find_in_tree(id, |pid| pid != child);
        if found.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let found = found.expect("the launcher's child was not found");
    assert!(
        mgr.contain_tree(id, found),
        "the launcher and its child are not all in the job"
    );
    assert!(
        image_name(found).eq_ignore_ascii_case("PING.EXE"),
        "found {found}: {:?}",
        image_name(found)
    );
    assert_eq!(mgr.find_in_tree(id, |pid| pid == child), Some(child));
    assert_eq!(mgr.find_in_tree(id, |pid| pid == std::process::id()), None);
    mgr.kill(id).unwrap();
    let (live, _) = drain(rx).await;
    let out = String::from_utf8_lossy(&[snapshot, live].concat()).into_owned();
    assert!(out.contains(r#"["a b"]["c&d%PATH%^"]"#), "{out:?}");
    let mut gone = false;
    for _ in 0..50 {
        if image_name(found).is_empty() {
            gone = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(gone, "kill left the launcher's child {found} running");
    let _ = std::fs::remove_dir_all(&dir);
}

/// Image name of a live `pid` (from `tasklist`), empty if none.
fn image_name(pid: u32) -> String {
    let out = std::process::Command::new("tasklist")
        .args(["/FO", "CSV", "/NH", "/FI", &format!("PID eq {pid}")])
        .output()
        .unwrap();
    let out = String::from_utf8_lossy(&out.stdout);
    // `"PING.EXE","1234",...`; with no match, an info line that does not start with a quote.
    out.lines()
        .find_map(|line| line.strip_prefix('"')?.split_once('"'))
        .map(|(name, _)| name.to_owned())
        .unwrap_or_default()
}
