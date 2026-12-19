//! Compatibility for caller-provided readers that emit projected JSON
//! instead of retaining native activity. Reuse the current evidence rules
//! while the supplied engine still owns its ledger and timeline operations.
use super::{Event, projection::Host};
use crate::{Location, Record};
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
pub struct Row {
    source: Location,
    kind: String,
    timestamp: Option<String>,
    payload: Value,
}

impl Row {
    pub fn project(self, literals: bool) -> Option<(Event, Option<Host>)> {
        let record = Record::projected(self.source, self.kind, self.timestamp, self.payload);
        let (mut event, mut host) = Event::project(&record, false, literals)?;
        event.local(&mut host, false);
        let needed = event.needs_patch();
        Some((event, needed.then_some(host)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn pre_projection_modules_use_the_current_evidence_rules() {
        let e = Row {
            source: Location {
                line: 1,
                sequence: 1,
                byte_start: 0,
                byte_end: 20,
                line_end: 21,
            },
            kind: "response_item".into(),
            payload: json!({"type":"custom_tool_call_output","call_id":"outer","output":{"text":"Wall time: 0.5 seconds\nProcess running with session ID 42","_truncated":true}}),
            timestamp: Some("1970-01-01T00:00:02Z".into()),
        };
        let (e, host) = e.project(false).unwrap();
        assert!(host.is_none() && e.binding.truncated && e.running);
        assert_eq!(e.at, Some(2000));
        assert_eq!(e.duration, Some(500.));
        assert_eq!(e.handle.as_deref(), Some("session:42"));
    }
}
