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
    fn accepts(self, key: &str) -> bool {
        match self {
            Self::Root => matches!(key, "type" | "timestamp" | "payload"),
            Self::Payload => matches!(
                key,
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
            Self::Git => key == "branch",
            Self::Thread => matches!(
                key,
                "parent_thread_id" | "parent_session_id" | "subagent" | "sub_agent" | "fork"
            ),
            Self::Origin => matches!(key, "subagent" | "sub_agent" | "fork"),
            Self::Info => matches!(
                key,
                "total_token_usage" | "last_token_usage" | "model_context_window"
            ),
            Self::Counters => matches!(
                key,
                "input_tokens"
                    | "cached_input_tokens"
                    | "cache_write_input_tokens"
                    | "output_tokens"
                    | "reasoning_output_tokens"
                    | "total_tokens"
            ),
            Self::Skip => false,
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

struct Frame {
    scope: Scope,
    array: bool,
    phase: Phase,
    key: Option<String>,
    fields: Map<String, Value>,
}

#[derive(Default)]
enum Token {
    #[default]
    Idle,
    Literal,
    String {
        key: bool,
        keep: bool,
    },
}

#[derive(Default)]
pub struct Projection {
    stack: Vec<Frame>,
    root: Option<Value>,
    token: Token,
    bytes: Vec<u8>,
    escape: bool,
    hex: u8,
    utf8: Vec<u8>,
}

impl Projection {
    fn accept(&mut self, value: Value) {
        if let Some(parent) = self.stack.last_mut() {
            if let Some(key) = parent.key.take() {
                parent.fields.insert(key, value);
            }
            parent.phase = Phase::AfterValue;
        } else {
            self.root = Some(value);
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

    fn string(&mut self, input: &[u8], key: bool, mut keep: bool) -> Result<usize> {
        // Stop at the first byte beyond the field budget. A later bad escape
        // must not change the diagnostic just because it shares this chunk.
        let input = if keep && !key {
            &input[..input.len().min(MAX_FIELD + 2 - self.bytes.len())]
        } else {
            input
        };
        let mut i = 0;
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
        let decoded = if keep {
            self.bytes.push(b'"');
            Some(serde_json::from_slice::<String>(&self.bytes).map_err(|_| Syntax)?)
        } else {
            None
        };
        if key {
            let frame = self.stack.last_mut().ok_or(Syntax)?;
            frame.key = decoded.filter(|k| frame.scope.accepts(k));
            frame.phase = Phase::Colon;
        } else {
            self.accept(decoded.map_or(Value::Null, Value::String));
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
            if self.root.is_some() {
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
                        frame.map_or(Scope::Root, |f| {
                            f.scope.child(f.key.as_deref().unwrap_or(""))
                        })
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

    pub fn finish(mut self) -> Result<Value> {
        if matches!(self.token, Token::Literal) {
            self.literal()?;
        }
        let record = self.root.ok_or(Syntax)?;
        if !record["type"].is_string() || record.get("timestamp").is_some_and(|ts| !ts.is_string())
        {
            return Err(Syntax);
        }
        Ok(record)
    }
}
