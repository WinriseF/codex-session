//! Ordered joins for tool activity, process runs and file evidence.
//! The caller interns IDs. References are one-based JSONL sequence numbers.
//! Never copy command bodies, output or source byte ranges into this graph.
use crate::{Error, audit::handles::Owners};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

pub mod detail;

type Id = u32;
type Row = u32;
#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "EventStatus"))]
#[derive(Deserialize, Serialize, Copy, Clone, Default, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Status {
    #[default]
    Pending,
    Running,
    Completed,
    Failed,
    Interrupted,
    Unknown,
}
impl Status {
    fn active(self) -> bool {
        matches!(self, Self::Pending | Self::Running)
    }
    fn settled(self) -> Self {
        if self.active() { Self::Unknown } else { self }
    }
}
#[derive(Deserialize, Default)]
#[serde(default)]
struct Handle {
    #[serde(skip)]
    unresolved: bool,
    #[serde(skip)]
    source: Option<Row>,
    session: Option<Id>,
    cell: Option<Id>,
    sessions: Vec<Id>,
}
#[derive(Deserialize, Default)]
#[serde(default)]
struct Call {
    id: Id,
    name: String,
    handle: Handle,
    process: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Kind {
    Call,
    Result,
    End,
    ProcessEnd,
    Web,
    Abort,
    Request,
}
#[derive(Deserialize)]
pub struct Fact {
    kind: Kind,
    seq: Row,
    turn: Option<Id>,
    at: Option<i64>,
    #[serde(default)]
    call: Call,
    #[serde(default)]
    children: Vec<Call>,
    #[serde(default)]
    status: Status,
    duration: Option<f64>,
    #[serde(default)]
    synthetic: bool,
    #[serde(skip)]
    script_only: bool,
    #[serde(skip)]
    terminal_process: bool,
    #[serde(skip)]
    exit_code: Option<f64>,
    #[serde(skip)]
    wrapper: Option<Status>,
    // Only request facts have usage (output, reasoning, timestamp present).
    usage: Option<(u64, u64, bool)>,
}

pub(crate) fn leaf(lower: &str) -> &str {
    lower
        .rsplit(['.', ':', '/'])
        .flat_map(|v| v.rsplit("__"))
        .find(|n| !n.is_empty())
        .unwrap_or(lower)
}
pub(crate) fn continuation(leaf: &str) -> bool {
    matches!(leaf, "wait" | "write_stdin" | "poll")
}
pub const COMMAND_TOOLS: &[&str] = &["exec_command", "shell_command", "local_shell_call"];
pub(crate) fn command(leaf: &str) -> bool {
    COMMAND_TOOLS.contains(&leaf)
}
fn category(lower: &str, leaf: &str) -> &'static str {
    let has = |words: &[&str]| words.iter().any(|v| leaf.contains(v));
    match leaf {
        _ if lower.contains("mcp__") || lower.starts_with("mcp:") => "mcp",
        _ if command(leaf) || continuation(leaf) => "shell",
        "read_mcp_resource" => "file",
        _ if has(&["file", "patch", "image"]) => "file",
        _ if lower.contains("web__") || has(&["web", "browser", "firecrawl", "search_query"]) => {
            "web"
        }
        "update_plan" | "create_goal" | "update_goal" | "get_goal" => "planning",
        "request_user_input" => "interaction",
        _ if has(&["agent", "message", "followup", "interrupt"]) => "collaboration",
        _ => "other",
    }
}

#[derive(Serialize, Default)]
struct Tool {
    seq: Row,
    child: Option<usize>,
    target: Option<usize>,
    logical: bool,
    category: &'static str,
    status: Status,
    refs: Vec<Row>,
    end: Option<Row>,
    duration: Option<f64>,
    recorded: bool,
    // Start is a source timestamp unless a duration reconstructed it.
    start: Option<i64>,
    #[serde(skip)]
    at: Option<i64>,
    #[serde(skip)]
    stop: Option<i64>,
    #[serde(skip)]
    timed: bool,
    #[serde(skip)]
    turn: Option<Id>,
    #[serde(skip)]
    children: usize,
    #[serde(skip)]
    process: Option<usize>,
    #[serde(skip)]
    command: bool,
    #[serde(skip)]
    input_session: Option<Id>,
    #[serde(skip)]
    call: Id,
    #[serde(skip)]
    result_count: usize,
    #[serde(skip)]
    track: bool,
    #[serde(skip)]
    event: bool,
    #[serde(skip)]
    evidence: Status,
    #[serde(skip)]
    closed: bool,
    #[serde(skip)]
    exit_code: Option<f64>,
}
impl Tool {
    // Concurrent polls may arrive out of order. Keep the terminal evidence
    // and all source references, even if a late poll still reports running.
    fn observe_status(&mut self, e: &Fact) -> bool {
        if self.command && self.logical {
            if self.closed {
                if !e.terminal_process || self.status == Status::Unknown {
                    return false;
                }
                if self.status != e.status
                    || self.exit_code.zip(e.exit_code).is_some_and(|(a, b)| a != b)
                {
                    self.status = Status::Unknown;
                    self.exit_code = None;
                    return true;
                }
            }
            self.closed |= e.terminal_process;
            self.exit_code = e.exit_code.or(self.exit_code);
        }
        self.status = if self.children > 0 {
            e.wrapper.unwrap_or(e.status)
        } else if e.script_only && (self.command || self.process.is_some()) {
            Status::Unknown
        } else {
            e.status
        };
        false
    }
    fn timing(
        &mut self,
        end: Option<Row>,
        stop: Option<i64>,
        duration: Option<f64>,
        recorded: bool,
    ) {
        if duration.is_none() && self.recorded {
            return;
        }
        self.end = end.or(self.end);
        self.stop = stop.or(self.stop);
        if let Some(ms) = duration {
            self.duration = Some(ms);
            self.recorded = recorded;
            if let Some(at) = self.stop {
                let start = at as f64 - ms;
                if start.abs() <= 8.64e15 {
                    self.start = Some(start as i64);
                    self.at = self.start;
                }
            }
        } else {
            self.correlate()
        }
    }
    fn correlate(&mut self) {
        if let (Some(start), Some(end)) = (self.at, self.stop)
            && end >= start
        {
            self.duration = Some(end.abs_diff(start) as f64);
            self.recorded = false;
        }
    }
}

#[derive(Default, Serialize)]
struct Process {
    tool: usize,
    status: Status,
    refs: Vec<Row>,
    results: Vec<Row>,
    continuations: Vec<usize>,
    #[serde(skip)]
    seen: HashSet<Row>,
}
impl Process {
    fn push(&mut self, row: Row) {
        if self.seen.insert(row) {
            self.refs.push(row)
        }
    }
}

#[derive(Default)]
struct Links {
    sessions: Owners<Id>,
    cells: Owners<Id>,
    running: HashSet<usize>,
    by_turn: HashMap<Id, HashSet<usize>>,
}
impl Links {
    fn resolve(
        &self,
        h: &Handle,
        turn: Option<Id>,
        source: impl Fn(usize) -> Row,
    ) -> Option<usize> {
        if h.unresolved {
            return None;
        }
        if h.session.is_some() || h.cell.is_some() {
            return h
                .session
                .and_then(|id| self.sessions.get(&id))
                .or_else(|| h.cell.and_then(|id| self.cells.get(&id)))
                .copied();
        }
        let active = if let Some(id) = turn {
            self.by_turn.get(&id)?
        } else {
            &self.running
        };
        if let Some(seq) = h.source {
            return active.iter().copied().find(|&i| source(i) == seq);
        }
        if active.len() == 1 {
            active.iter().next().copied()
        } else {
            None
        }
    }
    fn remember_cell(&mut self, i: usize, e: &Fact) {
        if e.wrapper.is_some_and(|s| s != Status::Running) {
            self.cells.close(i);
        } else if let Some(id) = e.call.handle.cell {
            self.cells.bind(id, i);
        }
    }
    fn remember(&mut self, i: usize, e: &Fact, owner: &Tool) {
        if owner.closed {
            self.sessions.close(i);
        } else if let Some(id) = e.call.handle.session {
            self.sessions.claim(id, i, owner.seq.into());
        }
        self.remember_cell(i, e);
    }
    fn update(&mut self, i: usize, turn: Option<Id>, status: Status) {
        if status == Status::Running {
            self.running.insert(i);
            if let Some(t) = turn {
                self.by_turn.entry(t).or_default().insert(i);
            }
        } else if self.running.remove(&i)
            && let Some(set) = turn.and_then(|t| self.by_turn.get_mut(&t))
        {
            set.remove(&i);
        }
    }
}

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "ToolCategoryMetrics")
)]
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct Bucket {
    #[cfg_attr(
        feature = "bindings",
        ts(
            type = "'shell' | 'file' | 'web' | 'mcp' | 'planning' | 'interaction' | 'collaboration' | 'other'"
        )
    )]
    category: &'static str,
    call_count: usize,
    completed_count: usize,
    failed_count: usize,
    unknown_count: usize,
    timed_call_count: usize,
    duration_ms: f64,
}
// Message markers are much smaller than tool facts and never own strings.
// A request consumes only the markers belonging to its own turn.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Role {
    Start,
    User,
    Reasoning,
    Assistant,
}
#[derive(Deserialize)]
pub struct Marker(Row, Option<Id>, Role);
#[derive(Serialize, Default)]
struct Segment {
    start: Option<Row>,
    reasoning: u32,
    assistant: u32,
    share: Option<f64>,
}
#[derive(Serialize, Default)]
pub struct Graph {
    tools: Vec<Tool>,
    processes: Vec<Process>,
    requests: Vec<Vec<usize>>,
    segments: Vec<Segment>,
    categories: Vec<Bucket>,
    // (row, warning code, tool index or count)
    diagnostics: Vec<(Row, &'static str, usize)>,
    reads: Vec<(usize, Status)>,
}
#[derive(Default)]
struct State {
    graph: Graph,
    ids: HashMap<Id, usize>,
    direct: HashMap<Id, usize>,
    ambiguous: HashSet<Id>,
    links: Links,
    steps: HashMap<Option<Id>, Vec<usize>>,
    web: HashMap<Option<Id>, Vec<usize>>,
}
impl State {
    fn register(&mut self, e: &Fact, c: &Call, child: Option<usize>) -> usize {
        let i = self.graph.tools.len();
        let direct = matches!(e.kind, Kind::Call);
        let lower = c.name.trim().to_lowercase();
        let leaf = leaf(&lower);
        let wait = continuation(leaf);
        let eligible = wait && (leaf != "wait" || c.handle.cell.is_some());
        let target = if eligible {
            self.links
                .resolve(&c.handle, e.turn, |i| self.graph.tools[i].seq)
        } else {
            None
        };
        let children = if child.is_none() { e.children.len() } else { 0 };
        let logical = !wait && children == 0;
        let mut tool = Tool {
            seq: e.seq,
            child,
            target,
            children,
            turn: e.turn,
            call: c.id,
            logical,
            category: category(&lower, leaf),
            command: command(leaf),
            input_session: c.handle.session,
            refs: vec![e.seq],
            at: if direct { e.at } else { None },
            status: e.status,
            event: matches!(e.kind, Kind::End),
            ..Tool::default()
        };
        if !direct && e.at.is_some() {
            tool.end = Some(e.seq);
            tool.stop = e.at;
        }
        if tool.event
            && !matches!(
                c.name.as_str(),
                "web_search" | "apply_patch" | "exec_command"
            )
        {
            tool.category = "mcp"
        }
        if logical {
            self.steps.entry(e.turn).or_default().push(i)
        }
        if tool.category == "web" {
            self.web.entry(e.turn).or_default().push(i)
        }
        if c.id != 0 {
            self.ids.insert(c.id, i);
        }
        if direct && !e.synthetic {
            if let Some(prev) = self.direct.insert(c.id, i) {
                self.graph
                    .diagnostics
                    .push((e.seq, "DUPLICATE_TOOL_CALL", prev));
                // A second open call makes subsequent ID-only results ambiguous.
                if self.graph.tools[prev].result_count == 0 {
                    self.ambiguous.insert(c.id);
                }
            }
            tool.track = true;
            if c.process {
                tool.process = Some(self.graph.processes.len());
                let mut p = Process {
                    tool: i,
                    ..Process::default()
                };
                p.push(e.seq);
                self.graph.processes.push(p);
            } else if let Some(p) = target.and_then(|index| self.graph.tools[index].process) {
                // A second, process-only lookup could choose an owner that
                // was ambiguous in the full graph, e.g. a shared batch.
                let run = &mut self.graph.processes[p];
                run.continuations.push(i);
                run.push(e.seq);
                tool.process = Some(p);
            }
        }
        self.graph.tools.push(tool);
        i
    }
    fn evidence(&mut self, i: usize, e: &Fact, shared: bool) {
        let tool = &mut self.graph.tools[i];
        if !tool.track {
            return;
        }
        tool.result_count += 1;
        if tool.result_count > 1 {
            self.graph
                .diagnostics
                .push((e.seq, "DUPLICATE_TOOL_RESULT", i))
        }
        tool.evidence = if shared { Status::Unknown } else { tool.status };
        if let Some(index) = tool.process {
            let p = &mut self.graph.processes[index];
            p.push(e.seq);
            if !shared {
                p.results.push(e.seq);
                p.status = self.graph.tools[p.tool].status;
            } else {
                p.status = p.status.settled();
            }
        }
    }
    fn apply(&mut self, i: usize, e: &Fact) {
        let result = matches!(e.kind, Kind::Result);
        let tools = &mut self.graph.tools;
        let t = &mut tools[i];
        let mut observe = |t: &mut Tool, index| {
            if t.observe_status(e) {
                self.graph
                    .diagnostics
                    .push((e.seq, "TOOL_RESULT_CONFLICT", index));
            }
        };
        observe(t, i);
        if t.refs.last() != Some(&e.seq) {
            t.refs.push(e.seq);
        }
        if !result && e.duration.is_some() {
            t.timed = true;
        }
        if !result || !t.timed {
            t.timing(e.at.map(|_| e.seq), e.at, e.duration, true);
        }
        let (children, end, stop, ms, recorded) =
            (t.children, t.end, t.stop, t.duration, t.recorded);
        if t.command && t.logical {
            self.links.update(i, t.turn, t.status)
        }
        let mut execution = i;
        for (j, n) in tools.iter_mut().enumerate().skip(i + 1).take(children) {
            if n.refs.last() != Some(&e.seq) && (children == 1 || result) {
                n.refs.push(e.seq)
            }
            if children == 1 {
                observe(n, j);
                n.timing(end, stop, ms, recorded);
                execution = j;
            } else if result {
                n.status = Status::Unknown;
                n.end = end;
                n.stop = stop;
            }
            if n.command && n.logical {
                self.links.update(j, n.turn, n.status)
            }
        }
        if !result {
            return;
        }
        let nested = &tools[i + 1..i + 1 + children];
        if children > 1 && nested.iter().any(|t| t.command) {
            for id in &e.call.handle.sessions {
                if !nested.iter().any(|t| t.input_session == Some(*id)) {
                    self.links.sessions.claim(*id, i, tools[i].seq.into());
                }
            }
        }
        let exec = &tools[execution];
        if exec.logical && exec.command {
            self.links.remember(execution, e, exec)
        } else if exec.target.is_none() {
            // For multiple children, execution is the wrapper, not an arbitrary child.
            self.links.remember_cell(execution, e);
        }
        if let Some(k) = exec.target {
            let polled_session = exec.input_session;
            let parent = &mut tools[k];
            observe(parent, k);
            if parent.refs.last() != Some(&e.seq) {
                parent.refs.push(e.seq)
            }
            if e.at.is_some() {
                parent.end = Some(e.seq);
                parent.stop = e.at
            }
            parent.correlate();
            if parent.command {
                self.links.remember(k, e, parent);
                self.links.update(k, parent.turn, parent.status);
            } else {
                if e.terminal_process
                    && let Some(id) = polled_session
                {
                    self.links.sessions.close_key(k, id);
                }
                self.links.remember_cell(k, e);
            }
        }
        if self.graph.tools[i].track {
            self.evidence(i, e, false);
            for j in i + 1..i + 1 + children {
                if self.graph.tools[j].result_count == 0 {
                    self.evidence(j, e, children > 1);
                }
            }
        }
    }
    fn end(&mut self, e: &Fact) {
        let mut linked = self.ids.get(&e.call.id).copied();
        if linked.is_none() && e.call.name == "web_search" {
            let web = self.web.entry(e.turn).or_default();
            let tools = &self.graph.tools;
            let valid =
                |t: &Tool| t.duration.is_none() && (t.status == Status::Pending || !t.event);
            while web.last().is_some_and(|&i| !valid(&tools[i])) {
                web.pop();
            }
            linked = web
                .iter()
                .rev()
                .find(|&&i| valid(&tools[i]) && (e.call.id == 0 || tools[i].call == 0))
                .copied();
        }
        let index = linked.unwrap_or_else(|| self.register(e, &e.call, None));
        self.apply(index, e);
    }
    fn finish(mut self) -> Graph {
        let g = &mut self.graph;
        let mut missing = 0;
        for (i, t) in g.tools.iter_mut().enumerate() {
            t.status = t.status.settled();
            if t.track {
                if t.result_count == 0 {
                    missing += 1;
                    if missing <= 20 {
                        g.diagnostics.push((t.seq, "TOOL_RESULT_MISSING", i))
                    }
                    t.evidence = Status::Unknown;
                    if let Some(idx) = t.process {
                        g.processes[idx].status = g.processes[idx].status.settled()
                    }
                }
                g.reads.push((i, t.evidence.settled()));
            }
            if !t.logical {
                continue;
            }
            let idx = g
                .categories
                .iter()
                .position(|b| b.category == t.category)
                .unwrap_or_else(|| {
                    g.categories.push(Bucket {
                        category: t.category,
                        ..Default::default()
                    });
                    g.categories.len() - 1
                });
            let bucket = &mut g.categories[idx];
            bucket.call_count += 1;
            match t.status {
                Status::Completed => bucket.completed_count += 1,
                Status::Failed | Status::Interrupted => bucket.failed_count += 1,
                _ => bucket.unknown_count += 1,
            }
            if let Some(ms) = t.duration {
                bucket.timed_call_count += 1;
                bucket.duration_ms += ms;
            }
        }
        g.categories.sort_by(|a, b| {
            b.call_count
                .cmp(&a.call_count)
                .then_with(|| b.duration_ms.total_cmp(&a.duration_ms))
        });
        for p in &mut g.processes {
            p.status = p.status.settled()
        }
        if missing > 20 {
            g.diagnostics
                .push((1, "TOOL_RESULT_MISSING_SUMMARY", missing - 20))
        }
        self.graph
    }
}
pub fn analyze(facts: Vec<Fact>, markers: Vec<Marker>) -> Result<Graph, Error> {
    analyze_pages(&[facts], markers)
}

/// Borrow the source pages until the last pending result has been resolved.
pub fn analyze_pages(pages: &[Vec<Fact>], markers: Vec<Marker>) -> Result<Graph, Error> {
    link_pages(pages, markers, |_| {})
}

// Apply supplemental evidence before deriving read statuses, counts and diagnostics.
fn link_pages(
    pages: &[Vec<Fact>],
    markers: Vec<Marker>,
    supplement: impl FnOnce(&mut Graph),
) -> Result<Graph, Error> {
    let mut markers = markers.into_iter().peekable();
    let mut segments = HashMap::<Option<Id>, Segment>::new();
    let mut state = State::default();
    let mut pending: IndexMap<Id, Vec<&Fact>> = IndexMap::new();
    let mut links = 0usize;
    for e in pages.iter().flatten() {
        if e.children.len() > 128
            || e.seq == 0
            || (!matches!(e.kind, Kind::Call) && !e.children.is_empty())
        {
            return Err(Error::Limit);
        }
        match e.kind {
            Kind::Call => {
                let outer = state.register(e, &e.call, None);
                for (j, c) in e.children.iter().enumerate() {
                    let idx = state.register(e, c, Some(j));
                    if e.children.len() == 1 && state.graph.tools[idx].target.is_some() {
                        state.graph.tools[outer].target = state.graph.tools[idx].target;
                    }
                }
                for c in e.children.iter().chain(std::iter::once(&e.call)) {
                    if let Some(results) = pending.get_mut(&c.id)
                        && let Some(&index) = state.ids.get(&c.id)
                    {
                        for r in results.drain(..) {
                            links += state.graph.tools[index].children + 1;
                            if links > 2_000_000 {
                                return Err(Error::Limit);
                            }
                            state.apply(index, r);
                        }
                    }
                }
            }
            Kind::Result | Kind::End if state.ambiguous.contains(&e.call.id) => {
                state
                    .graph
                    .diagnostics
                    .push((e.seq, "TOOL_RESULT_AMBIGUOUS", 0));
            }
            Kind::Result => {
                if let Some(&i) = state.ids.get(&e.call.id) {
                    links += state.graph.tools[i].children + 1;
                    if links > 2_000_000 {
                        return Err(Error::Limit);
                    }
                    state.apply(i, e);
                } else {
                    let group = pending.entry(e.call.id).or_default();
                    group.push(e)
                }
            }
            Kind::ProcessEnd => {
                if let Some(key) = e.call.handle.session
                    && let Some(&i) = state.links.sessions.get(&key)
                    && state.graph.tools[i].turn == e.turn
                {
                    state.links.sessions.ended(key, e.seq.into());
                    state.links.update(i, e.turn, Status::Unknown);
                }
            }
            Kind::End => state.end(e),
            Kind::Web => {
                state.register(e, &e.call, None);
            }
            Kind::Abort => {
                for p in &mut state.graph.processes {
                    let turn = state.graph.tools[p.tool].turn;
                    if p.status.active() && (e.turn.is_none() || turn == e.turn) {
                        p.status = Status::Interrupted;
                    }
                }
                for (i, t) in state.graph.tools.iter_mut().enumerate() {
                    if e.turn.is_some() && t.turn != e.turn {
                        continue;
                    }
                    // An interrupted turn ends implicit ownership. It does
                    // not prove how an outstanding tool itself terminated.
                    if t.status == Status::Running {
                        state.links.update(i, t.turn, Status::Interrupted);
                    }
                    if t.evidence.active() {
                        t.evidence = Status::Interrupted
                    }
                }
            }
            Kind::Request => {
                while let Some(Marker(n, turn, role)) = markers.next_if(|m| m.0 <= e.seq) {
                    let segment = segments.entry(turn).or_default();
                    match role {
                        Role::Start => segment.start = segment.start.or(Some(n)),
                        Role::User => segment.start = Some(n),
                        Role::Reasoning => segment.reasoning += 1,
                        Role::Assistant => segment.assistant += 1,
                    }
                }
                let (output, reasoning, timestamped) = e.usage.unwrap_or_default();
                let next = Segment {
                    start: timestamped.then_some(e.seq),
                    ..Default::default()
                };
                let mut current = segments.insert(e.turn, next).unwrap_or_default();
                current.share = (output != 0).then(|| reasoning as f64 / output as f64);
                state.graph.segments.push(current);
                state
                    .graph
                    .requests
                    .push(state.steps.remove(&e.turn).unwrap_or_default());
            }
        }
    }
    supplement(&mut state.graph);
    let mut graph = state.finish();
    let summary = graph
        .diagnostics
        .pop_if(|(_, k, _)| *k == "TOOL_RESULT_MISSING_SUMMARY");
    for group in pending.into_values() {
        for e in group.into_iter().take(20) {
            if !e.synthetic {
                graph.diagnostics.push((e.seq, "TOOL_CALL_MISSING", 0))
            }
        }
    }
    graph.diagnostics.extend(summary);
    Ok(graph)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn run(input: serde_json::Value) -> Graph {
        analyze(serde_json::from_value(input).unwrap(), vec![]).unwrap()
    }
    #[test]
    fn ordered_joins_and_handles() {
        let g = run(serde_json::json!([
          {"kind":"result","seq":1,"at":110,"call":{"id":2,"handle":{"session":9}},"status":"running"},
          {"kind":"call","seq":2,"turn":7,"at":100,"call":{"id":2,"name":"exec_command","process":true}},
          {"kind":"call","seq":3,"turn":7,"call":{"id":3,"name":"write_stdin","handle":{"session":9}}},
          {"kind":"result","seq":4,"at":750,"call":{"id":3},"status":"completed"},
          {"kind":"request","seq":5,"turn":7}
        ]));
        assert_eq!(g.requests, vec![vec![0]]);
        assert_eq!(g.tools[0].duration, Some(650.));
        assert_eq!(g.tools[1].target, Some(0));
        assert_eq!(g.processes[0].refs, vec![2, 1, 3, 4]);
        assert_eq!(g.processes[0].status, Status::Completed);
    }
    #[test]
    fn shared_result_and_out_of_order_orphans() {
        let g = run(serde_json::json!([
           {"kind":"result","seq":1,"call":{"id":8}},
           {"kind":"result","seq":2,"call":{"id":6}},
           {"kind":"call","seq":3,"call":{"id":1,"name":"exec"},"children":[{"id":2,"name":"mcp__files__read_file"},{"id":3,"name":"web__run"}]},
           {"kind":"result","seq":4,"call":{"id":1},"status":"completed","duration":0.14000000000000004}
        ]));
        assert_eq!(g.categories[0].category, "mcp");
        assert_eq!(g.categories[1].category, "web");
        assert!(
            g.tools[1..]
                .iter()
                .all(|t| t.status == Status::Unknown && t.duration.is_none())
        );
        assert_eq!(
            g.diagnostics,
            vec![(1, "TOOL_CALL_MISSING", 0), (2, "TOOL_CALL_MISSING", 0)]
        );
    }
}
