//! Random secrets, HMAC, constant-time comparison, atomic file writes.

use std::fs::File;
use std::io::Write;
use std::path::Path;

use anyhow::{Context, Result};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, Mac};
use sha2::Sha256;

use crate::win::{UserOnlySecurity, create_private_file};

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
    write_atomic_with(path, bytes, |tmp| File::create(tmp))
}

/// [`write_atomic`] for files holding secrets (host.json): the file gets a protected DACL granting only this user
/// access, whatever the directory (e.g. an `OMP_DESKTOP_HOST_FILE` outside the profile) would let it inherit. The
/// rename keeps the file's own descriptor.
pub fn write_private_atomic(path: &Path, bytes: &[u8], security: &UserOnlySecurity) -> Result<()> {
    write_atomic_with(path, bytes, |tmp| create_private_file(tmp, security))
}

fn write_atomic_with(
    path: &Path,
    bytes: &[u8],
    create: impl FnOnce(&Path) -> std::io::Result<File>,
) -> Result<()> {
    let dir = path.parent().context("path has no parent")?;
    std::fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
    create(&tmp)
        .and_then(|mut file| file.write_all(bytes))
        .with_context(|| format!("write {}", tmp.display()))?;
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

    #[test]
    fn private_writes_replace_content_and_carry_only_a_user_ace() {
        use std::ptr::null_mut;
        use windows_sys::Win32::Foundation::LocalFree;
        use windows_sys::Win32::Security::Authorization::{
            ConvertSecurityDescriptorToStringSecurityDescriptorW, GetNamedSecurityInfoW,
            SDDL_REVISION_1, SE_FILE_OBJECT,
        };
        use windows_sys::Win32::Security::{DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR};

        let dir = std::env::temp_dir().join(format!("omp-desktop-private-{}", std::process::id()));
        let path = dir.join("host.json");
        let security = UserOnlySecurity::new().unwrap();
        write_private_atomic(&path, b"one", &security).unwrap();
        write_private_atomic(&path, b"two", &security).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"two");

        let name = crate::win::wide(&path);
        let mut sd: PSECURITY_DESCRIPTOR = null_mut();
        let mut text: *mut u16 = null_mut();
        // SAFETY: NUL-terminated path; out-pointers receive LocalAlloc'ed buffers freed below.
        let sddl = unsafe {
            let rc = GetNamedSecurityInfoW(
                name.as_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                null_mut(),
                null_mut(),
                null_mut(),
                null_mut(),
                &mut sd,
            );
            assert_eq!(rc, 0, "GetNamedSecurityInfoW");
            let ok = ConvertSecurityDescriptorToStringSecurityDescriptorW(
                sd,
                SDDL_REVISION_1,
                DACL_SECURITY_INFORMATION,
                &mut text,
                null_mut(),
            );
            assert_ne!(
                ok, 0,
                "ConvertSecurityDescriptorToStringSecurityDescriptorW"
            );
            let len = (0..).take_while(|&i| *text.add(i) != 0).count();
            let sddl = String::from_utf16_lossy(std::slice::from_raw_parts(text, len));
            LocalFree(text.cast());
            LocalFree(sd);
            sddl
        };
        std::fs::remove_dir_all(&dir).unwrap();
        // Protected (no inherited ACEs) with a single full-access ACE for the current user.
        assert!(sddl.starts_with("D:P(A;;FA;;;S-1-"), "{sddl}");
        assert_eq!(sddl.matches('(').count(), 1, "{sddl}");
    }
}
