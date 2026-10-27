//! `file:` URIs <-> absolute paths. URIs are produced in the form VS Code (the primary client of
//! both built-in servers) sends: `file:///c%3A/dir/a%20b.ts` — lowercase drive letter, UTF-8
//! percent-encoding of everything but unreserved characters and `/`. Decoding accepts any valid
//! `file:` spelling and yields native paths with an uppercase drive letter, like the Files tab's.

use std::path::{Path, PathBuf};

fn encode_into(out: &mut String, text: &str) {
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~' | b'/') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
}

/// `C:` (any case) at the start of `s`.
fn drive_letter(s: &str) -> Option<char> {
    let mut chars = s.chars();
    let letter = chars.next().filter(char::is_ascii_alphabetic)?;
    (chars.next() == Some(':')).then_some(letter)
}

/// `file:` URI of an absolute path (drive or UNC on Windows).
pub fn from_path(path: &Path) -> String {
    let s = path.to_string_lossy().replace('\\', "/");
    let mut out = String::from("file://");
    if let Some(unc) = s.strip_prefix("//") {
        let (host, rest) = unc.split_once('/').unwrap_or((unc, ""));
        encode_into(&mut out, host);
        out.push('/');
        encode_into(&mut out, rest);
    } else if let Some(letter) = drive_letter(&s) {
        out.push('/');
        out.push(letter.to_ascii_lowercase());
        out.push_str("%3A");
        encode_into(&mut out, &s[2..]);
    } else {
        if !s.starts_with('/') {
            out.push('/');
        }
        encode_into(&mut out, &s);
    }
    out
}

fn hex(byte: u8) -> Option<u8> {
    (byte as char).to_digit(16).map(|d| d as u8)
}

fn percent_decode(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hi = hex(*bytes.get(i + 1)?)?;
            let lo = hex(*bytes.get(i + 2)?)?;
            out.push(hi << 4 | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Native form of a `/`-separated absolute path (`c:/x/y.ts`, as tsserver reports files):
/// backslashes and an uppercase drive letter.
pub fn native_path(path: &str) -> PathBuf {
    let mut s = path.replace('/', "\\");
    if let Some(letter) = drive_letter(&s) {
        s.replace_range(..1, &letter.to_ascii_uppercase().to_string());
    }
    PathBuf::from(s)
}

/// Absolute path of a `file:` URI; `None` for other schemes (Roslyn's source-generated or
/// metadata documents) and malformed URIs.
pub fn to_path(uri: &str) -> Option<PathBuf> {
    let scheme_end = uri.find(':')?;
    if !uri[..scheme_end].eq_ignore_ascii_case("file") {
        return None;
    }
    let rest = &uri[scheme_end + 1..];
    let rest = rest.split(['?', '#']).next().unwrap_or_default();
    let (authority, path) = match rest.strip_prefix("//") {
        Some(after) => match after.find('/') {
            Some(slash) => (&after[..slash], &after[slash..]),
            None => (after, ""),
        },
        None => ("", rest),
    };
    let authority = percent_decode(authority)?;
    let path = percent_decode(path)?;
    if !authority.is_empty() && !authority.eq_ignore_ascii_case("localhost") {
        return Some(PathBuf::from(format!(
            r"\\{authority}{}",
            path.replace('/', "\\")
        )));
    }
    let trimmed = path.strip_prefix('/').unwrap_or(&path);
    if drive_letter(trimmed).is_some() {
        return Some(native_path(trimmed));
    }
    if path.is_empty() {
        return None;
    }
    Some(PathBuf::from(path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drive_paths_round_trip_with_spaces_and_unicode() {
        let path = Path::new(r"C:\Users\Jöhn Doe\my project\src\a#b%c.ts");
        let uri = from_path(path);
        assert_eq!(
            uri,
            "file:///c%3A/Users/J%C3%B6hn%20Doe/my%20project/src/a%23b%25c.ts"
        );
        assert_eq!(to_path(&uri).unwrap(), path);
    }

    #[test]
    fn decodes_other_spellings_to_native_paths() {
        assert_eq!(
            to_path("file:///C:/a%20b/c.cs").unwrap(),
            PathBuf::from(r"C:\a b\c.cs")
        );
        assert_eq!(
            to_path("FILE:///d%3a/x/%E6%97%A5%E6%9C%AC.ts").unwrap(),
            PathBuf::from(r"D:\x\日本.ts")
        );
        assert_eq!(
            to_path("file://localhost/c:/x.ts").unwrap(),
            PathBuf::from(r"C:\x.ts")
        );
    }

    #[test]
    fn unc_paths_round_trip() {
        let path = Path::new(r"\\server\share\dir\f.ts");
        let uri = from_path(path);
        assert_eq!(uri, "file://server/share/dir/f.ts");
        assert_eq!(to_path(&uri).unwrap(), path);
    }

    #[test]
    fn rejects_non_file_and_malformed_uris() {
        assert!(to_path("roslyn-source-generated://proj/Gen.cs").is_none());
        assert!(to_path("csharp:/metadata/System.String.cs").is_none());
        assert!(to_path("file:///c:/bad%zz").is_none());
        assert!(to_path("file:///c:/bad%FF").is_none());
    }

    #[test]
    fn tsserver_paths_become_native() {
        assert_eq!(
            native_path("c:/repo/src/a b.ts"),
            PathBuf::from(r"C:\repo\src\a b.ts")
        );
    }
}
