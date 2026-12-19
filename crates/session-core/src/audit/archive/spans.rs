//! Reduce large inline data before rule evaluation. The reader already
//! checked every byte after the 96-byte prefix and the closing quote.
//! No file handles, attachments or original lines are kept in the scan.
use super::{Options, Projection, Scanner, media_text};
use crate::{Error, Location, Record};
use serde::Serialize;
use std::fmt::Write;

#[derive(Serialize)]
pub struct Scanned {
    #[serde(flatten)]
    pub location: Location,
    pub row: Projection,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history: Option<(u64, u64)>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diagnostic: Option<&'static str>,
}

fn candidate(row: &Record) -> bool {
    match (row.kind.as_deref(), row.payload_type()) {
        (Some("compacted"), _) => true,
        (Some("response_item"), Some("message")) => row.role() != Some("developer"),
        (Some("response_item"), Some(sub)) => sub.ends_with("_output"),
        _ => false,
    }
}

fn image_at(text: &str, at: usize) -> Option<&str> {
    let before = text
        .as_bytes()
        .get(..at)?
        .strip_suffix(b"\"")?
        .trim_ascii_end()
        .strip_suffix(b":")?
        .trim_ascii_end()
        .strip_suffix(b"\"image_url\"")?;
    if before.ends_with(b"\\") {
        return None;
    }
    let head = text.as_bytes().get(at..at + 96)?;
    let n = memchr::memchr(b',', head)?;
    let mime = str::from_utf8(&head[..n])
        .ok()?
        .strip_prefix("data:")?
        .strip_suffix(";base64")?;
    let sub = mime.strip_prefix("image/")?;
    if !(1..=64).contains(&sub.len())
        || !sub
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'+' | b'.' | b'-'))
        || !media_text(&head[n + 1..])
    {
        return None;
    }
    Some(mime)
}

fn project_images(row: &Record, source: &str) -> Option<(String, Options)> {
    if row.media_ranges.is_empty() || source.len() < 65536 || !candidate(row) {
        return None;
    }
    let mut small = String::new();
    let mut settings = Options::default();
    let mut from = 0;
    let local = |offset: u64| usize::try_from(offset.checked_sub(row.location.byte_start)?).ok();
    for &(start, end) in &row.media_ranges {
        let (start, end) = (local(start)?, local(end)?);
        let Some(mime) = image_at(source, start) else {
            continue;
        };
        let prefix = source.get(from..start)?;
        if prefix.contains(r"\u0000") {
            return None;
        }
        small.push_str(prefix);
        write!(&mut small, r"\u0000{}", settings.images.len()).ok()?;
        settings.images.push((mime.into(), end - start));
        from = end;
    }
    if from == 0 {
        return None;
    }
    let tail = source.get(from..)?;
    // A user-supplied escaped NUL might collide with a placeholder. Parse
    // the untouched source instead even when the collision appears later.
    if tail.contains(r"\u0000") {
        return None;
    }
    small.push_str(tail);
    Some((small, settings))
}

impl Scanner {
    pub(crate) fn row(&mut self, header: &Record, source: Option<&str>) -> Result<Scanned, Error> {
        let location = header.location;
        let size = location.byte_end - location.byte_start;
        let seq = u32::try_from(location.sequence).map_err(|_| Error::Limit)?;
        let row =
            if let Some((text, settings)) = source.and_then(|text| project_images(header, text)) {
                self.project(Some(&text), seq, size, &settings)?
            } else {
                self.project(source, seq, size, &Options::default())?
            };
        Ok(Scanned {
            row,
            location,
            history: header.history,
            diagnostic: header.diagnostic,
        })
    }
}
