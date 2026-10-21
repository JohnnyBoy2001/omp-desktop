//! Streaming detector for terminal *queries* in PTY output, plus a headless responder.
//!
//! A real emulator (xterm.js) answers these when attached. A host-owned PTY with no emulator
//! attached must answer the ones a client blocks on, or startup stalls (ConPTY created with
//! `PSEUDOCONSOLE_INHERIT_CURSOR` — which `portable-pty` always uses — emits `CSI 6n` and holds
//! all client output until a cursor-position report arrives).

/// A query recognized in the output stream.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum TermQuery {
    /// `CSI 6 n` cursor position report request.
    CursorPosition,
    /// `CSI 5 n` operating status.
    Status,
    /// `CSI c` / `CSI 0 c` primary device attributes.
    PrimaryDeviceAttributes,
    /// `CSI > c` secondary device attributes.
    SecondaryDeviceAttributes,
    /// `CSI ? u` kitty keyboard flags query.
    KittyKeyboard,
    /// `CSI > q` XTVERSION.
    XtVersion,
    /// `CSI ? Pn $ p` DEC private mode query.
    DecPrivateMode(u32),
    /// `CSI Pn t` window/cell size reports (14/16/18).
    WindowReport(u32),
    /// `OSC Pn ; ?` dynamic color query (10 fg, 11 bg, 12 cursor).
    OscColor(u32),
}

/// Incremental scanner that tolerates queries split across read chunks.
#[derive(Debug, Default)]
pub struct QueryScanner {
    pending: Vec<u8>,
}

/// Escape sequences longer than this are not queries; drop the partial state.
const MAX_PENDING: usize = 512;

impl QueryScanner {
    pub fn new() -> Self {
        Self::default()
    }

    /// Scan one output chunk, appending recognized queries to `out` in stream order.
    pub fn scan(&mut self, chunk: &[u8], out: &mut Vec<TermQuery>) {
        if self.pending.is_empty() {
            let consumed = scan_buf(chunk, out);
            if consumed < chunk.len() {
                self.pending.extend_from_slice(&chunk[consumed..]);
            }
        } else {
            self.pending.extend_from_slice(chunk);
            let buf = std::mem::take(&mut self.pending);
            let consumed = scan_buf(&buf, out);
            if consumed < buf.len() {
                self.pending.extend_from_slice(&buf[consumed..]);
            }
        }
        if self.pending.len() > MAX_PENDING {
            self.pending.clear();
        }
    }
}

/// Returns the number of bytes fully processed; the rest is an incomplete escape sequence.
fn scan_buf(buf: &[u8], out: &mut Vec<TermQuery>) -> usize {
    let mut i = 0;
    while i < buf.len() {
        let Some(off) = memchr_esc(&buf[i..]) else {
            return buf.len();
        };
        let start = i + off;
        match parse_escape(&buf[start..]) {
            Parse::Incomplete => return start,
            Parse::Done { len, query } => {
                if let Some(q) = query {
                    out.push(q);
                }
                i = start + len;
            }
        }
    }
    buf.len()
}

fn memchr_esc(buf: &[u8]) -> Option<usize> {
    buf.iter().position(|&b| b == 0x1b)
}

enum Parse {
    Incomplete,
    Done {
        len: usize,
        query: Option<TermQuery>,
    },
}

fn parse_escape(buf: &[u8]) -> Parse {
    debug_assert_eq!(buf[0], 0x1b);
    let Some(&kind) = buf.get(1) else {
        return Parse::Incomplete;
    };
    match kind {
        b'[' => parse_csi(buf),
        b']' => parse_osc(buf),
        _ => Parse::Done {
            len: 2,
            query: None,
        },
    }
}

fn parse_csi(buf: &[u8]) -> Parse {
    let mut i = 2;
    let params_start = i;
    while i < buf.len() && (0x30..=0x3f).contains(&buf[i]) {
        i += 1;
    }
    let params = &buf[params_start..i];
    let inter_start = i;
    while i < buf.len() && (0x20..=0x2f).contains(&buf[i]) {
        i += 1;
    }
    let inter = &buf[inter_start..i];
    let Some(&fin) = buf.get(i) else {
        return Parse::Incomplete;
    };
    if !(0x40..=0x7e).contains(&fin) {
        // Malformed; skip the introducer only.
        return Parse::Done {
            len: 2,
            query: None,
        };
    }
    let query = match (params, inter, fin) {
        (b"6", b"", b'n') => Some(TermQuery::CursorPosition),
        (b"5", b"", b'n') => Some(TermQuery::Status),
        (b"" | b"0", b"", b'c') => Some(TermQuery::PrimaryDeviceAttributes),
        (b">" | b">0", b"", b'c') => Some(TermQuery::SecondaryDeviceAttributes),
        (b"?", b"", b'u') => Some(TermQuery::KittyKeyboard),
        (b">" | b">0", b"", b'q') => Some(TermQuery::XtVersion),
        ([b'?', rest @ ..], b"$", b'p') => parse_u32(rest).map(TermQuery::DecPrivateMode),
        (p, b"", b't') => match parse_u32(p) {
            Some(n @ (14 | 16 | 18)) => Some(TermQuery::WindowReport(n)),
            _ => None,
        },
        _ => None,
    };
    Parse::Done { len: i + 1, query }
}

fn parse_osc(buf: &[u8]) -> Parse {
    // Terminated by BEL or ST (ESC \).
    let mut i = 2;
    while i < buf.len() {
        match buf[i] {
            0x07 => return osc_done(&buf[2..i], i + 1),
            0x1b => match buf.get(i + 1) {
                None => return Parse::Incomplete,
                Some(b'\\') => return osc_done(&buf[2..i], i + 2),
                // Aborted OSC; resume scanning at this ESC.
                Some(_) => {
                    return Parse::Done {
                        len: i,
                        query: None,
                    };
                }
            },
            _ => i += 1,
        }
    }
    Parse::Incomplete
}

fn osc_done(body: &[u8], len: usize) -> Parse {
    let query = match body.iter().position(|&b| b == b';') {
        Some(semi) if &body[semi + 1..] == b"?" => match parse_u32(&body[..semi]) {
            Some(n @ 10..=12) => Some(TermQuery::OscColor(n)),
            _ => None,
        },
        _ => None,
    };
    Parse::Done { len, query }
}

fn parse_u32(digits: &[u8]) -> Option<u32> {
    if digits.is_empty() || !digits.iter().all(u8::is_ascii_digit) {
        return None;
    }
    std::str::from_utf8(digits).ok()?.parse().ok()
}

/// Reply a plain xterm-256color terminal would send, used while no emulator is attached.
///
/// Queries that a plain xterm does not answer (kitty keyboard, XTVERSION) return `None`, which
/// is the truthful "unsupported" behavior; OMP then falls back after its DA1 sentinel.
/// `cursor` is the 1-based (row, col) the host believes the cursor is at.
pub fn headless_reply(query: &TermQuery, cursor: (u16, u16)) -> Option<Vec<u8>> {
    match query {
        TermQuery::CursorPosition => Some(format!("\x1b[{};{}R", cursor.0, cursor.1).into_bytes()),
        TermQuery::Status => Some(b"\x1b[0n".to_vec()),
        // VT220-class with ANSI color, like xterm.js.
        TermQuery::PrimaryDeviceAttributes => Some(b"\x1b[?1;2c".to_vec()),
        TermQuery::SecondaryDeviceAttributes => Some(b"\x1b[>0;276;0c".to_vec()),
        // Mode not recognized.
        TermQuery::DecPrivateMode(mode) => Some(format!("\x1b[?{mode};0$y").into_bytes()),
        // Dark theme defaults matching the GUI's terminal palette.
        TermQuery::OscColor(10) => Some(b"\x1b]10;rgb:cccc/cccc/cccc\x1b\\".to_vec()),
        TermQuery::OscColor(11) => Some(b"\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\".to_vec()),
        TermQuery::OscColor(12) => Some(b"\x1b]12;rgb:cccc/cccc/cccc\x1b\\".to_vec()),
        TermQuery::OscColor(_)
        | TermQuery::KittyKeyboard
        | TermQuery::XtVersion
        | TermQuery::WindowReport(_) => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scan_all(chunks: &[&[u8]]) -> Vec<TermQuery> {
        let mut s = QueryScanner::new();
        let mut out = Vec::new();
        for c in chunks {
            s.scan(c, &mut out);
        }
        out
    }

    #[test]
    fn detects_common_queries() {
        let q = scan_all(&[b"hi\x1b[6n\x1b[?u\x1b[c\x1b[>0q\x1b]11;?\x07\x1b[?2026$p\x1b[0m"]);
        assert_eq!(
            q,
            vec![
                TermQuery::CursorPosition,
                TermQuery::KittyKeyboard,
                TermQuery::PrimaryDeviceAttributes,
                TermQuery::XtVersion,
                TermQuery::OscColor(11),
                TermQuery::DecPrivateMode(2026),
            ]
        );
    }

    #[test]
    fn handles_split_sequences() {
        let q = scan_all(&[b"abc\x1b", b"[", b"6", b"n", b"\x1b]11;", b"?\x1b", b"\\"]);
        assert_eq!(q, vec![TermQuery::CursorPosition, TermQuery::OscColor(11)]);
    }

    /// The bundled OpenConsole (vendor/conpty) starts with `CSI 1t CSI 6n CSI c CSI ?1004h CSI ?9001h` and holds all
    /// child output for about 3 s until DA1 (`CSI c`) is answered. Headless, both blocking queries must get a reply.
    #[test]
    fn openconsole_startup_queries_get_headless_replies() {
        let q = scan_all(&[b"\x1b[1t\x1b[6n\x1b[c\x1b[?1004h\x1b[?9001h"]);
        assert_eq!(
            q,
            vec![
                TermQuery::CursorPosition,
                TermQuery::PrimaryDeviceAttributes
            ]
        );
        assert_eq!(
            headless_reply(&TermQuery::CursorPosition, (1, 1)).as_deref(),
            Some(&b"\x1b[1;1R"[..])
        );
        assert_eq!(
            headless_reply(&TermQuery::PrimaryDeviceAttributes, (1, 1)).as_deref(),
            Some(&b"\x1b[?1;2c"[..])
        );
    }

    #[test]
    fn ignores_non_queries() {
        let q = scan_all(&[b"\x1b[2J\x1b[1;1H\x1b]0;title\x07\x1b[38;2;1;2;3m\x1b[?25l\x1b7"]);
        assert!(q.is_empty());
    }
}
