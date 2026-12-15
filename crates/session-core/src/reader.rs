use crate::project::{Invalid, Projection};
use memchr::memchr_iter;
use serde::Serialize;
use serde_json::Value;

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Location {
    pub line: u64,
    pub sequence: u64,
    pub byte_start: u64,
    pub byte_end: u64,
    pub line_end: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    #[serde(flatten)]
    pub location: Location,
    #[serde(rename = "type")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diagnostic: Option<&'static str>,
    #[serde(skip)]
    pub(crate) fields: Value,
}

impl Record {
    pub fn timestamp(&self) -> Option<&str> {
        self.fields["timestamp"].as_str()
    }
    /// Selected metadata and usage fields only, never the original message body.
    pub fn payload(&self) -> &Value {
        &self.fields["payload"]
    }
}

/// State for a single input. Offsets count source bytes, including a possible BOM.
#[derive(Default)]
pub struct Reader {
    prefix: Vec<u8>,
    offset: u64,
    start: u64,
    lines: u64,
    records: u64,
    cr: bool,
    projection: Projection,
    invalid: Option<Invalid>,
}

impl Reader {
    pub fn bytes_read(&self) -> u64 {
        self.offset + self.prefix.len() as u64
    }
    pub fn record_count(&self) -> u64 {
        self.records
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
                self.invalid = self.projection.push(bytes).err();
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
        let projection = std::mem::take(&mut self.projection);
        let invalid = self.invalid.take();
        if blank {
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
        match invalid.map_or_else(|| projection.finish(), Err) {
            Ok(mut fields) => {
                let kind = fields.get_mut("type").and_then(|v| match v.take() {
                    Value::String(s) => Some(s),
                    _ => None,
                });
                emit(Record {
                    location,
                    kind,
                    fields,
                    diagnostic: None,
                });
            }
            Err(reason) => {
                let code = match reason {
                    Invalid::Syntax => "JSONL_LINE_INVALID",
                    Invalid::Depth => "JSON_DEPTH_LIMIT",
                    Invalid::Field => "JSON_FIELD_LIMIT",
                };
                emit(Record {
                    location,
                    kind: None,
                    fields: Value::Null,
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
