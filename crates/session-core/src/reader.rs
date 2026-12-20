pub(crate) mod ascii;
mod project;
mod selection;
use memchr::memchr_iter;
use project::{Invalid, Projection};
pub(crate) use selection::{FieldValue, Selection};
use serde::Serialize;
use serde_json::Value;
use std::sync::OnceLock;

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Clone, Copy, Debug, Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Location {
    pub line: u64,
    pub sequence: u64,
    pub byte_start: u64,
    pub byte_end: u64,
    pub line_end: u64,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "IndexRecord"))]
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    #[serde(flatten)]
    pub location: Location,
    #[serde(rename = "type")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(
        feature = "bindings",
        ts(
            optional,
            type = "'JSONL_LINE_INVALID' | 'JSON_DEPTH_LIMIT' | 'JSON_FIELD_LIMIT'"
        )
    )]
    pub diagnostic: Option<&'static str>,
    #[serde(skip)]
    timestamp: Option<String>,
    /// Absolute half-open range inside replacement_history array brackets.
    #[serde(skip)]
    pub history: Option<(u64, u64)>,
    /// Long strings with a Base64-only suffix after the first 96 bytes.
    /// Compaction candidates only. Offsets exclude both quotes.
    #[serde(skip)]
    pub media_ranges: Vec<(u64, u64)>,
    #[serde(skip)]
    fields: FieldValue,
    #[serde(skip)]
    payload: OnceLock<Value>,
}

/// Completed items that carry independent evidence in paginated history.
/// Ordinary agent messages also have a response row and must not be replayed.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Completion {
    FileChange,
    AsyncMessage,
}

impl Completion {
    pub(crate) fn classify(item: Option<&str>, delivery: Option<&str>) -> Option<Self> {
        match (item, delivery) {
            (Some("FileChange"), _) => Some(Self::FileChange),
            (Some("AgentMessage"), Some("async")) => Some(Self::AsyncMessage),
            _ => None,
        }
    }
}

impl Record {
    pub(crate) fn completion(&self) -> Option<Completion> {
        if self.kind.as_deref() != Some("event_msg")
            || self.payload_type() != Some("item_completed")
        {
            return None;
        }
        let item = &self.fields["item"];
        Completion::classify(item["type"].as_str(), item["delivery"].as_str())
    }

    pub(crate) fn projected(
        location: Location,
        kind: String,
        timestamp: Option<String>,
        payload: Value,
    ) -> Self {
        Self {
            location,
            kind: Some(kind),
            diagnostic: None,
            timestamp,
            history: None,
            media_ranges: vec![],
            fields: FieldValue::projected(payload, selection::Scope::Payload),
            payload: OnceLock::new(),
        }
    }

    /// Borrow selected scalar strings without materializing a JSON payload.
    pub fn payload_type(&self) -> Option<&str> {
        self.fields["type"].as_str()
    }
    /// The Codex wire protocol accepts both turn aliases. Keep the original
    /// spelling in the raw payload and physical inventory.
    pub(crate) fn activity_type(&self) -> Option<&str> {
        match (self.kind.as_deref(), self.payload_type()) {
            (Some("event_msg"), Some("turn_started")) => Some("task_started"),
            (Some("event_msg"), Some("turn_complete")) => Some("task_complete"),
            (_, value) => value,
        }
    }

    pub fn role(&self) -> Option<&str> {
        self.fields["role"].as_str()
    }

    pub fn timestamp(&self) -> Option<&str> {
        self.timestamp.as_deref()
    }
    /// Selected metadata and usage fields only, never the original message body.
    pub fn payload(&self) -> &Value {
        self.payload.get_or_init(|| self.fields.json())
    }
    pub(crate) fn fields(&self) -> &FieldValue {
        &self.fields
    }
}

/// State for a single input. Offsets count source bytes, including a possible BOM.
#[derive(Clone, Default)]
pub struct Reader {
    prefix: Vec<u8>,
    offset: u64,
    start: u64,
    lines: u64,
    records: u64,
    cr: bool,
    projection: Projection,
    invalid: Option<Invalid>,
    history_page: bool,
}

impl Reader {
    /// Validate all fields but omit the projected payload when only indexing.
    pub fn index_only() -> Self {
        Self::with_selection(Selection::Index)
    }

    pub fn headers() -> Self {
        Self::with_selection(Selection::Headers)
    }

    pub fn compaction_headers() -> Self {
        Self::with_selection(Selection::Compaction)
    }

    pub(crate) fn with_selection(selection: Selection) -> Self {
        let mut reader = Self::default();
        reader.projection.selection = selection;
        reader
    }

    pub(crate) fn preserve_headers(&mut self) {
        self.projection.preserve_headers = true;
    }

    pub fn bytes_read(&self) -> u64 {
        self.offset + self.prefix.len() as u64
    }
    pub fn record_count(&self) -> u64 {
        self.records
    }

    pub(crate) fn history_page(&self) -> bool {
        self.history_page
    }

    pub fn push(&mut self, mut bytes: &[u8], mut emit: impl FnMut(Record)) {
        const BOM: &[u8] = b"\xef\xbb\xbf";
        if self.offset == 0 {
            while let Some((&byte, tail)) = bytes.split_first() {
                if byte != BOM[self.prefix.len()] {
                    let prefix = std::mem::take(&mut self.prefix);
                    self.fragment(&prefix);
                    break;
                }
                bytes = tail;
                self.prefix.push(byte);
                if self.prefix.len() == BOM.len() {
                    self.prefix.clear();
                    self.offset = 3;
                    self.start = 3;
                    break;
                }
            }
        }
        let skip = if self.invalid.is_none() {
            self.projection.skipped_prefix(bytes)
        } else {
            0
        };
        self.history_page = skip != 0 && skip == bytes.len() && self.projection.in_history_text();
        if skip != 0 {
            self.offset += skip as u64;
            self.cr = false;
            bytes = &bytes[skip..];
        }
        let mut pos = 0;
        for lf in memchr_iter(b'\n', bytes) {
            self.fragment(&bytes[pos..lf]);
            self.end_line(true, &mut emit);
            pos = lf + 1;
        }
        self.fragment(&bytes[pos..]);
    }

    fn fragment(&mut self, bytes: &[u8]) {
        if let Some(last) = bytes.last() {
            self.cr = *last == b'\r';
            self.offset += bytes.len() as u64;
            if self.invalid.is_none() {
                self.invalid = self.projection.push(bytes, self.offset).err();
            }
        }
    }

    fn end_line(&mut self, lf: bool, emit: &mut impl FnMut(Record)) {
        let start = self.start;
        let blank = self.offset - start == u64::from(self.cr);
        let end = self.offset - u64::from(lf && self.cr);
        self.offset += u64::from(lf);
        self.start = self.offset;
        self.lines += 1;
        self.cr = false;
        let invalid = self.invalid.take();
        if blank {
            self.projection.reset();
            return;
        }
        self.records += 1;
        let location = Location {
            line: self.lines,
            sequence: self.records,
            byte_start: start,
            byte_end: end,
            line_end: self.offset,
        };
        // Commit the line only after validating its tail, including skipped fields.
        let field_limit = self.projection.field_limit;
        let history = self.projection.history;
        let media_ranges = std::mem::take(&mut self.projection.media_ranges);
        let fields = invalid.map_or_else(|| self.projection.finish(), Err);
        self.projection.reset();
        match fields {
            Ok((kind, timestamp, payload)) => emit(Record {
                location,
                kind: Some(kind),
                timestamp,
                history,
                media_ranges,
                fields: payload,
                payload: OnceLock::new(),
                diagnostic: field_limit.then_some("JSON_FIELD_LIMIT"),
            }),
            Err(reason) => {
                let code = match reason {
                    Invalid::Syntax => "JSONL_LINE_INVALID",
                    Invalid::Depth => "JSON_DEPTH_LIMIT",
                    Invalid::Field => "JSON_FIELD_LIMIT",
                };
                emit(Record {
                    location,
                    kind: None,
                    timestamp: None,
                    history: None,
                    media_ranges: Vec::new(),
                    fields: FieldValue::default(),
                    payload: OnceLock::new(),
                    diagnostic: Some(code),
                });
            }
        }
    }

    /// Flush a final unterminated record and return the physical line count.
    pub fn finish(mut self, mut emit: impl FnMut(Record)) -> u64 {
        let prefix = std::mem::take(&mut self.prefix);
        self.fragment(&prefix);
        if self.offset != self.start {
            self.end_line(false, &mut emit);
        }
        self.lines
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compaction_tracks_only_the_last_direct_history_across_fragments() {
        let raw = br#"{"type":"compacted","payload":{"replacement_history":[1]},"payload":{"replacement_history":[2],"replacement_\u0068istory":[["]"],{"x":[true]}],"nested":{"replacement_history":[4]}}}"#;
        for width in [1, 3, 16, raw.len()] {
            let mut reader = Reader::compaction_headers();
            let base = (1_u64 << 32) - 5;
            reader.start = base;
            reader.offset = base;
            for part in raw.chunks(width) {
                reader.push(part, |_| panic!("unexpected line break"));
            }
            let count = reader.finish(|r| {
                let (start, end) = r.history.unwrap();
                assert_eq!(
                    &raw[(start - base) as usize..(end - base) as usize],
                    br#"["]"],{"x":[true]}"#
                )
            });
            assert_eq!(count, 1);
        }
        let data = br#"{"type":"compacted","payload":{"replacement_history":[0],"replacement_history":null}}
{"type":"compacted","payload":{"replacement_history":[1]}}!
{"type":"compacted","payload":{"replacement_history":[2]},"payload":{}}
"#;
        let mut reader = Reader::compaction_headers();
        reader.push(data, |r| assert_eq!(r.history, None));
        assert_eq!(reader.record_count(), 3);
    }

    #[test]
    fn only_validated_history_text_pages_are_omittable() {
        for (prefix, expected) in [
            (
                r#"{"type":"compacted","payload":{"replacement_history":[{"text":""#,
                true,
            ),
            (
                r#"{"type":"compacted","payload":{"replacement_\u0068istory":[""#,
                true,
            ),
            (
                r#"{"type":"compacted","payload":{"replacement_history":[{""#,
                false,
            ),
            (
                r#"{"type":"compacted","payload":{"replacement_history":""#,
                false,
            ),
            (
                r#"{"type":"compacted","payload":{"other":{"replacement_history":[""#,
                false,
            ),
            (
                r#"{"type":"response_item","payload":{"replacement_history":[""#,
                false,
            ),
            (
                r#"{"type":"compacted","payload":{"replacement_history":["x\"#,
                false,
            ),
        ] {
            let mut reader = Reader::with_selection(Selection::Timeline);
            reader.preserve_headers();
            for part in prefix.as_bytes().chunks(3) {
                reader.push(part, |_| panic!("unexpected line break"));
            }
            reader.push(b"abc", |_| unreachable!());
            assert_eq!(reader.history_page(), expected, "{prefix}");
            reader.push(b"abc\"", |_| unreachable!());
            assert!(!reader.history_page());
        }
    }

    #[test]
    fn offsets_do_not_wrap() {
        let offset = (1u64 << 32) - 4;
        let mut reader = Reader {
            offset,
            start: offset,
            ..Default::default()
        };
        reader.push(b"{\"type\":\"a\"}\n", |row| {
            assert_eq!(row.location.byte_end, offset + 12)
        });
        assert_eq!(reader.bytes_read(), offset + 13);
    }
}
