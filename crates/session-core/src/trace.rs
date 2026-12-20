//! Opt-in message lookup and conservative file evidence. Never open a path,
//! interpret shell commands, or attribute a shared result to a child tool.
use crate::{Error, Location, MAX_SAFE, Reader, Record, reader::Selection};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "TraceMessage"))]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub source: Location,
    #[cfg_attr(feature = "bindings", ts(type = "'user' | 'assistant'"))]
    pub role: &'static str,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "TraceEvidence"))]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Evidence {
    pub path: String,
    #[cfg_attr(
        feature = "bindings",
        ts(type = "'read' | 'add' | 'update' | 'delete'")
    )]
    pub operation: &'static str,
    pub source: Location,
    pub result: Option<Location>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "TraceReport"))]
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub bytes_read: u64,
    pub record_count: u64,
    pub invalid_records: u64,
    pub truncated_records: u64,
    pub matching_messages: u64,
    pub messages: Vec<Message>,
    pub files: Vec<Evidence>,
}

#[derive(Default)]
struct Pair {
    call: Option<Location>,
    path: Option<String>,
    result: Option<Location>,
    ambiguous: bool,
}

#[derive(Default)]
struct State {
    // A collection search can consume normalized fields page by page.
    // No source or partial index is retained by the reader.
    messages_only: bool,
    projected: Vec<(u64, String)>,
    query: String,
    max_matches: usize,
    report: Report,
    calls: HashMap<String, Pair>,
    remaining: usize,
}

fn outcome(v: &Value) -> Option<bool> {
    let status = v["status"].as_str();
    let ok_status = matches!(status, Some("success" | "completed" | "succeeded"));
    if v.get("success").is_some_and(|s| s != true)
        || v.get("is_error").is_some_and(|s| s != false)
        || v.get("exit_code").is_some_and(|n| n != 0)
        || (v.get("status").is_some() && !ok_status)
    {
        return Some(false);
    }
    (ok_status || v["success"] == true || v["exit_code"] == 0).then_some(true)
}
fn decoded(value: &Value) -> Option<Value> {
    let text = value.as_str()?.trim_start();
    if !text.starts_with('{') {
        return None;
    }
    serde_json::from_str(text).ok()
}

impl State {
    fn charge(&mut self, n: usize) -> Result<(), Error> {
        self.remaining = self.remaining.checked_sub(n).ok_or(Error::Limit)?;
        Ok(())
    }

    fn observe(&mut self, row: Record) -> Result<(), Error> {
        self.report.record_count += 1;
        if row.diagnostic.is_some() {
            self.report.invalid_records += 1;
            return Ok(());
        }
        let p = row.payload();
        let loc = row.location;
        let kind = (row.kind.as_deref(), p["type"].as_str());
        let completion = row.completion();
        let file_change = completion == Some(crate::reader::Completion::FileChange);
        let notification = completion == Some(crate::reader::Completion::AsyncMessage);
        if p["_truncated"] == true
            || (notification && p["item"]["content"]["_truncated"] == true)
            || (file_change && p["item"]["changes"]["_truncated"] == true)
            || [
                "content",
                "message",
                "changes",
                "result",
                "output",
                "arguments",
                "input",
            ]
            .iter()
            .any(|k| p[k]["_truncated"] == true)
        {
            self.report.truncated_records += 1;
        }
        let message = match kind {
            _ if notification => Some(("assistant", &p["item"]["content"]["text"])),
            (Some("event_msg"), Some("user_message")) => Some(("user", &p["message"])),
            (Some("event_msg"), Some("agent_message")) => Some(("assistant", &p["message"])),
            (Some("response_item"), Some("message")) => match p["role"].as_str() {
                Some("user") => Some(("user", &p["content"])),
                Some("assistant") => Some(("assistant", &p["content"])),
                _ => None,
            },
            _ => None,
        };
        if let Some((role, v)) = message {
            if let Some(text) = v.as_str().or_else(|| v["text"].as_str())
                && !text.is_empty()
            {
                if self.messages_only || !self.query.is_empty() {
                    let lower = text.to_lowercase();
                    let matched = lower.contains(&self.query);
                    if self.messages_only {
                        self.projected.push((loc.line, lower));
                    }
                    if !matched {
                        return Ok(());
                    }
                }
                self.report.matching_messages += 1;
                if self.report.messages.len() < self.max_matches {
                    self.report.messages.push(Message { source: loc, role })
                }
            }
        } else if self.messages_only {
            return Ok(());
        } else if file_change || kind == (Some("event_msg"), Some("patch_apply_end")) {
            let event = if file_change { &p["item"] } else { p };
            // A command exit code alone is not a patch outcome.
            let terminal = if file_change {
                event["status"] == "completed"
            } else {
                event.get("success").is_some() || event.get("status").is_some()
            };
            if !terminal || outcome(event) != Some(true) {
                return Ok(());
            }
            if let Some(paths) = event["changes"]["changes"].as_object() {
                for (path, op) in paths {
                    let operation = match op.as_str() {
                        Some("add") => "add",
                        Some("update") => "update",
                        Some("delete") => "delete",
                        _ => continue,
                    };
                    if path.is_empty() {
                        continue;
                    }
                    self.charge(128 + path.len())?;
                    self.report.files.push(Evidence {
                        path: path.clone(),
                        operation,
                        source: loc,
                        result: None,
                    });
                }
            }
        } else if let (Some("response_item"), Some(t)) = kind
            && matches!(
                t,
                "function_call"
                    | "function_call_output"
                    | "custom_tool_call"
                    | "custom_tool_call_output"
            )
            && let Some(id) = p["call_id"].as_str().filter(|s| !s.is_empty())
        {
            let output = t.ends_with("_output");
            let path = if !output && p["name"] == "read_file" {
                let v = p.get("arguments").unwrap_or(&p["input"]);
                let data = decoded(v);
                let args = data.as_ref().unwrap_or(v);
                args["path"]
                    .as_str()
                    .or_else(|| args["file_path"].as_str())
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            } else {
                None
            };
            self.charge(128 + id.len() + path.as_ref().map_or(0, String::len))?;
            let pair = self.calls.entry(id.to_owned()).or_default();
            if output {
                // A text response might itself be the contents of a file.
                // Only structured status fields can confirm a read.
                let statuses = [outcome(p), outcome(&p["output"]), outcome(&p["result"])];
                pair.ambiguous |= pair.result.is_some()
                    || p["_truncated"] == true
                    || statuses.contains(&Some(false))
                    || !statuses.contains(&Some(true));
                pair.result = Some(loc);
            } else {
                pair.ambiguous |= pair.call.is_some()
                    || p["_truncated"] == true
                    || p["success"] == false
                    || p["is_error"] == true
                    || p["status"] == "failed";
                pair.call = Some(loc);
                pair.path = path;
            }
        }
        Ok(())
    }
}

pub struct Trace {
    reader: Reader,
    state: State,
}
impl Trace {
    pub fn new(query: &str, max_matches: usize) -> Result<Self, Error> {
        if query.len() > 4096 || max_matches > 100_000 {
            return Err(Error::Limit);
        }
        Ok(Self {
            reader: Reader::with_selection(Selection::Trace),
            state: State {
                query: query.to_lowercase(),
                max_matches,
                remaining: 16 * 1024 * 1024,
                ..Default::default()
            },
        })
    }
    pub fn project_messages(&mut self) {
        self.state.messages_only = true;
    }

    pub fn take_messages(&mut self) -> Vec<(u64, String)> {
        std::mem::take(&mut self.state.projected)
    }

    pub fn push(&mut self, bytes: &[u8]) -> Result<(), Error> {
        if self.reader.bytes_read() + bytes.len() as u64 > MAX_SAFE {
            return Err(Error::Overflow);
        }
        let mut status = Ok(());
        self.reader.push(bytes, |r| {
            if status.is_ok() {
                status = self.state.observe(r)
            }
        });
        status
    }
    pub fn finish(self) -> Result<Report, Error> {
        self.finish_with_messages(|_| {})
    }

    pub fn finish_with_messages(
        mut self,
        emit: impl FnOnce(Vec<(u64, String)>),
    ) -> Result<Report, Error> {
        let mut status = Ok(());
        self.state.report.bytes_read = self.reader.bytes_read();
        self.reader.finish(|r| status = self.state.observe(r));
        status?;
        emit(self.state.projected);
        let mut report = self.state.report;
        for pair in self.state.calls.into_values() {
            if !pair.ambiguous
                && let (Some(path), Some(source), Some(result)) =
                    (pair.path, pair.call, pair.result)
            {
                report.files.push(Evidence {
                    path,
                    operation: "read",
                    source,
                    result: Some(result),
                })
            }
        }
        report.files.sort_by_key(|e| e.source.sequence);
        Ok(report)
    }
}
