//! Case-insensitive literal matching over the same display fields as inspection.
//! A one-shot search retains hits only. The optional index keeps each field
//! separately, so a match can cross pages but never cross field boundaries.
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
    end: usize,
}
pub struct Search {
    limit: usize,
    data: Vec<u8>,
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
            data: vec![],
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
            if self.data.len() + lower.len() + reserve > self.limit {
                return Err(Error::Limit);
            }
            self.data.extend_from_slice(lower.as_bytes());
            self.fields.push(Field {
                line,
                end: self.data.len(),
            });
        }
        Ok(())
    }
    pub fn finish(self) -> Vec<u64> {
        self.hits
    }
    pub fn find(&self, needle: &str, offset: usize, limit: usize) -> Matches {
        let pattern = needle.to_lowercase();
        let search = Finder::new(&pattern);
        let mut result = Matches::default();
        let mut start = 0;
        let mut previous = 0;
        for field in &self.fields {
            if field.line != previous && search.find(&self.data[start..field.end]).is_some() {
                previous = field.line;
                if result.total >= offset && result.lines.len() < limit {
                    result.lines.push(field.line)
                }
                result.total += 1;
            }
            start = field.end;
        }
        result
    }
}
#[cfg(test)]
mod tests {
    use super::*;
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
