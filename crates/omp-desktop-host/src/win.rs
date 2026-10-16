//! Thin Win32 helpers: single-instance mutex, user-only pipe security, HKCU registry values,
//! detached and new-console process launch, foreground permission.

use std::ffi::{OsStr, OsString, c_void};
use std::fs::File;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::FromRawHandle;
use std::path::Path;
use std::process::Command;
use std::ptr::{null, null_mut};

use anyhow::{Result, bail};
use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_ALREADY_EXISTS, ERROR_FILE_NOT_FOUND, ERROR_SUCCESS, GENERIC_WRITE,
    GetLastError, HANDLE, INVALID_HANDLE_VALUE, LocalFree, WAIT_OBJECT_0,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows_sys::Win32::Security::{
    GetTokenInformation, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
    TokenUser,
};
use windows_sys::Win32::Storage::FileSystem::{CREATE_NEW, CreateFileW, FILE_ATTRIBUTE_NORMAL};
use windows_sys::Win32::System::Registry::{
    HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_SET_VALUE, REG_OPTION_NON_VOLATILE, REG_SZ,
    RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW,
};
use windows_sys::Win32::System::Threading::{
    CREATE_BREAKAWAY_FROM_JOB, CREATE_NEW_CONSOLE, CREATE_UNICODE_ENVIRONMENT, CreateMutexW,
    CreateProcessW, GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_INFORMATION,
    PROCESS_SYNCHRONIZE, STARTUPINFOW, WaitForSingleObject,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{ASFW_ANY, AllowSetForegroundWindow};

pub fn wide(s: impl AsRef<OsStr>) -> Vec<u16> {
    s.as_ref().encode_wide().chain(std::iter::once(0)).collect()
}

/// Named mutex held for the process lifetime; `None` if another process already owns the name.
pub struct InstanceLock(HANDLE);

// SAFETY: a mutex handle is a process-wide kernel object reference.
unsafe impl Send for InstanceLock {}

impl InstanceLock {
    pub fn acquire(name: &str) -> Result<Option<InstanceLock>> {
        let name = wide(name);
        // SAFETY: valid NUL-terminated name; default security; not initially owned (presence is
        // the signal, ownership is irrelevant).
        let handle = unsafe { CreateMutexW(null(), 0, name.as_ptr()) };
        let err = unsafe { GetLastError() };
        if handle.is_null() {
            bail!("CreateMutexW failed: {err}");
        }
        if err == ERROR_ALREADY_EXISTS {
            unsafe { CloseHandle(handle) };
            return Ok(None);
        }
        Ok(Some(InstanceLock(handle)))
    }
}

impl Drop for InstanceLock {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

/// String SID of the user owning this process (e.g. `S-1-5-21-...`).
pub fn current_user_sid() -> Result<String> {
    unsafe {
        let mut token: HANDLE = null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            bail!("OpenProcessToken failed: {}", GetLastError());
        }
        let mut len = 0u32;
        GetTokenInformation(token, TokenUser, null_mut(), 0, &mut len);
        let mut buf = vec![0u8; len as usize];
        let ok = GetTokenInformation(token, TokenUser, buf.as_mut_ptr().cast(), len, &mut len);
        CloseHandle(token);
        if ok == 0 {
            bail!("GetTokenInformation failed: {}", GetLastError());
        }
        let user = &*(buf.as_ptr() as *const TOKEN_USER);
        let mut sid_str: *mut u16 = null_mut();
        if ConvertSidToStringSidW(user.User.Sid, &mut sid_str) == 0 {
            bail!("ConvertSidToStringSidW failed: {}", GetLastError());
        }
        let out = from_wide_ptr(sid_str);
        LocalFree(sid_str.cast());
        Ok(out)
    }
}

unsafe fn from_wide_ptr(p: *const u16) -> String {
    let mut n = 0;
    // SAFETY: caller passes a NUL-terminated wide string.
    unsafe {
        while *p.add(n) != 0 {
            n += 1;
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(p, n))
    }
}

/// `SECURITY_ATTRIBUTES` whose protected DACL grants GENERIC_ALL to the current user only.
pub struct UserOnlySecurity {
    sa: Box<SECURITY_ATTRIBUTES>,
    sd: PSECURITY_DESCRIPTOR,
}

// SAFETY: the descriptor is immutable after creation and only read by CreateNamedPipeW / CreateFileW.
unsafe impl Send for UserOnlySecurity {}
unsafe impl Sync for UserOnlySecurity {}

impl UserOnlySecurity {
    pub fn new() -> Result<UserOnlySecurity> {
        let sddl = wide(format!("D:P(A;;GA;;;{})", current_user_sid()?));
        let mut sd: PSECURITY_DESCRIPTOR = null_mut();
        // SAFETY: valid SDDL string; out-pointer receives a LocalAlloc'ed descriptor.
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut sd,
                null_mut(),
            )
        };
        if ok == 0 {
            bail!(
                "ConvertStringSecurityDescriptorToSecurityDescriptorW failed: {}",
                unsafe { GetLastError() }
            );
        }
        let sa = Box::new(SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd,
            bInheritHandle: 0,
        });
        Ok(UserOnlySecurity { sa, sd })
    }

    /// Pointer for `ServerOptions::create_with_security_attributes_raw`.
    pub fn as_ptr(&self) -> *mut c_void {
        (&*self.sa as *const SECURITY_ATTRIBUTES).cast_mut().cast()
    }
}

impl Drop for UserOnlySecurity {
    fn drop(&mut self) {
        unsafe { LocalFree(self.sd) };
    }
}

/// Creates `path` (replacing a leftover) with the user-only DACL of `security`, for files holding secrets.
pub fn create_private_file(path: &Path, security: &UserOnlySecurity) -> std::io::Result<File> {
    match std::fs::remove_file(path) {
        Err(err) if err.kind() != std::io::ErrorKind::NotFound => return Err(err),
        _ => {}
    }
    let name = wide(path);
    // SAFETY: NUL-terminated path; `security` outlives the call. CREATE_NEW makes the descriptor apply (it is
    // ignored when an existing file is opened).
    let handle = unsafe {
        CreateFileW(
            name.as_ptr(),
            GENERIC_WRITE,
            0,
            security.as_ptr().cast(),
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL,
            null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: a valid handle this function exclusively owns.
    Ok(unsafe { File::from_raw_handle(handle) })
}

/// HKCU string value. `name: None` is the key's default value.
pub fn reg_set_string(subkey: &str, name: Option<&str>, value: &str) -> Result<()> {
    let subkey_w = wide(subkey);
    let mut key: HKEY = null_mut();
    unsafe {
        let rc = RegCreateKeyExW(
            HKEY_CURRENT_USER,
            subkey_w.as_ptr(),
            0,
            null(),
            REG_OPTION_NON_VOLATILE,
            KEY_SET_VALUE,
            null(),
            &mut key,
            null_mut(),
        );
        if rc != ERROR_SUCCESS {
            bail!("RegCreateKeyExW({subkey}) failed: {rc}");
        }
        let name_w = name.map(wide);
        let data = wide(value);
        let rc = RegSetValueExW(
            key,
            name_w.as_ref().map_or(null(), |n| n.as_ptr()),
            0,
            REG_SZ,
            data.as_ptr().cast(),
            (data.len() * 2) as u32,
        );
        RegCloseKey(key);
        if rc != ERROR_SUCCESS {
            bail!("RegSetValueExW({subkey}) failed: {rc}");
        }
    }
    Ok(())
}

pub fn reg_get_string(subkey: &str, name: Option<&str>) -> Option<String> {
    let subkey_w = wide(subkey);
    let name_w = name.map(wide);
    let name_ptr = name_w.as_ref().map_or(null(), |n| n.as_ptr());
    let mut key: HKEY = null_mut();
    unsafe {
        if RegOpenKeyExW(
            HKEY_CURRENT_USER,
            subkey_w.as_ptr(),
            0,
            KEY_QUERY_VALUE,
            &mut key,
        ) != ERROR_SUCCESS
        {
            return None;
        }
        let mut ty = 0u32;
        let mut len = 0u32;
        let rc = RegQueryValueExW(key, name_ptr, null(), &mut ty, null_mut(), &mut len);
        if rc != ERROR_SUCCESS || ty != REG_SZ {
            RegCloseKey(key);
            return None;
        }
        let mut buf = vec![0u16; (len as usize).div_ceil(2) + 1];
        let rc = RegQueryValueExW(
            key,
            name_ptr,
            null(),
            &mut ty,
            buf.as_mut_ptr().cast(),
            &mut len,
        );
        RegCloseKey(key);
        if rc != ERROR_SUCCESS {
            return None;
        }
        let n = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        Some(String::from_utf16_lossy(&buf[..n]))
    }
}

pub fn reg_delete_value(subkey: &str, name: &str) -> Result<()> {
    let subkey_w = wide(subkey);
    let name_w = wide(name);
    let mut key: HKEY = null_mut();
    unsafe {
        let rc = RegOpenKeyExW(
            HKEY_CURRENT_USER,
            subkey_w.as_ptr(),
            0,
            KEY_SET_VALUE,
            &mut key,
        );
        if rc == ERROR_FILE_NOT_FOUND {
            return Ok(());
        }
        if rc != ERROR_SUCCESS {
            bail!("RegOpenKeyExW({subkey}) failed: {rc}");
        }
        let rc = RegDeleteValueW(key, name_w.as_ptr());
        RegCloseKey(key);
        if rc != ERROR_SUCCESS && rc != ERROR_FILE_NOT_FOUND {
            bail!("RegDeleteValueW({name}) failed: {rc}");
        }
    }
    Ok(())
}

/// Start `exe args` fully detached from this process (own console group, outside our job).
pub fn spawn_detached(exe: &Path, args: &[&str]) -> Result<u32> {
    use std::os::windows::process::CommandExt;
    const DETACHED_PROCESS: u32 = 0x0000_0008;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
    let base = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP;
    let spawn = |flags: u32| {
        Command::new(exe)
            .args(args)
            .current_dir(exe.parent().unwrap_or(Path::new(".")))
            .creation_flags(flags)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
    };
    // Breakaway fails when an enclosing job forbids it; launching inside it is still correct.
    let child = spawn(base | CREATE_BREAKAWAY_FROM_JOB).or_else(|_| spawn(base))?;
    Ok(child.id())
}

/// Start `exe args` in `cwd` in a new console window (Windows hands it to the user's default
/// terminal app), outside our job, with exactly `env` (unique names). No handle is inherited, so
/// the program's stdio is its console's, never this process's. Returns the pid without waiting.
pub fn spawn_console(
    exe: &Path,
    args: &[OsString],
    cwd: &Path,
    env: &[(OsString, OsString)],
) -> Result<u32> {
    let app = wide(exe);
    let dir = wide(cwd);
    let block = env_block(env);
    let spawn = |flags: u32| -> std::io::Result<u32> {
        let mut line = command_line(exe.as_os_str(), args);
        // SAFETY: NUL-terminated wide strings, a mutable command line and a double-NUL-terminated
        // Unicode environment block, all outliving the call; a zeroed STARTUPINFOW with `cb` set
        // (no STARTF_USESTDHANDLES: the new console supplies stdio); both returned handles are
        // closed here.
        unsafe {
            let mut si: STARTUPINFOW = std::mem::zeroed();
            si.cb = size_of::<STARTUPINFOW>() as u32;
            let mut pi: PROCESS_INFORMATION = std::mem::zeroed();
            let created = CreateProcessW(
                app.as_ptr(),
                line.as_mut_ptr(),
                null(),
                null(),
                0,
                flags,
                block.as_ptr().cast(),
                dir.as_ptr(),
                &si,
                &mut pi,
            );
            if created == 0 {
                return Err(std::io::Error::last_os_error());
            }
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
            Ok(pi.dwProcessId)
        }
    };
    // A new console is its own Ctrl+C domain; CREATE_NEW_PROCESS_GROUP would only add the
    // "Ctrl+C disabled" process flag the console's processes inherit.
    let base = CREATE_NEW_CONSOLE | CREATE_UNICODE_ENVIRONMENT;
    // Breakaway fails when an enclosing job forbids it; launching inside it is still correct.
    Ok(spawn(base | CREATE_BREAKAWAY_FROM_JOB).or_else(|_| spawn(base))?)
}

/// NUL-terminated `CreateProcessW` command line that `CommandLineToArgvW`/the MSVC runtime split
/// back into `exe` + `args`: the program always quoted, an argument when empty or holding a space
/// or tab; backslashes doubled only where they precede a quote.
fn command_line(exe: &OsStr, args: &[OsString]) -> Vec<u16> {
    let mut line = Vec::new();
    push_arg(&mut line, exe, true);
    for arg in args {
        line.push(u16::from(b' '));
        push_arg(&mut line, arg, false);
    }
    line.push(0);
    line
}

fn push_arg(line: &mut Vec<u16>, arg: &OsStr, force_quotes: bool) {
    const QUOTE: u16 = b'"' as u16;
    const BACKSLASH: u16 = b'\\' as u16;
    let quote = force_quotes
        || arg.is_empty()
        || arg
            .encode_wide()
            .any(|c| c == u16::from(b' ') || c == u16::from(b'\t'));
    if quote {
        line.push(QUOTE);
    }
    let mut backslashes = 0;
    for c in arg.encode_wide() {
        if c == BACKSLASH {
            backslashes += 1;
        } else {
            if c == QUOTE {
                // 2n+1 backslashes before an embedded quote: n literal ones, then the quote.
                line.extend(std::iter::repeat_n(BACKSLASH, backslashes + 1));
            }
            backslashes = 0;
        }
        line.push(c);
    }
    if quote {
        // 2n backslashes before the closing quote: n literal ones.
        line.extend(std::iter::repeat_n(BACKSLASH, backslashes));
        line.push(QUOTE);
    }
}

/// Unicode environment block: `NAME=value\0` sorted case-insensitively by name, then `\0`.
fn env_block(env: &[(OsString, OsString)]) -> Vec<u16> {
    let upper = |k: &OsStr| -> Vec<u16> {
        k.encode_wide()
            .map(|c| match u8::try_from(c) {
                Ok(b) => u16::from(b.to_ascii_uppercase()),
                Err(_) => c,
            })
            .collect()
    };
    let mut vars: Vec<(Vec<u16>, &OsString, &OsString)> =
        env.iter().map(|(k, v)| (upper(k), k, v)).collect();
    vars.sort_by(|a, b| a.0.cmp(&b.0));
    let mut block = Vec::new();
    for (_, k, v) in vars {
        block.extend(k.encode_wide());
        block.push(u16::from(b'='));
        block.extend(v.encode_wide());
        block.push(0);
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    block
}

/// Wait up to `timeout` for process `pid` to exit; true once it is gone (or never existed).
pub fn wait_process_exit(pid: u32, timeout: std::time::Duration) -> bool {
    let ms = u32::try_from(timeout.as_millis()).unwrap_or(u32::MAX - 1);
    // SAFETY: plain Win32 calls on a handle we own and close before returning.
    unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if handle.is_null() {
            return true;
        }
        let exited = WaitForSingleObject(handle, ms) == WAIT_OBJECT_0;
        CloseHandle(handle);
        exited
    }
}

/// Let whichever process we hand control to take the foreground (toast activation path).
pub fn allow_any_foreground() {
    unsafe { AllowSetForegroundWindow(ASFW_ANY) };
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(w: &[u16]) -> String {
        String::from_utf16(w).unwrap()
    }

    #[test]
    fn command_line_round_trips_through_msvc_quoting() {
        let args: Vec<OsString> = [
            "launch",
            r"C:\My Dir\",
            "",
            r#"a"b"#,
            r#"a\\"b"#,
            r"C:\x\y",
            "tab\there",
        ]
        .into_iter()
        .map(OsString::from)
        .collect();
        assert_eq!(
            text(&command_line(OsStr::new(r"C:\a b\omp.exe"), &args)),
            concat!(
                r#""C:\a b\omp.exe" launch "C:\My Dir\\" "" a\"b a\\\\\"b C:\x\y "tab"#,
                "\there\"\0"
            )
        );
    }

    #[test]
    fn env_block_is_sorted_case_insensitively_and_double_terminated() {
        let env = [("b", "2"), ("A", "1"), ("=C:", r"C:\")]
            .map(|(k, v)| (OsString::from(k), OsString::from(v)));
        assert_eq!(text(&env_block(&env)), "=C:=C:\\\0A=1\0b=2\0\0");
        assert_eq!(env_block(&[]), [0, 0]);
    }
}
