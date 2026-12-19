//! Case-insensitive literal matching over the same display fields as inspection.
//! A one-shot search retains hits only. The optional index keeps each field
//! separately, so a match can cross pages but never cross field boundaries.
pub mod conversation;
pub mod directory;
pub mod display;
mod lines;
use crate::{Error, MAX_SAFE};
use memchr::memmem::Finder;
use serde::Serialize;

const MAX_BYTES: usize = 512 * 1024 * 1024;
#[derive(Default, Serialize)]
pub struct Matches {
    total: usize,
    lines: Vec<u64>,
}
struct Field {
    line: u64,
    text: Box<[u8]>,
}
// Each bit represents a group of complete fields. Intersect the posting
// lists before verifying candidates with memmem. Hash collisions only add work.
const SLOTS: usize = 8192;
fn slot(t: &[u8]) -> usize {
    let n = u32::from_le_bytes([t[0], t[1], t[2], 0]);
    (n.wrapping_mul(0x9e3779b1) >> 19) as usize
}
struct Trigrams {
    ends: Vec<usize>,
    postings: Vec<u64>,
}
impl Trigrams {
    fn build(fields: &[Field], budget: usize) -> Option<Self> {
        let mut ends = Vec::new();
        let mut bytes = 0;
        for (i, field) in fields.iter().enumerate() {
            bytes += field.text.len();
            if bytes >= 8192 || i + 1 == fields.len() {
                ends.push(i + 1);
                bytes = 0;
            }
        }
        let size = ends.len().div_ceil(64) * SLOTS;
        if size * 8 + ends.capacity() * size_of::<usize>() > budget {
            return None;
        }
        let mut postings = vec![0; size];
        let mut start = 0;
        for (i, &end) in ends.iter().enumerate() {
            let page = &mut postings[i / 64 * SLOTS..][..SLOTS];
            for field in &fields[start..end] {
                for t in field.text.windows(3) {
                    page[slot(t)] |= 1u64 << (i % 64);
                }
            }
            start = end;
        }
        Some(Self { ends, postings })
    }
    fn candidates(&self, pattern: &[u8], mut visit: impl FnMut(std::ops::Range<usize>)) {
        // Cap work for very long input. Checking a subset is conservative.
        let mut slots = [0; 12];
        let n = (pattern.len() - 2).min(slots.len());
        for (i, s) in slots[..n].iter_mut().enumerate() {
            let offset = i * (pattern.len() - 3) / (n - 1).max(1);
            *s = slot(&pattern[offset..]);
        }
        for (page, block) in self.postings.as_chunks::<SLOTS>().0.iter().enumerate() {
            let mut bits = u64::MAX;
            for &key in &slots[..n] {
                bits &= block[key];
                if bits == 0 {
                    break;
                }
            }
            while bits != 0 {
                let group = page * 64 + bits.trailing_zeros() as usize;
                let start = if group == 0 { 0 } else { self.ends[group - 1] };
                visit(start..self.ends[group]);
                bits &= bits - 1;
            }
        }
    }
}

pub struct Search {
    index: Option<Trigrams>,
    limit: usize,
    bytes: usize,
    fields: Vec<Field>,
    finder: Option<Finder<'static>>,
    hits: Vec<u64>,
    pending: Vec<u8>,
}
impl Search {
    pub fn new(limit: usize, query: Option<String>) -> Result<Self, Error> {
        if limit > MAX_BYTES {
            return Err(Error::Limit);
        }
        Ok(Self {
            limit,
            index: None,
            bytes: 0,
            fields: vec![],
            pending: vec![],
            hits: vec![],
            finder: query.map(|s| Finder::new(&s.to_lowercase()).into_owned()),
        })
    }
    pub fn push(&mut self, line: u64, bytes: &[u8], last: bool) -> Result<(), Error> {
        if line == 0 || line > MAX_SAFE || self.pending.len() + bytes.len() > self.limit {
            return Err(Error::Limit);
        }
        if !last {
            self.pending.extend_from_slice(bytes);
            return Ok(());
        }
        let mut pending = std::mem::take(&mut self.pending);
        let raw = if pending.is_empty() {
            bytes
        } else {
            pending.extend_from_slice(bytes);
            &pending
        };
        let text = str::from_utf8(raw).map_err(|_| Error::Limit)?;
        let lower = text.to_lowercase();
        if let Some(finder) = &self.finder {
            if self.hits.last() != Some(&line) && finder.find(lower.as_bytes()).is_some() {
                self.hits.push(line);
            }
        } else {
            let reserve = (self.fields.len() + 1) * std::mem::size_of::<Field>();
            if self.bytes + lower.len() + reserve > self.limit {
                return Err(Error::Limit);
            }
            self.index = None;
            self.bytes += lower.len();
            self.fields.push(Field {
                line,
                text: lower.into_bytes().into_boxed_slice(),
            });
        }
        Ok(())
    }
    /// Build only when there is sufficient unused space within the caller's budget.
    pub fn index(&mut self) -> bool {
        if self.bytes >= 256 * 1024 && self.index.is_none() {
            let remaining = self.limit - self.bytes - self.fields.len() * size_of::<Field>();
            self.index = Trigrams::build(&self.fields, remaining);
        }
        self.index.is_some()
    }
    pub fn finish(self) -> Vec<u64> {
        self.hits
    }
    pub fn find(&self, needle: &str, offset: usize, limit: usize) -> Matches {
        let pattern = needle.to_lowercase();
        let search = Finder::new(&pattern);
        let mut result = Matches::default();
        let mut previous = 0;
        let mut visit = |range: std::ops::Range<usize>| {
            for field in &self.fields[range] {
                if field.line != previous && search.find(&field.text).is_some() {
                    previous = field.line;
                    if result.total >= offset && result.lines.len() < limit {
                        result.lines.push(field.line)
                    }
                    result.total += 1;
                }
            }
        };
        if let Some(index) = &self.index
            && pattern.len() >= 3
        {
            index.candidates(pattern.as_bytes(), visit)
        } else {
            visit(0..self.fields.len())
        }
        result
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn trigram_candidates_match_linear_order_and_pagination() {
        let mut search = Search::new(4 * 1024 * 1024, None).unwrap();
        for i in 1..=2000 {
            let mut s = "AbC".repeat(340);
            if i % 11 == 0 {
                s.push_str("Hello🌳中文")
            };
            search.push(i, s.as_bytes(), true).unwrap();
            search.push(i, b"HELLO", true).unwrap();
        }
        let q = [
            "",
            "a",
            "ab",
            "abc",
            "lo🌳",
            "🌳中文",
            "HELLO",
            "hellohello",
            "missing",
            "Cabcabcabcabcabcabcabcabc",
        ];
        let results = q.map(|s| search.find(s, 3, 47));
        assert!(search.index());
        for (s, expected) in q.into_iter().zip(results) {
            let r = search.find(s, 3, 47);
            assert_eq!((r.total, r.lines), (expected.total, expected.lines));
        }
        search.push(2001, b"missing", true).unwrap();
        assert_eq!(search.find("missing", 0, 1).lines, [2001]);
    }

    #[test]
    fn unicode_split_and_distinct_fields() {
        for q in [None, Some("a中".into())] {
            let mut index = Search::new(1024, q.clone()).unwrap();
            for b in "A中".as_bytes() {
                index.push(1, &[*b], false).unwrap()
            }
            index.push(1, b"", true).unwrap();
            index.push(1, "a中".as_bytes(), true).unwrap();
            index.push(3, "a中".as_bytes(), true).unwrap();
            if q.is_none() {
                assert_eq!(index.find("A中", 1, 1).lines, [3]);
                assert_eq!(index.find("中a", 0, 10).total, 0);
            } else {
                assert_eq!(index.finish(), vec![1, 3])
            }
        }
    }
}
