mod inspection;
mod metadata;
mod usage;

use crate::timeline::activity::Event;
use crate::{Error, Location, MAX_SAFE, Reader, Record, reader::Selection};
use inspection::Measurements;
use metadata::MetadataCollector;
use serde::Serialize;

pub use inspection::{
    Breakdown, Bucket, CommandOutcomes, Distribution, Inspection, Inventory, RecordedTiming,
};
pub use metadata::Metadata;
pub use usage::{Counts, Step, TokenUsage};

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostic {
    #[cfg_attr(feature = "bindings", ts(type = "'info' | 'warning'"))]
    pub severity: &'static str,
    pub code: &'static str,
    pub source_ref: Location,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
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

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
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
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "bindings", ts(optional))]
    pub inspection: Option<Box<Breakdown>>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "bindings", ts(skip))]
    pub events: Vec<serde_json::Value>,
    #[serde(skip)]
    pub activity_events: Vec<Event>,
}

#[derive(Clone)]
struct State<A> {
    metadata: MetadataCollector,
    recognized: u64,
    invalid: u64,
    rows: u64,
    diagnostics: Diagnostics,
    analysis: A,
    error: Option<Error>,
}

trait Analysis {
    fn invalid_row(&mut self, _row: &Record) {}
    fn accept(&mut self, row: &Record, diagnostics: &mut Diagnostics) -> Result<(), Error>;
}

#[derive(Clone)]
struct SummaryAnalysis {
    max_samples: usize,
    ledger: usage::Ledger,
    measurements: Option<Box<Measurements>>,
    events: Option<Vec<serde_json::Value>>,
    detail: bool,
    native: Option<Vec<Event>>,
    literals: bool,
    inline: bool,
}

// Detail consumers need only these fields from metadata and counters.
// Leave malformed or oversized projections on the original body path.
fn detail_fields(row: &Record) -> Option<serde_json::Value> {
    use serde_json::json;
    let p = row.fields();
    Some(match (row.kind.as_deref()?, row.activity_type()) {
        ("session_meta", _) => json!({"cwd":p["cwd"].as_str()}),
        ("turn_context", _) => {
            json!({"turn_id":p["turn_id"].as_str(),"cwd":p["cwd"].as_str(),"model":p["model"].as_str()})
        }
        ("token_usage_record", _) => json!({"turn_id":p["turn_id"].as_str()}),
        ("event_msg", Some("item_completed")) => {
            if row.completion().is_some() {
                return Some(json!({"selected_item":true,"turn_id":p["turn_id"].as_str()}));
            }
            if p["item"]["type"].as_str() == Some("McpToolCall") {
                // The incremental reader selects identity and outcome fields only.
                return Some(json!({"turn_id":p["turn_id"].as_str(),"mcp":p["item"].json()}));
            }
            let session = crate::audit::handles::ended_session(p)?;
            json!({"turn_id":p["turn_id"].as_str(),"ended_session":session})
        }
        ("event_msg", Some("token_count")) => {
            json!({"type":"token_count","info":{"model_context_window":p["info"]["model_context_window"].json()}})
        }
        ("event_msg", Some("task_started")) => {
            json!({"type":"task_started","turn_id":p["turn_id"].as_str(),"started_at":crate::timeline::activity::projection::turn_start(&p["started_at"])})
        }
        ("event_msg", Some(kind @ ("task_complete" | "turn_aborted"))) => {
            json!({"type":kind,"turn_id":p["turn_id"].as_str()})
        }
        _ => return None,
    })
}

impl Analysis for SummaryAnalysis {
    fn invalid_row(&mut self, row: &Record) {
        if self.detail
            && let Some(events) = &mut self.events
        {
            events.push(serde_json::json!({
                "source": row.location, "kind": row.kind, "diagnostic": row.diagnostic,
                "timestamp": row.timestamp(), "sub": row.fields()["type"].as_str()
            }));
        }
    }

    fn accept(&mut self, row: &Record, diagnostics: &mut Diagnostics) -> Result<(), Error> {
        if let Some(m) = &mut self.measurements {
            m.observe(row)?;
        }
        if let Some(events) = self.events.as_mut() {
            if let Some(activity) = self.native.as_mut() {
                let mut host = if let Some((mut event, mut host)) =
                    Event::project(row, self.detail, self.literals)
                {
                    if self.inline {
                        event.local(&mut host, self.detail);
                    }
                    let needed = event.needs_patch();
                    activity.push(event);
                    if !needed && !self.detail {
                        return self.ledger.observe(row, diagnostics, self.max_samples);
                    }
                    let mut value = serde_json::to_value(host).expect("serializable host fields");
                    if needed {
                        value["activity"] = serde_json::Value::Bool(true);
                    }
                    value
                } else if self.detail {
                    serde_json::json!({"source":row.location,"timestamp":row.timestamp(),"kind":row.kind,"sub":row.payload_type()})
                } else {
                    return self.ledger.observe(row, diagnostics, self.max_samples);
                };
                if self.detail
                    && let Some(fields) = detail_fields(row)
                {
                    host["fields"] = fields;
                }
                events.push(host);
                return self.ledger.observe(row, diagnostics, self.max_samples);
            }
            let kind = row.kind.as_deref();
            let sub = row.activity_type();
            let wanted = match kind {
                Some("turn_context") => true,
                Some("event_msg") => matches!(
                    sub,
                    Some(
                        "user_message"
                            | "agent_message"
                            | "task_started"
                            | "task_complete"
                            | "turn_aborted"
                            | "exec_command_end"
                            | "mcp_tool_call_end"
                            | "web_search_end"
                            | "patch_apply_end"
                    )
                ),
                Some("response_item") => matches!(
                    sub,
                    Some(
                        "message"
                            | "function_call"
                            | "function_call_output"
                            | "custom_tool_call"
                            | "custom_tool_call_output"
                            | "local_shell_call"
                            | "local_shell_call_output"
                            | "tool_search_call"
                            | "tool_search_output"
                            | "web_search_call"
                    )
                ),
                _ => false,
            };
            // Detail needs the location of every physical record. Reuse
            // ordinary event locations and emit only headers for other rows.
            if wanted || self.detail {
                if events.len() >= 100_000 {
                    return Err(Error::Limit);
                }
                if wanted {
                    events.push(serde_json::json!({"source":row.location,"timestamp":row.timestamp(),"kind":kind,"payload":row.payload()}));
                } else {
                    events.push(serde_json::json!({"source":row.location,"timestamp":row.timestamp(),"kind":kind,"sub":sub}));
                }
            }
        }
        self.ledger.observe(row, diagnostics, self.max_samples)
    }
}

impl Analysis for Measurements {
    fn accept(&mut self, row: &Record, _: &mut Diagnostics) -> Result<(), Error> {
        self.observe(row)
    }
}

impl<A: Analysis> State<A> {
    fn new(analysis: A, max_diagnostics: usize) -> Self {
        Self {
            analysis,
            diagnostics: Diagnostics {
                limit: max_diagnostics,
                ..Default::default()
            },
            metadata: MetadataCollector::default(),
            recognized: 0,
            invalid: 0,
            rows: 0,
            error: None,
        }
    }

    fn observe(&mut self, row: Record) {
        if self.error.is_none() {
            self.error = self.accept(row).err();
        }
    }

    fn accept(&mut self, row: Record) -> Result<(), Error> {
        self.rows += 1;
        if let Some(code) = row.diagnostic {
            self.analysis.invalid_row(&row);
            self.invalid += 1;
            self.diagnostics.add(code, row.location);
            return Ok(());
        }
        self.recognized += u64::from(self.metadata.observe(&row)?);
        self.analysis.accept(&row, &mut self.diagnostics)
    }

    fn push(&mut self, reader: &mut Reader, bytes: &[u8]) -> Result<(), Error> {
        if reader.bytes_read() + bytes.len() as u64 > MAX_SAFE {
            return Err(Error::Overflow);
        }
        reader.push(bytes, |row| self.observe(row));
        self.error.map_or(Ok(()), Err)
    }

    fn end(&mut self, reader: Reader) -> Result<u64, Error> {
        let lines = reader.finish(|row| self.observe(row));
        if let Some(e) = self.error {
            return Err(e);
        }
        if self.recognized == 0 {
            return Err(Error::NoSession);
        }
        Ok(lines)
    }
}

/// An inspection never allocates a Token ledger or keeps per-step vectors.
pub struct Inspector {
    reader: Reader,
    state: State<Measurements>,
}

impl Inspector {
    pub fn new(max_diagnostics: usize) -> Self {
        Self {
            reader: Reader::with_selection(Selection::Inspect),
            state: State::new(Measurements::default(), max_diagnostics),
        }
    }

    pub fn push(&mut self, bytes: &[u8]) -> Result<(), Error> {
        self.state.push(&mut self.reader, bytes)
    }

    pub fn finish(self) -> Result<Inspection, Error> {
        let Self { reader, mut state } = self;
        let bytes_read = reader.bytes_read();
        let line_count = state.end(reader)?;
        let Breakdown {
            inventory,
            recorded_timing,
        } = state.analysis.finish();
        Ok(Inspection {
            bytes_read,
            line_count,
            record_count: state.rows,
            recognized_records: state.recognized,
            invalid_records: state.invalid,
            diagnostics: state.diagnostics,
            meta: state.metadata.meta,
            inventory,
            recorded_timing,
        })
    }
}

/// One input per instance. Drop immediately on cancellation or an error.
pub struct Analyzer {
    reader: Reader,
    state: State<SummaryAnalysis>,
}

impl Default for Analyzer {
    fn default() -> Self {
        Self::new(100_000, 32)
    }
}

impl Analyzer {
    pub fn new(max_samples: usize, max_diagnostics: usize) -> Self {
        Self::build(Selection::Summary, max_samples, max_diagnostics)
    }

    pub fn with_inspection(max_samples: usize, max_diagnostics: usize) -> Self {
        Self::build(Selection::Combined, max_samples, max_diagnostics)
    }

    pub fn with_events(max_samples: usize, max_diagnostics: usize) -> Self {
        Self::build(Selection::Timeline, max_samples, max_diagnostics)
    }

    /// Header-inclusive event stream for one-shot detail analysis.
    pub fn with_detail(max_samples: usize, max_diagnostics: usize) -> Self {
        let mut analyzer = Self::with_events(max_samples, max_diagnostics);
        analyzer.state.analysis.detail = true;
        analyzer.reader.preserve_headers();
        analyzer
    }

    /// True only when the complete last input page was plain ASCII in
    /// replacement history. Original offsets and syntax checks still apply.
    pub fn history_page(&self) -> bool {
        self.reader.history_page()
    }

    pub fn configure_activity(&mut self, literals: bool) {
        self.state.analysis.literals = literals;
        self.state.analysis.inline = true;
    }
    pub fn enable_activity(&mut self) {
        self.state.analysis.native = Some(Vec::new());
    }
    pub fn take_activity(&mut self) -> Vec<Event> {
        self.state
            .analysis
            .native
            .as_mut()
            .map(std::mem::take)
            .unwrap_or_default()
    }

    pub fn take_events(&mut self) -> Vec<serde_json::Value> {
        self.state
            .analysis
            .events
            .as_mut()
            .map(std::mem::take)
            .unwrap_or_default()
    }

    fn build(selection: Selection, max_samples: usize, max_diagnostics: usize) -> Self {
        let analysis = SummaryAnalysis {
            max_samples,
            ledger: usage::Ledger::default(),
            detail: false,
            native: None,
            literals: false,
            inline: false,
            events: (selection == Selection::Timeline).then(Vec::new),
            measurements: (selection == Selection::Combined).then(Box::default),
        };
        Self {
            reader: Reader::with_selection(selection),
            state: State::new(analysis, max_diagnostics),
        }
    }

    pub fn push(&mut self, bytes: &[u8]) -> Result<(), Error> {
        self.state.push(&mut self.reader, bytes)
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
        let line_count = state.end(reader)?;
        let meta = state.metadata.meta;
        let inherited = meta.is_subagent || meta.forked_from_id.is_some();
        Ok(Summary {
            bytes_read,
            line_count,
            record_count: state.rows,
            recognized_records: state.recognized,
            invalid_records: state.invalid,
            diagnostics: state.diagnostics,
            token_usage: state.analysis.ledger.finish(inherited, state.invalid > 0)?,
            events: state.analysis.events.unwrap_or_default(),
            activity_events: state.analysis.native.unwrap_or_default(),
            inspection: state.analysis.measurements.map(|m| Box::new(m.finish())),
            meta,
        })
    }
}
