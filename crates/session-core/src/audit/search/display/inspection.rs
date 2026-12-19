//! Aggregate the ordered references of one selected event without returning
//! full previews for every result. Budgets are in UTF-16 code units.
use super::{Field, Inspection, LIMIT, TRUNCATED, Value, attachments, body, bounded, raw_text};
use crate::{
    Error,
    text::{prefix, units},
};

pub struct Viewer {
    lines: std::vec::IntoIter<u64>,
    view: Inspection,
    output: usize,
    raw: usize,
}

fn append(target: &mut String, used: &mut usize, value: &str) {
    if *used >= LIMIT || value.is_empty() {
        return;
    }
    // Treat the separator and body as one field, even when the remaining
    // budget ends immediately after one of the newlines.
    let separator = if target.is_empty() { "" } else { "\n\n" };
    for s in [separator, value] {
        let part = prefix(s, LIMIT - *used);
        target.push_str(part);
        if part.len() != s.len() {
            target.push_str(TRUNCATED);
            *used = LIMIT;
            return;
        }
        *used += units(s);
    }
}

impl Viewer {
    pub fn new(lines: Vec<u64>) -> Self {
        Self {
            lines: lines.into_iter(),
            view: Inspection::default(),
            output: 0,
            raw: 0,
        }
    }

    /// Nested script resolution needs only the original displayed input.
    pub fn push(&mut self, source: &str) -> Result<String, Error> {
        let line = self.lines.next().ok_or(Error::Limit)?;
        let doc = Value::parse(source).ok_or(Error::Limit)?;
        let view = &mut self.view;
        attachments(&doc, &mut view.attachments);
        if self.raw < LIMIT {
            let raw = raw_text(source, &doc);
            append(&mut view.raw, &mut self.raw, &format!("L{line}\n{raw}"));
        }
        match body(&doc) {
            Some(Field::Message(text)) if view.message.is_empty() => view.message = bounded(&text),
            Some(Field::Output(text)) => append(&mut view.output, &mut self.output, &text),
            Some(Field::Input(text)) => return Ok(bounded(&text)),
            _ => {}
        }
        Ok(String::new())
    }

    /// A compaction preview is a byte prefix. Ignore only the truncated
    /// final code point and preserve replacement characters for earlier errors.
    pub fn compact(&mut self, bytes: &[u8]) -> Result<(), Error> {
        self.lines.next().ok_or(Error::Limit)?;
        let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
        let raw = &mut self.view.raw;
        raw.clear();
        let mut chunks = bytes.utf8_chunks().peekable();
        while let Some(chunk) = chunks.next() {
            raw.push_str(chunk.valid());
            if !chunk.invalid().is_empty()
                && (chunks.peek().is_some()
                    || str::from_utf8(chunk.invalid()).is_err_and(|e| e.error_len().is_some()))
            {
                raw.push('\u{fffd}');
            }
        }
        raw.push_str(TRUNCATED);
        self.raw = units(raw);
        Ok(())
    }

    pub fn finish(self) -> Result<Inspection, Error> {
        if self.lines.len() != 0 {
            return Err(Error::Limit);
        }
        Ok(self.view)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn separator_partial_character_and_empty_final_page() {
        for left in 0..=4 {
            let mut output = "x".repeat(LIMIT - left);
            let mut used = output.len();
            let before = output.len();
            append(&mut output, &mut used, "🦀");
            let suffix = match left {
                0 => String::new(),
                1 => format!("\n{TRUNCATED}"),
                2 | 3 => format!("\n\n{TRUNCATED}"),
                _ => String::from("\n\n🦀"),
            };
            assert_eq!(&output[before..], suffix);
        }
        assert!(Viewer::new(vec![2]).finish().is_err());
        assert!(Viewer::new(vec![]).finish().is_ok());
    }
    #[test]
    fn terminal_partial_utf8_is_not_a_malformed_interior_byte() {
        let mut view = Viewer::new(vec![1]);
        view.compact(b"\xef\xbb\xbfA\xe2B\xffC\xf0\x9f").unwrap();
        assert_eq!(
            view.finish().unwrap().raw,
            format!("A\u{fffd}B\u{fffd}C{TRUNCATED}")
        );
    }
}
