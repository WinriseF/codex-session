//! Correlate evidence by source order. Timestamps affect intervals, never pairing.
mod bindings;
mod log;
pub use log::Log;
pub mod legacy;
pub use bindings::Bindings;
pub(crate) mod output;
pub mod projection;
pub mod snapshot;
use crate::audit::{
    exec::Decoded,
    handles::Owners,
    tools::{command, continuation, leaf},
};
use crate::{Error, Location, checked_sum};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    #[serde(skip)]
    binding: bindings::Binding,
    source: Location,
    kind: Kind,
    #[serde(skip_serializing_if = "Option::is_none")]
    at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    turn_start: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    turn: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    first: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    duration: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    call: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    names: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    handle: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cell: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    sessions: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    calls: Vec<(String, Option<String>)>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    web: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    running: bool,
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq, Copy, Clone)]
#[serde(rename_all = "camelCase")]
enum Kind {
    Context,
    Start,
    User,
    UserMessage,
    Assistant,
    End,
    Abort,
    Call,
    Result,
    ToolEnd,
    ProcessEnd,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Sample {
    sequence: u64,
    turn: Option<std::sync::Arc<str>>,
    at: Option<i64>,
    cwd: Option<std::sync::Arc<str>>,
    model: Option<std::sync::Arc<str>>,
    output: u64,
    #[serde(default)]
    reasoning: u64,
}

impl From<&crate::Step> for Sample {
    fn from(step: &crate::Step) -> Self {
        Self {
            sequence: step.source_ref.sequence,
            turn: step.turn_id.clone(),
            cwd: step.cwd.clone(),
            model: step.model.clone(),
            output: step.usage.output,
            reasoning: step.usage.reasoning_output,
            at: step.timestamp.as_deref().and_then(super::calendar::instant),
        }
    }
}

impl Sample {
    pub fn missing_timestamp(&self) -> bool {
        self.at.is_none()
    }
    pub fn set_timestamp(&mut self, milliseconds: Option<i64>) {
        self.at = milliseconds;
    }
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "TurnTiming"))]
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Turn {
    pub(crate) id: String,
    #[serde(skip)]
    priority: u8,
    pub(crate) start: Option<i64>,
    pub(crate) first: Option<i64>,
    pub(crate) end: Option<i64>,
    pub(crate) first_response_latency_ms: Option<f64>,
    pub(crate) duration_ms: Option<f64>,
    #[cfg_attr(feature = "bindings", ts(type = "'recorded' | 'correlated' | null"))]
    pub(crate) first_response_source: Option<&'static str>,
    #[cfg_attr(feature = "bindings", ts(type = "'recorded' | 'correlated' | null"))]
    pub(crate) duration_source: Option<&'static str>,
    pub(crate) model: Option<String>,
    pub(crate) cwd: Option<String>,
    pub(crate) request_count: usize,
    pub(crate) output_tokens: u64,
}

fn delta(start: Option<i64>, end: Option<i64>) -> Option<f64> {
    end?.checked_sub(start?)
        .filter(|v| *v >= 0)
        .map(|v| v as f64)
}

impl Turn {
    fn observe(&mut self, e: &Event) {
        use Kind::*;
        // A terminal event can also supply the recorded start when the
        // beginning of a turn is absent from the log.
        if let Some(start) = e.turn_start
            && self.priority < 5
        {
            self.start = Some(start);
            self.priority = 5;
        }
        let priority = match e.kind {
            Context => {
                self.model = e.model.clone().or(self.model.take());
                self.cwd = e.cwd.clone().or(self.cwd.take());
                1
            }
            Start => 2,
            User => 3,
            UserMessage => 4,
            Assistant => {
                self.first = self.first.into_iter().chain(e.at).min();
                return;
            }
            End | Abort => {
                self.end = e.at.or(self.end);
                if let Some(ms) = e.first {
                    self.first_response_latency_ms = Some(ms);
                    self.first_response_source = Some("recorded");
                }
                if let Some(ms) = e.duration {
                    self.duration_ms = Some(ms);
                    self.duration_source = Some("recorded");
                }
                return;
            }
            _ => return,
        };
        if e.at.is_some()
            && (priority > self.priority || (priority == self.priority && e.at < self.start))
        {
            self.start = e.at;
            self.priority = priority;
        }
    }

    fn finish(&mut self) {
        if self.first_response_latency_ms.is_none()
            && let Some(ms) = delta(self.start, self.first)
        {
            self.first_response_latency_ms = Some(ms);
            self.first_response_source = Some("correlated");
        }
        if self.duration_ms.is_none()
            && let Some(ms) = delta(self.start, self.end)
        {
            self.duration_ms = Some(ms);
            self.duration_source = Some("correlated");
        }
    }
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Execution {
    call_id: Option<String>,
    turn_id: Option<String>,
    names: Vec<String>,
    source_refs: Vec<Location>,
    start: Option<i64>,
    end: Option<i64>,
    duration_ms: Option<f64>,
    #[cfg_attr(feature = "bindings", ts(type = "'recorded' | 'correlated' | null"))]
    duration_source: Option<&'static str>,
    #[serde(skip)]
    explicit_end: bool,
    #[serde(skip)]
    process_closed: bool,
    #[serde(skip)]
    shared: bool,
    #[serde(skip)]
    command_batch: bool,
    #[serde(skip)]
    resumes: Vec<(u64, Option<String>)>,
}
impl Execution {
    fn apply(&mut self, e: &Event, continued: bool) {
        self.source_refs.push(e.source);
        if continued {
            let start = match (self.end, self.duration_ms) {
                (Some(end), Some(duration)) => Some((end as f64 - duration).trunc()),
                _ => self.start.map(|v| v as f64),
            };
            if let (Some(start), Some(end)) = (start, e.at)
                && end as f64 >= start
            {
                self.duration_ms = Some(end as f64 - start);
                self.duration_source = Some("correlated");
                self.end = Some(end);
            }
        } else if !self.explicit_end {
            if let Some(ms) = e.duration {
                self.end = e.at.or(self.end);
                self.duration_ms = Some(ms);
                self.duration_source = Some("recorded");
                self.explicit_end = e.kind == Kind::ToolEnd;
            } else if self.duration_source != Some("recorded") {
                self.end = e.at.or(self.end);
                self.duration_ms = delta(self.start, self.end);
                self.duration_source = self.duration_ms.map(|_| "correlated");
            }
        }
    }
    fn interval(&self) -> Option<(f64, f64)> {
        let end = self.end? as f64;
        Some((end - self.duration_ms?, end))
    }
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "StepActivity"))]
#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Activity {
    pub span_ms: Option<f64>,
    pub tool_call_count: usize,
    pub tool_execution_count: usize,
    pub timed_tool_execution_count: usize,
    pub tool_duration_ms: f64,
}

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "TimelineAnalysis")
)]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Analysis {
    activity: super::Metrics,
    performance: super::Performance,
    pub(crate) turns: Vec<Turn>,
    executions: Vec<Execution>,
    pub(crate) requests: Vec<Activity>,
    unlinked_results: usize,
    unlinked_continuations: usize,
    tool_duration_ms: f64,
    observed_tool_ms: f64,
    #[serde(flatten)]
    coverage: Coverage,
}

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "TimelineCoverage")
)]
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Coverage {
    truncated_fields: usize,
    exec_count: usize,
    opaque_execs: usize,
    pub(crate) partial_execs: usize,
}
impl Coverage {
    pub(crate) fn observe_exec(&mut self, decoded: Decoded) {
        match decoded {
            Decoded::Ordinary => return,
            Decoded::Opaque => self.opaque_execs += 1,
            Decoded::Partial => self.partial_execs += 1,
            Decoded::Known => {}
        }
        self.exec_count += 1;
    }
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseCoverage {
    pub truncated_fields: usize,
    pub opaque_execs: usize,
    pub partial_execs: usize,
    pub unlinked_continuations: usize,
    pub unlinked_results: usize,
}

impl Analysis {
    pub fn coverage(&self) -> ParseCoverage {
        ParseCoverage {
            truncated_fields: self.coverage.truncated_fields,
            opaque_execs: self.coverage.opaque_execs,
            partial_execs: self.coverage.partial_execs,
            unlinked_continuations: self.unlinked_continuations,
            unlinked_results: self.unlinked_results,
        }
    }

    // Detail may recover scripts whose selected fields exceeded the timeline
    // budget. Use its complete script counts, retaining the projection warnings.
    pub(crate) fn detail_execs(&mut self, detail: &Coverage) {
        self.coverage.exec_count = detail.exec_count;
        self.coverage.opaque_execs = detail.opaque_execs;
        self.coverage.partial_execs = detail.partial_execs;
    }

    /// Detail builds its own tool graph. Keep metrics and linkage counters.
    pub fn omit_executions(&mut self) {
        self.executions.clear();
    }
}

fn union(mut intervals: Vec<(f64, f64)>, start: Option<f64>, end: Option<f64>) -> f64 {
    intervals.sort_unstable_by(|a, b| a.0.total_cmp(&b.0));
    let mut cursor = start.unwrap_or(f64::NEG_INFINITY);
    let mut sum = 0.;
    for (a, b) in intervals {
        let right = b.min(end.unwrap_or(f64::INFINITY));
        sum += (right - a.max(cursor)).max(0.);
        cursor = cursor.max(right);
    }
    sum
}

#[derive(Default)]
struct Tools<'a> {
    units: Vec<Execution>,
    calls: HashMap<&'a str, (usize, Option<&'a Event>)>,
    open_calls: HashSet<&'a str>,
    ambiguous: HashSet<&'a str>,
    shared_polls: HashMap<&'a str, Vec<usize>>,
    sessions: Owners<&'a str>,
    cells: Owners<&'a str>,
    owners: Vec<(Option<&'a str>, &'a Event)>,
    running: HashMap<Option<&'a str>, HashSet<usize>>,
    pending: HashMap<&'a str, Vec<&'a Event>>,
    web: HashMap<Option<&'a str>, Vec<usize>>,
    unlinked: usize,
    end_turns: HashMap<&'a str, Option<&'a str>>,
    continuations: usize,
}

impl<'a> Tools<'a> {
    fn result(&mut self, i: usize, poll: Option<&'a Event>, e: &'a Event) {
        let owner = self.owners[i].1;
        // An explicit wait on a live cell delivers the original script's prints.
        let input = poll.and_then(|p| match p.calls.as_slice() {
            [(name, Some(key))] => Some((name.as_str(), key.as_str())),
            _ => None,
        });
        let source = match poll {
            Some(p)
                if p.binding.script
                    || !matches!(input,Some(("wait",key)) if key.starts_with("cell:")) =>
            {
                p
            }
            _ => owner,
        };
        let accepts = source.binding.print.accepts(e.binding.wrapper);
        let terminal = e.binding.terminal_process || (accepts && e.binding.printed_exit);
        let sessions = if accepts { e.sessions.as_slice() } else { &[] };
        self.units[i].apply(e, poll.is_some());
        // A cell identifies the outer execution, including non-shell and shared batches.
        if e.binding.terminal_cell {
            self.cells.close(i);
        } else if let Some(cell) = e.cell.as_deref() {
            self.cells.bind(cell, i);
        }
        if self.units[i].command_batch {
            if self.units[i].shared {
                if terminal
                    && let Some((_, key)) = input
                    && key.starts_with("session:")
                {
                    self.sessions.close_key(i, key);
                }
                // Identifiable at batch level only. Never split a shared result
                // into synthetic per-process successes or timings.
                for handle in sessions {
                    // A mixed call may also print the ID of a process it only polled.
                    if !self.owners[i]
                        .1
                        .calls
                        .iter()
                        .any(|(_, key)| key.as_ref() == Some(handle))
                    {
                        self.sessions.claim(handle, i, owner.source.sequence);
                    }
                }
                return;
            }
            if self.units[i].process_closed {
                return;
            }
            self.units[i].process_closed = terminal;
            let running = self.running.entry(self.owners[i].0).or_default();
            let printed = (sessions.len() == 1).then(|| sessions[0].as_str());
            if (e.running || (printed.is_some() && e.binding.can_run)) && !terminal {
                running.insert(i);
            } else {
                running.remove(&i);
            }
            if terminal {
                self.sessions.close(i);
            } else if let Some(handle) = e.handle.as_deref().or(printed) {
                self.sessions.claim(handle, i, owner.source.sequence);
            }
        }
    }
    fn shared_result(&mut self, id: &str, e: &Event) -> bool {
        // The response belongs to the poll group. Keep its source for inspection
        // without assigning its entire duration to each independent command.
        let Some(indices) = self.shared_polls.remove(id) else {
            return false;
        };
        for index in indices {
            self.units[index].source_refs.push(e.source);
        }
        true
    }
    fn observe(&mut self, e: &'a Event, turn: Option<&'a str>) {
        let id = e.call.as_deref();
        if let Some(id) = id {
            if e.kind == Kind::Call {
                if !self.open_calls.insert(id) {
                    self.ambiguous.insert(id);
                }
                self.calls.remove(id);
                self.shared_polls.remove(id);
            } else if self.ambiguous.contains(id) {
                self.unlinked += usize::from(e.kind == Kind::Result);
                return;
            } else if e.kind == Kind::Result {
                self.open_calls.remove(id);
            }
        }
        if e.kind != Kind::Call {
            if let Some((i, poll)) = id.and_then(|k| self.calls.get(k)).copied() {
                self.result(i, poll, e);
                return;
            }
            if e.kind == Kind::Result && id.is_some_and(|id| self.shared_result(id, e)) {
                return;
            }
            if e.web
                && id.is_none()
                && let Some(i) = self.web.entry(turn).or_default().pop()
            {
                self.result(i, None, e);
                return;
            }
            if let Some(id) = id {
                if e.kind == Kind::ToolEnd {
                    self.end_turns.insert(id, turn);
                }
                self.pending.entry(id).or_default().push(e);
                return;
            }
            if e.kind == Kind::Result {
                self.unlinked += 1;
                return;
            }
        }
        let mut linked = Vec::new();
        let mut names = e.names.clone();
        let mut resumes = 0;
        let mut resolved = 0;
        for (name, link) in &e.calls {
            if !continuation(leaf(&name.trim().to_ascii_lowercase())) {
                names.push(name.clone());
                continue;
            }
            resumes += 1;
            let target = match link.as_deref() {
                Some(key) if key.starts_with("source:") => {
                    let source = key[7..].parse::<u64>().ok();
                    self.running.get(&turn).and_then(|active| {
                        active
                            .iter()
                            .find(|&&i| Some(self.owners[i].1.sequence()) == source)
                    })
                }
                Some(key) if key.starts_with("cell:") => self.cells.get(&key),
                Some(key) => self.sessions.get(&key),
                None if leaf(&name.trim().to_ascii_lowercase()) == "wait" => None,
                None => self
                    .running
                    .get(&turn)
                    .filter(|set| set.len() == 1)
                    .and_then(|set| set.iter().next()),
            };
            let Some(&i) = target else {
                self.continuations += 1;
                continue;
            };
            resolved += 1;
            if self.units[i]
                .source_refs
                .last()
                .is_some_and(|r| r.sequence == e.source.sequence)
            {
                continue;
            }
            linked.push(i);
            self.units[i].source_refs.push(e.source);
            self.units[i]
                .resumes
                .push((e.source.sequence, turn.map(str::to_owned)));
        }
        let continued = resumes > 0 && names.is_empty();
        let i = if continued {
            if resolved != resumes {
                return;
            }
            if linked.len() != 1 {
                if let Some(id) = id {
                    self.shared_polls.insert(id, linked);
                    if let Some(pending) = self.pending.get_mut(id)
                        && let Some(index) = pending.iter().position(|r| r.kind == Kind::Result)
                    {
                        let result = pending.remove(index);
                        self.open_calls.remove(id);
                        self.shared_result(id, result);
                    }
                }
                return;
            }
            linked[0]
        } else {
            let i = self.units.len();
            let mut unit = Execution {
                call_id: e.call.clone(),
                turn_id: turn.map(str::to_owned),
                shared: names.len() + resumes > 1,
                command_batch: names
                    .iter()
                    .any(|n| command(leaf(&n.trim().to_ascii_lowercase()))),
                names,
                ..Default::default()
            };
            if e.kind == Kind::ToolEnd {
                unit.apply(e, false)
            } else {
                unit.source_refs.push(e.source);
                if e.web {
                    self.web.entry(turn).or_default().push(i)
                } else {
                    unit.start = e.at;
                }
            }
            self.owners.push((turn, e));
            self.units.push(unit);
            i
        };
        if let Some(id) = id {
            let poll = continued.then_some(e);
            self.calls.insert(id, (i, poll));
            for result in self.pending.remove(id).unwrap_or_default() {
                if result.kind == Kind::Result {
                    self.open_calls.remove(id);
                }
                self.result(i, poll, result)
            }
        }
    }
}

pub fn analyze(events: Vec<Event>, samples: Vec<Sample>) -> Result<Analysis, Error> {
    analyze_pages(&[events], samples)
}

/// Pages are already ordered by source sequence. Keep references stable for
/// pending out-of-order results without flattening the event storage.
pub fn analyze_pages(pages: &[Vec<Event>], samples: Vec<Sample>) -> Result<Analysis, Error> {
    analyze_mode(pages, samples, false)
}

/// Preserve recorded durations across timeline and detail projections.
pub fn analyze_mode(
    pages: &[Vec<Event>],
    samples: Vec<Sample>,
    _detail: bool,
) -> Result<Analysis, Error> {
    use Kind::*;
    if pages.iter().map(Vec::len).sum::<usize>() > 250_000 || samples.len() > 100_000 {
        return Err(Error::Limit);
    }
    let mut coverage = Coverage::default();
    let mut tools = Tools::default();
    let mut turns = Vec::<Turn>::new();
    let mut ids = HashMap::<&str, usize>::new();
    let mut current = None;
    let mut segments = HashMap::<Option<&str>, Option<i64>>::new();
    let mut requests = Vec::with_capacity(samples.len());
    let mut events_iter = pages.iter().flatten().peekable();
    let mut request_index =
        HashMap::<Option<&str>, Vec<(u64, usize, Option<i64>, Option<i64>)>>::new();
    let mut id_bytes = 0usize;
    for step in samples.iter().map(Some).chain([None]) {
        while let Some(e) =
            events_iter.next_if(|e| step.is_none_or(|s| e.source.sequence <= s.sequence))
        {
            coverage.truncated_fields += usize::from(e.binding.truncated);
            coverage.observe_exec(e.binding.decoded);
            if matches!(e.kind, Context | Start)
                && let Some(id) = e.turn.as_deref()
            {
                if current != Some(id)
                    && let Some(i) = current.and_then(|k| ids.get(k).copied())
                {
                    turns[i].end = turns[i].end.or(e.at);
                }
                current = Some(id);
            }
            if e.kind == ProcessEnd {
                if let Some(key) = e.handle.as_deref()
                    && let Some(&i) = tools.sessions.get(&key)
                    && tools.owners[i].0 == e.turn.as_deref()
                {
                    tools.sessions.ended(key, e.source.sequence);
                    if let Some(active) = tools.running.get_mut(&tools.owners[i].0) {
                        active.remove(&i);
                    }
                }
                continue;
            }
            let key = e.turn.as_deref().or(current);
            if e.kind == Abort {
                // Preserve explicit handles for recorded follow-ups, but
                // never infer an owner from an interrupted command.
                if let Some(id) = key {
                    tools.running.remove(&Some(id));
                } else {
                    tools.running.clear();
                }
            }
            if matches!(e.kind, Call | Result | ToolEnd) {
                id_bytes += key.map_or(0, str::len);
                if id_bytes > 16 * 1024 * 1024 {
                    return Err(Error::Limit);
                }
                tools.observe(e, key);
                continue;
            }
            let id = key.unwrap_or("");
            let i = *ids.entry(id).or_insert_with(|| {
                turns.push(Turn {
                    id: id.to_owned(),
                    ..Default::default()
                });
                turns.len() - 1
            });
            turns[i].observe(e);
            match e.kind {
                Context | Start => {
                    let start = segments.entry(key).or_default();
                    *start = start.or(e.at);
                }
                User | UserMessage if e.at.is_some() => {
                    segments.insert(key, e.at);
                }
                _ => {}
            }
        }
        let Some(s) = step else { break };
        let key = s.turn.as_deref().or(current);
        let start = segments.insert(key, s.at).flatten();
        request_index
            .entry(key)
            .or_default()
            .push((s.sequence, requests.len(), start, s.at));
        requests.push(Activity {
            span_ms: delta(start, s.at),
            ..Default::default()
        });
        let id = key.unwrap_or("");
        let i = *ids.entry(id).or_insert_with(|| {
            turns.push(Turn {
                id: id.to_owned(),
                ..Default::default()
            });
            turns.len() - 1
        });
        let t = &mut turns[i];
        t.request_count += 1;
        t.output_tokens = checked_sum(t.output_tokens, s.output)?;
        if let Some(value) = s.cwd.as_deref()
            && t.cwd.as_deref() != Some(value)
        {
            t.cwd = Some(value.to_owned())
        }
        if let Some(value) = s.model.as_deref()
            && t.model.as_deref() != Some(value)
        {
            t.model = Some(value.to_owned())
        }
    }
    for (id, pending) in tools.pending {
        if let Some(e) = pending.iter().find(|e| e.kind == ToolEnd) {
            let mut unit = Execution {
                call_id: Some(id.to_owned()),
                turn_id: tools
                    .end_turns
                    .get(id)
                    .copied()
                    .flatten()
                    .map(str::to_owned),
                names: e.names.clone(),
                shared: e.names.len() > 1,
                ..Default::default()
            };
            for end in pending {
                unit.apply(end, false)
            }
            tools.units.push(unit)
        } else {
            tools.unlinked += pending.len()
        }
    }
    turns.retain(|t| {
        t.start.is_some()
            || t.first.is_some()
            || t.request_count > 0
            || t.duration_ms.is_some()
            || t.first_response_latency_ms.is_some()
    });
    for t in &mut turns {
        t.finish()
    }
    turns.sort_by_key(|t| t.start);
    tools.units.sort_by_key(|u| u.source_refs[0].sequence);
    let mut windows = vec![Vec::new(); requests.len()];
    let mut by_turn = HashMap::new();
    for u in &tools.units {
        let key = u.turn_id.as_deref();
        if let Some(interval) = u.interval() {
            by_turn.entry(key).or_insert_with(Vec::new).push(interval)
        }
        // A continuation contributes the same execution to another model
        // window, but never creates another logical call or a second batch
        // inside a single step.
        let mut previous = None;
        let calls = std::iter::once((u.source_refs[0].sequence, key, u.names.len())).chain(
            u.resumes
                .iter()
                .map(|(seq, turn)| (*seq, turn.as_deref(), 0)),
        );
        for (sequence, turn, count) in calls {
            let Some(indices) = request_index.get(&turn) else {
                continue;
            };
            let pos = indices.partition_point(|v| v.0 < sequence);
            let Some(&(_, i, _, _)) = indices.get(pos) else {
                continue;
            };
            if previous == Some(i) {
                continue;
            }
            previous = Some(i);
            let request = &mut requests[i];
            request.tool_call_count += count;
            request.tool_execution_count += 1;
            if let Some(interval) = u.interval() {
                request.timed_tool_execution_count += 1;
                windows[i].push(interval)
            }
        }
    }
    for (_, i, start, end) in request_index.into_values().flatten() {
        requests[i].tool_duration_ms = union(
            std::mem::take(&mut windows[i]),
            start.map(|n| n as f64),
            end.map(|n| n as f64),
        );
    }
    let mut observed_tool_ms = 0.;
    for turn in &turns {
        if let Some(duration) = turn.duration_ms
            && let Some(end) = turn
                .end
                .map(|v| v as f64)
                .or_else(|| turn.start.map(|v| v as f64 + duration))
            && let Some(intervals) = by_turn.get(&(!turn.id.is_empty()).then_some(turn.id.as_str()))
        {
            observed_tool_ms += union(intervals.clone(), Some(end - duration), Some(end));
        }
    }
    let tool_duration_ms = by_turn.into_values().map(|v| union(v, None, None)).sum();
    let mut performance = super::Performance::default();
    let mut activity = super::Metrics {
        request_count: requests.len() as u64,
        tool_execution_count: tools.units.len() as u64,
        timed_tool_execution_count: tools
            .units
            .iter()
            .filter(|u| u.interval().is_some())
            .count() as u64,
        logical_tool_call_count: tools.units.iter().map(|u| u.names.len() as u64).sum(),
        tool_request_count: requests.iter().filter(|r| r.tool_call_count != 0).count() as u64,
        tool_duration_ms,
        observed_tool: observed_tool_ms,
        ..Default::default()
    };
    for t in &turns {
        performance.observe(
            t.first_response_latency_ms,
            t.duration_ms,
            t.output_tokens,
            t.request_count as u64,
        )?;
        activity.observed_duration_ms += t.duration_ms.unwrap_or_default();
    }
    for s in &samples {
        activity.reasoning_output_tokens =
            checked_sum(activity.reasoning_output_tokens, s.reasoning)?;
        activity.visible_output_tokens = checked_sum(
            activity.visible_output_tokens,
            s.output.saturating_sub(s.reasoning),
        )?;
    }
    performance.finish();
    activity.finish();
    Ok(Analysis {
        coverage,
        performance,
        activity,
        turns,
        requests,
        executions: tools.units,
        unlinked_results: tools.unlinked,
        unlinked_continuations: tools.continuations,
        tool_duration_ms,
        observed_tool_ms,
    })
}
