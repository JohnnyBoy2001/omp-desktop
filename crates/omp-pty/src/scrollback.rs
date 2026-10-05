//! Byte ring buffer holding the most recent PTY output.

use std::collections::VecDeque;

/// Fixed-capacity byte ring: keeps the newest `capacity` bytes written.
#[derive(Debug)]
pub struct Scrollback {
    buf: VecDeque<u8>,
    capacity: usize,
    /// Total bytes ever pushed (including evicted ones).
    total: u64,
}

impl Scrollback {
    pub fn new(capacity: usize) -> Self {
        Self {
            // Grow on demand: most PTYs never fill their ring, and idle host RAM matters.
            buf: VecDeque::with_capacity(capacity.min(64 * 1024)),
            capacity,
            total: 0,
        }
    }

    pub fn capacity(&self) -> usize {
        self.capacity
    }

    pub fn len(&self) -> usize {
        self.buf.len()
    }

    pub fn is_empty(&self) -> bool {
        self.buf.is_empty()
    }

    /// Total bytes ever written; `total() - len()` bytes have been evicted.
    pub fn total(&self) -> u64 {
        self.total
    }

    pub fn push(&mut self, data: &[u8]) {
        self.total += data.len() as u64;
        if self.capacity == 0 {
            return;
        }
        if data.len() >= self.capacity {
            self.buf.clear();
            self.buf.extend(&data[data.len() - self.capacity..]);
            return;
        }
        let overflow = (self.buf.len() + data.len()).saturating_sub(self.capacity);
        self.buf.drain(..overflow);
        self.buf.extend(data);
    }

    /// Contiguous copy of the retained bytes, oldest first.
    pub fn snapshot(&self) -> Vec<u8> {
        let (a, b) = self.buf.as_slices();
        let mut out = Vec::with_capacity(a.len() + b.len());
        out.extend_from_slice(a);
        out.extend_from_slice(b);
        out
    }
}

#[cfg(test)]
mod tests {
    use super::Scrollback;

    #[test]
    fn keeps_everything_below_capacity() {
        let mut sb = Scrollback::new(8);
        sb.push(b"abc");
        sb.push(b"de");
        assert_eq!(sb.snapshot(), b"abcde");
        assert_eq!(sb.total(), 5);
    }

    #[test]
    fn exactly_full_is_not_truncated() {
        let mut sb = Scrollback::new(4);
        sb.push(b"ab");
        sb.push(b"cd");
        assert_eq!(sb.snapshot(), b"abcd");
        assert_eq!(sb.len(), 4);
    }

    #[test]
    fn evicts_oldest_one_byte_over() {
        let mut sb = Scrollback::new(4);
        sb.push(b"abcd");
        sb.push(b"e");
        assert_eq!(sb.snapshot(), b"bcde");
        assert_eq!(sb.total(), 5);
    }

    #[test]
    fn chunk_larger_than_capacity_keeps_tail() {
        let mut sb = Scrollback::new(4);
        sb.push(b"xy");
        sb.push(b"0123456789");
        assert_eq!(sb.snapshot(), b"6789");
        assert_eq!(sb.total(), 12);
    }

    #[test]
    fn chunk_equal_to_capacity_replaces_all() {
        let mut sb = Scrollback::new(4);
        sb.push(b"xy");
        sb.push(b"wxyz");
        assert_eq!(sb.snapshot(), b"wxyz");
    }

    #[test]
    fn wraparound_snapshot_is_contiguous_and_ordered() {
        let mut sb = Scrollback::new(5);
        for chunk in [&b"123"[..], b"45", b"67", b"8", b"9ab"] {
            sb.push(chunk);
        }
        assert_eq!(sb.snapshot(), b"789ab");
        assert_eq!(sb.len(), 5);
    }

    #[test]
    fn zero_capacity_retains_nothing() {
        let mut sb = Scrollback::new(0);
        sb.push(b"abc");
        assert!(sb.is_empty());
        assert_eq!(sb.total(), 3);
    }

    #[test]
    fn empty_push_is_noop() {
        let mut sb = Scrollback::new(3);
        sb.push(b"abc");
        sb.push(b"");
        assert_eq!(sb.snapshot(), b"abc");
    }
}
