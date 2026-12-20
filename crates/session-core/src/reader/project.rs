//! Incremental JSON projection. A skipped subtree still participates in syntax
//! validation, but never becomes an owned string or array in the result.
use super::{
    ascii::ascii_prefix,
    selection::{FieldValue, Fields, Scope, Selection},
};
use serde_json::Value;

const MAX_DEPTH: usize = 128;
const MAX_FIELD: usize = 16 * 1024;
const MAX_TOOL_TEXT: usize = 256 * 1024;
const MAX_KEY: usize = 256;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Invalid {
    Syntax,
    Depth,
    Field,
}

type Result<T> = std::result::Result<T, Invalid>;
use Invalid::Syntax;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    ObjectStart,
    ArrayStart,
    Key,
    Colon,
    Value,
    AfterValue,
}

// Preserve the boundaries needed to distinguish an explicitly printed process
// ID from a number inside command output, without retaining the whole array.
#[derive(Clone, Copy, Default)]
enum BlockStage {
    #[default]
    Start,
    Header,
    Output,
    NumericTail,
    Other,
}

#[derive(Clone)]
struct Frame {
    scope: Scope,
    array: bool,
    phase: Phase,
    key: Option<&'static str>,
    fields: Fields,
    block_stage: BlockStage,
    path: Option<String>,
}

impl Frame {
    fn select(&mut self, key: Option<&str>, selection: Selection) {
        if self.scope == Scope::Changes {
            self.path = key.map(str::to_owned);
            if self.path.is_none() {
                self.fields
                    .insert("_truncated", FieldValue::Scalar(Value::Bool(true)));
            }
        } else {
            self.key = key.and_then(|k| self.scope.select(k, selection));
        }
        self.phase = Phase::Colon;
    }
}

#[derive(Clone, Default)]
enum Token {
    #[default]
    Idle,
    Literal,
    String {
        key: bool,
        keep: bool,
    },
}

#[derive(Clone, Default)]
pub struct Projection {
    pub(super) selection: Selection,
    pub(super) preserve_headers: bool,
    pub(super) field_limit: bool,
    pub(super) history: Option<(u64, u64)>,
    // Compaction only. The archive scanner checks the key and first 96 bytes.
    // The remaining bytes must be literal Base64 characters, without escapes.
    pub(super) media_ranges: Vec<(u64, u64)>,
    media_start: Option<u64>,
    stack: Vec<Frame>,
    done: bool,
    kind: FieldValue,
    timestamp: Option<FieldValue>,
    payload: FieldValue,
    token: Token,
    bytes: Vec<u8>,
    escape: bool,
    hex: u8,
    utf8: Vec<u8>,
}

impl Projection {
    // Only a skipped string *inside* a direct replacement_history array
    // qualifies. A key, a nested namesake or an ordinary message cannot.
    pub(super) fn in_history_text(&self) -> bool {
        (self.selection == Selection::Headers
            || self.preserve_headers && self.selection == Selection::Timeline)
            && self.kind.as_str() == Some("compacted")
            && self
                .stack
                .get(1)
                .is_some_and(|p| p.scope == Scope::Payload && p.key == Some("replacement_history"))
            && self.stack.get(2).is_some_and(|f| f.array)
            && matches!(
                self.token,
                Token::String {
                    key: false,
                    keep: false
                }
            )
    }

    fn at_char_boundary(&self) -> bool {
        !self.escape && self.hex == 0 && self.utf8.is_empty()
    }

    // No LF, CR, escape, quote or UTF-8 continuation can occur in this run.
    // The reader can advance over it without a separate search for newlines.
    pub fn skipped_prefix(&self, bytes: &[u8]) -> usize {
        // A full Base64 page is legal string content. On a partial page let
        // the ordinary parser locate the closing quote and validate the tail.
        if self.media_start.is_some() {
            return if self.at_char_boundary() && crate::audit::archive::media_text(bytes) {
                bytes.len()
            } else {
                0
            };
        }
        if matches!(self.token, Token::String { keep: false, .. }) && self.at_char_boundary() {
            ascii_prefix(bytes)
        } else {
            0
        }
    }

    fn accept(&mut self, value: FieldValue) {
        if let Some(parent) = self.stack.last_mut() {
            if parent.scope == Scope::Changes {
                if let Some(path) = parent.path.take()
                    && let Some(op @ ("add" | "delete" | "update")) = value["type"].as_str()
                {
                    parent.fields.change(path, op)
                }
            } else if matches!(parent.scope, Scope::Blocks | Scope::AgentBlocks) {
                // Result headers and process handles can be in separate blocks.
                let visible = if parent.scope == Scope::AgentBlocks {
                    value["type"].as_str() == Some("Text")
                } else {
                    self.selection != Selection::Trace
                        || matches!(
                            value["type"].as_str(),
                            None | Some("text" | "input_text" | "output_text")
                        )
                };
                let text = value["text"].as_str().or(value.as_str());
                if self.selection == Selection::Timeline {
                    use BlockStage::*;
                    parent.block_stage = match (parent.block_stage, text) {
                        (Start, Some(s)) if s.starts_with("Script completed") => Header,
                        (Header, Some(_)) => Output,
                        (Output, Some(s))
                            if (1..=15).contains(&s.trim().len())
                                && s.trim().bytes().all(|b| b.is_ascii_digit()) =>
                        {
                            NumericTail
                        }
                        _ => Other,
                    };
                }
                if visible && let Some(text) = text {
                    parent.fields.append_text(text, MAX_TOOL_TEXT);
                }
                if value.get("_truncated").is_some() {
                    parent
                        .fields
                        .insert("_truncated", FieldValue::Scalar(Value::Bool(true)))
                }
            } else if let Some(key) = parent.key.take() {
                match (parent.scope, key) {
                    (Scope::Root, "type") => self.kind = value,
                    (Scope::Root, "timestamp") => self.timestamp = Some(value),
                    (Scope::Root, "payload") => self.payload = value,
                    (Scope::Payload, "replacement_history") => {}
                    _ if self.selection == Selection::Index => {}
                    _ => {
                        parent.fields.insert(key, value);
                    }
                }
            }
            parent.phase = Phase::AfterValue;
        } else {
            self.done = true;
        }
    }

    fn literal(&mut self) -> Result<()> {
        // The common unsigned integer fits exactly and needs no JSON allocation.
        let raw = &self.bytes;
        let value = if raw.len() <= 15
            && (raw.len() == 1 || raw[0] != b'0')
            && raw.iter().all(u8::is_ascii_digit)
        {
            Value::from(raw.iter().fold(0u64, |n, &b| n * 10 + u64::from(b - b'0')))
        } else {
            serde_json::from_slice(raw).map_err(|_| Syntax)?
        };
        self.accept(FieldValue::Scalar(value));
        self.token = Token::Idle;
        Ok(())
    }

    // Only an unfinished multibyte sequence crosses the chunk boundary.
    fn validate_utf8(&mut self, mut bytes: &[u8]) -> Result<()> {
        while !self.utf8.is_empty() && !bytes.is_empty() {
            self.utf8.push(bytes[0]);
            bytes = &bytes[1..];
            match str::from_utf8(&self.utf8) {
                Ok(_) => self.utf8.clear(),
                Err(e) if e.error_len().is_some() => return Err(Syntax),
                _ => {}
            }
        }
        if let Err(e) = str::from_utf8(bytes) {
            if e.error_len().is_some() {
                return Err(Syntax);
            }
            self.utf8.extend_from_slice(&bytes[e.valid_up_to()..]);
        }
        Ok(())
    }

    #[inline]
    fn accept_ascii(&mut self, bytes: &[u8], key: bool, keep: bool) -> Result<()> {
        let text = || str::from_utf8(bytes).map_err(|_| Syntax);
        if key {
            let frame = self.stack.last_mut().ok_or(Syntax)?;
            let name = if keep && bytes.len() <= MAX_KEY {
                Some(text()?)
            } else {
                None
            };
            frame.select(name, self.selection);
        } else if keep && !(self.selection == Selection::Index && self.stack.len() > 1) {
            self.accept(FieldValue::Scalar(Value::String(text()?.to_owned())));
        } else {
            self.accept(FieldValue::default());
        }
        self.token = Token::Idle;
        Ok(())
    }

    // Return the closing quote's offset, or the chunk length if the
    // string continues. Escapes and UTF-8 sequences may span chunks.
    fn scan_string(&mut self, input: &[u8], mut i: usize) -> Result<usize> {
        while i < input.len() {
            let b = input[i];
            if self.hex > 0 {
                if !b.is_ascii_hexdigit() {
                    return Err(Syntax);
                }
                self.hex -= 1;
            } else if self.escape {
                match b {
                    b'u' => self.hex = 4,
                    b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => {}
                    _ => return Err(Syntax),
                }
                self.escape = false;
            } else if matches!(b, b'"' | b'\\') {
                if !self.utf8.is_empty() {
                    return Err(Syntax);
                }
                if b == b'"' {
                    break;
                }
                self.escape = true;
            } else {
                if self.utf8.is_empty() {
                    i += ascii_prefix(&input[i..]);
                    if i == input.len() || matches!(input[i], b'"' | b'\\') {
                        continue;
                    }
                }
                let start = i;
                while i < input.len() && !matches!(input[i], 0..=31 | b'"' | b'\\') {
                    i += 1;
                }
                if start == i {
                    return Err(Syntax);
                }
                self.validate_utf8(&input[start..i])?;
                continue;
            }
            i += 1;
        }
        Ok(i)
    }

    fn string(&mut self, input: &[u8], key: bool, mut keep: bool) -> Result<usize> {
        // Stop at the first byte beyond the field budget. A later bad escape
        // must not change the diagnostic just because it shares this chunk.
        let tool_text = keep
            && !key
            && matches!(self.selection, Selection::Timeline | Selection::Trace)
            && self.stack.last().is_some_and(|frame| {
                frame.scope == Scope::Blocks
                    || matches!(
                        frame.key,
                        Some(
                            "arguments"
                                | "input"
                                | "output"
                                | "result"
                                | "params"
                                | "text"
                                | "content"
                                | "message"
                        )
                    )
            });
        let max = if tool_text { MAX_TOOL_TEXT } else { MAX_FIELD };
        let input = if keep && !key {
            &input[..input.len().min(max + 2 - self.bytes.len())]
        } else {
            input
        };
        // Most selected names and values are short, contiguous ASCII. Use the
        // original slice until an escape or a chunk boundary requires scratch.
        let mut i = 0;
        if self.at_char_boundary() {
            i = ascii_prefix(input);
            if input.get(i) == Some(&b'"') && self.bytes.len() == 1 {
                self.accept_ascii(&input[..i], key, keep)?;
                return Ok(i + 1);
            }
        }
        let i = self.scan_string(input, i)?;
        if keep {
            let len = self.bytes.len() - 1 + i; // exclude the opening quote
            if key && len > MAX_KEY {
                // Even escaped, no recognized field name reaches this length.
                keep = false;
                self.token = Token::String { key, keep };
            } else if len > max {
                let frame = self.stack.last_mut().ok_or(Syntax)?;
                if tool_text {
                    frame
                        .fields
                        .insert("_truncated", FieldValue::Scalar(Value::Bool(true)));
                } else if self.preserve_headers
                    && frame.scope != Scope::Root
                    && !(frame.scope == Scope::Payload
                        && matches!(frame.key, Some("type" | "role")))
                {
                    // A timeline-only field overflow must not discard an otherwise
                    // valid detail header. Continue validating through end of row.
                    self.field_limit = true;
                } else {
                    return Err(Invalid::Field);
                }
                keep = false;
                self.token = Token::String { key, keep };
            } else {
                self.bytes.extend_from_slice(&input[..i]);
            }
        }
        if i == input.len() {
            return Ok(i);
        }
        if key {
            let frame = self.stack.last_mut().ok_or(Syntax)?;
            if !keep {
                frame.select(None, self.selection);
            } else if self.bytes.contains(&b'\\') {
                self.bytes.push(b'"');
                let name: String = serde_json::from_slice(&self.bytes).map_err(|_| Syntax)?;
                frame.select(Some(&name), self.selection);
            } else {
                frame.select(
                    Some(str::from_utf8(&self.bytes[1..]).map_err(|_| Syntax)?),
                    self.selection,
                )
            }
        } else if keep
            && self.selection == Selection::Index
            && self.stack.len() > 1
            && !self.bytes.contains(&b'\\')
        {
            // Already validated and budgeted. Escapes still go through serde
            // so a malformed surrogate has the same diagnostic as in summaries.
            self.accept(FieldValue::default());
        } else if keep {
            self.bytes.push(b'"');
            let decoded = serde_json::from_slice(&self.bytes).map_err(|_| Syntax)?;
            self.accept(FieldValue::Scalar(Value::String(decoded)));
        } else {
            self.accept(FieldValue::default());
        }
        self.token = Token::Idle;
        Ok(i + 1)
    }

    pub fn push(&mut self, mut input: &[u8], end: u64) -> Result<()> {
        use Phase::*;
        while !input.is_empty() {
            let ch = input[0];
            match self.token {
                Token::String { key, keep } => {
                    let n = self.string(input, key, keep)?;
                    if let Some(start) = self.media_start {
                        let closed = matches!(self.token, Token::Idle);
                        let pos = end - input.len() as u64;
                        let size = n - usize::from(closed);
                        let skip = (start + 96).saturating_sub(pos) as usize;
                        if skip < size && !crate::audit::archive::media_text(&input[skip..size]) {
                            self.media_start = None;
                        } else if closed {
                            let stop = pos + size as u64;
                            if stop - start >= 4096 && self.media_ranges.len() < 131072 {
                                self.media_ranges.push((start, stop));
                            }
                            self.media_start = None;
                        }
                    }
                    input = &input[n..];
                    continue;
                }
                Token::Literal if matches!(ch, b' ' | b'\t' | b'\r' | b',' | b'}' | b']') => {
                    self.literal()?
                }
                Token::Literal => {
                    if self.bytes.len() >= 256 {
                        return Err(Invalid::Field);
                    }
                    self.bytes.push(ch);
                    input = &input[1..];
                    continue;
                }
                Token::Idle => {}
            }
            input = &input[1..];
            if matches!(ch, b' ' | b'\t' | b'\r') {
                continue;
            }
            if self.done {
                return Err(Syntax);
            }
            let mut frame = self.stack.last_mut();
            let phase = frame.as_ref().map_or(Value, |f| f.phase);
            // Remember only the interior of a validated payload history array.
            // A duplicate payload or history key supersedes the previous range.
            if matches!(
                self.selection,
                Selection::Compaction | Selection::Timeline | Selection::Headers
            ) && phase == Value
                && let Some(f) = &mut frame
            {
                match f.key {
                    Some("payload") => self.history = None,
                    Some("replacement_history") => {
                        let start = end - input.len() as u64;
                        self.history = (self.selection == Selection::Compaction && ch == b'[')
                            .then_some((start, start));
                        if ch != b'[' {
                            f.key = None;
                        }
                    }
                    _ => {}
                }
            }
            match (phase, ch) {
                (ObjectStart | ArrayStart | AfterValue, b'}' | b']') => {
                    let mut f = self.stack.pop().ok_or(Syntax)?;
                    if matches!(f.block_stage, BlockStage::NumericTail) {
                        f.fields.insert(
                            "_numericTail",
                            FieldValue::Scalar(serde_json::Value::Bool(true)),
                        );
                    }
                    if f.array != (ch == b']') {
                        return Err(Syntax);
                    }
                    if f.array
                        && let Some((_, stop)) = &mut self.history
                        && self
                            .stack
                            .last()
                            .is_some_and(|p| p.key == Some("replacement_history"))
                    {
                        *stop = end - input.len() as u64 - 1;
                    }
                    self.accept(
                        if f.array && !matches!(f.scope, Scope::Blocks | Scope::AgentBlocks) {
                            FieldValue::Scalar(serde_json::Value::Array(Vec::new()))
                        } else {
                            FieldValue::Object(f.fields)
                        },
                    );
                }
                (AfterValue, b',') => {
                    let f = frame.ok_or(Syntax)?;
                    f.phase = if f.array { Value } else { Key };
                }
                (Colon, b':') => frame.ok_or(Syntax)?.phase = Value,
                (ObjectStart | Key | ArrayStart | Value, b'"') => {
                    let key = matches!(phase, ObjectStart | Key);
                    let keep = frame.is_some_and(|f| {
                        if key {
                            f.scope != Scope::Skip
                        } else {
                            f.scope == Scope::Blocks
                                || (f.key.is_some()
                                    && !(self.selection == Selection::Trace
                                        && matches!(f.key, Some("output" | "result"))))
                        }
                    });
                    if self.selection == Selection::Compaction && !key && !keep {
                        self.media_start = Some(end - input.len() as u64);
                    }
                    self.bytes.clear();
                    self.bytes.push(ch);
                    self.token = Token::String { key, keep };
                }
                (Value | ArrayStart, b'{' | b'[') => {
                    let scope = if ch == b'[' {
                        if frame.as_ref().is_some_and(|f| {
                            f.scope == Scope::Payload
                                && matches!(
                                    (self.selection, f.key),
                                    (Selection::Timeline, Some("output" | "result"))
                                        | (Selection::Trace, Some("content" | "message"))
                                )
                        }) {
                            Scope::Blocks
                        } else if self.selection == Selection::Trace
                            && frame
                                .as_ref()
                                .is_some_and(|f| f.scope == Scope::Item && f.key == Some("content"))
                        {
                            Scope::AgentBlocks
                        } else {
                            Scope::Skip
                        }
                    } else {
                        frame.map_or(Scope::Root, |f| f.scope.child(f.key.unwrap_or("")))
                    };
                    if self.stack.len() >= MAX_DEPTH {
                        return Err(Invalid::Depth);
                    }
                    let array = ch == b'[';
                    self.stack.push(Frame {
                        scope,
                        array,
                        phase: if array { ArrayStart } else { ObjectStart },
                        key: None,
                        fields: Fields::default(),
                        block_stage: BlockStage::Start,
                        path: None,
                    });
                }
                (Value | ArrayStart, b'-' | b'0'..=b'9' | b'n' | b'f' | b't') => {
                    self.token = Token::Literal;
                    self.bytes.clear();
                    self.bytes.push(ch);
                }
                _ => return Err(Syntax),
            }
        }
        Ok(())
    }

    pub fn finish(&mut self) -> Result<(String, Option<String>, FieldValue)> {
        if !self.done {
            return Err(Syntax);
        }
        let FieldValue::Scalar(Value::String(kind)) = std::mem::take(&mut self.kind) else {
            return Err(Syntax);
        };
        let timestamp = match self.timestamp.take() {
            Some(FieldValue::Scalar(Value::String(text))) => Some(text),
            None => None,
            _ => return Err(Syntax),
        };
        Ok((kind, timestamp, std::mem::take(&mut self.payload)))
    }

    // Keep bounded scratch allocations, including after an invalid line.
    pub fn reset(&mut self) {
        self.stack.clear();
        self.bytes.clear();
        self.utf8.clear();
        self.done = false;
        self.field_limit = false;
        self.history = None;
        self.media_start = None;
        self.media_ranges.clear();
        self.kind = FieldValue::default();
        self.timestamp = None;
        self.payload = FieldValue::default();
        self.token = Token::Idle;
        self.escape = false;
        self.hex = 0;
    }
}
