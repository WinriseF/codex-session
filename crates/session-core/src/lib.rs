//! Local, incremental reading of Codex rollout files.
#![forbid(unsafe_code)]

mod ascii;
pub mod database;
mod project;
mod reader;
mod usage;

pub use reader::{Location, Reader, Record};
pub use usage::{Counts, Step, TokenUsage};

use serde::Serialize;
use std::collections::HashMap;

pub const MAX_SAFE: u64 = (1 << 53) - 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    NoSession,
    Limit,
    Overflow,
}

impl Error {
    pub fn code(self) -> &'static str {
        match self {
            Self::NoSession => "NO_CODEX_RECORDS",
            Self::Limit => "RESOURCE_LIMIT",
            Self::Overflow => "UNSAFE_INTEGER",
        }
    }
}

#[derive(Clone, Default, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Metadata {
    pub id: Option<String>,
    pub cwd: Option<String>,
    pub started_at: Option<String>,
    pub ended_at: Option<String>,
    pub cli_version: Option<String>,
    pub git_branch: Option<String>,
    pub forked_from_id: Option<String>,
    pub is_subagent: bool,
    pub models: Vec<String>,
    /// Indices into models, in order of first appearance in turn_context.
    pub turn_model_indices: Vec<u16>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostic {
    pub severity: &'static str,
    pub code: &'static str,
    pub source_ref: Location,
}

#[derive(Clone, Default, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostics {
    pub count: u64,
    pub warning_count: u64,
    pub samples: Vec<Diagnostic>,
    #[serde(skip)]
    limit: usize,
}

impl Diagnostics {
    fn add(&mut self, code: &'static str, source_ref: Location) {
        self.count += 1;
        let severity = if code == "TOKEN_TOTAL_DECREASED" {
            "info"
        } else {
            self.warning_count += 1;
            "warning"
        };
        if self.samples.len() < self.limit {
            self.samples.push(Diagnostic {
                code,
                severity,
                source_ref,
            });
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub bytes_read: u64,
    pub line_count: u64,
    pub record_count: u64,
    pub recognized_records: u64,
    pub invalid_records: u64,
    pub meta: Metadata,
    pub diagnostics: Diagnostics,
    pub token_usage: TokenUsage,
}

#[derive(Clone, Default)]
struct State {
    meta: Metadata,
    models: HashMap<String, (u16, bool)>,
    recognized: u64,
    invalid: u64,
    rows: u64,
    diagnostics: Diagnostics,
    ledger: usage::Ledger,
    error: Option<Error>,
    max_samples: usize,
}

fn assign(target: &mut Option<String>, value: Option<&str>) {
    if let Some(s) = value {
        s.clone_into(target.get_or_insert_with(String::new));
    }
}

impl State {
    fn observe(&mut self, row: Record) {
        if self.error.is_some() {
            return;
        }
        self.rows += 1;
        if let Some(code) = row.diagnostic {
            self.invalid += 1;
            self.diagnostics.add(code, row.location);
            return;
        }
        let m = &mut self.meta;
        if m.started_at.is_none() {
            assign(&mut m.started_at, row.timestamp());
        }
        assign(&mut m.ended_at, row.timestamp());
        let p = row.payload();
        match row.kind.as_deref() {
            Some("session_meta") => {
                assign(&mut m.id, p["id"].as_str().or(p["session_id"].as_str()));
                assign(
                    &mut m.started_at,
                    p["timestamp"].as_str().or(row.timestamp()),
                );
                assign(&mut m.cli_version, p["cli_version"].as_str());
                assign(&mut m.git_branch, p["git"]["branch"].as_str());
                assign(
                    &mut m.forked_from_id,
                    p["forked_from_id"]
                        .as_str()
                        .or(p["parent_session_id"].as_str())
                        .or(p["thread_source"]["parent_thread_id"].as_str())
                        .or(p["thread_source"]["parent_session_id"].as_str()),
                );
                m.is_subagent |= ["source", "thread_source", "originator"].iter().any(|k| {
                    let source = p[k].to_string().to_ascii_lowercase();
                    ["subagent", "sub_agent", "fork"]
                        .iter()
                        .any(|s| source.contains(s))
                });
            }
            Some(
                "turn_context" | "response_item" | "event_msg" | "compacted" | "world_state"
                | "rollback" | "token_usage_record",
            ) => {}
            _ => return,
        }
        self.recognized += 1;
        if matches!(row.kind.as_deref(), Some("turn_context" | "session_meta")) {
            assign(&mut m.cwd, p["cwd"].as_str());
        }
        if matches!(
            row.kind.as_deref(),
            Some("turn_context" | "session_meta" | "token_usage_record")
        ) && let Some(model) = p["model"].as_str().filter(|v| !v.is_empty())
        {
            let turn = row.kind.as_deref() == Some("turn_context");
            if let Some((index, seen_in_turn)) = self.models.get_mut(model) {
                if turn && !*seen_in_turn {
                    m.turn_model_indices.push(*index);
                    *seen_in_turn = true;
                }
            } else {
                if self.models.len() >= 1024 {
                    self.error = Some(Error::Limit);
                    return;
                }
                let index = m.models.len() as u16;
                self.models.insert(model.to_owned(), (index, turn));
                m.models.push(model.to_owned());
                if turn {
                    m.turn_model_indices.push(index);
                }
            }
        }
        self.error = self
            .ledger
            .observe(&row, &mut self.diagnostics, self.max_samples)
            .err();
    }
}

/// One input per instance. Drop immediately on cancellation or an error.
pub struct Analyzer {
    reader: Reader,
    state: State,
}

impl Default for Analyzer {
    fn default() -> Self {
        Self::new(100_000, 32)
    }
}

impl Analyzer {
    pub fn new(max_samples: usize, max_diagnostics: usize) -> Self {
        Self {
            reader: Reader::default(),
            state: State {
                max_samples,
                diagnostics: Diagnostics {
                    limit: max_diagnostics,
                    ..Default::default()
                },
                ..Default::default()
            },
        }
    }
    pub fn push(&mut self, bytes: &[u8]) -> Result<(), Error> {
        if self.reader.bytes_read() + bytes.len() as u64 > MAX_SAFE {
            return Err(Error::Overflow);
        }
        self.reader.push(bytes, |row| self.state.observe(row));
        self.state.error.map_or(Ok(()), Err)
    }

    /// Summarize the current prefix without committing a partial final line or
    /// consuming the unpaired observations needed by future responses.
    pub fn snapshot(&self) -> Result<Summary, Error> {
        Self {
            reader: self.reader.clone(),
            state: self.state.clone(),
        }
        .finish()
    }

    pub fn finish(self) -> Result<Summary, Error> {
        let Self { reader, mut state } = self;
        let bytes_read = reader.bytes_read();
        let line_count = reader.finish(|row| state.observe(row));
        if let Some(e) = state.error {
            return Err(e);
        }
        if state.recognized == 0 {
            return Err(Error::NoSession);
        }
        let inherited = state.meta.is_subagent || state.meta.forked_from_id.is_some();
        Ok(Summary {
            bytes_read,
            line_count,
            record_count: state.rows,
            recognized_records: state.recognized,
            invalid_records: state.invalid,
            diagnostics: state.diagnostics,
            token_usage: state.ledger.finish(inherited, state.invalid > 0)?,
            meta: state.meta,
        })
    }
}
