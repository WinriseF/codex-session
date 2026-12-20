//! The reader has already reconciled responses with cumulative counters.
//! Retain exactly that stream for the detail graph and expose source row
//! numbers so the host can share a single reference object for every row.
use super::{Body, Entry, Journal, Row, Text};
use crate::{
    Counts, Error,
    audit::tools::Segment,
    timeline::{
        activity::{Activity, Analysis, ParseCoverage, Turn},
        calendar::utc,
    },
};
use serde::Serialize;

pub(super) struct Sample {
    pub seq: Row,
    pub turn: Option<Text>,
    pub model: Option<Text>,
    pub response: bool,
    pub usage: Counts,
    pub timestamp: Option<Text>,
    pub activity: Activity,
    cwd: Option<Text>,
}

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "TokenUsageNumbers")
)]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Counters {
    input: u64,
    cached_input: u64,
    cache_write_input: u64,
    output: u64,
    reasoning_output: u64,
    total: u64,
    fresh_input: u64,
}
impl From<Counts> for Counters {
    fn from(c: Counts) -> Self {
        Self {
            input: c.input,
            cached_input: c.cached_input,
            cache_write_input: c.cache_write_input,
            output: c.output,
            reasoning_output: c.reasoning_output,
            total: c.total,
            fresh_input: c.fresh_input,
        }
    }
}

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "TokenUsageSample", optional_fields)
)]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Token {
    #[serde(flatten)]
    counts: Counters,
    sequence: Row,
    id: Text,
    source_ref: Row,
    model: Option<Text>,
    cwd: Option<Text>,
    turn_id: Option<Text>,
    timestamp: Option<Text>,
    #[cfg_attr(feature = "bindings", ts(optional, type = "true"))]
    #[serde(skip_serializing_if = "Option::is_none")]
    response_only: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    context_window: Option<Option<f64>>,
}

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "RequestActivity", optional_fields)
)]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    id: String,
    token_sample_id: Text,
    sequence: Row,
    timestamp: Option<Text>,
    started_at: Option<Text>,
    turn_id: Option<Text>,
    cwd: Option<Text>,
    model: Option<Text>,
    total_tokens: u64,
    output_tokens: u64,
    reasoning_output_tokens: u64,
    visible_output_tokens: u64,
    reasoning_share_of_output: Option<f64>,
    #[serde(flatten)]
    activity: Activity,
    reasoning_item_count: u32,
    assistant_message_count: u32,
    tool_call_ids: Vec<usize>,
    source_ref: Row,
}

impl Sample {
    pub(super) fn render(
        self,
        rows: &[Entry],
        seg: Segment,
        tools: Vec<usize>,
    ) -> (Token, Request) {
        let seq = self.seq;
        let r = &rows[seq as usize - 1];
        let start = seg.start.and_then(|seq| {
            let opener = &rows[seq as usize - 1];
            opener.started.clone().or_else(|| opener.timestamp.clone())
        });
        let id: Text = format!("token-{seq}").into();
        let token = Token {
            counts: self.usage.into(),
            sequence: seq,
            id: id.clone(),
            source_ref: seq,
            model: self.model.clone(),
            cwd: self.cwd.clone(),
            turn_id: self.turn,
            timestamp: self.timestamp.clone(),
            response_only: self.response.then_some(true),
            context_window: (!self.response).then_some(match r.body {
                Body::Counters { window, .. } => window,
                _ => None,
            }),
        };
        let request = Request {
            id: format!("request-{id}"),
            token_sample_id: id,
            sequence: seq,
            timestamp: self.timestamp,
            started_at: start,
            turn_id: r.scope.clone(),
            cwd: self.cwd,
            model: self.model,
            total_tokens: self.usage.total,
            output_tokens: self.usage.output,
            reasoning_output_tokens: self.usage.reasoning_output,
            visible_output_tokens: self.usage.visible_output,
            reasoning_share_of_output: seg.share,
            activity: self.activity,
            reasoning_item_count: seg.reasoning,
            assistant_message_count: seg.assistant,
            tool_call_ids: tools,
            source_ref: seq,
        };
        (token, request)
    }
}

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "SessionMetadata", optional_fields)
)]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Metadata {
    id: Option<String>,
    cwd: Option<String>,
    started_at: Option<String>,
    ended_at: Option<String>,
    model: Option<String>,
    models: Vec<String>,
    cli_version: Option<String>,
    git_branch: Option<String>,
    forked_from_id: Option<String>,
    is_subagent: bool,
}

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "SessionTokenUsage", optional_fields)
)]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Usage {
    #[cfg_attr(feature = "bindings", ts(type = "'available' | 'missing' | 'invalid'"))]
    status: &'static str,
    #[cfg_attr(feature = "bindings", ts(type = "'session' | 'possibly-inherited'"))]
    scope: &'static str,
    complete: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pricing_conflict: Option<bool>,
    context_window: Option<u64>,
    total: Option<Counters>,
    #[cfg_attr(feature = "bindings", ts(optional, type = "'cumulative' | 'samples'"))]
    total_source: Option<&'static str>,
}

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "TurnPerformance", optional_fields)
)]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Timing {
    id: String,
    started_at: Option<String>,
    first_response_at: Option<String>,
    ended_at: Option<String>,
    first_response_latency_ms: Option<f64>,
    #[cfg_attr(
        feature = "bindings",
        ts(optional, type = "'recorded' | 'correlated' | 'estimated'")
    )]
    first_response_source: Option<&'static str>,
    duration_ms: Option<f64>,
    #[cfg_attr(
        feature = "bindings",
        ts(optional, type = "'recorded' | 'correlated' | 'estimated'")
    )]
    duration_source: Option<&'static str>,
    model: Option<String>,
    cwd: Option<String>,
    output_tokens: u64,
    request_count: usize,
}
impl From<Turn> for Timing {
    fn from(t: Turn) -> Self {
        Self {
            id: t.id,
            started_at: t.start.map(utc),
            first_response_at: t.first.map(utc),
            ended_at: t.end.map(utc),
            first_response_latency_ms: t.first_response_latency_ms,
            first_response_source: t.first_response_source,
            duration_ms: t.duration_ms,
            duration_source: t.duration_source,
            model: t.model,
            cwd: t.cwd,
            output_tokens: t.output_tokens,
            request_count: t.request_count,
        }
    }
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "TokenWarning"))]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Warning {
    code: &'static str,
    id: String,
    message: &'static str,
    source_ref: u64,
    #[cfg_attr(feature = "bindings", ts(type = "'info' | 'warning'"))]
    severity: &'static str,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "Overview"))]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Overview {
    coverage: ParseCoverage,
    meta: Metadata,
    token_usage: Usage,
    turns: Vec<Timing>,
    warnings: Vec<Warning>,
}

impl Journal {
    pub fn overview(&mut self, summary: &crate::Summary) {
        let meta = &summary.meta;
        let usage = &summary.token_usage;
        let models = meta.turn_models();
        self.overview = Some(Overview {
            coverage: ParseCoverage::default(),
            meta: Metadata {
                id: meta.id.clone(),
                cwd: meta.cwd.clone(),
                started_at: meta.started_at.clone(),
                ended_at: meta.ended_at.clone(),
                model: models.last().cloned(),
                models,
                cli_version: meta.cli_version.clone(),
                git_branch: meta.git_branch.clone(),
                forked_from_id: meta.forked_from_id.clone(),
                is_subagent: meta.is_subagent,
            },
            token_usage: Usage {
                status: usage.status,
                scope: usage.scope,
                complete: usage.complete,
                pricing_conflict: usage.pricing_conflict,
                context_window: usage.context_window,
                total: usage.total.map(Counters::from),
                total_source: usage.total_source,
            },
            turns: Vec::new(),
            warnings: summary
                .diagnostics
                .samples
                .iter()
                .filter(|d| d.code.starts_with("TOKEN_"))
                .map(|d| Warning {
                    code: d.code,
                    id: format!("{}-{}", d.code, d.source_ref.sequence),
                    message: d.code,
                    source_ref: d.source_ref.sequence,
                    severity: d.severity,
                })
                .collect(),
        });
    }

    pub fn step(&mut self, step: crate::Step) -> Result<(), Error> {
        let seq = Row::try_from(step.source_ref.sequence).map_err(|_| Error::Limit)?;
        if seq == 0
            || seq as usize > self.rows.len()
            || self.samples.last().is_some_and(|prev| prev.seq >= seq)
        {
            return Err(Error::Limit);
        }
        self.samples.push(Sample {
            seq,
            turn: step.turn_id.as_deref().map(Text::from),
            model: step.model.as_deref().map(Text::from),
            cwd: step.cwd.as_deref().map(Text::from),
            usage: step.usage,
            timestamp: step.timestamp.map(Text::from),
            response: step.response_ref.is_some_and(|r| r.sequence == seq as u64),
            activity: Activity::default(),
        });
        Ok(())
    }

    pub fn activity(&mut self, analysis: &mut Analysis) -> Result<(), Error> {
        analysis.detail_execs(&self.coverage);
        if self.samples.len() != analysis.requests.len() {
            return Err(Error::Limit);
        }
        for (sample, request) in self
            .samples
            .iter_mut()
            .zip(std::mem::take(&mut analysis.requests))
        {
            sample.activity = request;
        }
        let overview = self.overview.as_mut().ok_or(Error::Limit)?;
        overview.coverage = analysis.coverage();
        overview.turns = std::mem::take(&mut analysis.turns)
            .into_iter()
            .map(Timing::from)
            .collect();
        Ok(())
    }
}
