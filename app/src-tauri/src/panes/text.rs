//! Text detection, decoding and re-encoding that round-trips encoding and line endings.

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Encoding {
    Utf8,
    Utf8bom,
    Utf16le,
    Utf16be,
    /// Fallback for non-UTF-8 text without a BOM; every byte decodes, so it round-trips.
    Windows1252,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Eol {
    Lf,
    Crlf,
}

/// Decoded text, always `\n`-separated; `eol`/`encoding` describe the bytes on disk.
#[derive(Debug)]
pub struct Decoded {
    pub text: String,
    pub eol: Eol,
    pub encoding: Encoding,
}

/// Bytes inspected for NUL when deciding text vs binary (same window git uses).
const SNIFF_LEN: usize = 8000;

fn decode_utf16(bytes: &[u8], little_endian: bool) -> Option<String> {
    let (pairs, rest) = bytes.as_chunks::<2>();
    if !rest.is_empty() {
        return None;
    }
    let units = pairs.iter().map(|&pair| {
        if little_endian {
            u16::from_le_bytes(pair)
        } else {
            u16::from_be_bytes(pair)
        }
    });
    char::decode_utf16(units)
        .collect::<Result<String, _>>()
        .ok()
}

/// Decodes `bytes` as text, or returns `None` for binary content.
pub fn decode(bytes: &[u8]) -> Option<Decoded> {
    let (raw, encoding) = if let Some(rest) = bytes.strip_prefix(b"\xEF\xBB\xBF") {
        (String::from_utf8(rest.to_vec()).ok()?, Encoding::Utf8bom)
    } else if let Some(rest) = bytes.strip_prefix(b"\xFF\xFE") {
        (decode_utf16(rest, true)?, Encoding::Utf16le)
    } else if let Some(rest) = bytes.strip_prefix(b"\xFE\xFF") {
        (decode_utf16(rest, false)?, Encoding::Utf16be)
    } else if bytes[..bytes.len().min(SNIFF_LEN)].contains(&0) {
        return None;
    } else {
        match std::str::from_utf8(bytes) {
            Ok(text) => (text.to_owned(), Encoding::Utf8),
            Err(_) => {
                let (text, _) = encoding_rs::WINDOWS_1252.decode_without_bom_handling(bytes);
                (text.into_owned(), Encoding::Windows1252)
            }
        }
    };
    let crlf = raw.matches("\r\n").count();
    let lf = raw.matches('\n').count() - crlf;
    let eol = if crlf > 0 && crlf >= lf {
        Eol::Crlf
    } else {
        Eol::Lf
    };
    let text = if crlf > 0 {
        raw.replace("\r\n", "\n")
    } else {
        raw
    };
    Some(Decoded {
        text,
        eol,
        encoding,
    })
}

/// Encodes `\n`-separated `text` with `eol` and `encoding`. Returns the encoding actually used:
/// text that Windows-1252 cannot represent is written as UTF-8 instead of being corrupted.
pub fn encode(text: &str, eol: Eol, encoding: Encoding) -> (Vec<u8>, Encoding) {
    let normalized;
    let mut text = text;
    if text.contains("\r\n") {
        normalized = text.replace("\r\n", "\n");
        text = &normalized;
    }
    let with_eol;
    if eol == Eol::Crlf {
        with_eol = text.replace('\n', "\r\n");
        text = &with_eol;
    }
    match encoding {
        Encoding::Utf8 => (text.as_bytes().to_vec(), Encoding::Utf8),
        Encoding::Utf8bom => {
            let mut out = b"\xEF\xBB\xBF".to_vec();
            out.extend_from_slice(text.as_bytes());
            (out, Encoding::Utf8bom)
        }
        Encoding::Utf16le | Encoding::Utf16be => {
            let le = encoding == Encoding::Utf16le;
            let mut out = Vec::with_capacity(2 + text.len() * 2);
            out.extend_from_slice(if le { b"\xFF\xFE" } else { b"\xFE\xFF" });
            for unit in text.encode_utf16() {
                out.extend_from_slice(&if le {
                    unit.to_le_bytes()
                } else {
                    unit.to_be_bytes()
                });
            }
            (out, encoding)
        }
        Encoding::Windows1252 => {
            let (bytes, _, unmappable) = encoding_rs::WINDOWS_1252.encode(text);
            if unmappable {
                (text.as_bytes().to_vec(), Encoding::Utf8)
            } else {
                (bytes.into_owned(), Encoding::Windows1252)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn round_trip(bytes: &[u8]) {
        let decoded = decode(bytes).expect("text");
        let (out, _) = encode(&decoded.text, decoded.eol, decoded.encoding);
        assert_eq!(out, bytes);
    }

    #[test]
    fn round_trips_encodings_and_line_endings() {
        round_trip(b"a\nb\n");
        round_trip(b"a\r\nb\r\n");
        round_trip(b"\xEF\xBB\xBFa\r\nb");
        round_trip(b"\xFF\xFEa\x00\r\x00\n\x00");
        round_trip(b"\xFE\xFF\x00a\x00\n");
        round_trip(b"caf\xE9\r\n\x81\x8D");
    }

    #[test]
    fn detects_binary_and_eol() {
        assert!(decode(b"\x89PNG\r\n\x1a\n\x00\x00").is_none());
        let d = decode(b"x\r\ny\r\nz\n").unwrap();
        assert_eq!((d.eol, d.text.as_str()), (Eol::Crlf, "x\ny\nz\n"));
        assert_eq!(decode(b"x\ny\n").unwrap().eol, Eol::Lf);
    }

    #[test]
    fn windows1252_falls_back_to_utf8_when_unmappable() {
        let (bytes, enc) = encode("\u{4e2d}", Eol::Lf, Encoding::Windows1252);
        assert_eq!(enc, Encoding::Utf8);
        assert_eq!(bytes, "\u{4e2d}".as_bytes());
    }
}
