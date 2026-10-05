//! Folder spellings for display and dedupe: an 8.3 alias (`C:\Users\JOHNTO~1\…`, common in `%TEMP%`-derived
//! session cwds) expands to its long form so one folder is never listed twice.

/// Long form of each path, in order; a path that cannot be resolved (missing, not an alias) is returned unchanged.
pub fn long_paths(paths: Vec<String>) -> Vec<String> {
    paths
        .into_iter()
        .map(|p| long_path(&p).unwrap_or(p))
        .collect()
}

#[cfg(windows)]
fn long_path(path: &str) -> Option<String> {
    use std::ffi::{OsStr, OsString};
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use windows_sys::Win32::Storage::FileSystem::GetLongPathNameW;

    // Only generated short names contain `~`; any other spelling differs at most in case, which callers ignore.
    if !path.contains('~') {
        return None;
    }
    let wide: Vec<u16> = OsStr::new(path).encode_wide().chain(Some(0)).collect();
    let mut buf = vec![0u16; 260];
    loop {
        let capacity = u32::try_from(buf.len()).ok()?;
        // SAFETY: `wide` is NUL-terminated and `buf` has `capacity` writable u16s.
        let written =
            unsafe { GetLongPathNameW(wide.as_ptr(), buf.as_mut_ptr(), capacity) } as usize;
        match written {
            0 => return None,
            // Fits: `written` excludes the terminator.
            n if n < buf.len() => return OsString::from_wide(&buf[..n]).into_string().ok(),
            // Too small: `written` is the required size including the terminator.
            n => buf.resize(n, 0),
        }
    }
}

#[cfg(not(windows))]
fn long_path(_path: &str) -> Option<String> {
    None
}

#[cfg(all(test, windows))]
mod tests {
    use super::long_paths;

    #[test]
    fn short_aliases_expand_and_everything_else_is_unchanged() {
        let dir = std::env::temp_dir().join("omp-desktop-long-path-test-folder");
        std::fs::create_dir_all(&dir).unwrap();
        // `%TEMP%` itself may be spelled with an alias; the final path of the opened folder never is.
        let canonical = std::fs::canonicalize(&dir)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let long = canonical
            .strip_prefix(r"\\?\")
            .unwrap_or(&canonical)
            .to_owned();
        let short = {
            use std::os::windows::ffi::OsStrExt;
            use windows_sys::Win32::Storage::FileSystem::GetShortPathNameW;
            let wide: Vec<u16> = dir.as_os_str().encode_wide().chain(Some(0)).collect();
            let mut buf = vec![0u16; 1024];
            // SAFETY: NUL-terminated input; `buf` has 1024 writable u16s.
            let n = unsafe { GetShortPathNameW(wide.as_ptr(), buf.as_mut_ptr(), 1024) } as usize;
            String::from_utf16_lossy(&buf[..n])
        };
        let missing = r"C:\definitely-missing~1\x".to_owned();
        let out = long_paths(vec![short.clone(), long.clone(), missing.clone()]);
        std::fs::remove_dir(&dir).unwrap();
        // Volumes without 8.3 names give back the long path for both.
        assert_eq!(out[0].to_lowercase(), long.to_lowercase(), "short {short}");
        assert_eq!(out[1], long);
        assert_eq!(out[2], missing);
    }
}
