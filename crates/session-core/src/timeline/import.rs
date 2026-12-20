//! Restore the public, flat TimelineFile format. The host supplies local
//! calendar days and optional custom project keys in callback order. Expansion,
//! normalization and validation happen in the same instance as the index.
use super::{File, Point, Turn, activity::Activity};
use crate::{Counts, Error, text::space};
use serde::Deserialize;
use std::{borrow::Cow, collections::HashSet, sync::Arc};

const UNKNOWN: &str = "__unknown_project__";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Import {
    file: Snapshot,
    projects: Option<Vec<String>>,
    days: Vec<Option<String>>,
    started_ms: Option<i64>,
    ended_ms: Option<i64>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "TimelineFile", optional_fields = nullable))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    id: String,
    size: u64,
    cwd: Option<String>,
    started_at: Option<String>,
    ended_at: Option<String>,
    total: Option<u64>,
    models: Vec<String>,
    samples: Vec<Sample>,
    turns: Vec<Timing>,
}

// Read counters directly. Old snapshots can omit visibleOutput, and a
// caller-supplied derived value must not override the primary evidence.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "TimelineSample", optional_fields = nullable))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Sample {
    timestamp: Option<String>,
    model: Option<String>,
    cwd: Option<String>,
    input: u64,
    fresh_input: u64,
    cached_input: u64,
    cache_write_input: u64,
    output: u64,
    reasoning_output: u64,
    total: u64,
    span_ms: Option<f64>,
    tool_call_count: usize,
    tool_execution_count: usize,
    timed_tool_execution_count: usize,
    tool_duration_ms: f64,
}

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "TimelineTurn", optional_fields)
)]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Timing {
    #[cfg_attr(feature = "bindings", ts(optional = nullable))]
    model: Option<String>,
    #[cfg_attr(feature = "bindings", ts(optional = nullable))]
    cwd: Option<String>,
    first_response_latency_ms: Option<f64>,
    duration_ms: Option<f64>,
    request_count: u64,
    output_tokens: u64,
}

pub(crate) fn project_key(cwd: Option<&str>) -> Cow<'_, str> {
    let cwd = cwd
        .unwrap_or_default()
        .trim_matches(space)
        .trim_end_matches(['/', '\\']);
    if cwd.is_empty() {
        return Cow::Borrowed(UNKNOWN);
    }
    let path = if cwd.contains('\\') {
        Cow::Owned(cwd.replace('\\', "/"))
    } else {
        Cow::Borrowed(cwd)
    };
    if let [drive, b':', b'/', ..] = path.as_bytes()
        && drive.is_ascii_alphabetic()
    {
        return Cow::Owned(path.to_lowercase());
    }
    path
}

// Only the normalized values survive import. Repeated project, day and
// model labels share their allocation within a file, including fallback
// to a long root cwd when individual steps did not record their own.
#[derive(Default)]
struct Labels(HashSet<Arc<str>>);

impl Labels {
    fn intern(&mut self, label: &str) -> Arc<str> {
        if let Some(s) = self.0.get(label) {
            return Arc::clone(s);
        }
        let owned = Arc::from(label);
        self.0.insert(Arc::clone(&owned));
        owned
    }
}

impl Import {
    pub fn prepare(self) -> Result<File, Error> {
        let f = self.file;
        let expected = f.samples.len() + f.turns.len() + 2;
        if f.samples.len() > 100_000
            || f.turns.len() > 100_000
            || self.days.len() != expected
            || self
                .projects
                .as_ref()
                .is_some_and(|keys| keys.len() != expected)
        {
            return Err(Error::Limit);
        }
        let mut days = self.days.into_iter();
        let mut keys = self.projects.into_iter().flatten();
        let project = keys
            .next()
            .unwrap_or_else(|| project_key(f.cwd.as_deref()).into_owned());
        let unknown = keys.next().unwrap_or_else(|| UNKNOWN.to_owned());
        let mut labels = Labels::default();
        let root = labels.intern(&project);
        let mut group = |cwd: Option<&str>, model: Option<&str>| {
            let key = if let Some(custom) = keys.next() {
                labels.intern(&custom)
            } else if cwd.is_none() || cwd == f.cwd.as_deref() {
                Arc::clone(&root)
            } else {
                labels.intern(&project_key(cwd))
            };
            let day = days.next().flatten().map(|d| labels.intern(&d));
            (key, day, model.map(|m| labels.intern(m)))
        };
        let samples = f
            .samples
            .into_iter()
            .map(|s| {
                let (project, day, model) = group(s.cwd.as_deref(), s.model.as_deref());
                Point {
                    project,
                    day,
                    model,
                    timestamp: s.timestamp,
                    instant_ms: None,
                    usage: Counts {
                        input: s.input,
                        cached_input: s.cached_input,
                        fresh_input: s.fresh_input,
                        cache_write_input: s.cache_write_input,
                        output: s.output,
                        reasoning_output: s.reasoning_output,
                        visible_output: s.output.saturating_sub(s.reasoning_output),
                        total: s.total,
                    },
                    activity: Activity {
                        span_ms: s.span_ms,
                        tool_call_count: s.tool_call_count,
                        tool_execution_count: s.tool_execution_count,
                        timed_tool_execution_count: s.timed_tool_execution_count,
                        tool_duration_ms: s.tool_duration_ms,
                    },
                }
            })
            .collect();
        let turns = f
            .turns
            .into_iter()
            .map(|t| {
                // A file-level model is never evidence for a particular turn.
                let (project, day, model) = group(t.cwd.as_deref(), t.model.as_deref());
                Turn {
                    project,
                    day,
                    model,
                    first_response_latency_ms: t.first_response_latency_ms,
                    duration_ms: t.duration_ms,
                    request_count: t.request_count,
                    output_tokens: t.output_tokens,
                }
            })
            .collect();
        Ok(File {
            id: f.id,
            size: f.size,
            projects: Vec::new(),
            unknown,
            models: f.models,
            primary: String::new(),
            started_ms: self.started_ms,
            ended_ms: self.ended_ms,
            first_day: None,
            last_day: None,
            start: days.next().flatten(),
            end: days.next().flatten(),
            last: f.ended_at.or(f.started_at),
            project,
            total: f.total,
            unallocated: 0,
            samples,
            turns,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn normalization_and_sharing_follow_the_public_snapshot_contract() {
        assert_eq!(project_key(Some("\u{feff} /Case\\/  ")), "/Case");
        assert_eq!(project_key(Some(" D:\\École\\SDK/// ")), "d:/école/sdk");
        assert_eq!(project_key(Some(" /\\ ")), UNKNOWN);
        assert_eq!(project_key(Some("C:/")), "C:");
        let record = json!({
            "id": "x", "size": 4, "cwd": "D:\\Demo", "models": ["m"],
            "samples": [],
            "turns": [{"outputTokens":1,"requestCount":1},{"outputTokens":0,"requestCount":0,"cwd":"d:/demo/"}]
        });
        let import = |days: &[&str]| {
            serde_json::from_value::<Import>(json!({"file":record,"days":days}))
                .unwrap()
                .prepare()
        };
        assert!(import(&["a"]).is_err());
        let file = import(&["day", "day", "day", "day"]).unwrap();
        assert!(Arc::ptr_eq(&file.turns[0].project, &file.turns[1].project));
        assert!(Arc::ptr_eq(
            file.turns[0].day.as_ref().unwrap(),
            file.turns[1].day.as_ref().unwrap()
        ));
    }
}
