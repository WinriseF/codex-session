//! Reassemble only split records after the reader has validated their
//! location. Keep absolute offsets in u64 even on wasm32. A single long
//! ignored line must not exhaust the body budget of the following record.
use crate::{Error, Location};

#[derive(Default)]
pub(crate) struct Fragments {
    start: u64,
    offset: u64,
    omitted: u64,
    tail: Vec<u8>,
}

impl Fragments {
    fn add(&mut self, bytes: &[u8], max: usize) -> Result<(), Error> {
        let total = self
            .tail
            .len()
            .checked_add(bytes.len())
            .ok_or(Error::Limit)?;
        if total > max + 4 {
            // Waiting for a header. Oversized unselected rows remain legal.
            // A selected one will be rejected using its original byte span.
            return Ok(());
        }
        if total > self.tail.capacity() {
            let target = total
                .max(self.tail.capacity().saturating_mul(2))
                .min(max + 4);
            self.tail
                .try_reserve_exact(target - self.tail.len())
                .map_err(|_| Error::Limit)?;
        }
        self.tail.extend_from_slice(bytes);
        Ok(())
    }

    /// The only selected record permitted to start on a previous page is
    /// the first one. Borrow all other slices directly from this input page.
    pub(crate) fn record<'a>(
        &'a mut self,
        page: &'a [u8],
        loc: Location,
        max: usize,
    ) -> Result<&'a [u8], Error> {
        let size = loc
            .byte_end
            .checked_sub(loc.byte_start)
            .ok_or(Error::Limit)?;
        if size > max as u64 {
            return Err(Error::Limit);
        }
        if loc.byte_start >= self.offset {
            let start = usize::try_from(loc.byte_start - self.offset).map_err(|_| Error::Limit)?;
            return page
                .get(start..)
                .and_then(|rest| rest.get(..size as usize))
                .ok_or(Error::Limit);
        }
        // The BOM, and a CR split from its LF, are outside the selected
        // span. Omitted fragments are always inside validated string data.
        let start = loc.byte_start.checked_sub(self.start).ok_or(Error::Limit)?;
        let size = size.checked_sub(self.omitted).ok_or(Error::Limit)?;
        let end = loc.byte_end.saturating_sub(self.offset);
        if start > 3 || end > page.len() as u64 {
            return Err(Error::Limit);
        }
        self.add(&page[..end as usize], max)?;
        self.tail
            .get(start as usize..(start + size) as usize)
            .ok_or(Error::Limit)
    }

    /// Advance once per input page, including pages without records.
    pub(crate) fn advance(
        &mut self,
        page: &[u8],
        last_end: Option<u64>,
        history: bool,
        max: usize,
    ) -> Result<(), Error> {
        let offset = self.offset;
        self.offset += page.len() as u64;
        if history {
            if last_end.is_some() {
                return Err(Error::Limit);
            }
            self.omitted += page.len() as u64;
            return Ok(());
        }
        let mut start = 0;
        if let Some(end) = last_end {
            if end < offset || end > self.offset {
                return Err(Error::Limit);
            }
            self.start = end;
            self.omitted = 0;
            self.tail.clear();
            start = (end - offset) as usize;
        }
        // Blank lines emit no header. Once the open line exceeds BOM + CR
        // it cannot be blank, so don't rescan a large string for newlines.
        if offset.saturating_sub(self.start) <= 4
            && let Some(lf) = memchr::memrchr(b'\n', &page[start..])
        {
            start += lf + 1;
            self.start = offset + start as u64;
            self.tail.clear();
        }
        if self.offset - self.start - self.omitted <= (max + 4) as u64 {
            self.add(&page[start..], max)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Reader;

    #[test]
    fn exact_ranges_across_split_bom_crlf_empty_lines_and_unterminated_data() {
        let bytes =
            "\u{feff}{\"type\":\"例\"}\r\n\r\n\nbad\n{\"type\":\"🦀\"}\r\n{\"type\":\"end\"}"
                .as_bytes();
        for width in 1..=bytes.len() {
            let mut reader = Reader::index_only();
            let mut stream = Fragments::default();
            let mut count = 0;
            let mut consume = |page: &[u8], rows: Vec<Location>| {
                for loc in &rows {
                    let raw = stream.record(page, *loc, 64).unwrap();
                    assert_eq!(raw, &bytes[loc.byte_start as usize..loc.byte_end as usize]);
                    count += 1;
                }
                stream
                    .advance(page, rows.last().map(|r| r.line_end), false, 64)
                    .unwrap()
            };
            for chunk in bytes.chunks(width) {
                let mut rows = vec![];
                reader.push(chunk, |r| rows.push(r.location));
                consume(chunk, rows);
            }
            let mut rows = vec![];
            reader.finish(|r| rows.push(r.location));
            consume(&[], rows);
            assert_eq!(count, 4);
        }
    }

    #[test]
    fn ignored_bytes_count_towards_the_actual_record_limit() {
        let mut stream = Fragments::default();
        let loc = Location {
            line: 1,
            sequence: 1,
            byte_start: 0,
            byte_end: 14,
            line_end: 15,
        };
        stream.advance(b"{\"", None, false, 14).unwrap();
        stream.advance(b"12345678", None, true, 14).unwrap();
        assert_eq!(stream.record(b"\":0}\n", loc, 13), Err(Error::Limit));
        assert_eq!(stream.record(b"\":0}\n", loc, 14).unwrap(), b"{\"\":0}");
    }
}
