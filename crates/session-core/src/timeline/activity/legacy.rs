//! Compatibility for caller-provided readers that emit projected JSON
//! instead of retaining native activity. Reuse the current evidence rules
//! while the supplied engine still owns its ledger and timeline operations.
use super::Event;
use crate::{
    Location, Record,
    audit::results::{Sessions, argument_handle, printed_alias},
};
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
pub struct Row {
    source: Location,
    kind: String,
    payload: Value,
    at: Option<i64>,
    alias: Option<String>,
    calls: Option<Vec<(String, Option<String>)>>,
}

pub(super) fn handle(input: &Value) -> Option<String> {
    if let Some(raw) = input.as_str() {
        return argument_handle(raw);
    }
    for (prefix, key, alias) in [
        ("session", "session_id", "sessionId"),
        ("cell", "cell_id", "cellId"),
    ] {
        let id = if input[key].is_null() {
            &input[alias]
        } else {
            &input[key]
        };
        if let Some(s) = id.as_str().filter(|s| !s.is_empty()) {
            return Some(format!("{prefix}:{s}"));
        }
        if let Some(n) = id.as_f64() {
            return Some(format!("{prefix}:{}", crate::audit::document::number(n)));
        }
    }
    None
}

impl Row {
    pub fn project(self) -> Option<(Event, bool)> {
        let input = ["arguments", "input", "params"]
            .iter()
            .map(|key| &self.payload[*key])
            .find(|v| !v.is_null())
            .and_then(handle);
        let row = Record::projected(self.source, self.kind, self.payload);
        let (mut e, host) = Event::project(&row, false, false)?;
        e.at = self.at;
        if let Some(calls) = self.calls {
            e.calls = calls
        } else if let Some(first) = e.calls.first_mut() {
            first.1 = input;
        }
        if e.handle.is_none()
            && let (Some(alias), Some(last)) = (self.alias, host.tail)
            && let Some(id) = printed_alias(&last, &alias, host.numeric)
        {
            e.handle = Some(format!("session:{id}"));
            e.running |= host.can_run;
        }
        Some((e, host.truncated))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Headers {
    #[serde(default)]
    printed: Vec<String>,
    tail: Option<String>,
    alias: Option<String>,
    #[serde(default)]
    numeric: bool,
    #[serde(default)]
    invalid_id: bool,
}
impl Headers {
    pub fn resolve(self) -> (Option<String>, Option<Vec<String>>) {
        let mut batch = Sessions::default();
        for line in &self.printed {
            batch.line(line)
        }
        let sessions = batch.finish();
        let id = if sessions.len() == 1 && !self.invalid_id {
            Some(sessions[0].clone())
        } else if let (Some(alias), Some(text)) = (self.alias, self.tail) {
            printed_alias(&text, &alias, self.numeric)
        } else {
            None
        };
        (id, (!sessions.is_empty()).then_some(sessions))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn pre_projection_modules_preserve_timing_and_aliases() {
        let e = Row {
            source: Location {
                line: 1,
                sequence: 1,
                byte_start: 0,
                byte_end: 20,
                line_end: 21,
            },
            kind: "response_item".into(),
            payload: json!({"type":"custom_tool_call_output","call_id":"outer","output":{"text":"Wall time: 0.5 seconds\n42","_truncated":true}}),
            at: Some(2000),
            alias: Some("number".into()),
            calls: None,
        };
        let (e, truncated) = e.project().unwrap();
        assert!(truncated && e.running);
        assert_eq!(e.duration, Some(500.));
        assert_eq!(e.handle.as_deref(), Some("session:42"));
    }
}
