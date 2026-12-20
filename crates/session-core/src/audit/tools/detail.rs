//! One detail journal per input. Metadata and counter context come from
//! validated headers. Only records needing a display body are projected.
mod graph;
mod mcp;
pub(crate) mod project;
mod render;
mod steps;
#[cfg(feature = "bindings")]
pub use steps::Counters;
use steps::Sample;
mod stream;
mod trace;
pub use stream::{Script, Stream};

use super::{Row, Status, continuation, leaf};
use crate::{
    Error,
    audit::{
        document::Value,
        exec::{Decoded, Print},
        files::evidence::Collector,
        handles::Target,
        results::{self, ResultData},
        trajectory::Kind,
    },
    text::units,
    timeline::activity::Coverage,
};
use serde::Serialize;
use serde_json::Value as Header;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    rc::Rc,
};

pub use render::{Page, Report, Summary};

type Text = Rc<str>;

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "ToolActivityOrigin")
)]
#[derive(Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum Origin {
    Direct,
    Event,
    ExecNested,
}

struct Command {
    command: Text,
    argv: Option<Vec<String>>,
    cwd: Option<Text>,
    shell: Option<String>,
}
struct Descriptor {
    print: Print,
    name: String,
    normalized: String,
    origin: Origin,
    call_id: Option<Text>,
    parent: Option<Text>,
    preview: String,
    command: Option<Command>,
    paths: Option<Vec<String>>,
    target: Target,
    children: Vec<Descriptor>,
    synthetic: bool,
    stored: Option<Text>,
}
impl Descriptor {
    // Same process eligibility as State::register. A namespace alone does
    // not create a process. Preserve polls even if their owner is not known yet.
    fn needs_output(&self) -> bool {
        self.command.is_some() || continuation(leaf(&self.name.trim().to_lowercase()))
    }
}

#[derive(Default)]
struct Outputs {
    selection: bool,
    omitted: HashSet<Text>,
}

impl Outputs {
    fn observe(&mut self, call: &Descriptor) {
        let Some(id) = &call.call_id else { return };
        // A colon can name a nested call directly. Never infer its owner
        // from the parent, or exclude a result arriving before its call.
        if self.selection || call.synthetic || id.is_empty() || id.contains(':') {
            return;
        }
        // Only a sole child can inherit a batch's output. Reused IDs
        // replace the previous decision when a new call is observed.
        if call.needs_output() || matches!(&call.children[..], [child] if child.needs_output()) {
            self.omitted.remove(id);
        } else {
            self.omitted.insert(id.clone());
        }
    }

    fn keep(&self, id: &str, synthetic: bool) -> bool {
        !self.selection && (synthetic || !self.omitted.contains(id))
    }
}

struct Message {
    role: Option<String>,
    preview: String,
    hash: (usize, i32),
    mirror: bool,
    attachments: usize,
}

enum Body {
    Invalid(String),
    Metadata,
    Reasoning,
    Boundary(Kind),
    Counters { response: bool, window: Option<f64> },
    Message(Message),
    AsyncMessage(String),
    Error(String),
    Call(Box<Descriptor>),
    End(Box<Descriptor>, Status),
    Web(Box<Descriptor>, Status),
    Output(Text, Box<ResultData>, bool),
    ProcessEnd(Text),
    FileChange,
    Other,
}

struct Entry {
    line: u64,
    timestamp: Option<Text>,
    at: Option<i64>,
    duration: Option<f64>,
    turn: Option<Text>,
    scope: Option<Text>,
    model: Option<Text>,
    cwd: Option<Text>,
    started: Option<Text>,
    body: Body,
}
impl Entry {
    fn description(&self, child: Option<usize>) -> &Descriptor {
        let desc = match &self.body {
            Body::Call(d) | Body::End(d, _) | Body::Web(d, _) => d,
            _ => unreachable!("only tool rows have descriptors"),
        };
        child.map_or(desc, |i| &desc.children[i])
    }
}

#[derive(Default)]
pub struct Journal {
    rows: Vec<Entry>,
    samples: Vec<Sample>,
    overview: Option<steps::Overview>,
    bodies: VecDeque<Row>,
    pending: Option<Row>,
    aliases: HashMap<Text, String>,
    outputs: Outputs,
    stored_keys: HashSet<Text>,
    notices: Vec<(Row, &'static str, String)>,
    coverage: Coverage,
    limit: usize,
    files: Collector,
    mcp: mcp::Evidence,
}

#[derive(Default)]
pub struct Hint {
    print: Print,
    pub session_id: Option<String>,
    pub exec: Option<String>,
    pub native: Vec<(String, Option<String>)>,
}

fn text(v: &Header) -> Option<Text> {
    v.as_str().map(Rc::from)
}

impl Journal {
    pub fn new(max: usize) -> Result<Self, Error> {
        if max > 512 * 1024 * 1024 {
            return Err(Error::Limit);
        }
        Ok(Self {
            limit: max,
            ..Self::default()
        })
    }
    // Consume the very same location and event projection used by the
    // timeline before releasing the WASM input page.
    fn headers(&mut self, headers: &mut [Header]) -> Result<(), Error> {
        if !self.bodies.is_empty() || self.pending.is_some() {
            return Err(Error::Limit);
        }
        for h in headers {
            let source = &h["source"];
            let line = source["line"].as_u64().ok_or(Error::Limit)?;
            let seq = source["sequence"].as_u64().ok_or(Error::Limit)?;
            if seq != self.rows.len() as u64 + 1 || seq > u32::MAX as u64 {
                return Err(Error::Limit);
            }
            let kind = h["kind"].as_str().unwrap_or_default();
            let sub = h["sub"].as_str().unwrap_or_default();
            let selected_item = h["fields"]["selected_item"] == true;
            let skip = matches!(
                (kind, sub),
                ("compacted" | "world_state", _) | ("response_item", "reasoning")
            ) || (kind == "event_msg" && sub == "item_completed" && !selected_item);
            if !skip
                && !h["kind"].is_null()
                && source["byteEnd"]
                    .as_u64()
                    .and_then(|end| end.checked_sub(source["byteStart"].as_u64()?))
                    .ok_or(Error::Limit)?
                    > self.limit as u64
            {
                return Err(Error::Limit);
            }
            let fields = &h["fields"];
            let mut body = !skip && !h["kind"].is_null() && h["diagnostic"] == "JSON_FIELD_LIMIT";
            let data = match (kind, sub) {
                ("", _) if h["kind"].is_null() => {
                    Body::Invalid(h["diagnostic"].as_str().unwrap_or("未知错误").to_owned())
                }
                ("session_meta", _) => Body::Metadata,
                ("turn_context", _) => Body::Boundary(Kind::Context),
                ("compacted", _) => Body::Boundary(Kind::Compact),
                ("token_usage_record", _) => Body::Counters {
                    response: true,
                    window: None,
                },
                ("event_msg", "token_count") => Body::Counters {
                    response: false,
                    window: fields["info"]["model_context_window"].as_f64(),
                },
                ("event_msg", "item_completed") if selected_item => {
                    body = true;
                    Body::Other
                }
                ("event_msg", "item_completed") => {
                    if let Some(item) = fields.get("mcp") {
                        self.mcp.outcome(seq as Row, &fields["turn_id"], item);
                    }
                    text(&fields["ended_session"]).map_or(Body::Other, Body::ProcessEnd)
                }
                ("event_msg", "task_started") => Body::Boundary(Kind::Start),
                ("event_msg", "task_complete") => Body::Boundary(Kind::End),
                ("event_msg", "turn_aborted") => Body::Boundary(Kind::Abort),
                ("response_item", "reasoning") => Body::Reasoning,
                ("response_item", _)
                | (
                    "event_msg",
                    "user_message" | "agent_message" | "error" | "exec_command_end"
                    | "mcp_tool_call_end" | "web_search_end" | "patch_apply_end",
                ) => {
                    body = true;
                    Body::Other
                }
                _ => Body::Other,
            };
            self.rows.push(Entry {
                line,
                timestamp: text(&h["timestamp"]),
                at: if body {
                    h["timestamp"]
                        .as_str()
                        .and_then(crate::timeline::calendar::instant)
                } else {
                    None
                },
                duration: h["duration"].as_f64(),
                turn: text(&fields["turn_id"]),
                scope: None,
                cwd: text(&fields["cwd"]),
                model: text(&fields["model"]),
                started: text(&fields["started_at"]),
                body: data,
            });
            if let Some(obj) = h.as_object_mut() {
                obj.remove("fields");
                if body {
                    self.bodies.push_back(seq as Row);
                    obj.insert("body".into(), Header::Bool(true));
                }
            }
        }
        Ok(())
    }

    fn body(&mut self, seq: Row, source: &str, omit_images: bool) -> Result<Option<Hint>, Error> {
        if self.pending.is_some()
            || self.bodies.pop_front() != Some(seq)
            || source.len() > self.limit
        {
            return Err(Error::Limit);
        }
        let doc = Value::project(source, omit_images).ok_or(Error::Limit)?;
        let row = &mut self.rows[seq as usize - 1];
        let p = &doc["payload"];
        let sub = p["type"].text().unwrap_or_default();
        // A metadata field over the timeline budget leaves an intact,
        // syntax-checked body. Recover the detail fields from that row.
        let kind = doc["type"].text().unwrap_or_default();
        let event = kind == "event_msg";
        row.timestamp = doc["timestamp"].text().map(Rc::from);
        if event && sub == "item_completed" {
            if p.completion() == Some(crate::reader::Completion::FileChange) {
                self.files.patch(
                    seq,
                    &p["item"],
                    row.timestamp.clone(),
                    !self.outputs.selection,
                );
                row.body = Body::FileChange;
            } else if let Some(text) = p.async_text() {
                row.body = Body::AsyncMessage(project::preview(&text));
            }
            return Ok(None);
        }
        if kind != "response_item"
            && (!event
                || !matches!(
                    sub,
                    "user_message"
                        | "agent_message"
                        | "error"
                        | "exec_command_end"
                        | "mcp_tool_call_end"
                        | "web_search_end"
                        | "patch_apply_end"
                ))
        {
            match kind {
                "session_meta" | "turn_context" => {
                    row.cwd = p["cwd"].text().map(Rc::from);
                    if kind == "turn_context" {
                        row.turn = p["turn_id"].text().map(Rc::from);
                        row.model = p["model"].text().map(Rc::from);
                    }
                }
                "token_usage_record" => row.turn = p["turn_id"].text().map(Rc::from),
                "event_msg" if sub == "token_count" => {
                    row.body = Body::Counters {
                        response: false,
                        window: p["info"]["model_context_window"].finite(),
                    };
                }
                "event_msg" if matches!(sub, "task_complete" | "task_started" | "turn_aborted") => {
                    row.turn = p["turn_id"].text().map(Rc::from);
                    row.started = p["started_at"].text().map(Rc::from)
                }
                _ => {}
            }
            return Ok(None);
        }
        let mut hint = None;
        let preview = !self.outputs.selection;
        row.body = match (event, sub) {
            (true, "user_message" | "agent_message") | (false, "message") => {
                row.turn = p["turn_id"].text().map(Rc::from);
                Body::Message(project::message(p, event))
            }
            (true, "error") => Body::Error(project::preview(&p["message"].extract())),
            (
                false,
                "function_call" | "custom_tool_call" | "local_shell_call" | "tool_search_call",
            ) => {
                row.turn = p["turn_id"].text().map(Rc::from);
                let synthetic = sub == "tool_search_call";
                let name = if synthetic {
                    "tool_search"
                } else {
                    p["name"].text().unwrap_or(sub)
                };
                let id = project::call_id(p, seq);
                let raw = project::input(p, sub);
                let parsed = raw.parsed_object();
                let input = parsed.as_ref().unwrap_or(raw);
                let mut desc = project::describe(
                    name,
                    Some(id.clone()),
                    None,
                    Origin::Direct,
                    input,
                    preview.then_some(input.or(&p["action"])),
                    Target::document(name, input),
                );
                if sub == "function_call" && p["call_id"].text().is_some_and(|id| !id.is_empty()) {
                    self.mcp.call(seq, p["namespace"].text());
                }
                desc.synthetic = synthetic;
                let exec = sub == "custom_tool_call" && name.eq_ignore_ascii_case("exec");
                if exec && let Some(script) = input.text() {
                    if let Some((calls, print)) = crate::audit::exec::direct_with_print(script) {
                        desc.print = print;
                        self.coverage.observe_exec(Decoded::Known);
                        let mut native = Vec::with_capacity(calls.len());
                        for (ordinal, call) in calls.iter().enumerate() {
                            let entry = call.activity();
                            let raw = call.argument();
                            let input = raw.as_deref().and_then(Value::parse).unwrap_or_default();
                            let value = if matches!(input, Value::Null) {
                                Value::Text("null".into())
                            } else {
                                input
                            };
                            desc.children.push(project::describe(
                                &entry.0,
                                Some(format!("{id}:{ordinal}").into()),
                                Some(id.clone()),
                                Origin::ExecNested,
                                &value,
                                preview.then_some(&value),
                                call.target(),
                            ));
                            native.push(entry);
                        }
                        self.aliases.remove(&id);
                        self.outputs.observe(&desc);
                        hint = Some(Hint {
                            native,
                            print,
                            ..Hint::default()
                        });
                    } else {
                        self.pending = Some(seq);
                        hint = Some(Hint {
                            exec: Some(script.to_owned()),
                            ..Hint::default()
                        });
                    }
                } else {
                    if exec {
                        self.coverage.observe_exec(Decoded::Opaque);
                    }
                    self.outputs.observe(&desc);
                }
                Body::Call(Box::new(desc))
            }
            (
                false,
                "function_call_output"
                | "custom_tool_call_output"
                | "local_shell_call_output"
                | "tool_search_output",
            ) => {
                let id = project::call_id(p, seq);
                let alias = self.aliases.remove(&id);
                let synthetic = sub == "tool_search_output";
                // Status, identifiers and exit evidence are always parsed.
                let parsed = results::parse(p, alias.as_deref(), self.outputs.keep(&id, synthetic));
                if parsed.ids.session_id.is_some() {
                    hint = Some(Hint {
                        session_id: parsed.ids.session_id.clone(),
                        ..Hint::default()
                    });
                }
                Body::Output(id, Box::new(parsed), synthetic)
            }
            (false, "web_search_call") => {
                let d = project::describe(
                    "web_search",
                    None,
                    None,
                    Origin::Direct,
                    &Value::Missing,
                    preview.then_some(&p["action"]),
                    Target::Implicit,
                );
                Body::Web(Box::new(d), results::parse(p, None, false).status)
            }
            (
                true,
                "exec_command_end" | "mcp_tool_call_end" | "web_search_end" | "patch_apply_end",
            ) => {
                row.turn = p["turn_id"].text().map(Rc::from);
                let name = project::event_name(sub, p);
                let id = p["call_id"].text().map(Rc::from);
                if sub == "patch_apply_end" {
                    self.files.patch(seq, p, row.timestamp.clone(), preview);
                }
                let d = project::describe(
                    &name,
                    id,
                    None,
                    Origin::Event,
                    &Value::Missing,
                    preview.then_some(&p["action"]),
                    Target::Implicit,
                );
                Body::End(Box::new(d), results::event_status(p))
            }
            _ => Body::Other,
        };
        Ok(hint)
    }

    // One physical exec is allowed to contribute at most one batch. Store
    // only the compact command, path, handle and preview for each child.
    pub fn decoded(&mut self, data: &crate::audit::exec::Execution) -> Result<Vec<Text>, Error> {
        let seq = self.pending.take().ok_or(Error::Limit)?;
        let Body::Call(outer) = &mut self.rows[seq as usize - 1].body else {
            return Err(Error::Limit);
        };
        outer.print = data.print;
        let id = outer.call_id.clone().ok_or(Error::Limit)?;
        let mut keys = Vec::new();
        if let Some(alias) = data.alias()
            && units(&id) <= 256
            && self.aliases.len() < 128
        {
            self.aliases.insert(id.clone(), alias.to_owned());
        } else {
            self.aliases.remove(&id);
        }
        let decoded = data.classification();
        self.coverage.observe_exec(decoded);
        if matches!(decoded, Decoded::Partial) && self.coverage.partial_execs == 1 {
            self.notices
                .push((seq, "EXEC_PARTIAL_INPUT", String::new()));
        }
        for msg in data.diagnostics() {
            self.notices
                .push((seq, "EXEC_STATIC_ANALYSIS", msg.clone()))
        }
        for (ordinal, (name, input, stored, target)) in data.inputs().enumerate() {
            let child_id = format!("{id}:{ordinal}");
            let mut d = project::describe(
                name,
                Some(child_id.into()),
                Some(id.clone()),
                Origin::ExecNested,
                &input,
                (!self.outputs.selection).then_some(&input),
                target,
            );
            if stored && !self.outputs.selection {
                // Call IDs in a log need not be unique. Keep the original
                // child key for the first input. A normal key always ends in
                // ":ordinal", so a sequence suffix cannot shadow another key.
                let key = d.call_id.as_ref().ok_or(Error::Limit)?;
                let key = if self.stored_keys.insert(key.clone()) {
                    key.clone()
                } else {
                    format!("{key}#{seq}").into()
                };
                keys.push(key.clone());
                d.stored = Some(key);
            }
            outer.children.push(d);
        }
        self.outputs.observe(outer);
        Ok(keys)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keep_output_only_when_a_process_can_use_it() {
        let args = Value::parse(r#"{"cmd":"cat a.rs"}"#).unwrap();
        let tool = |id: &str, name: &str| {
            project::describe(
                name,
                Some(id.into()),
                None,
                Origin::Direct,
                &args,
                None,
                Target::Implicit,
            )
        };
        let mut outputs = Outputs::default();
        assert!(outputs.keep("early", false));
        let mut batch = tool("same", "exec");
        batch.children.push(tool("same:0", "mcp__repo__read_file"));
        outputs.observe(&batch);
        assert!(!outputs.keep("same", false));
        assert!(outputs.keep("same", true));
        assert!(outputs.keep("same:0", false));
        batch.children[0] = tool("same:0", "mcp__repo__exec_command");
        outputs.observe(&batch);
        assert!(outputs.keep("same", false));
        batch.children.push(tool("same:1", "exec_command"));
        outputs.observe(&batch);
        assert!(!outputs.keep("same", false));
        outputs.observe(&tool("same", "mcp__repo__write_stdin"));
        assert!(outputs.keep("same", false));
        let mut selection = Stream::for_selection(1024).unwrap();
        assert!(!selection.journal().outputs.keep("early", false));
    }
}
