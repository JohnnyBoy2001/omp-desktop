//! `usage.accounts`: the 5-hour and 7-day usage windows of every account of every omp profile,
//! read live from `omp --profile <p> usage --json --no-extensions` (one short-lived run per
//! profile, all at once). See docs/protocol.md#usage-accounts.

use std::cmp::Ordering;
use std::ffi::OsString;
use std::time::Duration;

use anyhow::{Context, Result};
use serde::Serialize;
use serde_json::Value;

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
    pub fetched_at: Option<u64>,
    pub disabled: Option<String>,
    pub five_hour: Option<UsageWindowValue>,
    pub seven_day: Option<UsageWindowValue>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageWindowValue {
    pub used_percent: f64,
    pub resets_at: Option<u64>,
}

/// Runs `omp usage` for every profile concurrently. `Err` only when omp itself is not found;
/// per-profile failures land in [`ProfileUsage::error`].
pub async fn accounts(hub: &Hub) -> Result<UsageAccounts> {
    let omp = hub.omp_path().context("omp executable not found")?;
    let base = hub.cfg.base_config_root.clone();
    let profiles = tokio::task::spawn_blocking(move || crate::broker::list_profiles(&base))
        .await
        .context("listing omp profiles")?;
    let env_remove = omp_env_remove(&hub.cfg);
    let runs = profiles.into_iter().map(|profile| {
        let omp = &omp;
        let env_remove = &env_remove;
        async move {
            match run_profile(omp, env_remove, &profile).await {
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

/// One `omp --profile <profile> usage --json --no-extensions`, launched like a session's omp
/// (`omp_command`: `.cmd`/`.bat` via cmd.exe, `.ps1` via PowerShell) minus the same variables.
async fn run_profile(
    omp: &std::path::Path,
    env_remove: &[OsString],
    profile: &str,
) -> Result<Vec<AccountUsage>, String> {
    let args = ["--profile", profile, "usage", "--json", "--no-extensions"]
        .map(OsString::from)
        .into();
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
    let out = tokio::time::timeout(PROFILE_TIMEOUT, cmd.output())
        .await
        .map_err(|_| format!("omp usage timed out after {} s", PROFILE_TIMEOUT.as_secs()))?
        .map_err(|e| format!("omp failed to start: {e}"))?;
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
    parse_output(&out.stdout)
}

/// `omp usage --json` stdout → accounts; `Err` when it is not a JSON object.
fn parse_output(stdout: &[u8]) -> Result<Vec<AccountUsage>, String> {
    let json: Value =
        serde_json::from_slice(stdout).map_err(|e| format!("omp usage output is not JSON: {e}"))?;
    if !json.is_object() {
        return Err("omp usage output is not a JSON object".to_owned());
    }
    Ok(normalize(&json))
}

/// Accounts of one profile's `omp usage --json`: every report, then every account without usage,
/// then every disabled credential; sorted by provider, then label (no label last).
fn normalize(omp: &Value) -> Vec<AccountUsage> {
    let mut accounts: Vec<AccountUsage> = Vec::new();
    for report in array(omp, "reports") {
        let Some(provider) = str_field(report, "provider") else {
            continue;
        };
        let mut five_hour: Option<UsageWindowValue> = None;
        let mut seven_day: Option<UsageWindowValue> = None;
        for limit in array(report, "limits") {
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
            fetched_at: report.get("fetchedAt").and_then(epoch_ms),
            disabled: None,
            five_hour,
            seven_day,
        });
    }
    for credential in array(omp, "accountsWithoutUsage") {
        let Some(provider) = str_field(credential, "provider") else {
            continue;
        };
        accounts.push(AccountUsage {
            provider: provider.to_owned(),
            label: label(credential),
            email: owned_field(credential, "email"),
            account_id: owned_field(credential, "accountId"),
            fetched_at: None,
            disabled: None,
            five_hour: None,
            seven_day: None,
        });
    }
    for credential in array(omp, "disabledCredentials") {
        let Some(provider) = str_field(credential, "provider") else {
            continue;
        };
        accounts.push(AccountUsage {
            provider: provider.to_owned(),
            label: label(credential),
            email: owned_field(credential, "email"),
            account_id: owned_field(credential, "accountId"),
            fetched_at: None,
            disabled: Some(
                str_field(credential, "cause")
                    .unwrap_or("disabled")
                    .to_owned(),
            ),
            five_hour: None,
            seven_day: None,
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

/// The 5 h / 7 d window an account-wide limit measures (none for tier- or model-scoped limits,
/// other windows, or limits without a used/remaining fraction).
fn account_window(limit: &Value) -> Option<(WindowClass, UsageWindowValue)> {
    let scope = limit.get("scope");
    let scoped = |key: &str| scope.and_then(|s| s.get(key)).is_some_and(|v| !v.is_null());
    if scoped("tier") || scoped("modelId") {
        return None;
    }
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
    use serde_json::json;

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
                    fetched_at: None,
                    disabled: None,
                    five_hour: None,
                    seven_day: None,
                },
                AccountUsage {
                    provider: "anthropic".into(),
                    label: Some("old@example.com".into()),
                    email: Some("old@example.com".into()),
                    account_id: None,
                    fetched_at: None,
                    disabled: Some("refresh token revoked".into()),
                    five_hour: None,
                    seven_day: None,
                },
                AccountUsage {
                    provider: "openai".into(),
                    label: None,
                    email: None,
                    account_id: None,
                    fetched_at: None,
                    disabled: None,
                    five_hour: None,
                    seven_day: None,
                },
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
}
