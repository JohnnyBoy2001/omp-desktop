//! Images embedded in chat text. The pane supplies the workspace, never the message.
use std::{sync::LazyLock, time::Duration};

use serde::Deserialize;
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};

use crate::{
    drop_files::{MAX_IMAGE_BYTES, read_image, supported_image},
    panes::paths::{canonical_root, resolve},
};

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Source {
    Workspace { root: String, path: String },
    Remote { url: String },
}

fn workspace(root: &str, path: &str) -> Option<Vec<u8>> {
    let root = canonical_root(root).ok()?;
    let file = resolve(&root, path).ok()?;
    read_image(&file).ok()
}

// Only on an explicit click. No webview cookies, referrer, redirects or broader webview CSP.
fn remote(url: &str) -> Option<Vec<u8>> {
    let url = tauri::Url::parse(url).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    static CLIENT: LazyLock<ureq::Agent> = LazyLock::new(|| {
        ureq::Agent::config_builder()
            .tls_config(
                TlsConfig::builder()
                    .provider(TlsProvider::NativeTls)
                    .root_certs(RootCerts::PlatformVerifier)
                    .build(),
            )
            .max_redirects(0)
            .timeout_global(Some(Duration::from_secs(20)))
            .build()
            .new_agent()
    });
    let mut response = CLIENT.get(url.as_str()).call().ok()?;
    if !response.status().is_success() {
        return None;
    }
    let bytes = response
        .body_mut()
        .with_config()
        .limit(MAX_IMAGE_BYTES)
        .read_to_vec()
        .ok()?;
    supported_image(&bytes).then_some(bytes)
}

#[tauri::command]
pub async fn read_chat_image(source: Source) -> Result<tauri::ipc::Response, &'static str> {
    tauri::async_runtime::spawn_blocking(move || match source {
        Source::Workspace { root, path } => workspace(&root, &path),
        Source::Remote { url } => remote(&url),
    })
    .await
    .ok()
    .flatten()
    .map(tauri::ipc::Response::new)
    .ok_or("Image unavailable")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn resolves_only_images_inside_the_owning_session() {
        let dir = std::env::temp_dir().join(format!("omp-chat-image-{}", std::process::id()));
        fs::create_dir_all(dir.join("other")).unwrap();
        let root = dir.to_str().unwrap();
        let other = dir.join("other");
        let other = other.to_str().unwrap();
        fs::write(dir.join("shot.png"), b"\x89PNG\r\n\x1a\n").unwrap();
        fs::write(dir.join("other/shot.png"), b"not a PNG").unwrap();
        assert_eq!(workspace(root, "shot.png").unwrap(), b"\x89PNG\r\n\x1a\n");
        assert!(workspace(other, "shot.png").is_none());
        assert!(workspace(other, "../shot.png").is_none());
        let absolute = dir.join("shot.png");
        assert!(workspace(other, absolute.to_str().unwrap()).is_none());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn remote_reads_reject_file_urls_and_credentials() {
        assert!(remote("file:///c:/shot.png").is_none());
        assert!(remote("https://user:pass@example.invalid/shot.png").is_none());
    }
}
