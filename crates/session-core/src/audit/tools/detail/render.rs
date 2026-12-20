//! Public detail projections. Source references, tool objects and steps are
//! shared by identity in the SDK, so all joins below return row numbers or
//! indices that the binding resolves after receiving each page.
use super::steps::{Overview, Request, Token};
use super::{Body, Entry, Journal, Origin, Text, trace::Trace};
use crate::{
    Error,
    audit::{
        files::evidence::{Collector, Context, ShellAudit},
        results::append,
        tools::{Bucket, Graph, Row, Status, Tool, command},
    },
};
use serde::Serialize;
use std::collections::VecDeque;

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "ToolActivity", optional_fields)
)]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Activity {
    pub id: Text,
    pub call_id: Option<Text>,
    execution_id: Text,
    turn_id: Option<Text>,
    sequence: f64,
    name: Text,
    normalized_name: String,
    origin: Origin,
    #[cfg_attr(
        feature = "bindings",
        ts(
            type = "'shell' | 'file' | 'web' | 'mcp' | 'planning' | 'interaction' | 'collaboration' | 'other'"
        )
    )]
    category: &'static str,
    pub parent_call_id: Option<Text>,
    pub continuation_target_id: Option<Text>,
    logical: bool,
    status: Status,
    source_refs: Vec<Row>,
    started_at: Option<Text>,
    ended_at: Option<Text>,
    duration_ms: Option<f64>,
    #[cfg_attr(
        feature = "bindings",
        ts(optional, type = "'recorded' | 'correlated' | 'estimated'")
    )]
    duration_source: Option<&'static str>,
}
#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "ProcessRun", optional_fields)
)]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    id: String,
    sequence: f64,
    call_id: Text,
    parent_call_id: Option<Text>,
    turn_id: Option<Text>,
    timestamp: Option<Text>,
    tool_name: Text,
    command: Text,
    argv: Option<Vec<String>>,
    #[cfg_attr(feature = "bindings", ts(type = "'shell' | 'argv'"))]
    execution_mode: &'static str,
    cwd: Option<Text>,
    shell_hint: Option<String>,
    status: Status,
    continuation_call_ids: Vec<Text>,
    source_refs: Vec<Row>,
    #[serde(skip_serializing_if = "Option::is_none")]
    output: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    exit_code: Option<Option<f64>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    session_id: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cell_id: Option<Option<String>>,
}

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "ParseDiagnostic", optional_fields)
)]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Notice {
    id: String,
    code: &'static str,
    message: String,
    process_id: Option<String>,
    #[cfg_attr(feature = "bindings", ts(type = "'info' | 'warning' | 'error'"))]
    severity: &'static str,
    source_ref: Row,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "DetailSummary"))]
#[derive(Serialize)]
pub struct Summary {
    #[serde(flatten)]
    overview: Overview,
    categories: Vec<Bucket>,
    diagnostics: Vec<Notice>,
    inferred: Vec<(Row, Text)>,
}
#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "DetailPage"))]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Page {
    Tools(Vec<Activity>),
    Requests(Vec<(Token, Request)>),
    Processes(Vec<Run>),
    Trace(Vec<Trace>),
}

impl Page {
    /// Extract text in row order without flattening it into the metadata.
    /// Empty placeholders retain the distinction between absent and null.
    pub fn drain_text(&mut self, mut emit: impl FnMut(&str)) {
        match self {
            Page::Processes(rows) => {
                for row in rows {
                    emit(&std::mem::take(&mut row.command));
                    if let Some(Some(output)) = &mut row.output {
                        emit(&std::mem::take(output));
                    }
                }
            }
            Page::Trace(rows) => {
                for row in rows {
                    emit(&std::mem::take(&mut row.preview));
                }
            }
            Page::Tools(_) | Page::Requests(_) => {}
        }
    }
}

#[derive(Default)]
pub struct Report {
    tools: std::vec::IntoIter<Activity>,
    processes: VecDeque<Run>,
    steps: std::vec::IntoIter<(Token, Request)>,
    trace: std::vec::IntoIter<Trace>,
}

impl Report {
    /// Register the original commands before the public pages are drained.
    /// Tool and process IDs are retained separately from command IDs.
    pub fn shell(&self) -> Result<ShellAudit, Error> {
        let mut job = ShellAudit::default();
        for run in &self.processes {
            let direct = run.execution_mode == "argv";
            job.push(
                crate::audit::command::shell::Input {
                    id: run.id.clone(),
                    source: run.command.clone(),
                    hint: run.shell_hint.clone(),
                    direct,
                    argv: if direct { run.argv.clone() } else { None },
                },
                Context {
                    sequence: run.sequence,
                    timestamp: run.timestamp.clone(),
                    call_id: Some(run.call_id.clone()),
                    source_ref: run.sequence as Row,
                    cwd: run.cwd.clone(),
                    status: run.status,
                },
                *run.source_refs.first().ok_or(Error::Limit)?,
            )?;
        }
        Ok(job)
    }

    pub fn page(&mut self) -> Option<Page> {
        if self.tools.len() > 0 {
            return Some(Page::Tools(self.tools.by_ref().take(512).collect()));
        }
        if self.steps.len() > 0 {
            return Some(Page::Requests(self.steps.by_ref().take(512).collect()));
        }
        if !self.processes.is_empty() {
            let mut rows = Vec::new();
            let mut bytes = 0;
            while let Some(run) = self.processes.pop_front() {
                bytes += run
                    .output
                    .as_ref()
                    .and_then(Option::as_ref)
                    .map_or(0, String::len)
                    + run.command.len();
                rows.push(run);
                if rows.len() >= 256 || bytes >= 512 * 1024 {
                    break;
                }
            }
            return Some(Page::Processes(rows));
        }
        if self.trace.len() > 0 {
            return Some(Page::Trace(self.trace.by_ref().take(512).collect()));
        }
        None
    }
}

fn row(rows: &[Entry], seq: Row) -> &Entry {
    &rows[seq as usize - 1]
}

fn sequence(t: &Tool) -> f64 {
    f64::from(t.seq) + t.child.map_or(0., |n| (n + 1) as f64 / 1000.)
}

fn activity(rows: &[Entry], links: &[Tool]) -> Vec<Activity> {
    let mut out: Vec<Activity> = Vec::with_capacity(links.len());
    let mut used = std::collections::HashSet::<Text>::new();
    for t in links {
        let r = row(rows, t.seq);
        let d = r.description(t.child);
        let key = d.call_id.clone().unwrap_or_else(|| {
            if d.origin == Origin::Event {
                format!("event-{}-{}", d.name, t.seq).into()
            } else {
                format!("web-search-{}", t.seq).into()
            }
        });
        let mut id: Text = format!("tool-{key}").into();
        if !used.insert(id.clone()) {
            // A distinct namespace cannot collide with a literal "tool-..." ID.
            id = format!("reused-{}-{key}", out.len()).into();
        }
        let target = t.target.map(|i| &out[i]);
        let start = t
            .start
            .map(|ms| Text::from(crate::timeline::calendar::utc(ms)))
            .or_else(|| {
                if d.origin != Origin::Event && d.call_id.is_some() {
                    r.timestamp.clone()
                } else {
                    None
                }
            });
        out.push(Activity {
            id,
            call_id: d.call_id.clone(),
            execution_id: target
                .map(|a| a.execution_id.clone())
                .or_else(|| d.parent.clone())
                .unwrap_or(key),
            turn_id: r.scope.clone(),
            sequence: sequence(t),
            name: d.name.as_str().into(),
            normalized_name: d.normalized.clone(),
            origin: d.origin,
            category: t.category,
            parent_call_id: d.parent.clone(),
            continuation_target_id: target.map(|a| a.id.clone()),
            logical: t.logical,
            status: t.status,
            source_refs: t.refs.clone(),
            started_at: start,
            ended_at: t.end.and_then(|seq| row(rows, seq).timestamp.clone()),
            duration_ms: t.duration,
            duration_source: t
                .duration
                .map(|_| if t.recorded { "recorded" } else { "correlated" }),
        })
    }
    out
}

fn process_id(tool: &Activity) -> String {
    match tool.id.strip_prefix("tool-") {
        Some(key) => format!("process-{key}"),
        None => format!("reused-process-{}", tool.id),
    }
}

fn runs(rows: &mut [Entry], graph: &Graph, tools: &[Activity]) -> Result<VecDeque<Run>, Error> {
    let mut runs = VecDeque::with_capacity(graph.processes.len());
    let mut uses = vec![0u32; rows.len()];
    for p in &graph.processes {
        for &seq in &p.results {
            uses[seq as usize - 1] += 1;
        }
    }
    for p in &graph.processes {
        let tool = &tools[p.tool];
        let link = &graph.tools[p.tool];
        let id = tool.call_id.as_ref().ok_or(Error::Limit)?;
        let mut output = String::new();
        let mut session_id = None;
        let mut cell_id = None;
        for &seq in &p.results {
            let i = seq as usize - 1;
            let Body::Output(_, data, _) = &mut rows[i].body else {
                return Err(Error::Limit);
            };
            uses[i] -= 1;
            if uses[i] == 0 && output.is_empty() {
                output = std::mem::take(&mut data.output);
            } else {
                append(&mut output, &data.output);
                if uses[i] == 0 {
                    data.output = String::new();
                }
            }
            if data.ids.session_id.is_some() {
                session_id = data.ids.session_id.clone()
            }
            if data.ids.cell_id.is_some() {
                cell_id = data.ids.cell_id.clone()
            }
        }
        let r = row(rows, link.seq);
        let desc = r.description(link.child);
        let args = desc.command.as_ref().ok_or(Error::Limit)?;
        // A linked result exposes all four optional keys even when the
        // underlying log never supplied a code or a handle.
        let linked = !p.results.is_empty();
        runs.push_back(Run {
            id: process_id(tool),
            sequence: tool.sequence,
            call_id: id.clone(),
            parent_call_id: tool.parent_call_id.clone(),
            turn_id: tool.turn_id.clone(),
            timestamp: r.timestamp.clone(),
            tool_name: tool.name.clone(),
            command: args.command.clone(),
            argv: args.argv.clone(),
            execution_mode: if tool.normalized_name == "local_shell_call" {
                "argv"
            } else {
                "shell"
            },
            cwd: args.cwd.clone().or_else(|| r.cwd.clone()),
            shell_hint: args.shell.clone(),
            status: p.status,
            continuation_call_ids: p
                .continuations
                .iter()
                .filter_map(|&i| tools[i].call_id.clone())
                .collect(),
            source_refs: p.refs.clone(),
            output: linked.then_some((!output.is_empty()).then_some(output)),
            exit_code: linked.then_some(link.exit_code),
            session_id: linked.then_some(session_id),
            cell_id: linked.then_some(cell_id),
        })
    }
    Ok(runs)
}

impl Journal {
    fn diagnostics(&mut self, graph: &Graph, tools: &[Activity]) -> Vec<Notice> {
        let partial = self.coverage.partial_execs;
        let mut notices = Vec::new();
        let mut add =
            |seq: Row, code: &'static str, message: String, process_id: Option<String>| {
                notices.push(Notice {
                    id: format!("diagnostic-{code}-{seq}-{}", notices.len()),
                    code,
                    message,
                    process_id,
                    severity: if code.starts_with("TOOL_RESULT_MISSING") {
                        "info"
                    } else {
                        "warning"
                    },
                    source_ref: seq,
                });
            };
        for (i, r) in self.rows.iter().enumerate() {
            if let Body::Invalid(error) = &r.body {
                self.notices.push((
                    i as Row + 1,
                    "JSONL_LINE_INVALID",
                    format!("第 {} 行无法解析：{error}", r.line),
                ));
            }
        }
        self.notices.sort_by_key(|v| v.0);
        for (seq, code, mut msg) in self.notices.drain(..) {
            if code == "EXEC_PARTIAL_INPUT" {
                msg = format!(
                    "有 {partial} 条 exec 使用了含动态参数的辅助函数，仅保留可确认的工具和参数。"
                )
            }
            add(seq, code, msg, None);
        }
        for &(seq, code, i) in &graph.diagnostics {
            let tool = if matches!(
                code,
                "TOOL_RESULT_MISSING_SUMMARY" | "TOOL_CALL_MISSING" | "TOOL_RESULT_AMBIGUOUS"
            ) {
                None
            } else {
                tools.get(i)
            };
            let id = tool
                .and_then(|t| t.call_id.clone())
                .or_else(|| {
                    if let Body::Output(id, ..) = &row(&self.rows, seq).body {
                        Some(id.clone())
                    } else {
                        None
                    }
                })
                .unwrap_or_else(|| format!("missing-call-id-{seq}").into());
            let message = match code {
                "TOOL_RESULT_MISSING_SUMMARY" => format!("另有 {i} 个调用缺少可关联结果"),
                "TOOL_RESULT_AMBIGUOUS" => format!("结果 {id} 对应多个未完成调用"),
                "TOOL_CALL_MISSING" => format!("结果 {id} 没有可关联的调用"),
                "DUPLICATE_TOOL_CALL" => format!("调用 ID {id} 被重复使用"),
                "DUPLICATE_TOOL_RESULT" => format!("调用 {id} 出现多个结果"),
                "TOOL_RESULT_CONFLICT" => format!("调用 {id} 的终止状态或退出码互相冲突"),
                _ => format!("调用 {id} 没有可关联的结果"),
            };
            let process = tool
                .filter(|t| code != "DUPLICATE_TOOL_CALL" && command(&t.normalized_name))
                .map(process_id);
            add(seq, code, message, process)
        }
        notices
    }

    /// Command export shares process association with detail. Sort decoded
    /// subcalls by the same fractional sequence that the public trace uses.
    pub fn finish_commands(mut self) -> Result<Vec<String>, Error> {
        let mut graph = self.join()?;
        let key = |p: &crate::audit::tools::Process| sequence(&graph.tools[p.tool]);
        graph.processes.sort_by(|a, b| key(a).total_cmp(&key(b)));
        let mut out = Vec::with_capacity(graph.processes.len());
        for process in graph.processes {
            let tool = &graph.tools[process.tool];
            let desc = row(&self.rows, tool.seq).description(tool.child);
            let cmd = &desc.command.as_ref().ok_or(Error::Limit)?.command;
            if !cmd.trim_matches(crate::text::space).is_empty() {
                out.push(cmd.to_string());
            }
        }
        Ok(out)
    }

    fn file_evidence(&mut self) -> Result<(Graph, Vec<Activity>), Error> {
        self.outputs = Default::default();
        self.aliases = Default::default();
        self.stored_keys = Default::default();
        let graph = self.join()?;
        let tools = activity(&self.rows, &graph.tools);
        self.files.associate(|seq| row(&self.rows, seq).cwd.clone());
        for &(i, status) in &graph.reads {
            let a = &tools[i];
            let t = &graph.tools[i];
            let r = row(&self.rows, t.seq);
            let d = r.description(t.child);
            let ctx = Context {
                sequence: a.sequence,
                timestamp: r.timestamp.clone(),
                call_id: a.call_id.clone(),
                source_ref: t.refs[0],
                cwd: r.cwd.clone(),
                status,
            };
            self.files.tool(&d.normalized, d.paths.clone(), ctx)
        }
        if graph.requests.len() != self.samples.len() {
            return Err(Error::Limit);
        }
        Ok((graph, tools))
    }

    /// File queries use the same graph and commands as full detail. They do
    /// not need process output, notices, rendered steps or trace previews.
    pub fn finish_paths(mut self) -> Result<(Vec<u64>, ShellAudit, Collector), Error> {
        let (mut graph, tools) = self.file_evidence()?;
        for process in &mut graph.processes {
            process.results.clear();
        }
        let report = Report {
            processes: runs(&mut self.rows, &graph, &tools)?,
            ..Report::default()
        };
        let lines = self.rows.into_iter().map(|r| r.line).collect();
        Ok((lines, report.shell()?, self.files))
    }

    pub fn finish(mut self) -> Result<(Report, Summary, Collector), Error> {
        let (graph, tools) = self.file_evidence()?;
        let diagnostics = self.diagnostics(&graph, &tools);
        let processes = runs(&mut self.rows, &graph, &tools)?;
        for p in &processes {
            self.files.process(p.status);
        }
        let (trace, inferred) = self.trace(&graph, &tools)?;
        let steps = self
            .samples
            .into_iter()
            .zip(graph.segments)
            .zip(graph.requests)
            .map(|((sample, seg), tools)| sample.render(&self.rows, seg, tools))
            .collect::<Vec<_>>();
        Ok((
            Report {
                tools: tools.into_iter(),
                processes,
                steps: steps.into_iter(),
                trace: trace.into_iter(),
            },
            Summary {
                overview: self.overview.ok_or(Error::Limit)?,
                categories: graph.categories,
                diagnostics,
                inferred,
            },
            self.files,
        ))
    }
}
