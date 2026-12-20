//! Convert validated reader fields directly into activity evidence. Only
//! host date parsing and exec syntax projection need JS.
use super::{Event, Kind};
use crate::audit::{
    exec::Decoded,
    handles::{Id, Target},
};
use crate::{Location, Record, reader::FieldValue};
use serde::{Deserialize, Serialize};

fn handle(name: &str, input: &serde_json::Value) -> Option<String> {
    match input {
        serde_json::Value::String(raw) => Target::raw(name, raw),
        serde_json::Value::Object(map) => Target::fields(name, |k| Id::json(map.get(k))),
        _ => Target::Unresolved,
    }
    .key()
}

fn off(v: &bool) -> bool {
    !*v
}
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Host {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) source: Option<Location>,
    #[serde(skip_serializing_if = "Option::is_none")]
    kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sub: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    timestamp: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    start: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    duration: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    call: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    exec: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    input: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "off")]
    memo: bool,
    #[serde(skip_serializing_if = "off")]
    literal: bool,
    #[serde(skip_serializing_if = "off")]
    pub(super) truncated: bool,
    #[serde(skip_serializing_if = "off")]
    pub(super) result: bool,
    #[serde(skip_serializing_if = "off")]
    pub(super) can_run: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) tail: Option<String>,
    #[serde(skip_serializing_if = "off")]
    pub(super) numeric: bool,
}

pub(super) fn positive(v: &FieldValue) -> Option<f64> {
    v.as_number()
        .filter(|n| (0.0..=crate::MAX_SAFE as f64).contains(n))
}
// Wire timestamps are signed Unix seconds. Millisecond durations and the
// original row timestamp have separate meanings and stay untouched.
fn turn_ms(v: &FieldValue) -> Option<i64> {
    let n = v.as_number()?;
    (n.fract() == 0.0 && n.abs() <= 8_640_000_000_000.).then(|| (n as i64) * 1000)
}
pub(crate) fn turn_start(v: &FieldValue) -> Option<String> {
    turn_ms(v)
        .map(crate::timeline::calendar::utc)
        .or_else(|| text(v))
}
fn text(v: &FieldValue) -> Option<String> {
    v.as_str().map(str::to_owned)
}

// A host patch corresponds to exactly one projected event in physical
// order. Missing fields leave the Rust evidence untouched.
#[derive(Deserialize)]
pub struct Patch(
    Option<i64>,
    #[serde(default)] Option<Vec<(String, Option<String>)>>,
    #[serde(default)] Option<String>,
    #[serde(default)] Option<Vec<String>>,
    #[serde(default)] bool,
);

/// Host-defined calls have no access to private link keys. Resolve their
/// projected JSON fields exactly like arguments on ordinary source records.
#[derive(Deserialize)]
pub struct CustomPatch(
    Option<i64>,
    #[serde(default)] Option<Vec<(String, serde_json::Value)>>,
);

impl From<CustomPatch> for Patch {
    fn from(CustomPatch(at, calls): CustomPatch) -> Self {
        let calls = calls.map(|batch| {
            batch
                .into_iter()
                .map(|(name, input)| {
                    let key = handle(&name, &input);
                    (name, key)
                })
                .collect()
        });
        Self(at, calls, None, None, false)
    }
}

impl Patch {
    /// A host may supplement nonstandard dates without changing any other evidence.
    pub fn timestamp(at: Option<i64>) -> Self {
        Self(at, None, None, None, false)
    }
}

impl Event {
    pub fn project(row: &Record, detail: bool, literals: bool) -> Option<(Self, Host)> {
        use Kind::*;
        let p = row.fields();
        let sub = row.activity_type().unwrap_or_default();
        let ended = (sub == "item_completed")
            .then(|| crate::audit::handles::ended_session(p))
            .flatten();
        let kind = match row.kind.as_deref()? {
            "turn_context" => Context,
            "event_msg" => match sub {
                "item_completed" if ended.is_some() => ProcessEnd,
                "user_message" => UserMessage,
                "agent_message" => Assistant,
                "task_started" => Start,
                "task_complete" => End,
                "turn_aborted" => Abort,
                "web_search_end" | "mcp_tool_call_end" | "exec_command_end" | "patch_apply_end" => {
                    ToolEnd
                }
                _ => return None,
            },
            "response_item" => match sub {
                "message" => match row.role()? {
                    "user" => User,
                    "assistant" => Assistant,
                    _ => return None,
                },
                "function_call" | "custom_tool_call" | "local_shell_call" | "tool_search_call"
                | "web_search_call" => Call,
                "function_call_output"
                | "custom_tool_call_output"
                | "local_shell_call_output"
                | "tool_search_output" => Result,
                _ => return None,
            },
            _ => return None,
        };
        let mut host = Host {
            timestamp: row.timestamp().map(str::to_owned),
            ..Host::default()
        };
        if detail {
            host.source = Some(row.location);
            host.kind = row.kind.clone();
            host.sub = row.activity_type().map(str::to_owned);
        }
        let mut e = Self {
            binding: super::bindings::Binding::pending(),
            source: row.location,
            kind,
            at: None,
            turn_start: None,
            turn: text(&p["turn_id"]),
            cwd: None,
            model: None,
            first: None,
            duration: None,
            call: None,
            names: vec![],
            handle: ended.map(|id| format!("session:{id}")),
            cell: None,
            sessions: vec![],
            calls: vec![],
            web: false,
            running: false,
        };
        match kind {
            Context => {
                e.cwd = text(&p["cwd"]);
                e.model = text(&p["model"]);
            }
            Start => {
                e.turn_start = turn_ms(&p["started_at"]);
                e.at = e.turn_start;
                host.start = text(&p["started_at"]);
            }
            End | Abort => {
                e.turn_start = turn_ms(&p["started_at"]);
                e.at = turn_ms(&p["completed_at"]);
                e.first = positive(&p["time_to_first_token_ms"]);
                e.duration = positive(&p["duration_ms"]);
            }
            ToolEnd => {
                e.call = text(&p["call_id"]);
                e.names.push(sub.trim_end_matches("_end").to_owned());
                e.web = sub == "web_search_end";
                let d = &p["duration"];
                let secs = positive(&d["secs"]);
                let nanos = positive(&d["nanos"]);
                if secs.is_some() || nanos.is_some() {
                    let ms = secs.unwrap_or_default() * 1000. + nanos.unwrap_or_default() / 1e6;
                    e.duration = (ms <= crate::MAX_SAFE as f64).then_some(ms);
                }
            }
            Call | Result => {
                e.call = text(&p["call_id"]).or_else(|| text(&p["id"]));
                host.truncated = [p, &p["output"], &p["result"]]
                    .iter()
                    .any(|v| v.get("_truncated").is_some());
                if kind == Result {
                    host.result = true;
                    host.call = e.call.clone();
                    super::output::observe(&mut e, &mut host, p);
                } else {
                    e.web = sub == "web_search_call";
                    let name = p["name"].as_str().unwrap_or(sub);
                    let input = ["arguments", "input", "params"]
                        .into_iter()
                        .map(|k| &p[k])
                        .find(|v| !v.is_null());
                    if sub == "custom_tool_call" && name.eq_ignore_ascii_case("exec") {
                        host.exec = Some(row.location.sequence);
                        host.call = e.call.clone();
                    }
                    if literals
                        && !detail
                        && host.exec.is_some()
                        && let Some(source) = input.and_then(FieldValue::as_str)
                        && let Some((calls, print)) = crate::audit::exec::direct_with_print(source)
                    {
                        e.calls = calls.iter().map(|c| c.activity()).collect();
                        e.binding.print = print;
                        host.literal = true;
                        return Some((e, host));
                    }
                    // A handle on a non-continuation is never consulted.
                    if (host.exec.is_some()
                        || super::continuation(super::leaf(&name.trim().to_ascii_lowercase())))
                        && let Some(input) = input
                        && (!detail || host.exec.is_none() || input.as_str().is_none())
                    {
                        host.input = Some(input.json());
                    }
                    if detail && host.exec.is_some() && input.is_some_and(|v| v.as_str().is_some())
                    {
                        host.memo = true;
                    }
                    // An oversized argument can hide an explicit target. Never
                    // turn a truncated poll into an implicit continuation.
                    let missing = host.truncated && input.is_none();
                    e.calls.push((name.to_owned(), missing.then(String::new)));
                }
            }
            _ => {}
        }
        if detail && matches!(kind, ToolEnd | Result) {
            host.duration = e.duration
        }
        Some((e, host))
    }

    /// Avoid materializing a host event when all its information is
    /// available in the reader. Unknown dates still go through Date.parse.
    pub(crate) fn local(&mut self, host: &mut Host, detail: bool) {
        let stamp = host
            .start
            .as_deref()
            .filter(|s| !s.is_empty())
            .or(host.timestamp.as_deref());
        self.at = self
            .at
            .or_else(|| stamp.and_then(crate::timeline::calendar::instant));
        let date_fallback = stamp.is_some_and(|s| !s.is_empty()) && self.at.is_none();
        if !date_fallback && !detail {
            host.timestamp = None;
            host.start = None;
        }
        self.binding.truncated = host.truncated;
        self.binding.can_run = host.can_run;
        if host.exec.is_some() {
            self.binding.decoded = if host.literal {
                Decoded::Known
            } else {
                Decoded::Opaque
            };
        }
        if let Some(value) = host.input.as_ref()
            && (host.exec.is_none() || !value.is_string())
        {
            if let Some(target) = self.calls.first_mut() {
                target.1 = handle(&target.0, value);
            }
            host.input = None;
        }
        if !detail {
            self.binding.script = host.exec.is_some();
            if let Some(last) = host.tail.take() {
                self.binding.printed(&last, host.numeric, host.can_run);
            }
        }
        self.binding.needs_patch = date_fallback || host.input.is_some();
    }
    pub fn needs_patch(&self) -> bool {
        self.binding.needs_patch
    }
    pub fn patch(
        &mut self,
        Patch(at, calls, handle, sessions, can_run): Patch,
    ) -> Result<(), crate::Error> {
        if at.is_some_and(|ms| ms.unsigned_abs() > 8_640_000_000_000_000) {
            return Err(crate::Error::Limit);
        }
        self.at = self.at.or(at);
        if let Some(calls) = calls {
            self.binding.resolve(
                if calls.is_empty() {
                    Decoded::Opaque
                } else {
                    Decoded::Known
                },
                None,
            );
            self.calls = calls;
        }
        if let Some(id) = handle {
            if self.kind == Kind::Call {
                if let Some(call) = self.calls.first_mut() {
                    call.1 = Some(id)
                }
            } else if self.handle.is_none() {
                self.handle = Some(format!("session:{id}"));
                self.running |= can_run;
            }
        }
        if let Some(ids) = sessions {
            self.sessions = ids.into_iter().map(|id| format!("session:{id}")).collect();
        }
        Ok(())
    }

    pub fn sequence(&self) -> u64 {
        self.source.sequence
    }

    pub fn execution(&mut self, data: &crate::audit::exec::Execution) {
        self.binding.print = data.print;
        let calls = data.activity();
        self.binding.resolve(data.classification(), data.alias());
        if !calls.is_empty() {
            self.calls = calls
        }
    }
    pub(crate) fn literal(
        &mut self,
        calls: Vec<(String, Option<String>)>,
        print: crate::audit::exec::Print,
    ) {
        self.binding.print = print;
        self.binding.resolve(Decoded::Known, None);
        self.calls = calls;
    }
    pub fn process_id(&mut self, id: String) {
        if self.kind == Kind::Result && self.handle.is_none() {
            self.handle = Some(format!("session:{id}"));
            self.running |= self.binding.can_run;
        }
    }

    pub fn retained_bytes(&self) -> usize {
        let strings = [
            &self.turn,
            &self.cwd,
            &self.model,
            &self.call,
            &self.handle,
            &self.cell,
        ]
        .into_iter()
        .flatten()
        .map(String::len)
        .sum::<usize>();
        144 + self.binding.bytes()
            + strings
            + self
                .names
                .iter()
                .chain(&self.sessions)
                .map(|s| s.len() + 4)
                .sum::<usize>()
            + self
                .calls
                .iter()
                .map(|(name, id)| name.len() + id.as_ref().map_or(0, String::len) + 10)
                .sum::<usize>()
    }
}
