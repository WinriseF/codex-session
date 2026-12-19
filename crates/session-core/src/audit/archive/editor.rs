//! Selective edits of large image rows. Keep the JSON and source spans,
//! never another copy of a complete projected image. A late invalid byte
//! invalidates the entire projection; the host still owns the original.
use super::{Options, edit, media_text, spans::image_at};
use crate::Error;
use memchr::{memchr, memmem};
use serde::Serialize;

const URL: &[u8] = b"data:image/";
const MARKER: &str = r"\u0000";
const MIN: usize = 4096;

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "ArchivePart"))]
#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum Part {
    Text(String),
    Source(usize, usize),
}
#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "ArchiveEdit"))]
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Edit {
    Retry,
    Unchanged,
    Parts(Vec<Part>),
}

#[derive(Default)]
pub struct Editor {
    data: Vec<u8>,
    read: usize,
    at: usize,
    open: Option<(usize, String)>,
    images: Vec<(String, usize)>,
    spans: Vec<(usize, usize)>,
    retry: bool,
}

impl Editor {
    pub fn push(&mut self, bytes: &[u8]) -> Result<(), Error> {
        self.read = self.read.checked_add(bytes.len()).ok_or(Error::Limit)?;
        if self.read > 512 << 20 {
            return Err(Error::Limit);
        }
        if self.retry {
            return Ok(());
        }
        self.data.extend_from_slice(bytes);
        loop {
            if self.open.is_none() {
                let Some(next) = memmem::find(&self.data[self.at..], URL) else {
                    // Preserve split prefixes and never rescan earlier placeholders.
                    self.at = self.at.max(self.data.len().saturating_sub(URL.len() - 1));
                    return Ok(());
                };
                self.at += next;
                if self.data.len() - self.at < MIN {
                    return Ok(());
                }
                let Some(mime) = image_at(&self.data, self.at) else {
                    self.at += URL.len();
                    continue;
                };
                if !media_text(&self.data[self.at + 96..self.at + MIN]) {
                    self.at += URL.len();
                    continue;
                }
                self.open = Some((self.read - (self.data.len() - self.at), mime.to_owned()));
                // The prefix and first MIN bytes have been checked. Only
                // the remaining base64 alphabet is allowed up to the quote.
                self.data.drain(self.at..self.at + MIN);
            }
            let rest = &self.data[self.at..];
            let end = memchr(b'"', rest);
            if !media_text(&rest[..end.unwrap_or(rest.len())]) {
                self.retry = true;
                self.data = vec![];
                return Ok(());
            }
            let Some(n) = end else {
                self.data.truncate(self.at);
                return Ok(());
            };
            let (start, mime) = self.open.take().ok_or(Error::Limit)?;
            let stop = self.read - (rest.len() - n);
            let marker = format!("{MARKER}{}", self.spans.len());
            self.data.splice(self.at..self.at + n, marker.bytes());
            self.at += marker.len() + 1;
            self.spans.push((start, stop));
            self.images.push((mime, stop - start));
        }
    }

    pub fn finish(self, mut settings: Options) -> Result<Edit, Error> {
        if self.retry
            || self.open.is_some()
            || memmem::find_iter(&self.data, MARKER.as_bytes()).count() != self.spans.len()
        {
            return Ok(Edit::Retry);
        }
        settings.images = self.images;
        let source = str::from_utf8(&self.data).map_err(|_| Error::Limit)?;
        let Some(text) = edit(source, &settings)? else {
            return Ok(Edit::Unchanged);
        };
        if self.spans.is_empty() {
            return Ok(Edit::Parts(vec![Part::Text(text)]));
        }
        // The transformed JSON may reorder, skip or retain any subset of
        // the original fields. Reconnect by marker, never by output ordinal.
        let mut parts = Vec::new();
        let mut cursor = 0;
        for (i, _) in text.match_indices(MARKER) {
            let tail = &text[i + MARKER.len()..];
            let Some((digits, _)) = tail.split_once('"') else {
                return Ok(Edit::Retry);
            };
            let Some(&(start, end)) = digits.parse::<usize>().ok().and_then(|n| self.spans.get(n))
            else {
                return Ok(Edit::Retry);
            };
            if !text[..i].ends_with('"') {
                return Ok(Edit::Retry);
            }
            parts.push(Part::Text(text[cursor..i].to_owned()));
            parts.push(Part::Source(start, end));
            cursor = i + MARKER.len() + digits.len();
        }
        parts.push(Part::Text(text[cursor..].to_owned()));
        Ok(Edit::Parts(parts))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audit::archive::Rule;
    use serde_json::json;

    fn input(note: &str) -> String {
        let image = |ch: &str| format!("data:image/png;base64,{}", ch.repeat(9007));
        json!({"type":"compacted","payload":{
            "note":note,
            "replacement_history":[{"image_url":image("A")},{"image_url":image("B")}],
            "tail":{"image_url":image("C")}
        }})
        .to_string()
    }

    fn project(raw: &str, chunk: usize, settings: Options) -> Edit {
        let mut editor = Editor::default();
        for page in raw.as_bytes().chunks(chunk) {
            editor.push(page).unwrap();
        }
        editor.finish(settings).unwrap()
    }

    #[test]
    fn projected_and_whole_edits_are_byte_exact_across_boundaries() {
        let raw = input("中文🌱");
        for n in [1, 2, 13, 95, 96, 97, 4095, 4096, 4097, 12810, 65536] {
            for rules in [
                vec![Rule::InlineMedia],
                vec![Rule::CompactionHistory],
                vec![Rule::CompactionHistory, Rule::InlineMedia],
            ] {
                let options = || {
                    serde_json::from_value::<Options>(json!({"rules": rules, "keep":[1,2]}))
                        .unwrap()
                };
                let expected = edit(&raw, &options()).unwrap().unwrap();
                let Edit::Parts(parts) = project(&raw, n, options()) else {
                    panic!("expected a slice plan for {n}")
                };
                let mut actual = String::new();
                let mut kept = 0;
                for part in parts {
                    match part {
                        Part::Text(t) => actual.push_str(&t),
                        Part::Source(start, end) => {
                            actual.push_str(&raw[start..end]);
                            kept += 1;
                        }
                    }
                }
                assert!(kept > 0);
                assert_eq!(actual, expected);
            }
        }
    }

    #[test]
    fn ambiguous_or_damaged_projection_requires_original_bytes() {
        for text in [
            input("\0x"),
            input("\\u00000"),
            input("").replacen("AAAAA\"", "AAAA!\"", 1),
            input("").replacen("AAAAA\"", "AAAA\\n\"", 1),
        ] {
            assert!(matches!(
                project(&text, 407, Options::default()),
                Edit::Retry
            ));
        }
        assert!(matches!(
            project(&input("hello"), 2000, Options::default()),
            Edit::Unchanged
        ));
    }
}
