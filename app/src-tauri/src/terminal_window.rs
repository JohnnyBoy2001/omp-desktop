//! "Show terminal": brings the OS window hosting a terminal-started omp process to the foreground.
//!
//! The window comes from the process's console: a classic console (conhost) window is the terminal itself, and the
//! window of a pseudo console (ConPTY, class `PseudoConsoleWindow`) is owned by the terminal window hosting it
//! (Windows Terminal). Hosts that leave the pseudo console unowned (VS Code's integrated terminal) are found by walking
//! the process's ancestors to the first one with a visible top-level window.
//!
//! `AttachConsole` changes process-wide console state and fails while the caller has a console (debug builds do), so
//! a short-lived copy of this executable reads the console window (`--console-window <pid>`, see
//! [`console_window_helper`]). Only the foreground process may move the foreground, so the focusing happens here.

use serde::Serialize;

/// Command-line flag of the console-window helper mode.
const HELPER_FLAG: &str = "--console-window";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Method {
    /// The process's own console window (classic console host).
    Console,
    /// The terminal window owning the process's pseudo console (Windows Terminal).
    ConsoleOwner,
    /// A window of an ancestor process (e.g. VS Code for its integrated terminal).
    Ancestor,
    /// No window found.
    None,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowTerminal {
    /// The window is now the foreground window.
    pub focused: bool,
    pub method: Method,
    /// Image name of the process Windows reports for the window (a console window reports its client, e.g. pwsh.exe).
    pub exe: Option<String>,
}

/// Brings the terminal window hosting process `pid` to the foreground, restoring it when minimized.
#[tauri::command]
pub async fn show_terminal(pid: u32) -> Result<ShowTerminal, String> {
    tauri::async_runtime::spawn_blocking(move || imp::show(pid))
        .await
        .map_err(|e| e.to_string())
}

/// `--console-window <pid>` helper mode: prints the console window handle of process `pid` (decimal) and returns the
/// exit code; `None` when the command line is not the helper's. Call first thing in `main`, before Tauri starts.
pub fn console_window_helper() -> Option<i32> {
    let mut args = std::env::args().skip(1);
    if args.next().as_deref() != Some(HELPER_FLAG) {
        return None;
    }
    let pid = args.next().and_then(|pid| pid.parse::<u32>().ok());
    Some(match pid.and_then(imp::console_window_of) {
        Some(hwnd) => {
            use std::io::Write;
            match writeln!(std::io::stdout(), "{hwnd}") {
                Ok(()) => 0,
                Err(_) => 1,
            }
        }
        None => 1,
    })
}

/// Longest ancestor chain walked (guards against parent-pid cycles).
const MAX_DEPTH: usize = 32;

/// `start` and its ancestors, nearest first. Stops at a missing parent, a cycle, or a "parent" created after its
/// child — its pid was reused by an unrelated process after the real parent exited.
fn ancestor_chain(
    parent_of: impl Fn(u32) -> Option<u32>,
    created: impl Fn(u32) -> Option<u64>,
    start: u32,
) -> Vec<u32> {
    let mut chain = vec![start];
    let mut current = start;
    while chain.len() < MAX_DEPTH {
        let Some(parent) = parent_of(current).filter(|&p| p != 0 && !chain.contains(&p)) else {
            break;
        };
        if let (Some(child_at), Some(parent_at)) = (created(current), created(parent))
            && parent_at > child_at
        {
            break;
        }
        chain.push(parent);
        current = parent;
    }
    chain
}

/// Processes whose windows are never a session's terminal; the ancestor walk stops at them.
fn stops_walk(exe: &str) -> bool {
    ["explorer.exe", "omp-desktop.exe", "omp-desktop-host.exe"]
        .iter()
        .any(|name| exe.eq_ignore_ascii_case(name))
}

#[cfg(windows)]
mod imp {
    use std::{
        collections::HashMap,
        io::Read,
        os::windows::process::CommandExt,
        process::{Command, Stdio},
        time::{Duration, Instant},
    };

    use windows_sys::Win32::{
        Foundation::{CloseHandle, FILETIME, HANDLE, HWND, INVALID_HANDLE_VALUE, LPARAM},
        System::{
            Console::{AttachConsole, FreeConsole, GetConsoleWindow},
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
                TH32CS_SNAPPROCESS,
            },
            Threading::{
                DETACHED_PROCESS, GetProcessTimes, OpenProcess, PROCESS_NAME_WIN32,
                PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
            },
        },
        UI::WindowsAndMessaging::{
            EnumWindows, GA_ROOTOWNER, GW_OWNER, GetAncestor, GetClassNameW, GetForegroundWindow,
            GetWindow, GetWindowTextLengthW, GetWindowThreadProcessId, IsIconic, IsWindowVisible,
            SW_RESTORE, SetForegroundWindow, ShowWindow,
        },
    };
    use windows_sys::core::BOOL;

    use super::{HELPER_FLAG, Method, ShowTerminal, ancestor_chain, stops_walk};

    /// The helper attaches to a console and exits; anything slower is stuck.
    const HELPER_TIMEOUT: Duration = Duration::from_secs(3);
    /// How long the foreground switch may take to show in `GetForegroundWindow`.
    const FOCUS_CONFIRM: Duration = Duration::from_millis(500);

    pub fn show(pid: u32) -> ShowTerminal {
        let Some((hwnd, method)) = find_window(pid) else {
            return ShowTerminal {
                focused: false,
                method: Method::None,
                exe: None,
            };
        };
        ShowTerminal {
            focused: focus(hwnd),
            method,
            exe: window_pid(hwnd).and_then(exe_name),
        }
    }

    fn find_window(pid: u32) -> Option<(HWND, Method)> {
        if pid == 0 || pid == std::process::id() {
            return None;
        }
        if let Some(console) = console_window(pid) {
            // SAFETY: GetAncestor accepts any handle value; a stale one yields null.
            let owner = unsafe { GetAncestor(console, GA_ROOTOWNER) };
            if !owner.is_null() && owner != console && is_visible(owner) {
                return Some((owner, Method::ConsoleOwner));
            }
            // ConPTY marks its window visible while the terminal is shown, but it is never the terminal itself.
            if is_visible(console) && !is_pseudo_console(console) {
                return Some((console, Method::Console));
            }
        }
        ancestor_window(pid).map(|hwnd| (hwnd, Method::Ancestor))
    }

    fn is_pseudo_console(hwnd: HWND) -> bool {
        let mut class = [0u16; 32];
        // SAFETY: writes at most `class.len()` u16s and returns the length written.
        let len = unsafe { GetClassNameW(hwnd, class.as_mut_ptr(), class.len() as i32) };
        let len = usize::try_from(len).unwrap_or(0);
        class[..len]
            .iter()
            .copied()
            .eq("PseudoConsoleWindow".encode_utf16())
    }

    fn is_visible(hwnd: HWND) -> bool {
        // SAFETY: IsWindowVisible accepts any handle value.
        unsafe { IsWindowVisible(hwnd) != 0 }
    }

    /// Restores a minimized window and makes it the foreground window; true once it is.
    fn focus(hwnd: HWND) -> bool {
        // SAFETY: plain user32 calls; each accepts any handle value.
        unsafe {
            if IsIconic(hwnd) != 0 {
                ShowWindow(hwnd, SW_RESTORE);
            }
            SetForegroundWindow(hwnd);
        }
        let deadline = Instant::now() + FOCUS_CONFIRM;
        loop {
            // SAFETY: no arguments.
            if unsafe { GetForegroundWindow() } == hwnd {
                return true;
            }
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// Console window of `pid`, read by the helper mode of this executable.
    fn console_window(pid: u32) -> Option<HWND> {
        let exe = std::env::current_exe().ok()?;
        let mut child = Command::new(exe)
            .arg(HELPER_FLAG)
            .arg(pid.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            // No console of its own, so it can attach to the target's.
            .creation_flags(DETACHED_PROCESS)
            .spawn()
            .ok()?;
        let deadline = Instant::now() + HELPER_TIMEOUT;
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(10))
                }
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
            }
        };
        let mut out = String::new();
        child.stdout.take()?.read_to_string(&mut out).ok()?;
        let hwnd = out
            .trim()
            .parse::<usize>()
            .ok()
            .filter(|_| status.success())?;
        (hwnd != 0).then_some(hwnd as HWND)
    }

    /// Helper side: attaches to `pid`'s console just long enough to read its window handle.
    pub fn console_window_of(pid: u32) -> Option<usize> {
        // SAFETY: this short-lived helper process owns no console (DETACHED_PROCESS) and runs no other threads.
        let hwnd = unsafe {
            if AttachConsole(pid) == 0 {
                return None;
            }
            let hwnd = GetConsoleWindow();
            FreeConsole();
            hwnd
        };
        (!hwnd.is_null()).then_some(hwnd as usize)
    }

    /// First visible, unowned, titled top-level window (topmost first) of `pid` or its nearest ancestor.
    fn ancestor_window(pid: u32) -> Option<HWND> {
        let processes = processes();
        let chain = ancestor_chain(
            |p| processes.get(&p).map(|(parent, _)| *parent),
            creation_time,
            pid,
        );
        let windows = top_level_windows();
        let own = std::process::id();
        for p in chain {
            let exe = processes.get(&p).map_or("", |(_, exe)| exe.as_str());
            if p == own || stops_walk(exe) {
                return None;
            }
            if let Some((hwnd, _)) = windows.iter().find(|(_, owner)| *owner == p) {
                return Some(*hwnd);
            }
        }
        None
    }

    /// pid → (parent pid, image name) of every running process.
    fn processes() -> HashMap<u32, (u32, String)> {
        let mut map = HashMap::new();
        // SAFETY: the snapshot handle is checked and closed; the entry's dwSize is set as the API requires.
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snapshot == INVALID_HANDLE_VALUE {
                return map;
            }
            let mut entry = PROCESSENTRY32W {
                dwSize: size_of::<PROCESSENTRY32W>() as u32,
                ..Default::default()
            };
            let mut ok = Process32FirstW(snapshot, &mut entry);
            while ok != 0 {
                let len = entry
                    .szExeFile
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.szExeFile.len());
                let exe = String::from_utf16_lossy(&entry.szExeFile[..len]);
                map.insert(entry.th32ProcessID, (entry.th32ParentProcessID, exe));
                ok = Process32NextW(snapshot, &mut entry);
            }
            CloseHandle(snapshot);
        }
        map
    }

    /// Visible, unowned, titled top-level windows with their process ids, in z-order (topmost first).
    fn top_level_windows() -> Vec<(HWND, u32)> {
        unsafe extern "system" fn collect(hwnd: HWND, lparam: LPARAM) -> BOOL {
            // SAFETY: `lparam` is the `&mut Vec` passed to EnumWindows below, alive for the whole enumeration.
            let windows = unsafe { &mut *(lparam as *mut Vec<(HWND, u32)>) };
            // SAFETY: plain user32 queries on the enumerated handle.
            unsafe {
                if IsWindowVisible(hwnd) != 0
                    && GetWindow(hwnd, GW_OWNER).is_null()
                    && GetWindowTextLengthW(hwnd) > 0
                {
                    let mut pid = 0;
                    GetWindowThreadProcessId(hwnd, &mut pid);
                    windows.push((hwnd, pid));
                }
            }
            1
        }
        let mut windows: Vec<(HWND, u32)> = Vec::new();
        // SAFETY: `collect` only runs during this call, while `windows` is borrowed mutably here.
        unsafe { EnumWindows(Some(collect), &mut windows as *mut _ as LPARAM) };
        windows
    }

    fn window_pid(hwnd: HWND) -> Option<u32> {
        let mut pid = 0;
        // SAFETY: GetWindowThreadProcessId accepts any handle value and writes one u32.
        unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
        (pid != 0).then_some(pid)
    }

    /// Creation time (FILETIME ticks); `None` when the process is gone or inaccessible.
    fn creation_time(pid: u32) -> Option<u64> {
        with_process(pid, |handle| {
            let zero = FILETIME {
                dwLowDateTime: 0,
                dwHighDateTime: 0,
            };
            let (mut created, mut exited, mut kernel, mut user) = (zero, zero, zero, zero);
            // SAFETY: valid query handle and four writable FILETIMEs.
            let ok = unsafe {
                GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user)
            } != 0;
            ok.then(|| (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))
        })
    }

    /// Runs `f` on a query handle of `pid`, closed afterwards.
    fn with_process<T>(pid: u32, f: impl FnOnce(HANDLE) -> Option<T>) -> Option<T> {
        // SAFETY: the handle is checked and closed before returning.
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return None;
            }
            let result = f(handle);
            CloseHandle(handle);
            result
        }
    }

    /// Image file name ("WindowsTerminal.exe") of `pid`.
    fn exe_name(pid: u32) -> Option<String> {
        with_process(pid, |handle| {
            let mut buf = [0u16; 1024];
            let mut len = buf.len() as u32;
            // SAFETY: valid query handle; `len` is the buffer capacity in u16s and receives the written length.
            let ok = unsafe {
                QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, buf.as_mut_ptr(), &mut len)
            } != 0;
            ok.then(|| {
                let path = String::from_utf16_lossy(&buf[..len as usize]);
                path.rsplit(['\\', '/']).next().unwrap_or(&path).to_string()
            })
        })
    }
}

#[cfg(not(windows))]
mod imp {
    use super::{Method, ShowTerminal};

    pub fn show(_pid: u32) -> ShowTerminal {
        ShowTerminal {
            focused: false,
            method: Method::None,
            exe: None,
        }
    }

    pub fn console_window_of(_pid: u32) -> Option<usize> {
        None
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    fn chain(parents: &[(u32, u32)], created: &[(u32, u64)], start: u32) -> Vec<u32> {
        let parents: HashMap<u32, u32> = parents.iter().copied().collect();
        let created: HashMap<u32, u64> = created.iter().copied().collect();
        ancestor_chain(
            |p| parents.get(&p).copied(),
            |p| created.get(&p).copied(),
            start,
        )
    }

    #[test]
    fn walks_to_the_root() {
        // omp 40 ← pwsh 30 ← Code 20 ← (gone) 10
        let parents = [(40, 30), (30, 20), (20, 10)];
        assert_eq!(chain(&parents, &[], 40), [40, 30, 20, 10]);
    }

    #[test]
    fn stops_at_pid_zero_and_cycles() {
        assert_eq!(chain(&[(40, 0)], &[], 40), [40]);
        assert_eq!(chain(&[(40, 30), (30, 40)], &[], 40), [40, 30]);
        assert_eq!(chain(&[(40, 40)], &[], 40), [40]);
    }

    #[test]
    fn stops_at_a_reused_parent_pid() {
        // 30 exited and its pid went to a process started after 40.
        let parents = [(40, 30), (30, 20)];
        assert_eq!(chain(&parents, &[(40, 100), (30, 200), (20, 50)], 40), [40]);
        // Unknown creation times (inaccessible process) do not stop the walk.
        assert_eq!(chain(&parents, &[(40, 100), (20, 50)], 40), [40, 30, 20]);
    }

    #[test]
    fn depth_is_bounded() {
        let parents: Vec<(u32, u32)> = (1..100).map(|p| (p + 1, p)).collect();
        assert_eq!(chain(&parents, &[], 100).len(), MAX_DEPTH);
    }

    #[test]
    fn walk_stops_at_shell_and_own_processes() {
        assert!(stops_walk("explorer.exe"));
        assert!(stops_walk("EXPLORER.EXE"));
        assert!(stops_walk("omp-desktop-host.exe"));
        assert!(!stops_walk("WindowsTerminal.exe"));
        assert!(!stops_walk("Code.exe"));
    }

    #[test]
    fn method_serializes_kebab_case() {
        let json = serde_json::to_string(&ShowTerminal {
            focused: true,
            method: Method::ConsoleOwner,
            exe: Some("WindowsTerminal.exe".into()),
        })
        .unwrap();
        assert_eq!(
            json,
            r#"{"focused":true,"method":"console-owner","exe":"WindowsTerminal.exe"}"#
        );
    }
}
