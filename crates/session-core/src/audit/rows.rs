//! Use a single validating reader and a bounded split-row buffer for
//! compaction and display search. Only validated, selected spans are parsed.
use super::{
    archive::{Scanned, Scanner},
    fragments::Fragments,
    search::Search,
};
use crate::{Error, MAX_SAFE, Reader, Record};

const BODY_LIMIT: usize = 512 << 20;

pub struct Rows {
    reader: Option<Reader>,
    fragments: Fragments,
    compaction: bool,
}

fn searchable(row: &Record) -> bool {
    let sub = row.payload_type().unwrap_or_default();
    match row.kind.as_deref() {
        Some("turn_context") => true,
        Some("response_item") => {
            sub == "message" || sub.ends_with("_call") || sub.ends_with("_output")
        }
        Some("event_msg") => {
            row.completion() == Some(crate::reader::Completion::AsyncMessage)
                || matches!(sub, "user_message" | "agent_message" | "error")
                || sub.ends_with("_end")
        }
        _ => false,
    }
}
impl Rows {
    pub fn compaction() -> Self {
        Self {
            reader: Some(Reader::compaction_headers()),
            fragments: Fragments::default(),
            compaction: true,
        }
    }

    pub fn trace() -> Self {
        Self {
            reader: Some(Reader::headers()),
            fragments: Fragments::default(),
            compaction: false,
        }
    }

    pub fn scan(
        &mut self,
        scan: &mut Scanner,
        bytes: &[u8],
        last: bool,
        mut emit: impl FnMut(Scanned),
    ) -> Result<(), Error> {
        if !self.compaction {
            return Err(Error::Limit);
        }
        self.read(bytes, last, |row, source| {
            emit(scan.row(row, source)?);
            Ok(())
        })
    }
    pub fn search(&mut self, search: &mut Search, bytes: &[u8], last: bool) -> Result<(), Error> {
        if self.compaction {
            return Err(Error::Limit);
        }
        self.read(bytes, last, |row, source| {
            if let Some(text) = source {
                search.record(row.location.line, text)?;
            }
            Ok(())
        })
    }

    fn read(
        &mut self,
        bytes: &[u8],
        last: bool,
        mut visit: impl FnMut(&Record, Option<&str>) -> Result<(), Error>,
    ) -> Result<(), Error> {
        let reader = self.reader.as_mut().ok_or(Error::Limit)?;
        if reader.bytes_read() + bytes.len() as u64 > MAX_SAFE {
            return Err(Error::Overflow);
        }
        let mut last_end = None;
        let mut result = Ok(());
        let mut accept = |row: Record| {
            if result.is_err() {
                return;
            }
            last_end = Some(row.location.line_end);
            if !self.compaction && !searchable(&row) {
                return;
            }
            result = if row.kind.is_none() {
                visit(&row, None)
            } else {
                self.fragments
                    .record(bytes, row.location, BODY_LIMIT)
                    .and_then(|s| str::from_utf8(s).map_err(|_| Error::Limit))
                    .and_then(|source| visit(&row, Some(source)))
            };
        };
        reader.push(bytes, &mut accept);
        let history = reader.history_page();
        if last {
            self.reader.take().ok_or(Error::Limit)?.finish(accept);
        }
        result?;
        if last {
            self.fragments = Fragments::default();
            Ok(())
        } else {
            self.fragments.advance(bytes, last_end, history, BODY_LIMIT)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    #[test]
    fn trace_search_preserves_physical_lines_and_hidden_fields() {
        let text = format!(
            "\u{feff}{}\r\n\n{}\n{}\n{{!\n{}\n{}\r\n{}",
            json!({"type":"turn_context","payload":{"cwd":"匹配"}}),
            r#"{"type":"compacted","payload":{"replacement_history":["匹配AAAAAAAAAAAAAAAAAA"]}}"#,
            json!({"type":"response_item","payload":{"type":"reasoning","text":"匹配"}}),
            json!({"type":"response_item","payload":{"type":"message","content":[{"text":"匹配🦀"}]}}),
            json!({"type":"response_item","payload":{"type":"function_call_output","output":[{"type":"image","image_url":"匹配"}]}}),
            json!({"type":"response_item","payload":{"type":"function_call_output","output":[{"type":"other","image_url":"匹配"}]}})
        );
        for n in [1, 2, 5, 15, 31, 373, 1024] {
            let mut stream = Rows::trace();
            let mut search = Search::new(4096, Some("匹配".into())).unwrap();
            for page in text.as_bytes().chunks(n) {
                stream.search(&mut search, page, false).unwrap();
            }
            stream.search(&mut search, &[], true).unwrap();
            assert_eq!(search.finish(), vec![1, 6, 8]);
        }
    }

    #[test]
    fn attachment_spans_preserve_original_bytes_and_literal_nul_escapes() {
        let image = format!("data:image/png;base64,{}", "A".repeat(80000));
        for note in ["ok", "\0", "\\u00000"] {
            let text = format!(
                "!\n{}\r\n{}",
                json!({"type":"turn_context","payload":{"turn_id":"1"}}),
                json!({"type":"compacted","payload":{"replacement_history":[{"image_url":&image},{"text":note}]}})
            );
            let mut result: Vec<Value> = Vec::new();
            let mut rows = Rows::compaction();
            let mut scan = Scanner::new(65536);
            for page in text.as_bytes().chunks(1133).chain([&[][..]]) {
                rows.scan(&mut scan, page, page.is_empty(), |row| {
                    result.push(serde_json::to_value(row).unwrap())
                })
                .unwrap();
            }
            assert_eq!(result.len(), 3);
            assert_eq!(result[0]["diagnostic"], "JSONL_LINE_INVALID");
            assert_eq!(result[2]["byteEnd"], text.len());
            assert_eq!(result[2]["row"]["mediaBytes"], image.len());
            assert_eq!(result[2]["row"]["media"][0]["type"], "image/png");
        }
    }
}
