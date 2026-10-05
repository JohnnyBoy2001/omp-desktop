//! Windows shell integration: login autostart, toast AUMID, and the toast protocol handler.

use std::path::Path;

use anyhow::Result;

use crate::win::{reg_delete_value, reg_get_string, reg_set_string};

pub const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
pub const RUN_VALUE: &str = "OmpDesktopHost";

/// App User Model ID toasts are attributed to (registered under HKCU, no shortcut needed).
pub const AUMID: &str = "OmpDesktop.Host";
/// URI scheme toast clicks activate: `omp-desktop-host:open?instanceId=<id>[&hostFile=<path>]`.
/// Only test hosts add `hostFile`; `activation::parse_uri` accepts only a local
/// `<drive>:\…\host.json` there.
pub const PROTOCOL: &str = "omp-desktop-host";

pub fn autostart_command(exe: &Path) -> String {
    format!("\"{}\" --background", exe.display())
}

pub fn autostart_enabled(value_name: &str) -> bool {
    reg_get_string(RUN_KEY, Some(value_name)).is_some()
}

pub fn set_autostart(value_name: &str, exe: &Path, enabled: bool) -> Result<()> {
    if enabled {
        reg_set_string(RUN_KEY, Some(value_name), &autostart_command(exe))
    } else {
        reg_delete_value(RUN_KEY, value_name)
    }
}

/// Register (idempotently, pointing at the current exe) the toast AUMID display metadata and the
/// protocol handler that toast clicks launch. Both are per-user (HKCU\Software\Classes), so only
/// the real host registers; a test host's toasts use the same AUMID, and their clicks reach it
/// through the registered exe's `--activate` (`hostFile` in the URI).
pub fn register_toast_app(exe: &Path, icon_png: &Path) -> Result<()> {
    let aumid_key = format!(r"Software\Classes\AppUserModelId\{AUMID}");
    reg_set_string(&aumid_key, Some("DisplayName"), "OMP Desktop")?;
    reg_set_string(&aumid_key, Some("IconUri"), &icon_png.display().to_string())?;
    reg_set_string(&aumid_key, Some("IconBackgroundColor"), "FF1F2328")?;

    let proto_key = format!(r"Software\Classes\{PROTOCOL}");
    reg_set_string(&proto_key, None, "URL:OMP Desktop Host")?;
    reg_set_string(&proto_key, Some("URL Protocol"), "")?;
    reg_set_string(
        &format!(r"{proto_key}\DefaultIcon"),
        None,
        &format!("\"{}\",0", exe.display()),
    )?;
    reg_set_string(
        &format!(r"{proto_key}\shell\open\command"),
        None,
        &format!("\"{}\" --activate \"%1\"", exe.display()),
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn autostart_toggle_roundtrip() {
        // Dedicated value name so the real `OmpDesktopHost` entry is never touched.
        let name = format!("OmpDesktopHostTest{}", std::process::id());
        let exe = Path::new(r"C:\Program Files\OMP Desktop\omp-desktop-host.exe");
        assert!(!autostart_enabled(&name));
        set_autostart(&name, exe, true).unwrap();
        assert!(autostart_enabled(&name));
        assert_eq!(
            reg_get_string(RUN_KEY, Some(&name)).unwrap(),
            "\"C:\\Program Files\\OMP Desktop\\omp-desktop-host.exe\" --background"
        );
        set_autostart(&name, exe, false).unwrap();
        assert!(!autostart_enabled(&name));
        // Deleting an absent value is fine.
        set_autostart(&name, exe, false).unwrap();
    }
}
