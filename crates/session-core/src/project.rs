//! Incremental JSON projection. A skipped subtree still participates in syntax
//! validation, but never becomes an owned string or array in the result.
use serde_json::{Map, Value};

const MAX_DEPTH: usize = 128;
const MAX_FIELD: usize = 16 * 1024;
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
enum Scope {
    Root,
    Payload,
    Git,
    Thread,
    Info,
    Counters,
    Origin,
    Skip,
}

impl Scope {
    fn select(self, key: &str) -> Option<&'static str> {
        // Intern only the bounded set of known keys. Input strings never escape.
        macro_rules! keys {
            ($($k:literal)|+) => {
                match key { $($k => Some($k),)+ _ => None }
            }
        }
        match self {
            Self::Root => keys!("type" | "timestamp" | "payload"),
            Self::Payload => keys!(
                "id" | "session_id"
                    | "type"
                    | "timestamp"
                    | "model"
                    | "turn_id"
                    | "cwd"
                    | "cli_version"
                    | "git"
                    | "parent_session_id"
                    | "forked_from_id"
                    | "thread_source"
                    | "source"
                    | "originator"
                    | "info"
                    | "usage"
                    | "response_id"
                    | "thread_token_usage"
            ),
            Self::Git => keys!("branch"),
            Self::Thread => {
                keys!("parent_thread_id" | "parent_session_id" | "subagent" | "sub_agent" | "fork")
            }
            Self::Origin => keys!("subagent" | "sub_agent" | "fork"),
            Self::Info => keys!("total_token_usage" | "last_token_usage" | "model_context_window"),
            Self::Counters => keys!(
                "input_tokens"
                    | "cached_input_tokens"
                    | "cache_write_input_tokens"
                    | "output_tokens"
                    | "reasoning_output_tokens"
                    | "total_tokens"
            ),
            Self::Skip => None,
        }
    }

    fn child(self, key: &str) -> Self {
        match (self, key) {
            (Self::Root, "payload") => Self::Payload,
            (Self::Payload, "git") => Self::Git,
            (Self::Payload, "thread_source") => Self::Thread,
            (Self::Payload, "source" | "originator") => Self::Origin,
            (Self::Payload, "info") => Self::Info,
            (Self::Info, "last_token_usage" | "total_token_usage")
            | (Self::Payload, "usage" | "thread_token_usage") => Self::Counters,
            _ => Self::Skip,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    ObjectStart,
    ArrayStart,
    Key,
    Colon,
    Value,
    AfterValue,
}

#[derive(Clone)]
struct Frame {
    scope: Scope,
    array: bool,
    phase: Phase,
    key: Option<&'static str>,
    fields: Map<String, Value>,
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
    pub(crate) index_only: bool,
    stack: Vec<Frame>,
    done: bool,
    kind: Value,
    timestamp: Option<Value>,
    payload: Value,
    token: Token,
    bytes: Vec<u8>,
    escape: bool,
    hex: u8,
    utf8: Vec<u8>,
}

// Test eight bytes at a time. A set high bit rejects non-ASCII, subtraction
// detects controls, and XOR turns a quote or backslash into a zero byte.
// Borrow across lanes can only reject a block that already needs inspection.
#[inline]
fn special_bytes(word: u64) -> u64 {
    const ONES: u64 = 0x0101_0101_0101_0101;
    let flags = word
        | word.wrapping_sub(0x20 * ONES)
        | (word ^ (b'"' as u64 * ONES)).wrapping_sub(ONES)
        | (word ^ (b'\\' as u64 * ONES)).wrapping_sub(ONES);
    flags & (0x80 * ONES)
}

// Group the checks into one branch for long runs. The scalar parser
// resumes at the first unverified byte, even on an unaligned block.
#[inline]
fn ascii_prefix(bytes: &[u8]) -> usize {
    let (words, _) = bytes.as_chunks::<8>();
    let mut i = 0;
    let flags = |word| special_bytes(u64::from_le_bytes(word));
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        use core::arch::wasm32::*;
        // Signed comparison catches both control bytes and all non-ASCII.
        let special = |a, b| {
            let v = u64x2(u64::from_le_bytes(a), u64::from_le_bytes(b));
            v128_or(
                i8x16_lt(v, i8x16_splat(32)),
                v128_or(
                    i8x16_eq(v, i8x16_splat(b'"' as i8)),
                    i8x16_eq(v, i8x16_splat(b'\\' as i8)),
                ),
            )
        };
        while let Some([a, b, c, d, e, f, g, h]) = words[i..].first_chunk::<8>() {
            if v128_any_true(v128_or(
                v128_or(special(*a, *b), special(*c, *d)),
                v128_or(special(*e, *f), special(*g, *h)),
            )) {
                break;
            }
            i += 8;
        }
    }
    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    while let Some([a, b, c, d]) = words[i..].first_chunk::<4>() {
        if flags(*a) | flags(*b) | flags(*c) | flags(*d) != 0 {
            break;
        }
        i += 4;
    }
    // Subtraction can set extra flags only *after* the first special byte
    // when lanes use little-endian order.
    while i < words.len() {
        let mask = flags(words[i]);
        if mask != 0 {
            return i * 8 + mask.trailing_zeros() as usize / 8;
        }
        i += 1;
    }
    let mut end = i * 8;
    while end < bytes.len() && matches!(bytes[end], 32..=127) && !matches!(bytes[end], b'"' | b'\\')
    {
        end += 1;
    }
    end
}

impl Projection {
    // No LF, CR, escape, quote or UTF-8 continuation can occur in this run.
    // The reader can advance over it without a separate search for newlines.
    pub fn skipped_prefix(&self, bytes: &[u8]) -> usize {
        if matches!(self.token, Token::String { keep: false, .. })
            && !self.escape
            && self.hex == 0
            && self.utf8.is_empty()
        {
            ascii_prefix(bytes)
        } else {
            0
        }
    }

    fn accept(&mut self, value: Value) {
        if let Some(parent) = self.stack.last_mut() {
            if let Some(key) = parent.key.take() {
                match (parent.scope, key) {
                    (Scope::Root, "type") => self.kind = value,
                    (Scope::Root, "timestamp") => self.timestamp = Some(value),
                    (Scope::Root, "payload") => self.payload = value,
                    _ if self.index_only => {}
                    _ => {
                        parent.fields.insert(key.to_owned(), value);
                    }
                }
            }
            parent.phase = Phase::AfterValue;
        } else {
            self.done = true;
        }
    }

    fn literal(&mut self) -> Result<()> {
        let value = serde_json::from_slice(&self.bytes).map_err(|_| Syntax)?;
        self.accept(value);
        self.token = Token::Idle;
        Ok(())
    }

    // Only an unfinished multibyte sequence crosses the chunk boundary.
    fn plain(&mut self, mut bytes: &[u8]) -> Result<()> {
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
            frame.key = if keep && bytes.len() <= MAX_KEY {
                frame.scope.select(text()?)
            } else {
                None
            };
            frame.phase = Phase::Colon;
        } else if keep && !(self.index_only && self.stack.len() > 1) {
            self.accept(Value::String(text()?.to_owned()));
        } else {
            self.accept(Value::Null);
        }
        self.token = Token::Idle;
        Ok(())
    }

    fn string(&mut self, input: &[u8], key: bool, mut keep: bool) -> Result<usize> {
        // Stop at the first byte beyond the field budget. A later bad escape
        // must not change the diagnostic just because it shares this chunk.
        let input = if keep && !key {
            &input[..input.len().min(MAX_FIELD + 2 - self.bytes.len())]
        } else {
            input
        };
        // Most selected names and values are short, contiguous ASCII. Use the
        // original slice until an escape or a chunk boundary requires scratch.
        let mut i = 0;
        if self.hex == 0 && !self.escape && self.utf8.is_empty() {
            i = ascii_prefix(input);
            if input.get(i) == Some(&b'"') && self.bytes.len() == 1 {
                self.accept_ascii(&input[..i], key, keep)?;
                return Ok(i + 1);
            }
        }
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
                self.plain(&input[start..i])?;
                continue;
            }
            i += 1;
        }
        if keep {
            let len = self.bytes.len() - 1 + i; // exclude the opening quote
            if key && len > MAX_KEY {
                // Even escaped, no recognized field name reaches this length.
                keep = false;
                self.token = Token::String { key, keep };
            } else if len > MAX_FIELD {
                return Err(Invalid::Field);
            } else {
                self.bytes.extend_from_slice(&input[..i]);
            }
        }
        if i == input.len() {
            return Ok(i);
        }
        if key {
            let frame = self.stack.last_mut().ok_or(Syntax)?;
            frame.key = if !keep {
                None
            } else if self.bytes.contains(&b'\\') {
                self.bytes.push(b'"');
                let name: String = serde_json::from_slice(&self.bytes).map_err(|_| Syntax)?;
                frame.scope.select(&name)
            } else {
                frame
                    .scope
                    .select(str::from_utf8(&self.bytes[1..]).map_err(|_| Syntax)?)
            };
            frame.phase = Phase::Colon;
        } else if keep && self.index_only && self.stack.len() > 1 && !self.bytes.contains(&b'\\') {
            // Already validated and budgeted. Escapes still go through serde
            // so a malformed surrogate has the same diagnostic as in summaries.
            self.accept(Value::Null);
        } else if keep {
            self.bytes.push(b'"');
            let decoded = serde_json::from_slice(&self.bytes).map_err(|_| Syntax)?;
            self.accept(Value::String(decoded));
        } else {
            self.accept(Value::Null);
        }
        self.token = Token::Idle;
        Ok(i + 1)
    }

    pub fn push(&mut self, mut input: &[u8]) -> Result<()> {
        use Phase::*;
        while !input.is_empty() {
            let ch = input[0];
            match self.token {
                Token::String { key, keep } => {
                    let n = self.string(input, key, keep)?;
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
            let frame = self.stack.last_mut();
            let phase = frame.as_ref().map_or(Value, |f| f.phase);
            match (phase, ch) {
                (ObjectStart | ArrayStart | AfterValue, b'}' | b']') => {
                    let f = self.stack.pop().ok_or(Syntax)?;
                    if f.array != (ch == b']') {
                        return Err(Syntax);
                    }
                    self.accept(if f.array {
                        serde_json::Value::Array(Vec::new())
                    } else {
                        serde_json::Value::Object(f.fields)
                    });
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
                            f.key.is_some()
                        }
                    });
                    self.bytes.clear();
                    self.bytes.push(ch);
                    self.token = Token::String { key, keep };
                }
                (Value | ArrayStart, b'{' | b'[') => {
                    let scope = if ch == b'[' {
                        Scope::Skip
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
                        fields: Map::new(),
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

    pub fn finish(&mut self) -> Result<(String, Option<String>, Value)> {
        if !self.done {
            return Err(Syntax);
        }
        let Value::String(kind) = self.kind.take() else {
            return Err(Syntax);
        };
        let timestamp = match self.timestamp.take() {
            Some(Value::String(text)) => Some(text),
            None => None,
            _ => return Err(Syntax),
        };
        Ok((kind, timestamp, self.payload.take()))
    }

    // Keep bounded scratch allocations, including after an invalid line.
    pub fn reset(&mut self) {
        self.stack.clear();
        self.bytes.clear();
        self.utf8.clear();
        self.done = false;
        self.kind = Value::Null;
        self.timestamp = None;
        self.payload = Value::Null;
        self.token = Token::Idle;
        self.escape = false;
        self.hex = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn prefix_stops_at_first_special_byte_including_partial_words() {
        for len in [1, 7, 8, 31, 32, 33, 63, 64, 65, 127, 128, 129] {
            let mut input = vec![b'A'; len];
            assert_eq!(ascii_prefix(&input), len);
            for index in 0..len {
                for byte in [0, 10, 31, b'"', b'\\', 128, 255] {
                    input[index] = byte;
                    assert_eq!(ascii_prefix(&input), index);
                }
                input[index] = b'A';
            }
        }
    }

    #[test]
    fn ascii_blocks_check_all_bytes_in_every_lane() {
        for lane in 0..8 {
            for byte in 0..=u8::MAX {
                let mut bytes = *b"A0?~xy !";
                bytes[lane] = byte;
                assert_eq!(
                    special_bytes(u64::from_ne_bytes(bytes)) == 0,
                    (32..128).contains(&byte) && !matches!(byte, b'"' | b'\\'),
                    "byte {byte} in lane {lane}"
                );
            }
        }
    }
}
