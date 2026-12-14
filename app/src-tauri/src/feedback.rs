//! Only the main webview supplies a draft and selected bytes. No GitHub login or local files.
use std::{sync::LazyLock, time::Duration};

use serde::Deserialize;
use tauri::ipc::{InvokeBody, Request};
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};

const SERVICE: &str = "https://omp-desktop-feedback.feature--eedback--utton.workers.dev";
const MAX_IMAGE: usize = 10 * 1024 * 1024;
const BAD_RESPONSE: &str = "Submission not confirmed. Retry here to check the same report.";

static CLIENT: LazyLock<ureq::Agent> = LazyLock::new(|| {
    ureq::Agent::config_builder()
        .tls_config(
            TlsConfig::builder()
                .provider(TlsProvider::NativeTls)
                .root_certs(RootCerts::PlatformVerifier)
                .build(),
        )
        .https_only(true)
        .max_redirects(0)
        .http_status_as_error(false)
        .user_agent("OMP-Desktop-Feedback/1.0")
        .timeout_connect(Some(Duration::from_secs(15)))
        .timeout_global(Some(Duration::from_secs(90)))
        .build()
        .new_agent()
});

#[derive(Deserialize)]
struct Receipt {
    number: std::num::NonZeroU64,
}

fn receipt(response: Result<ureq::http::Response<ureq::Body>, ureq::Error>) -> Result<u64, String> {
    // No raw upstream response, request identifier or proxy errors in notices or logs.
    let mut response = response.map_err(|_| BAD_RESPONSE)?;
    match response.status().as_u16() {
        200 => {
            let body = response
                .body_mut()
                .with_config()
                .limit(1024)
                .read_to_vec()
                .map_err(|_| BAD_RESPONSE)?;
            serde_json::from_slice::<Receipt>(&body)
                .map(|r| r.number.get())
                .map_err(|_| BAD_RESPONSE.into())
        }
        400 | 413 | 415 => {
            Err("Check your report and PNG or JPEG screenshots (10 MiB each).".into())
        }
        403 | 409 => Err("This upload does not match the original report.".into()),
        429 => Err("Feedback limit reached. Wait before retrying in this dialog.".into()),
        507 => Err("Screenshot storage is full. The issue is still available on GitHub.".into()),
        _ => Err(BAD_RESPONSE.into()),
    }
}

fn validate_id(id: &str) -> Result<(), String> {
    if id.len() != 36
        || !id.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => matches!(b, b'0'..=b'9' | b'a'..=b'f'),
        })
    {
        return Err("Invalid feedback request ID.".into());
    }
    Ok(())
}

fn issue_payload(text: &str, id: &str, count: u32) -> Result<Vec<u8>, String> {
    let text = text.trim();
    if text.is_empty() || text.encode_utf16().count() > 60_000 {
        return Err("Enter between 1 and 60,000 characters.".into());
    }
    #[derive(serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Report<'a> {
        text: &'a str,
        request_id: &'a str,
        count: u32,
    }
    serde_json::to_vec(&Report {
        text,
        request_id: id,
        count,
    })
    .map_err(|_| "Could not prepare feedback.".into())
}

#[tauri::command]
pub async fn feedback_create(text: String, request_id: String, count: u32) -> Result<u64, String> {
    validate_id(&request_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let payload = issue_payload(&text, &request_id, count)?;
        receipt(
            CLIENT
                .post(format!("{SERVICE}/v2/reports"))
                .header("Content-Type", "application/json")
                .send(payload.as_slice()),
        )
    })
    .await
    .map_err(|_| BAD_RESPONSE)?
}

fn image_type(bytes: &[u8]) -> Result<&'static str, String> {
    if bytes.len() > MAX_IMAGE {
        return Err("Screenshots must be 10 MiB or smaller.".into());
    }
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Ok("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Ok("image/jpeg")
    } else {
        Err("Choose a PNG or JPEG screenshot.".into())
    }
}

#[tauri::command]
pub async fn feedback_screenshot(request: Request<'_>) -> Result<(), String> {
    let header = |key: &str| {
        request
            .headers()
            .get(key)
            .and_then(|v| v.to_str().ok())
            .ok_or("Missing screenshot metadata.")
    };
    let id = header("x-feedback-id")?.to_owned();
    validate_id(&id)?;
    let issue: u64 = header("x-feedback-issue")?
        .parse()
        .map_err(|_| "Invalid issue.")?;
    let index: u32 = header("x-feedback-index")?
        .parse()
        .map_err(|_| "Invalid screenshot index.")?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected a screenshot.".into());
    };
    let mime = image_type(bytes)?;
    // The blocking worker outlives the borrowed IPC request. Only one file is in flight.
    let bytes = bytes.to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        receipt(
            CLIENT
                .post(format!("{SERVICE}/v2/screenshots"))
                .header("Content-Type", mime)
                .header("X-Feedback-Id", id)
                .header("X-Feedback-Issue", issue.to_string())
                .header("X-Feedback-Index", index.to_string())
                .send(bytes.as_slice()),
        )
        .map(|_| ())
    })
    .await
    .map_err(|_| BAD_RESPONSE)?
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "67bf02c8-c1ef-4d3a-ba28-ca3b38a4ab25";

    #[test]
    fn anonymous_draft_preserves_lines_without_sending_account_or_machine_details() {
        let bytes = issue_payload("  Broken\nSteps: a → b  ", ID, 2).unwrap();
        let draft: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(
            draft,
            serde_json::json!({
                "text": "Broken\nSteps: a → b", "requestId": ID, "count": 2
            })
        );
        assert!(validate_id(ID).is_ok());
        assert!(validate_id(&format!("{ID}\"")).is_err());
    }

    #[test]
    fn reject_empty_reports_and_oversized_or_mislabeled_images() {
        assert!(issue_payload(" \n ", ID, 0).is_err());
        assert!(issue_payload(&"a".repeat(60_001), ID, 0).is_err());
        assert_eq!(image_type(b"\x89PNG\r\n\x1a\n").unwrap(), "image/png");
        assert_eq!(image_type(b"\xff\xd8\xff").unwrap(), "image/jpeg");
        assert!(image_type(b"<svg/>").is_err());
        let mut bytes = vec![0; MAX_IMAGE + 1];
        bytes[..3].copy_from_slice(b"\xff\xd8\xff");
        assert!(image_type(&bytes).is_err());
    }
}
