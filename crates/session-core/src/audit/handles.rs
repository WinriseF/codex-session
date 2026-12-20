//! Resolve explicit process and cell IDs consistently across JSON records,
//! literal calls and statically decoded arguments. Only absent evidence may
//! use the unique-running-command fallback.
use super::{document::Value, tools::leaf};
use crate::{MAX_SAFE, text::space};
use std::{
    collections::{HashMap, hash_map::Entry},
    hash::Hash,
};

/// Per-analysis live bindings. Owners have a reverse index so collecting
/// one command never scans unrelated handles. Overlapping claims stay
/// ambiguous, even if one of the claimants is subsequently closed.
#[derive(Default)]
pub(crate) struct Owners<K> {
    live: HashMap<K, Option<usize>>,
    keys: HashMap<usize, Vec<K>>,
    ended: HashMap<K, u64>,
}
impl<K: Copy + Eq + Hash> Owners<K> {
    pub(crate) fn get(&self, key: &K) -> Option<&usize> {
        self.live.get(key)?.as_ref()
    }
    // A watcher may report exit before the final write_stdin drains the
    // output. Keep the explicit handle until collection or a later launch.
    pub(crate) fn ended(&mut self, key: K, seq: u64) {
        self.ended.entry(key).or_insert(seq);
    }
    pub(crate) fn claim(&mut self, key: K, owner: usize, started: u64) {
        if self.ended.get(&key).is_some_and(|end| *end < started)
            && let Some(&previous) = self.get(&key)
            && previous != owner
        {
            self.close_key(previous, key);
        }
        self.bind(key, owner);
    }
    pub(crate) fn bind(&mut self, key: K, owner: usize) {
        match self.live.entry(key) {
            Entry::Vacant(e) => {
                e.insert(Some(owner));
                self.keys.entry(owner).or_default().push(key);
            }
            Entry::Occupied(mut e) if *e.get() != Some(owner) => {
                e.insert(None);
            }
            _ => {}
        }
    }
    pub(crate) fn close_key(&mut self, owner: usize, key: K) {
        if self.get(&key) == Some(&owner) {
            self.live.remove(&key);
            self.ended.remove(&key);
        }
    }
    pub(crate) fn close(&mut self, owner: usize) {
        if let Some(keys) = self.keys.remove(&owner) {
            for key in keys {
                self.close_key(owner, key);
            }
        }
    }
}

/// Only a consistent terminal CommandExecution from unified exec can
/// distinguish two lifetimes. Its UUID is not a Code Mode child ordinal.
pub(crate) fn ended_session(payload: &crate::reader::FieldValue) -> Option<&str> {
    let item = &payload["item"];
    if item["type"].as_str() != Some("CommandExecution")
        || item["source"].as_str() != Some("unified_exec_startup")
        || item["id"].as_str()?.is_empty()
        || payload["turn_id"].as_str()?.is_empty()
    {
        return None;
    }
    let code = item["exit_code"].as_number()?;
    if code.fract() != 0.
        || !(i32::MIN as f64..=i32::MAX as f64).contains(&code)
        || item["status"].as_str() != Some(if code == 0. { "completed" } else { "failed" })
    {
        return None;
    }
    let id = item["process_id"].as_str()?;
    (!id.starts_with('0') && id.bytes().all(|n| n.is_ascii_digit()) && id.parse::<i32>().is_ok())
        .then_some(id)
}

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
        let lower = name.trim_matches(space).to_ascii_lowercase();
        let tool = leaf(&lower);
        match (session, cell) {
            (_, Id::Missing | Id::Null) if tool == "wait" => Self::Unresolved,
            (Id::Missing | Id::Null, Id::Known(_)) if tool == "write_stdin" => Self::Unresolved,
            (Id::Missing, Id::Missing) => Self::Implicit,
            (Id::Source(seq), Id::Missing | Id::Null) => Self::Source(seq),
            (Id::Known(id), Id::Missing | Id::Null) => Self::Session(id),
            (Id::Missing | Id::Null, Id::Known(id)) => Self::Cell(id),
            (Id::Known(s), Id::Known(c)) => match tool {
                "write_stdin" => Self::Session(s),
                "wait" => Self::Cell(c),
                _ => Self::Unresolved,
            },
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
