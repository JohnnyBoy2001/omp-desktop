//! Random secrets, HMAC, constant-time comparison, atomic file writes.

use std::path::Path;

use anyhow::{Context, Result};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, Mac};
use sha2::Sha256;

pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut buf = [0u8; N];
    getrandom::fill(&mut buf).expect("OS RNG unavailable");
    buf
}

/// 32 random bytes, unpadded base64url (43 chars).
pub fn random_b64url32() -> String {
    URL_SAFE_NO_PAD.encode(random_bytes::<32>())
}

pub fn b64url_decode(s: &str) -> Result<Vec<u8>> {
    URL_SAFE_NO_PAD
        .decode(s.trim_end_matches('='))
        .context("invalid base64url")
}

/// Lowercase hex HMAC-SHA256(key, msg).
pub fn hmac_hex(key: &[u8], msg: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(msg.as_bytes());
    hex::encode(mac.finalize().into_bytes())
}

/// Verify a hex HMAC-SHA256 tag in constant time (case-insensitive hex).
pub fn hmac_verify(key: &[u8], msg: &str, tag_hex: &str) -> bool {
    let Ok(tag) = hex::decode(tag_hex) else {
        return false;
    };
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(msg.as_bytes());
    mac.verify_slice(&tag).is_ok()
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Write via a sibling temp file + rename so readers never observe a partial file.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let dir = path.parent().context("path has no parent")?;
    std::fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
    std::fs::write(&tmp, bytes).with_context(|| format!("write {}", tmp.display()))?;
    std::fs::rename(&tmp, path).with_context(|| format!("rename to {}", path.display()))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hmac_matches_rfc4231_case_2() {
        assert_eq!(
            hmac_hex(b"Jefe", "what do ya want for nothing?"),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }

    #[test]
    fn verify_accepts_only_exact_tag() {
        let key = random_bytes::<32>();
        let tag = hmac_hex(&key, "bridge|nonce");
        assert!(hmac_verify(&key, "bridge|nonce", &tag));
        assert!(hmac_verify(&key, "bridge|nonce", &tag.to_uppercase()));
        assert!(!hmac_verify(&key, "host|nonce", &tag));
        assert!(!hmac_verify(&key, "bridge|nonce", &tag[..62]));
        assert!(!hmac_verify(&key, "bridge|nonce", "zz"));
        let other = random_bytes::<32>();
        assert!(!hmac_verify(&other, "bridge|nonce", &tag));
    }

    #[test]
    fn b64url_roundtrip() {
        let s = random_b64url32();
        assert_eq!(s.len(), 43);
        assert!(!s.contains(['+', '/', '=']));
        assert_eq!(b64url_decode(&s).unwrap().len(), 32);
    }

    #[test]
    fn constant_time_eq_basic() {
        assert!(constant_time_eq(b"abc", b"abc"));
        assert!(!constant_time_eq(b"abc", b"abd"));
        assert!(!constant_time_eq(b"abc", b"ab"));
    }
}
