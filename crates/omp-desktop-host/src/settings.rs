//! `settings.json`: GUI-owned opaque object; the host reads only `toasts`, `guiPath`, `ompPath`,
//! `bridgePath`, `terminalShell`, `authBrokerUrl`, `authBrokerMonitor`, `localRelay`. The one
//! host-owned key, `modelVisibility`, is written only by approvals (`Hub::approve_visibility`) and
//! kept across `settings.set` (`Hub::set_settings`).

use std::path::PathBuf;
use std::sync::Mutex;

use anyhow::Result;
use serde_json::{Value, json};

use crate::secrets::write_atomic;

pub struct Settings {
    file: PathBuf,
    value: Mutex<Value>,
}

/// Which toast categories are enabled (`settings.toasts.*`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ToastPrefs {
    pub ask: bool,
    pub approval: bool,
    pub error: bool,
    pub completion: bool,
}

impl Settings {
    pub fn load(file: PathBuf) -> Settings {
        let value = std::fs::read(&file)
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .filter(Value::is_object)
            .unwrap_or_else(|| json!({}));
        Settings {
            file,
            value: Mutex::new(value),
        }
    }

    pub fn get(&self) -> Value {
        self.lock().clone()
    }

    pub fn set(&self, value: Value) -> Result<()> {
        anyhow::ensure!(value.is_object(), "settings must be a JSON object");
        write_atomic(&self.file, serde_json::to_string_pretty(&value)?.as_bytes())?;
        *self.lock() = value;
        Ok(())
    }

    pub fn toasts(&self) -> ToastPrefs {
        let v = self.lock();
        let flag = |key: &str, default: bool| {
            v.get("toasts")
                .and_then(|t| t.get(key))
                .and_then(Value::as_bool)
                .unwrap_or(default)
        };
        ToastPrefs {
            ask: flag("ask", true),
            approval: flag("approval", true),
            error: flag("error", true),
            completion: flag("completion", true),
        }
    }

    /// Absolute path setting (`guiPath`, `ompPath`, `bridgePath`), if set.
    pub fn path(&self, key: &str) -> Option<PathBuf> {
        self.lock()
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
    }

    /// `authBrokerUrl`: the auth broker the status indicator watches (trimmed; `None` when absent
    /// or blank).
    pub fn auth_broker_url(&self) -> Option<String> {
        self.lock()
            .get("authBrokerUrl")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    }

    /// `skillGroupingModel`: optional model ID or role override for background skill grouping
    /// (trimmed; `None` when absent or blank).
    pub fn skill_grouping_model(&self) -> Option<String> {
        self.lock()
            .get("skillGroupingModel")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    }

    /// `authBrokerMonitor`: whether the host polls the broker status (default `true`).
    pub fn auth_broker_monitor(&self) -> bool {
        self.lock()
            .get("authBrokerMonitor")
            .and_then(Value::as_bool)
            .unwrap_or(true)
    }

    /// `localRelay.enabled`: whether the host runs the local Collab relay (default `true`; read at
    /// startup only).
    pub fn local_relay_enabled(&self) -> bool {
        self.local_relay_flag("enabled")
    }

    /// `localRelay.upstream`: whether local relay rooms are bridged to `my.omp.sh` for phones
    /// (default `true`; live on `settings.set`).
    pub fn local_relay_upstream(&self) -> bool {
        self.local_relay_flag("upstream")
    }

    /// A `localRelay.<key>` boolean; absent or non-boolean is `true`.
    fn local_relay_flag(&self, key: &str) -> bool {
        self.lock()
            .get("localRelay")
            .and_then(|r| r.get(key))
            .and_then(Value::as_bool)
            .unwrap_or(true)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Value> {
        self.value.lock().unwrap_or_else(|e| e.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn toast_defaults_and_overrides() {
        let dir = std::env::temp_dir().join(format!("omp-host-settings-{}", std::process::id()));
        let s = Settings::load(dir.join("settings.json"));
        assert_eq!(
            s.toasts(),
            ToastPrefs {
                ask: true,
                approval: true,
                error: true,
                completion: true
            }
        );
        s.set(json!({"v": 1, "toasts": {"ask": false, "completion": false}, "guiPath": "C:\\x\\gui.exe", "other": [1]}))
            .unwrap();
        assert_eq!((s.auth_broker_url(), s.auth_broker_monitor()), (None, true));
        let t = s.toasts();
        assert!(!t.ask && t.approval && !t.completion);
        assert_eq!(s.path("guiPath"), Some(PathBuf::from("C:\\x\\gui.exe")));
        s.set(json!({"authBrokerUrl": " http://127.0.0.1:9 ", "authBrokerMonitor": false}))
            .unwrap();
        assert_eq!(
            (s.auth_broker_url(), s.auth_broker_monitor()),
            (Some("http://127.0.0.1:9".to_owned()), false)
        );
        s.set(json!({"v": 1, "toasts": {"ask": false, "completion": true}, "guiPath": "C:\\x\\gui.exe", "other": [1]}))
            .unwrap();
        let reloaded = Settings::load(dir.join("settings.json"));
        assert_eq!(reloaded.get()["other"], json!([1]));
        assert!(s.set(json!([1])).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn local_relay_defaults_and_overrides() {
        let dir =
            std::env::temp_dir().join(format!("omp-host-relay-settings-{}", std::process::id()));
        let s = Settings::load(dir.join("settings.json"));
        let flags = |s: &Settings| (s.local_relay_enabled(), s.local_relay_upstream());
        assert_eq!(flags(&s), (true, true));
        s.set(json!({"localRelay": "off"})).unwrap();
        assert_eq!(flags(&s), (true, true));
        s.set(json!({"localRelay": {"enabled": "no", "upstream": 0}}))
            .unwrap();
        assert_eq!(flags(&s), (true, true));
        s.set(json!({"localRelay": {"upstream": false}})).unwrap();
        assert_eq!(flags(&s), (true, false));
        s.set(json!({"localRelay": {"enabled": false, "upstream": true}}))
            .unwrap();
        assert_eq!(flags(&s), (false, true));
        assert_eq!(
            flags(&Settings::load(dir.join("settings.json"))),
            (false, true)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
