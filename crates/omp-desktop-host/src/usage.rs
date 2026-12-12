//! `usage.accounts`: the 5-hour and 7-day usage windows and the balances of every account of every
//! omp profile, read live from `omp --profile <p> usage --json --no-extensions` (one short-lived
//! run per profile, all at once). See docs/protocol.md#usage-accounts.

use std::cmp::Ordering;
use std::collections::BTreeSet;
use std::ffi::OsString;
use std::path::Path;
use std::time::Duration;

use anyhow::{Context, Result};
use serde::Serialize;
use serde_json::Value;

use crate::broker;
use crate::hub::{Hub, omp_env_remove};
use crate::ptys::now_ms;

/// Longest one profile's `omp usage` may run (it fetches from provider APIs, with retries).
const PROFILE_TIMEOUT: Duration = Duration::from_secs(45);

const FIVE_HOURS_MS: f64 = 5.0 * 3_600_000.0;
const SEVEN_DAYS_MS: f64 = 7.0 * 86_400_000.0;
/// Tolerance of a window's `durationMs` against 5 h / 7 d (as the bridge's `usageWindowClass`).
const DURATION_SLACK_MS: f64 = 60_000.0;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageAccounts {
    pub generated_at: u64,
    pub profiles: Vec<ProfileUsage>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileUsage {
    pub profile: String,
    pub error: Option<String>,
    pub accounts: Vec<AccountUsage>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountUsage {
    pub provider: String,
    pub label: Option<String>,
    pub email: Option<String>,
    pub account_id: Option<String>,
    /// `<store>#<omp credential id>` ([`credential_stores`]); equal in every profile reading the
    /// same credential store, e.g. all profiles of one auth broker.
    pub credential: Option<String>,
    pub fetched_at: Option<u64>,
    pub disabled: Option<String>,
    pub five_hour: Option<UsageWindowValue>,
    pub seven_day: Option<UsageWindowValue>,
    pub balances: Vec<UsageBalance>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageWindowValue {
    pub used_percent: f64,
    pub resets_at: Option<u64>,
}

/// An account-wide prepaid balance (an amount left without a limit), e.g. Venice's USD and DIEM.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageBalance {
    pub label: String,
    pub remaining: f64,
    pub unit: Option<String>,
}

/// Runs `omp usage` for every profile concurrently. `Err` only when omp itself is not found;
/// per-profile failures land in [`ProfileUsage::error`].
pub async fn accounts(hub: &Hub, force: bool) -> Result<UsageAccounts> {
    let omp = hub.omp_path().context("omp executable not found")?;
    let base = hub.cfg.base_config_root.clone();
    let env = broker::launch_env(&hub.cfg);
    let profiles = tokio::task::spawn_blocking(move || {
        let profiles = broker::list_profiles(&base);
        let stores = credential_stores(&base, &profiles, &env);
        profiles.into_iter().zip(stores).collect::<Vec<_>>()
    })
    .await
    .context("listing omp profiles")?;
    let env_remove = omp_env_remove(&hub.cfg);
    let runs = profiles.into_iter().map(|(profile, store)| {
        let omp = &omp;
        let env_remove = &env_remove;
        async move {
            match run_profile(omp, env_remove, &profile, &store, force).await {
                Ok(accounts) => ProfileUsage {
                    profile,
                    error: None,
                    accounts,
                },
                Err(error) => ProfileUsage {
                    profile,
                    error: Some(error),
                    accounts: Vec::new(),
                },
            }
        }
    });
    let profiles = futures_util::future::join_all(runs).await;
    Ok(UsageAccounts {
        generated_at: now_ms(),
        profiles,
    })
}

/// The credential store each profile reads, as a key shared by profiles reading the same one:
/// `broker:<url>` for a profile using an auth broker (by [`broker::url_key`]), else
/// `profile:<name>`. The profile `omp auth-broker serve` runs under (no broker of its own, an
/// `auth-broker.token` in its profile dir) is that broker's store too, but only when it is the only
/// such profile and every brokered profile uses one URL; otherwise it cannot be told apart.
fn credential_stores(
    base_config_root: &Path,
    profiles: &[String],
    env: &dyn Fn(&str) -> Option<String>,
) -> Vec<String> {
    let urls: Vec<Option<String>> = profiles
        .iter()
        .map(|profile| {
            let dir = broker::agent_dir(base_config_root, profile);
            broker::profile_broker_url(&dir, env)
                .ok()
                .flatten()
                .map(|url| broker::url_key(&url))
        })
        .collect();
    let distinct: BTreeSet<&String> = urls.iter().flatten().collect();
    let serving: Vec<usize> = (0..profiles.len())
        .filter(|&i| {
            urls[i].is_none()
                && broker::agent_dir(base_config_root, &profiles[i])
                    .parent()
                    .is_some_and(|root| root.join("auth-broker.token").is_file())
        })
        .collect();
    let shared = match (serving.as_slice(), distinct.first()) {
        ([only], Some(url)) if distinct.len() == 1 => Some((*only, (*url).clone())),
        _ => None,
    };
    profiles
        .iter()
        .zip(&urls)
        .enumerate()
        .map(|(i, (profile, url))| match (url, &shared) {
            (Some(url), _) => format!("broker:{url}"),
            (None, Some((serving, url))) if *serving == i => format!("broker:{url}"),
            _ => format!("profile:{profile}"),
        })
        .collect()
}

/// CLI arguments for one profile's `omp usage` invocation: either cache invalidation
/// (`omp --profile <p> usage invalidate --no-extensions`) or the JSON report fetch.
fn usage_args(profile: &str, invalidate: bool) -> Vec<OsString> {
    if invalidate {
        ["--profile", profile, "usage", "invalidate", "--no-extensions"]
            .map(OsString::from)
            .into()
    } else {
        ["--profile", profile, "usage", "--json", "--no-extensions"]
            .map(OsString::from)
            .into()
    }
}

/// Runs one short-lived `omp usage` child process without a console window.
async fn run_omp_usage(
    omp: &std::path::Path,
    env_remove: &[OsString],
    args: Vec<OsString>,
) -> Result<std::process::Output, String> {
    let command = omp_pty::omp_command(omp, args).map_err(|e| format!("{e:#}"))?;
    let mut cmd = tokio::process::Command::new(&command.program);
    cmd.args(&command.args);
    for key in env_remove {
        cmd.env_remove(key);
    }
    cmd.envs(command.env)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    tokio::time::timeout(PROFILE_TIMEOUT, cmd.output())
        .await
        .map_err(|_| format!("omp usage timed out after {} s", PROFILE_TIMEOUT.as_secs()))?
        .map_err(|e| format!("omp failed to start: {e}"))
}

/// One `omp --profile <profile> usage --json --no-extensions`, launched like a session's omp
/// (`omp_command`: `.cmd`/`.bat` via cmd.exe, `.ps1` via PowerShell) minus the same variables.
/// When `force` is true, invalidates the profile's usage cache first (best-effort so older omp
/// builds without `usage invalidate` still return usage).
async fn run_profile(
    omp: &std::path::Path,
    env_remove: &[OsString],
    profile: &str,
    store: &str,
    force: bool,
) -> Result<Vec<AccountUsage>, String> {
    if force {
        match run_omp_usage(omp, env_remove, usage_args(profile, true)).await {
            Ok(out) if !out.status.success() => {
                tracing::debug!(
                    profile,
                    code = ?out.status.code(),
                    "omp usage invalidate exited non-zero; continuing with fetch"
                );
            }
            Err(err) => {
                tracing::debug!(profile, %err, "omp usage invalidate failed; continuing with fetch");
            }
            Ok(_) => {}
        }
    }
    let out = run_omp_usage(omp, env_remove, usage_args(profile, false)).await?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(stderr
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| match out.status.code() {
                Some(code) => format!("exit code {code}"),
                None => "exit code unknown".to_owned(),
            }));
    }
    parse_output(&out.stdout, store)
}

/// `omp usage --json` stdout → accounts; `Err` when it is not a JSON object.
fn parse_output(stdout: &[u8], store: &str) -> Result<Vec<AccountUsage>, String> {
    let json: Value =
        serde_json::from_slice(stdout).map_err(|e| format!("omp usage output is not JSON: {e}"))?;
    if !json.is_object() {
        return Err("omp usage output is not a JSON object".to_owned());
    }
    Ok(normalize(&json, store))
}

/// Accounts of one profile's `omp usage --json` (credentials of `store`): every report, then every
/// account without usage, then every disabled credential; sorted by provider, then label (no label
/// last).
fn normalize(omp: &Value, store: &str) -> Vec<AccountUsage> {
    let mut accounts: Vec<AccountUsage> = Vec::new();
    for report in array(omp, "reports") {
        let Some(provider) = str_field(report, "provider") else {
            continue;
        };
        let mut five_hour: Option<UsageWindowValue> = None;
        let mut seven_day: Option<UsageWindowValue> = None;
        let mut balances: Vec<UsageBalance> = Vec::new();
        for limit in array(report, "limits") {
            if let Some(balance) = account_balance(limit) {
                balances.push(balance);
                continue;
            }
            let Some((class, value)) = account_window(limit) else {
                continue;
            };
            let slot = match class {
                WindowClass::FiveHour => &mut five_hour,
                WindowClass::SevenDay => &mut seven_day,
            };
            if slot
                .as_ref()
                .is_none_or(|kept| value.used_percent > kept.used_percent)
            {
                *slot = Some(value);
            }
        }
        let metadata = report.get("metadata").unwrap_or(&Value::Null);
        accounts.push(AccountUsage {
            provider: provider.to_owned(),
            label: label(metadata),
            email: owned_field(metadata, "email"),
            account_id: owned_field(metadata, "accountId"),
            credential: credential(store, metadata),
            fetched_at: report.get("fetchedAt").and_then(epoch_ms),
            disabled: None,
            five_hour,
            seven_day,
            balances,
        });
    }
    for entry in array(omp, "accountsWithoutUsage") {
        let Some(provider) = str_field(entry, "provider") else {
            continue;
        };
        accounts.push(AccountUsage {
            provider: provider.to_owned(),
            label: label(entry),
            email: owned_field(entry, "email"),
            account_id: owned_field(entry, "accountId"),
            credential: credential(store, entry),
            fetched_at: None,
            disabled: None,
            five_hour: None,
            seven_day: None,
            balances: Vec::new(),
        });
    }
    for entry in array(omp, "disabledCredentials") {
        let Some(provider) = str_field(entry, "provider") else {
            continue;
        };
        accounts.push(AccountUsage {
            provider: provider.to_owned(),
            label: label(entry),
            email: owned_field(entry, "email"),
            account_id: owned_field(entry, "accountId"),
            credential: credential(store, entry),
            fetched_at: None,
            disabled: Some(str_field(entry, "cause").unwrap_or("disabled").to_owned()),
            five_hour: None,
            seven_day: None,
            balances: Vec::new(),
        });
    }
    accounts.sort_by(|a, b| {
        a.provider
            .cmp(&b.provider)
            .then_with(|| match (&a.label, &b.label) {
                (Some(a), Some(b)) => a.cmp(b),
                (Some(_), None) => Ordering::Less,
                (None, Some(_)) => Ordering::Greater,
                (None, None) => Ordering::Equal,
            })
    });
    accounts
}

#[derive(Debug, Clone, Copy)]
enum WindowClass {
    FiveHour,
    SevenDay,
}

/// Neither tier- nor model-scoped.
fn account_wide(limit: &Value) -> bool {
    let scope = limit.get("scope");
    let scoped = |key: &str| scope.and_then(|s| s.get(key)).is_some_and(|v| !v.is_null());
    !scoped("tier") && !scoped("modelId")
}

/// An account-wide limit that is a balance: `amount.remaining` without a `limit` or a fraction.
fn account_balance(limit: &Value) -> Option<UsageBalance> {
    if !account_wide(limit) {
        return None;
    }
    let amount = limit.get("amount")?;
    let set = |key: &str| amount.get(key).is_some_and(|v| !v.is_null());
    if set("limit") || set("usedFraction") || set("remainingFraction") {
        return None;
    }
    let remaining = amount
        .get("remaining")
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite())?;
    Some(UsageBalance {
        label: str_field(limit, "label")
            .or_else(|| str_field(limit, "id"))?
            .to_owned(),
        remaining,
        unit: owned_field(amount, "unit"),
    })
}

/// The 5 h / 7 d window an account-wide limit measures (none for tier- or model-scoped limits,
/// other windows, or limits without a used/remaining fraction).
fn account_window(limit: &Value) -> Option<(WindowClass, UsageWindowValue)> {
    if !account_wide(limit) {
        return None;
    }
    let scope = limit.get("scope");
    let window = limit.get("window");
    let window_id = window
        .and_then(|w| str_field(w, "id"))
        .or_else(|| scope.and_then(|s| str_field(s, "windowId")));
    let class = match window_id {
        Some("5h") => WindowClass::FiveHour,
        Some("7d") => WindowClass::SevenDay,
        _ => {
            let duration = window
                .and_then(|w| w.get("durationMs"))
                .and_then(Value::as_f64)?;
            if (duration - FIVE_HOURS_MS).abs() <= DURATION_SLACK_MS {
                WindowClass::FiveHour
            } else if (duration - SEVEN_DAYS_MS).abs() <= DURATION_SLACK_MS {
                WindowClass::SevenDay
            } else {
                return None;
            }
        }
    };
    let amount = limit.get("amount")?;
    let used_percent = match amount.get("usedFraction").and_then(Value::as_f64) {
        Some(used) => used * 100.0,
        None => (1.0 - amount.get("remainingFraction").and_then(Value::as_f64)?) * 100.0,
    };
    if !used_percent.is_finite() {
        return None;
    }
    let resets_at = window.and_then(|w| w.get("resetsAt")).and_then(epoch_ms);
    Some((
        class,
        UsageWindowValue {
            used_percent,
            resets_at,
        },
    ))
}

/// `<store>#<id>` from a report's `metadata.credentialId`, or a credential entry's `credentialId`
/// (else `id`).
fn credential(store: &str, fields: &Value) -> Option<String> {
    ["credentialId", "id"]
        .into_iter()
        .find_map(|key| fields.get(key).and_then(Value::as_u64))
        .map(|id| format!("{store}#{id}"))
}

/// First present of `email`, `accountId`, `orgName`, `orgId`.
fn label(fields: &Value) -> Option<String> {
    ["email", "accountId", "orgName", "orgId"]
        .into_iter()
        .find_map(|key| str_field(fields, key))
        .map(str::to_owned)
}

/// A non-negative epoch-milliseconds number (integral or not).
fn epoch_ms(v: &Value) -> Option<u64> {
    v.as_u64().or_else(|| {
        v.as_f64()
            .filter(|ms| ms.is_finite() && *ms >= 0.0)
            .map(|ms| ms.round() as u64)
    })
}

/// A non-blank string field.
fn str_field<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
}

/// A non-blank string field, owned.
fn owned_field(v: &Value, key: &str) -> Option<String> {
    str_field(v, key).map(str::to_owned)
}

fn array<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v.get(key)
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::restore::tests::TempDir;
    use serde_json::json;

    const STORE: &str = "profile:p";

    fn normalize(omp: &Value) -> Vec<AccountUsage> {
        super::normalize(omp, STORE)
    }

    fn parse_output(stdout: &[u8]) -> Result<Vec<AccountUsage>, String> {
        super::parse_output(stdout, STORE)
    }

    fn window(used_percent: f64, resets_at: Option<u64>) -> Option<UsageWindowValue> {
        Some(UsageWindowValue {
            used_percent,
            resets_at,
        })
    }

    fn close(actual: &Option<UsageWindowValue>, used_percent: f64, resets_at: Option<u64>) {
        let actual = actual.as_ref().expect("window present");
        assert!(
            (actual.used_percent - used_percent).abs() < 1e-9,
            "{} != {used_percent}",
            actual.used_percent
        );
        assert_eq!(actual.resets_at, resets_at);
    }

    fn anthropic_report() -> Value {
        json!({
            "provider": "anthropic",
            "fetchedAt": 1_761_200_000_000_u64,
            "metadata": { "email": "me@example.com", "accountId": "acc-1", "orgName": "Org" },
            "limits": [
                {
                    "id": "anthropic:5h", "label": "5 hour",
                    "scope": { "provider": "anthropic", "windowId": "5h", "shared": true },
                    "window": { "id": "5h", "label": "5 hour", "durationMs": 18_000_000, "resetsAt": 1_761_210_000_000_u64 },
                    "amount": { "usedFraction": 0.42, "unit": "percent" },
                    "status": "ok"
                },
                {
                    "id": "anthropic:7d", "label": "7 day",
                    "scope": { "provider": "anthropic", "windowId": "7d", "shared": true },
                    "window": { "id": "7d", "label": "7 day", "durationMs": 604_800_000, "resetsAt": 1_761_700_000_000_u64 },
                    "amount": { "usedFraction": 0.1, "unit": "percent" },
                    "status": "ok"
                },
                {
                    "id": "anthropic:7d:opus", "label": "7 day Opus",
                    "scope": { "provider": "anthropic", "windowId": "7d", "tier": "opus" },
                    "window": { "id": "7d", "label": "7 day", "durationMs": 604_800_000, "resetsAt": 1_761_700_000_000_u64 },
                    "amount": { "usedFraction": 0.95, "unit": "percent" },
                    "status": "warning"
                },
                {
                    "id": "anthropic:extra", "label": "Extra usage",
                    "scope": { "provider": "anthropic" },
                    "amount": { "used": 3.5, "limit": 50, "usedFraction": 0.07, "unit": "usd" }
                }
            ]
        })
    }

    fn codex_report() -> Value {
        json!({
            "provider": "openai-codex",
            "fetchedAt": 1_761_200_100_000_u64,
            "metadata": { "accountId": "codex-acc", "planType": "pro" },
            "limits": [
                {
                    "id": "openai-codex:primary", "label": "Primary",
                    "scope": { "provider": "openai-codex", "accountId": "codex-acc", "windowId": "primary", "shared": true },
                    "window": { "id": "primary", "label": "Primary", "durationMs": 18_000_000, "resetsAt": 1_761_201_000_000_u64 },
                    "amount": { "usedFraction": 0.25, "unit": "percent" }
                },
                {
                    "id": "openai-codex:secondary", "label": "Secondary",
                    "scope": { "provider": "openai-codex", "accountId": "codex-acc", "windowId": "secondary", "shared": true },
                    "window": { "id": "secondary", "label": "Secondary", "durationMs": 604_800_000, "resetsAt": 1_761_800_000_000_u64 },
                    "amount": { "usedFraction": 0.6, "unit": "percent" }
                },
                {
                    "id": "openai-codex:spark:primary", "label": "Spark primary",
                    "scope": { "provider": "openai-codex", "tier": "spark", "modelId": "gpt-5-spark" },
                    "window": { "id": "5h", "label": "5 hour", "durationMs": 18_000_000, "resetsAt": 1_761_201_000_000_u64 },
                    "amount": { "usedFraction": 0.99, "unit": "percent" }
                }
            ]
        })
    }

    fn copilot_report() -> Value {
        json!({
            "provider": "github-copilot",
            "fetchedAt": 1_761_200_200_000_u64,
            "metadata": { "orgName": "Contoso", "orgId": "org-9" },
            "limits": [
                {
                    "id": "copilot:premium", "label": "Premium requests",
                    "scope": { "provider": "github-copilot" },
                    "window": { "id": "monthly", "label": "Monthly", "resetsAt": 1_762_000_000_000_u64 },
                    "amount": { "used": 120, "limit": 300, "usedFraction": 0.4, "unit": "requests" }
                }
            ]
        })
    }

    #[test]
    fn anthropic_takes_account_wide_windows_and_ignores_tiers_and_extra() {
        let accounts = normalize(&json!({ "reports": [anthropic_report()] }));
        assert_eq!(accounts.len(), 1);
        let a = &accounts[0];
        assert_eq!(a.provider, "anthropic");
        assert_eq!(a.label.as_deref(), Some("me@example.com"));
        assert_eq!(a.email.as_deref(), Some("me@example.com"));
        assert_eq!(a.account_id.as_deref(), Some("acc-1"));
        assert_eq!(a.fetched_at, Some(1_761_200_000_000));
        assert_eq!(a.disabled, None);
        close(&a.five_hour, 42.0, Some(1_761_210_000_000));
        // The Opus weekly meter (95 %) is tiered: the account-wide 10 % wins.
        close(&a.seven_day, 10.0, Some(1_761_700_000_000));
    }

    #[test]
    fn codex_windows_are_classified_by_duration_and_tiered_meters_ignored() {
        let accounts = normalize(&json!({ "reports": [codex_report()] }));
        let a = &accounts[0];
        assert_eq!(a.label.as_deref(), Some("codex-acc"));
        assert_eq!(a.email, None);
        assert_eq!(a.account_id.as_deref(), Some("codex-acc"));
        close(&a.five_hour, 25.0, Some(1_761_201_000_000));
        close(&a.seven_day, 60.0, Some(1_761_800_000_000));
    }

    #[test]
    fn monthly_only_provider_has_no_windows() {
        let accounts = normalize(&json!({ "reports": [copilot_report()] }));
        let a = &accounts[0];
        assert_eq!(a.provider, "github-copilot");
        assert_eq!(a.label.as_deref(), Some("Contoso"));
        assert_eq!(a.email, None);
        assert_eq!(a.account_id, None);
        assert_eq!(a.five_hour, None);
        assert_eq!(a.seven_day, None);
    }

    #[test]
    fn remaining_fraction_alone_gives_used_percent_and_fractionless_limits_are_skipped() {
        let report = json!({
            "provider": "anthropic",
            "fetchedAt": 1,
            "metadata": {},
            "limits": [
                {
                    "id": "anthropic:5h", "label": "5 hour",
                    "scope": { "provider": "anthropic" },
                    "window": { "id": "5h", "label": "5 hour" },
                    "amount": { "remainingFraction": 0.3, "unit": "percent" }
                },
                {
                    "id": "anthropic:7d", "label": "7 day",
                    "scope": { "provider": "anthropic" },
                    "window": { "id": "7d", "label": "7 day" },
                    "amount": { "used": 5, "unit": "requests" }
                }
            ]
        });
        let accounts = normalize(&json!({ "reports": [report] }));
        let a = &accounts[0];
        assert_eq!(a.label, None);
        assert_eq!(a.email, None);
        assert_eq!(a.account_id, None);
        close(&a.five_hour, 70.0, None);
        assert_eq!(a.seven_day, None);
    }

    #[test]
    fn highest_used_percent_wins_within_a_class() {
        let report = json!({
            "provider": "x",
            "fetchedAt": 1,
            "limits": [
                { "id": "a", "label": "a", "scope": { "provider": "x" },
                  "window": { "id": "5h", "label": "5h", "resetsAt": 10 },
                  "amount": { "usedFraction": 0.2, "unit": "percent" } },
                { "id": "b", "label": "b", "scope": { "provider": "x" },
                  "window": { "id": "w", "label": "w", "durationMs": 18_030_000, "resetsAt": 20 },
                  "amount": { "usedFraction": 0.5, "unit": "percent" } },
                { "id": "c", "label": "c", "scope": { "provider": "x" },
                  "window": { "id": "w", "label": "w", "durationMs": 18_120_000 },
                  "amount": { "usedFraction": 0.9, "unit": "percent" } }
            ]
        });
        let accounts = normalize(&json!({ "reports": [report] }));
        // `c` is two minutes off 5 h: not a 5-hour window.
        assert_eq!(accounts[0].five_hour, window(50.0, Some(20)));
    }

    #[test]
    fn label_precedence() {
        let report = |metadata: Value| json!({ "provider": "p", "fetchedAt": 1, "metadata": metadata, "limits": [] });
        let labels: Vec<Option<String>> = [
            json!({ "orgId": "oid", "orgName": "oname", "accountId": "aid", "email": "e@x" }),
            json!({ "orgId": "oid", "orgName": "oname", "accountId": "aid" }),
            json!({ "orgId": "oid", "orgName": "oname" }),
            json!({ "orgId": "oid", "email": "" }),
        ]
        .into_iter()
        .map(|m| {
            normalize(&json!({ "reports": [report(m)] }))[0]
                .label
                .clone()
        })
        .collect();
        assert_eq!(
            labels,
            [
                Some("e@x".to_owned()),
                Some("aid".to_owned()),
                Some("oname".to_owned()),
                Some("oid".to_owned())
            ]
        );
    }

    #[test]
    fn credentials_without_usage_and_disabled_credentials_are_listed() {
        let accounts = normalize(&json!({
            "generatedAt": 1,
            "reports": [],
            "accountsWithoutUsage": [
                { "provider": "anthropic", "type": "oauth", "accountId": "acc-2", "orgName": "Org" },
                { "provider": "openai", "type": "api_key" }
            ],
            "disabledCredentials": [
                { "id": 7, "provider": "anthropic", "type": "oauth", "cause": "refresh token revoked", "email": "old@example.com" }
            ],
            "capacity": {}
        }));
        assert_eq!(
            accounts,
            [
                AccountUsage {
                    provider: "anthropic".into(),
                    label: Some("acc-2".into()),
                    email: None,
                    account_id: Some("acc-2".into()),
                    credential: None,
                    fetched_at: None,
                    disabled: None,
                    five_hour: None,
                    seven_day: None,
                    balances: Vec::new(),
                },
                AccountUsage {
                    provider: "anthropic".into(),
                    label: Some("old@example.com".into()),
                    email: Some("old@example.com".into()),
                    account_id: None,
                    credential: Some("profile:p#7".into()),
                    fetched_at: None,
                    disabled: Some("refresh token revoked".into()),
                    five_hour: None,
                    seven_day: None,
                    balances: Vec::new(),
                },
                AccountUsage {
                    provider: "openai".into(),
                    label: None,
                    email: None,
                    account_id: None,
                    credential: None,
                    fetched_at: None,
                    disabled: None,
                    five_hour: None,
                    seven_day: None,
                    balances: Vec::new(),
                },
            ]
        );
    }

    #[test]
    fn balances_are_account_wide_amounts_without_a_limit() {
        let report = json!({
            "provider": "venice",
            "fetchedAt": 1,
            "metadata": { "apiTier": "paid", "credentialId": 11 },
            "limits": [
                { "id": "venice:usd", "label": "USD balance", "scope": { "provider": "venice" },
                  "amount": { "remaining": 0.0996, "unit": "usd" }, "status": "exhausted" },
                { "id": "venice:diem-credits:epoch", "label": "DIEM balance",
                  "scope": { "provider": "venice", "windowId": "epoch" },
                  "window": { "id": "epoch", "label": "Epoch", "resetsAt": 5 },
                  "amount": { "remaining": 0, "unit": "credits" } },
                { "id": "x:tiered", "label": "Tiered", "scope": { "provider": "venice", "tier": "pro" },
                  "amount": { "remaining": 3, "unit": "credits" } },
                { "id": "x:quota", "label": "Quota", "scope": { "provider": "venice" },
                  "amount": { "remaining": 3, "limit": 10, "unit": "requests" } }
            ]
        });
        let accounts = normalize(&json!({ "reports": [report] }));
        let a = &accounts[0];
        assert_eq!(a.label, None);
        assert_eq!(a.credential.as_deref(), Some("profile:p#11"));
        assert_eq!(a.five_hour, None);
        assert_eq!(a.seven_day, None);
        assert_eq!(
            a.balances,
            [
                UsageBalance {
                    label: "USD balance".into(),
                    remaining: 0.0996,
                    unit: Some("usd".into()),
                },
                UsageBalance {
                    label: "DIEM balance".into(),
                    remaining: 0.0,
                    unit: Some("credits".into()),
                },
            ]
        );
        // Quota windows never count as balances.
        assert!(
            normalize(&json!({ "reports": [anthropic_report()] }))[0]
                .balances
                .is_empty()
        );
    }

    #[test]
    fn brokered_profiles_and_the_serving_profile_share_one_credential_store() {
        let tmp = TempDir::new("usage-stores");
        let base = &tmp.0;
        let write = |rel: &str, text: &str| {
            let path = base.join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        write(
            "agent/config.yml",
            "auth:\n  broker:\n    url: http://127.0.0.1:8765/\n",
        );
        write("profiles/auth-broker/agent/config.yml", "{}\n");
        write("profiles/auth-broker/auth-broker.token", "t");
        write(
            "profiles/ralph/agent/config.yml",
            "auth.broker.url: HTTP://127.0.0.1:8765\n",
        );
        write("profiles/solo/agent/config.yml", "{}\n");
        let env = |_: &str| None;
        let profiles = broker::list_profiles(base);
        assert_eq!(
            credential_stores(base, &profiles, &env),
            [
                "broker:http://127.0.0.1:8765",
                "broker:http://127.0.0.1:8765",
                "broker:http://127.0.0.1:8765",
                "profile:solo",
            ]
        );

        // A second broker URL: the serving profile can no longer be matched to one of them.
        write(
            "profiles/solo/agent/config.yml",
            "auth:\n  broker:\n    url: http://10.0.0.2:8765\n",
        );
        assert_eq!(
            credential_stores(base, &profiles, &env),
            [
                "broker:http://127.0.0.1:8765",
                "profile:auth-broker",
                "broker:http://127.0.0.1:8765",
                "broker:http://10.0.0.2:8765",
            ]
        );
    }

    #[test]
    fn accounts_sort_by_provider_then_label_with_unlabelled_last() {
        let accounts = normalize(&json!({
            "reports": [
                codex_report(),
                { "provider": "anthropic", "fetchedAt": 1, "limits": [] },
                anthropic_report(),
                copilot_report()
            ],
            "accountsWithoutUsage": [
                { "provider": "anthropic", "type": "oauth", "email": "a@example.com" }
            ]
        }));
        let keys: Vec<(&str, Option<&str>)> = accounts
            .iter()
            .map(|a| (a.provider.as_str(), a.label.as_deref()))
            .collect();
        assert_eq!(
            keys,
            [
                ("anthropic", Some("a@example.com")),
                ("anthropic", Some("me@example.com")),
                ("anthropic", None),
                ("github-copilot", Some("Contoso")),
                ("openai-codex", Some("codex-acc")),
            ]
        );
    }

    #[test]
    fn output_parsing() {
        assert!(parse_output(b"Error: something went wrong").is_err());
        assert!(parse_output(b"[1, 2]").is_err());
        let ok = parse_output(
            serde_json::to_vec(&json!({ "generatedAt": 1, "reports": [anthropic_report()] }))
                .unwrap()
                .as_slice(),
        )
        .unwrap();
        assert_eq!(ok.len(), 1);
    }

    #[test]
    fn result_serializes_in_camel_case() {
        let result = UsageAccounts {
            generated_at: 5,
            profiles: vec![ProfileUsage {
                profile: "default".into(),
                error: None,
                accounts: normalize(&json!({ "reports": [anthropic_report()] })),
            }],
        };
        let v = serde_json::to_value(&result).unwrap();
        let account = &v["profiles"][0]["accounts"][0];
        assert_eq!(v["generatedAt"], 5);
        assert_eq!(v["profiles"][0]["error"], Value::Null);
        assert_eq!(account["fetchedAt"], json!(1_761_200_000_000_u64));
        assert_eq!(
            account["fiveHour"]["resetsAt"],
            json!(1_761_210_000_000_u64)
        );
        assert!(account["sevenDay"]["usedPercent"].is_number());
        assert_eq!(account["disabled"], Value::Null);
        assert_eq!(account["email"], json!("me@example.com"));
        assert_eq!(account["accountId"], json!("acc-1"));
    }

    #[test]
    fn usage_args_toggle_invalidate() {
        let fetch: Vec<String> = usage_args("work", false)
            .into_iter()
            .map(|s| s.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            fetch,
            vec!["--profile", "work", "usage", "--json", "--no-extensions"]
        );
        let inv: Vec<String> = usage_args("work", true)
            .into_iter()
            .map(|s| s.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            inv,
            vec!["--profile", "work", "usage", "invalidate", "--no-extensions"]
        );
    }
}
