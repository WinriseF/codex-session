//! Framing for bounded excerpts and tool searches. Physical line numbers
//! include blank and skipped rows. An oversize record costs one flag until LF.
use memchr::memchr;
use std::borrow::Cow;

#[derive(Default)]
pub(super) struct Lines {
    fragment: Vec<u8>,
    discard: bool,
    pub number: u64,
}
impl Lines {
    pub fn skipping(&self) -> bool {
        self.discard
    }
    fn keep(&mut self, part: &[u8], limit: usize) {
        if self.discard {
            return;
        }
        if self.fragment.len() + part.len() > limit {
            self.fragment.clear();
            self.discard = true
        } else {
            self.fragment.extend_from_slice(part)
        }
    }
    pub fn read(
        &mut self,
        mut bytes: &[u8],
        limit: usize,
        mut visit: impl FnMut(u64, Option<&str>) -> bool,
    ) -> usize {
        let total = bytes.len();
        while let Some(end) = memchr(b'\n', bytes) {
            let part = &bytes[..end];
            self.number += 1;
            let more = if !self.discard && self.fragment.is_empty() {
                visit(
                    self.number,
                    (part.len() <= limit).then(|| decode(part)).as_deref(),
                )
            } else {
                self.keep(part, limit);
                self.emit(&mut visit)
            };
            bytes = &bytes[end + 1..];
            if !more {
                return total - bytes.len();
            }
        }
        self.keep(bytes, limit);
        total
    }
    pub fn finish(&mut self, mut visit: impl FnMut(u64, Option<&str>) -> bool) {
        if self.discard || !self.fragment.is_empty() {
            self.number += 1;
            self.emit(&mut visit);
        }
    }
    fn emit(&mut self, visit: &mut impl FnMut(u64, Option<&str>) -> bool) -> bool {
        let more = visit(
            self.number,
            (!self.discard).then(|| decode(&self.fragment)).as_deref(),
        );
        self.fragment.clear();
        self.discard = false;
        more
    }
}

fn decode(bytes: &[u8]) -> Cow<'_, str> {
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    match str::from_utf8(bytes) {
        Ok(text) => Cow::Borrowed(text),
        Err(_) => String::from_utf8_lossy(bytes),
    }
}
