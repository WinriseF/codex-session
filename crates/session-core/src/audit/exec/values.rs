//! Immutable values of the static interpreter. They cannot refer to a
//! runtime object, a host prototype, a file, or a live tool result.
use super::ast::Program;
use indexmap::IndexMap;
use serde::{Serialize, Serializer, ser::SerializeMap};
use serde_json::Value as Json;
use std::rc::Rc;

// Closures capture slot numbers in one evaluation. This shares mutable
// bindings without allowing functions to form reference-counted cycles.
pub(super) type Scope = IndexMap<Rc<str>, usize>;
pub(super) type Fields = IndexMap<Rc<str>, Value>;

pub(super) struct Function {
    pub program: Rc<Program>,
    pub node: usize,
    pub env: Scope,
}

#[derive(Clone)]
pub(super) enum Value {
    Unknown,
    Pattern(Rc<str>),
    Undefined,
    Null,
    Bool(bool),
    Number(f64),
    Text(Rc<str>),
    Array(Rc<[Value]>),
    // Fields after the last opaque spread are known. Earlier properties
    // may have been overwritten, so absence is no longer proof of undefined.
    Object(Rc<Fields>, bool),
    Function(Rc<Function>),
    Tool(usize, bool), // ordinal, awaited
    Settled,           // opaque Promise.allSettled entry from a known tool
    // A data dependency, never a guessed runtime value. Zero denotes
    // the current script until its single command has been validated.
    SessionRef(u32),
}

pub(super) fn blocked(key: &str) -> bool {
    matches!(key, "__proto__" | "prototype" | "constructor")
}

use crate::audit::document::array_index as index_key;
pub(super) use crate::audit::document::number as number_text;
pub(super) use crate::text::{space as whitespace, units};

pub(super) fn to_number(s: &str) -> f64 {
    let text = s.trim_matches(whitespace);
    if text.is_empty() {
        return 0.;
    }
    for (base, prefix) in [(16, "0x"), (8, "0o"), (2, "0b")] {
        if text
            .get(..2)
            .is_some_and(|p| p.eq_ignore_ascii_case(prefix))
        {
            let mut n = 0.;
            if text.len() == 2 {
                return f64::NAN;
            }
            for c in text[2..].chars() {
                let Some(v) = c.to_digit(base) else {
                    return f64::NAN;
                };
                n = n * base as f64 + v as f64;
            }
            return n;
        }
    }
    match text {
        "Infinity" | "+Infinity" => f64::INFINITY,
        "-Infinity" => f64::NEG_INFINITY,
        _ if text
            .bytes()
            .any(|c| !matches!(c, b'0'..=b'9' | b'.' | b'-' | b'+' | b'e' | b'E')) =>
        {
            f64::NAN
        }
        _ => text.parse().unwrap_or(f64::NAN),
    }
}

fn position(v: &Value, default: isize) -> Option<isize> {
    match v {
        Value::Undefined => Some(default),
        Value::Number(_) | Value::Null | Value::Bool(_) | Value::Text(_) => {
            Some(v.scalar_number() as isize)
        }
        _ => None,
    }
}

pub(super) fn bounds(n: usize, from: &Value, to: &Value) -> Option<(usize, usize)> {
    let index = |v: isize| {
        if v < 0 {
            n.saturating_sub(v.unsigned_abs())
        } else {
            n.min(v as usize)
        }
    };
    let a = index(position(from, 0)?);
    Some((a, index(position(to, n as isize)?).max(a)))
}

// Both indexOf and slice use UTF-16 indices. A nonempty UTF-8 needle
// cannot begin in the middle of a surrogate pair.
pub(super) fn index_of(s: &str, len: usize, needle: &Value, from: &Value) -> Value {
    let (Value::Text(needle), Some(start)) = (needle, position(from, 0)) else {
        return Value::Unknown;
    };
    let start = (start.max(0) as usize).min(len);
    if needle.is_empty() {
        return Value::Number(start as f64);
    }
    let mut byte = 0;
    let mut offset = 0;
    for c in s.chars() {
        if offset >= start {
            break;
        }
        offset += c.len_utf16();
        byte += c.len_utf8();
    }
    let index = s[byte..]
        .find(needle.as_ref())
        .map_or(-1., |i| (offset + units(&s[byte..byte + i])) as f64);
    Value::Number(index)
}

pub(super) fn string_slice(s: &str, start: usize, end: usize) -> Value {
    if s.is_ascii() {
        return Value::text(&s[start..end]);
    }
    let data: Vec<u16> = s.encode_utf16().skip(start).take(end - start).collect();
    // Never turn half of a surrogate pair into a different file name.
    String::from_utf16(&data).map_or(Value::Unknown, Value::text)
}

impl Value {
    pub fn text(s: impl Into<Rc<str>>) -> Self {
        Self::Text(s.into())
    }
    pub fn composite(s: String) -> Self {
        if s.contains('\0') {
            Self::Pattern(s.into())
        } else {
            Self::text(s)
        }
    }
    pub fn object(mut fields: Fields, open: bool) -> Self {
        if fields.keys().any(|k| index_key(k) != u32::MAX) {
            fields.sort_by(|a, _, b, _| index_key(a).cmp(&index_key(b)));
        }
        Self::Object(Rc::new(fields), open)
    }
    pub fn key(&self) -> Option<&str> {
        match self {
            Self::Text(v) => Some(v),
            _ => None,
        }
    }
    pub fn pattern(&self) -> Option<&str> {
        match self {
            Self::Text(s) | Self::Pattern(s) => Some(s),
            _ => None,
        }
    }
    pub fn unknown(&self) -> bool {
        matches!(self, Self::Unknown | Self::Pattern(_) | Self::SessionRef(_))
    }
    pub fn nullish(&self) -> bool {
        matches!(self, Self::Null | Self::Undefined)
    }
    pub fn truthy(&self) -> bool {
        match self {
            Self::Null | Self::Undefined => false,
            Self::Bool(v) => *v,
            Self::Number(v) => *v != 0. && !v.is_nan(),
            Self::Text(v) => !v.is_empty(),
            _ => true,
        }
    }
    pub fn type_name(&self) -> &'static str {
        match self {
            Self::Undefined => "undefined",
            Self::Bool(_) => "boolean",
            Self::Text(_) => "string",
            Self::Number(_) => "number",
            _ => "object",
        }
    }
    pub fn strict_eq(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Null, Self::Null) | (Self::Undefined, Self::Undefined) => true,
            (Self::Number(a), Self::Number(b)) => a == b,
            (Self::Text(a), Self::Text(b)) => a == b,
            (Self::Bool(a), Self::Bool(b)) => a == b,
            (Self::Tool(a, x), Self::Tool(b, y)) => a == b && x == y,
            (Self::Object(a, _), Self::Object(b, _)) => Rc::ptr_eq(a, b),
            (Self::Array(a), Self::Array(b)) => Rc::ptr_eq(a, b),
            (Self::Function(a), Self::Function(b)) => Rc::ptr_eq(a, b),
            _ => false,
        }
    }
    pub fn scalar_number(&self) -> f64 {
        match self {
            Self::Null => 0.,
            Self::Bool(b) => u8::from(*b) as f64,
            Self::Number(v) => *v,
            Self::Text(s) => to_number(s),
            _ => f64::NAN,
        }
    }
    pub fn loose_eq(&self, other: &Self) -> bool {
        if self.nullish() || other.nullish() {
            return self.nullish() && other.nullish();
        }
        if self.type_name() == other.type_name() {
            return self.strict_eq(other);
        }
        match (self, other) {
            (Self::Text(s), v) | (v, Self::Text(s)) if v.type_name() == "object" => {
                s.as_ref() == "[object Object]"
            }
            _ => self.scalar_number() == other.scalar_number(),
        }
    }
    pub fn own(&self, key: &str) -> Self {
        match self {
            Self::Object(m, _)
                if m.get("kind").and_then(Value::key) == Some("tool-result") && is_runtime(key) =>
            {
                Self::Unknown
            }
            Self::Object(m, open) => m.get(key).cloned().unwrap_or(if *open {
                Self::Unknown
            } else {
                Self::Undefined
            }),
            Self::Tool(i, awaited) => match key {
                "session_id" if *i == 0 && *awaited => Self::SessionRef(0),
                "kind" => Self::text("tool-result"),
                "ordinal" => Self::Number(*i as f64),
                v if is_runtime(v) => Self::Unknown,
                _ => Self::Undefined,
            },
            _ => Self::Unknown,
        }
    }
    pub fn hidden(&self) -> bool {
        match self {
            Self::Unknown
            | Self::Pattern(_)
            | Self::Function(_)
            | Self::Settled
            | Self::Tool(..)
            | Self::SessionRef(_)
            | Self::Undefined => true,
            Self::Object(m, _) => matches!(
                m.get("kind").and_then(Value::key),
                Some("tool-result" | "function")
            ),
            _ => false,
        }
    }
}

fn is_runtime(s: &str) -> bool {
    matches!(s, "output" | "session_id" | "exit_code" | "cell_id")
}

// JSON cannot represent undefined, NaN or infinity. A small side table
// identifies exceptional leaves by path without reserving a user-visible key.
pub(super) type Special = (Vec<Json>, i8);

impl Serialize for Value {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        if self.hidden() {
            return s.serialize_none();
        }
        match self {
            Self::Text(v) => s.serialize_str(v),
            Self::Number(v) => s.serialize_f64(*v),
            Self::Bool(b) => s.serialize_bool(*b),
            Self::Array(values) => values.serialize(s),
            Self::Object(map, _) => {
                let mut entries = s.serialize_map(Some(map.len()))?;
                for (key, value) in map.iter() {
                    entries.serialize_entry(key, value)?
                }
                entries.end()
            }
            _ => s.serialize_none(),
        }
    }
}
