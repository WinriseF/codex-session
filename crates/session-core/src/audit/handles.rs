//! Resolve explicit process and cell IDs consistently across JSON records,
//! literal calls and statically decoded arguments. Only absent evidence may
//! use the unique-running-command fallback.
use super::{document::Value, tools::leaf};
use crate::{MAX_SAFE, text::space};

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Id {
    Missing,
    Null,
    Invalid,
    Known(String),
    Source(u32),
}

impl Id {
    pub fn text(s: &str) -> Self {
        if s.trim_matches(space).is_empty() || matches!(s, "null" | "undefined") {
            Self::Invalid
        } else {
            Self::Known(s.to_owned())
        }
    }
    pub fn number(n: f64) -> Self {
        if n.fract() == 0. && n.abs() <= MAX_SAFE as f64 {
            Self::Known((n as i64).to_string())
        } else {
            Self::Invalid
        }
    }
    pub fn json(v: Option<&serde_json::Value>) -> Self {
        match v {
            None => Self::Missing,
            Some(serde_json::Value::Null) => Self::Null,
            Some(serde_json::Value::String(s)) => Self::text(s),
            Some(serde_json::Value::Number(n)) => n.as_f64().map_or(Self::Invalid, Self::number),
            _ => Self::Invalid,
        }
    }
    pub fn document(v: &Value<'_>) -> Self {
        match v {
            Value::Missing => Self::Missing,
            Value::Null => Self::Null,
            Value::Text(s) => Self::text(s),
            Value::Number(_) => v.finite().map_or(Self::Invalid, Self::number),
            _ => Self::Invalid,
        }
    }
    pub fn aliases(self, other: Self) -> Self {
        use Id::*;
        match (self, other) {
            (Missing, v) | (v, Missing) | (Null, v) | (v, Null) => v,
            (a, b) if a == b => a,
            _ => Invalid,
        }
    }
    pub fn known(self) -> Option<String> {
        if let Self::Known(s) = self {
            Some(s)
        } else {
            None
        }
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) enum Target {
    #[default]
    Implicit,
    Unresolved,
    Session(String),
    Source(u32),
    Cell(String),
}

impl Target {
    pub fn fields(name: &str, get: impl Fn(&str) -> Id) -> Self {
        let session = get("session_id").aliases(get("sessionId"));
        let cell = get("cell_id").aliases(get("cellId"));
        match (session, cell) {
            (Id::Missing, Id::Missing) => Self::Implicit,
            (Id::Source(seq), Id::Missing | Id::Null) => Self::Source(seq),
            (Id::Known(id), Id::Missing | Id::Null) => Self::Session(id),
            (Id::Missing | Id::Null, Id::Known(id)) => Self::Cell(id),
            (Id::Known(s), Id::Known(c)) => {
                match leaf(&name.trim_matches(space).to_ascii_lowercase()) {
                    "write_stdin" => Self::Session(s),
                    "wait" => Self::Cell(c),
                    _ => Self::Unresolved,
                }
            }
            _ => Self::Unresolved,
        }
    }

    pub fn raw(name: &str, raw: &str) -> Self {
        if raw.trim_start_matches(space).starts_with('{')
            && let Some(v @ Value::Object(_)) = Value::parse(raw)
        {
            return Self::fields(name, |k| Id::document(&v[k]));
        }
        Self::Unresolved
    }
    pub fn document(name: &str, input: &Value<'_>) -> Self {
        match input {
            Value::Missing => Self::Implicit,
            Value::Text(raw) => Self::raw(name, raw),
            Value::Object(_) => Self::fields(name, |k| Id::document(&input[k])),
            _ => Self::Unresolved,
        }
    }
    pub fn key(self) -> Option<String> {
        // The existing timeline wire format reserves None for implicit
        // lookup. All real identifiers have a nonempty namespace prefix.
        match self {
            Self::Implicit => None,
            Self::Unresolved => Some(String::new()),
            Self::Session(id) => Some(format!("session:{id}")),
            Self::Source(seq) => Some(format!("source:{seq}")),
            Self::Cell(id) => Some(format!("cell:{id}")),
        }
    }
}
