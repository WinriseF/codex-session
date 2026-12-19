//! Convert the selected JSONL row into the existing streaming rule engine.
//! Tool names can arrive after their result; retain identifiers only for
//! these late display links, never the command body.
use super::{
    Decision, Record, Rule, Scan, Stat, preview,
    transform::{self, Attachment, HISTORY, METADATA, Options},
};
use crate::{
    Error,
    audit::{
        document::{Value, attachments},
        trajectory::Kind,
    },
    text::units,
};
use serde::Serialize;
use std::collections::HashMap;

const CONTEXT: [&str; 3] = [
    "collaboration_mode",
    "permission_profile",
    "file_system_sandbox_policy",
];

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "ArchiveRow", optional_fields)
)]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Projection {
    id: String,
    sequence: u32,
    turn: u32,
    #[cfg_attr(
        feature = "bindings",
        ts(
            type = "'system' | 'developer' | 'user' | 'assistant' | 'reasoning' | 'tool-call' | 'tool-result' | 'context' | 'token' | 'event' | 'metadata' | 'compaction' | 'unknown' | 'invalid'"
        )
    )]
    kind: &'static str,
    media_bytes: usize,
    media: Vec<Attachment>,
    label: String,
    detail: String,
    timestamp: Option<String>,
    byte_size: u64,
    record_type: Option<String>,
    payload_type: Option<String>,
    actions: Vec<Rule>,
    #[serde(skip_serializing_if = "Option::is_none")]
    longest: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    fields: Option<Vec<&'static str>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pair: Option<super::MessagePair>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Totals {
    stats: HashMap<Rule, Stat>,
    names: Vec<(u32, String, String)>,
    turn_count: u32,
}

#[derive(Default)]
pub struct Scanner {
    state: Scan,
    seq: u32,
    ids: HashMap<String, u32>,
    names: HashMap<String, String>,
    pending: Vec<(u32, String, bool)>,
    threshold: u64,
}

fn exact(v: &Value<'_>) -> Option<String> {
    (!v.missing()).then(|| v.stringify(false, true))
}

fn boundary(root: &str, sub: &str, category: &str) -> Kind {
    match (root, sub) {
        ("turn_context", _) => Kind::Context,
        ("event_msg", "task_started") => Kind::Start,
        ("event_msg", "task_complete") => Kind::End,
        ("event_msg", "turn_aborted") => Kind::Abort,
        _ if category == "user" => Kind::User,
        _ if category == "assistant" => Kind::Assistant,
        _ => Kind::Other,
    }
}
impl Scanner {
    pub fn new(threshold: u64) -> Self {
        Self {
            threshold,
            ..Self::default()
        }
    }
    pub fn project(
        &mut self,
        source: Option<&str>,
        seq: u32,
        size: u64,
        settings: &Options,
    ) -> Result<Projection, Error> {
        if seq != self.seq.checked_add(1).ok_or(Error::Limit)? {
            return Err(Error::Limit);
        }
        let mut doc = if let Some(text) = source {
            transform::record(text)?
        } else {
            Value::Missing
        };
        let root = doc["type"].text().map(str::to_owned);
        let record_type = root.as_deref().unwrap_or_default();
        let p = &doc["payload"];
        let payload_type = p["type"].text().map(str::to_owned);
        let sub = payload_type.as_deref().unwrap_or_default();
        let kind = if source.is_some() {
            preview::kind(record_type, p)
        } else {
            "invalid"
        };
        let tool = matches!(kind, "tool-call" | "tool-result");
        let mut fact = Record {
            seq,
            size,
            category: kind.into(),
            kind: boundary(record_type, sub, kind),
            mirror: record_type == "event_msg",
            anchor: tool || kind == "token",
            snapshot: record_type == "world_state"
                || record_type == "event_msg" && sub == "thread_settings_applied",
            ..Record::default()
        };
        if let Some(turn) = p["turn_id"].text().filter(|v| !v.is_empty()) {
            let next = self.ids.len() as u32 + 1;
            fact.id = Some(*self.ids.entry(turn.to_owned()).or_insert(next));
        }
        if record_type == "turn_context" {
            fact.context = Some(CONTEXT.map(|key| exact(&p[key])));
        }
        if kind == "developer" {
            fact.developer = exact(p);
        }
        if fact.mirror && sub == "token_count" {
            fact.token = exact(p);
            fact.limits = exact(&p["rate_limits"]);
        }
        if kind == "user" || kind == "assistant" {
            let message = if fact.mirror {
                p["message"].text().unwrap_or_default().into()
            } else {
                p["content"].extract()
            };
            if !message.is_empty() && units(&message) <= 256 * 1024 {
                fact.message = Some(serde_json::to_string(&message).expect("message text"));
                fact.protected = attachments(p) > 0;
            }
        }
        let mut call_id = None;
        let mut tool_name = None;
        if tool {
            let id = p["call_id"]
                .text()
                .or_else(|| p["id"].text())
                .map_or_else(|| format!("missing-call-id-{seq}"), str::to_owned);
            tool_name = p["name"].text().map(str::to_owned);
            if let Some(name) = tool_name.as_ref().filter(|n| !n.is_empty()) {
                self.names.insert(id.clone(), name.clone());
            } else if !id.is_empty() {
                self.pending.push((seq, id.clone(), kind == "tool-call"));
            }
            call_id = Some(id);
        }
        let label = preview::label(kind, record_type, p);
        let detail = if source.is_some() {
            preview::detail(kind, p, settings)
        } else {
            String::new()
        };
        let timestamp = doc["timestamp"].text().map(str::to_owned);
        let report = if let Some(payload) = doc.object_mut().and_then(|m| m.get_mut("payload")) {
            let report = transform::transform(record_type, payload, settings);
            if record_type == "compacted" && !payload[HISTORY].missing() {
                fact.history = Some((payload[HISTORY].exact_len() + report.history_extra) as u64);
            }
            if kind != "tool-call" && !payload[METADATA].missing() && !report.metadata_has_media {
                fact.metadata = Some(payload[METADATA].exact_len() as u64)
            }
            report
        } else {
            Default::default()
        };
        fact.media = report.media.len() as u64;
        fact.media_bytes = report.media_bytes as u64;
        fact.protected |= fact.media != 0;
        fact.longest = report.longest as u64;
        fact.sensitive = report.sensitive;
        let Decision {
            turn,
            actions,
            pair,
            fields,
        } = self.state.decide(self.threshold, fact)?;
        self.seq = seq;
        let fields = (record_type == "turn_context")
            .then(|| fields.into_iter().map(|i| CONTEXT[i]).collect());
        Ok(Projection {
            id: format!("record-{seq}"),
            sequence: seq,
            turn,
            kind,
            media_bytes: report.media_bytes,
            media: report.media,
            label,
            detail,
            timestamp,
            byte_size: size,
            record_type: root,
            payload_type,
            actions,
            longest: source.map(|_| report.longest),
            call_id,
            tool_name,
            fields,
            pair,
        })
    }
    pub fn finish(self) -> Totals {
        let names = self
            .pending
            .into_iter()
            .filter_map(|(seq, id, call)| {
                let name = self.names.get(&id)?;
                let label = if call { "工具调用" } else { "工具结果" };
                Some((seq, name.clone(), format!("{label} · {name}")))
            })
            .collect();
        Totals {
            stats: self.state.stats,
            names,
            turn_count: self.state.turns.number,
        }
    }
}
