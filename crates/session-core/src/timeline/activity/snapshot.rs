//! Compact import projection. Consume the settled ledger and activity in
//! lockstep. No location, execution graph, or source text leaves this path.
use super::{Activity, Analysis, Coverage, Turn};
use crate::{Counts, Error, MAX_SAFE, Step, Summary, timeline::calendar::utc};
use serde::Serialize;
use std::{iter::Zip, sync::Arc, vec::IntoIter};

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "TimelineImport"))]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportReport {
    source_id: String,
    size_bytes: u64,
    bytes_read: u64,
    record_count: u64,
    invalid_records: u64,
    step_count: usize,
    turn_count: usize,
    #[serde(flatten)]
    coverage: Coverage,
    unlinked_results: usize,
    unlinked_continuations: usize,
    complete: bool,
}

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "TimelineFileReport")
)]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileReport {
    #[serde(flatten)]
    pub import: ImportReport,
    line_count: u64,
    warning_count: u64,
    #[cfg_attr(feature = "bindings", ts(optional))]
    session_id: Option<String>,
    #[cfg_attr(feature = "bindings", ts(optional))]
    parent_id: Option<String>,
    #[cfg_attr(feature = "bindings", ts(type = "TokenUsage['scope']"))]
    scope: &'static str,
    reasoning_share_of_output: Option<f64>,
    tool_request_rate: Option<f64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Header {
    id: String,
    size: u64,
    cwd: Option<String>,
    started_at: Option<String>,
    ended_at: Option<String>,
    model: Option<String>,
    models: Vec<String>,
    total: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pricing_conflict: Option<bool>,
}

#[derive(Serialize)]
pub struct Sample {
    #[serde(flatten)]
    usage: Counts,
    #[serde(flatten)]
    activity: Activity,
    timestamp: Option<String>,
    cwd: Option<Arc<str>>,
    model: Option<Arc<str>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Timing {
    started_at: Option<String>,
    ended_at: Option<String>,
    cwd: Option<String>,
    model: Option<String>,
    request_count: usize,
    output_tokens: u64,
    first_response_latency_ms: Option<f64>,
    duration_ms: Option<f64>,
}

pub struct Snapshot {
    pub header: Header,
    pub report: FileReport,
    steps: Zip<IntoIter<Step>, IntoIter<Activity>>,
    turns: IntoIter<Turn>,
}

impl Analysis {
    pub fn snapshot(self, summary: Summary, id: String, size: u64) -> Result<Snapshot, Error> {
        let meta = summary.meta;
        let usage = summary.token_usage;
        if size > MAX_SAFE
            || id.is_empty()
            || id.len() > 4096
            || usage.steps.len() != self.requests.len()
        {
            return Err(Error::Limit);
        }
        let models = meta.turn_models();
        Ok(Snapshot {
            report: FileReport {
                import: ImportReport {
                    source_id: id.clone(),
                    size_bytes: size,
                    bytes_read: summary.bytes_read,
                    record_count: summary.record_count,
                    invalid_records: summary.invalid_records,
                    step_count: self.requests.len(),
                    turn_count: self.turns.len(),
                    coverage: self.coverage,
                    unlinked_results: self.unlinked_results,
                    unlinked_continuations: self.unlinked_continuations,
                    complete: usage.complete,
                },
                line_count: summary.line_count,
                warning_count: summary.diagnostics.warning_count,
                session_id: meta.id,
                parent_id: meta.forked_from_id,
                scope: usage.scope,
                reasoning_share_of_output: self.activity.reasoning_share_of_output,
                tool_request_rate: self.activity.tool_request_rate,
            },
            header: Header {
                id,
                size,
                cwd: meta.cwd,
                started_at: meta.started_at,
                ended_at: meta.ended_at,
                model: models.last().cloned(),
                models,
                total: usage.total.map(|t| t.total),
                pricing_conflict: usage.pricing_conflict,
            },
            steps: usage.steps.into_iter().zip(self.requests),
            turns: self.turns.into_iter(),
        })
    }
}

impl Snapshot {
    pub fn samples(&mut self) -> impl ExactSizeIterator<Item = Sample> + '_ {
        self.steps.by_ref().map(|(step, activity)| Sample {
            usage: step.usage,
            activity,
            timestamp: step.timestamp,
            cwd: step.cwd,
            model: step.model,
        })
    }

    pub fn timings(&mut self) -> impl ExactSizeIterator<Item = Timing> + '_ {
        self.turns.by_ref().map(|t| Timing {
            started_at: t.start.map(utc),
            ended_at: t.end.map(utc),
            cwd: t.cwd,
            model: t.model,
            request_count: t.request_count,
            output_tokens: t.output_tokens,
            first_response_latency_ms: t.first_response_latency_ms,
            duration_ms: t.duration_ms,
        })
    }
}
