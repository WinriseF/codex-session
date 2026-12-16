mod metadata;
mod usage;
use crate::{Error, Location, MAX_SAFE, Reader, Record};
pub use metadata::Metadata;
use metadata::MetadataCollector;
use serde::Serialize;
pub use usage::{Counts, Step, TokenUsage};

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
    metadata: MetadataCollector,
    recognized: u64,
    invalid: u64,
    rows: u64,
    diagnostics: Diagnostics,
    ledger: usage::Ledger,
    error: Option<Error>,
    max_samples: usize,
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
        match self.metadata.observe(&row) {
            Ok(true) => self.recognized += 1,
            Ok(false) => return,
            Err(e) => {
                self.error = Some(e);
                return;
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
        let meta = state.metadata.meta;
        let inherited = meta.is_subagent || meta.forked_from_id.is_some();
        Ok(Summary {
            bytes_read,
            line_count,
            record_count: state.rows,
            recognized_records: state.recognized,
            invalid_records: state.invalid,
            diagnostics: state.diagnostics,
            token_usage: state.ledger.finish(inherited, state.invalid > 0)?,
            meta,
        })
    }
}
