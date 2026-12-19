//! Reuse the trace planner's turn, mirror and response-only evidence.
//! Construct previews after ordering so the public objects share only
//! references to their tools and model steps.
use super::{Body, Journal, Kind, Message, Sample, Text, project::preview, render::Activity};
use crate::{
    Error,
    audit::{
        tools::{Graph, Row},
        trajectory::{self, ModelEvidence, Planner},
    },
};
use indexmap::IndexSet;
use serde::Serialize;
use std::collections::HashMap;

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "TraceEvent", optional_fields)
)]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Trace {
    id: Text,
    #[cfg_attr(
        feature = "bindings",
        ts(
            type = "'result' | 'reasoning' | 'event' | 'token' | 'meta' | 'developer' | 'system' | 'context' | 'user' | 'assistant' | 'model' | 'tool' | 'subtool' | 'compact' | 'error'"
        )
    )]
    kind: &'static str,
    turn: u32,
    turn_id: Option<Text>,
    timestamp: Option<Text>,
    preview: String,
    refs: Vec<Row>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    step: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_id: Option<Text>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    stored: bool,
}

fn name(names: &mut IndexSet<Text>, value: &Option<Text>) -> Option<u32> {
    let id = value.as_ref().filter(|s| !s.is_empty())?;
    Some(names.insert_full(id.clone()).0 as u32)
}

fn label(step: &Sample) -> String {
    let mut parts = vec![];
    if let Some(model) = step.model.as_ref().filter(|s| !s.is_empty()) {
        parts.push(model.to_string());
    }
    if step.activity.tool_call_count > 0 {
        parts.push(format!("{} 次工具调用", step.activity.tool_call_count))
    }
    if step.usage.reasoning_output > 0 {
        parts.push("含推理输出".into())
    }
    if parts.is_empty() {
        "模型步骤".into()
    } else {
        parts.join(" · ")
    }
}

fn message_kind(m: &Message) -> &'static str {
    match m.role.as_deref() {
        Some("assistant") => "assistant",
        Some("user")
            if [
                "# AGENTS.md instructions",
                "<environment_context>",
                "<permissions instructions>",
            ]
            .iter()
            .any(|p| m.preview.starts_with(p)) =>
        {
            "context"
        }
        Some("user") => "user",
        _ => "system",
    }
}

type Inferred = Vec<(Row, Text)>;

impl Journal {
    pub(super) fn trace(
        &self,
        graph: &Graph,
        tools: &[Activity],
    ) -> Result<(Vec<Trace>, Inferred), Error> {
        let mut planner = Planner::default();
        let mut models = ModelEvidence::default();
        let mut names = IndexSet::new();
        let mut signatures = IndexSet::new();
        let mut tool = 0;
        let mut step = 0;
        for (i, row) in self.rows.iter().enumerate() {
            let seq = i as Row + 1;
            let mut key = None;
            let mut mirror = false;
            let kind = match &row.body {
                Body::Invalid(_) => continue,
                Body::Boundary(k) => *k,
                Body::Error(_) => Kind::Error,
                Body::Message(msg) => {
                    mirror = msg.mirror;
                    if !mirror || !msg.preview.is_empty() || msg.attachments != 0 {
                        let signature = (msg.role.as_deref(), msg.hash, msg.preview.as_str());
                        key = Some(signatures.insert_full(signature).0 as u32);
                    }
                    match msg.role.as_deref() {
                        Some("user") => Kind::User,
                        Some("assistant") => Kind::Assistant,
                        _ => Kind::Message,
                    }
                }
                _ => Kind::Other,
            };
            let first = tool;
            while graph.tools.get(tool).is_some_and(|t| t.seq == seq) {
                tool += 1;
            }
            let sample = self.samples.get(step).filter(|s| s.seq == seq);
            if tool == first && sample.is_none() && kind == Kind::Other {
                continue;
            }
            let input = trajectory::Row {
                seq,
                kind,
                id: name(&mut names, &row.turn),
                key,
                mirror,
                tools: (first < tool).then_some((first as u32, (tool - first) as u32)),
                step: sample.map(|_| (step as u32, name(&mut names, &row.scope))),
            };
            let sample_turn = sample.and_then(|s| name(&mut names, &s.turn));
            let model = if kind == Kind::Context {
                name(&mut names, &row.model)
            } else {
                sample.and_then(|s| name(&mut names, &s.model))
            };
            let response = sample.is_some_and(|s| s.response)
                && matches!(row.body, Body::Counters { response: true, .. });
            step += usize::from(sample.is_some());
            planner.push(input)?;
            models.observe(&planner, &input, row.line, sample_turn, model, response);
        }
        drop(signatures);
        let inferred = models
            .finish()
            .map(|(seq, i)| (seq, names[i as usize].clone()))
            .collect();
        let mut events = Vec::new();
        let mut ids = HashMap::<Text, Text>::new();
        for node in planner.finish() {
            let row = &self.rows[node.seq as usize - 1];
            let mut id = format!("line-{}", row.line);
            let mut kind = "model";
            let mut refs = vec![node.seq];
            let mut parent_id = None;
            let mut stored = false;
            let mut step = node.step;
            let text = if let Some(index) = node.tool {
                let tool = &tools[index as usize];
                let link = &graph.tools[index as usize];
                let mut desc = row.description(link.child);
                let parent = tool.continuation_target_id.clone().or_else(|| {
                    tool.parent_call_id
                        .as_ref()
                        .filter(|s| !s.is_empty())
                        .map(|s| format!("tool-{s}").into())
                });
                if let (Some(parent), Some(n)) = (&tool.parent_call_id, link.child)
                    && let Some(seq) = self.decoded.get(parent)
                {
                    let batch = self.rows[*seq as usize - 1].description(None);
                    desc = batch
                        .children
                        .get(n)
                        .unwrap_or_else(|| row.description(None));
                }
                stored = desc.stored;
                kind = if parent.is_some() { "subtool" } else { "tool" };
                id.push('-');
                id.push_str(&tool.id);
                refs.clear();
                parent_id = parent.and_then(|key| ids.get(&key).cloned());
                step = None;
                let batch = tool
                    .call_id
                    .as_ref()
                    .filter(|s| !s.is_empty())
                    .and_then(|id| self.decoded.get(id))
                    .map(|n| self.rows[*n as usize - 1].description(None));
                if let Some(batch) = batch.filter(|d| !d.children.is_empty()) {
                    let names: IndexSet<_> = batch
                        .children
                        .iter()
                        .map(|child| child.name.as_str())
                        .collect();
                    let mut summary = names.into_iter().collect::<Vec<_>>().join(" · ");
                    if batch.children.len() > 1 {
                        summary.push_str(&format!("  /  {} 个子调用", batch.children.len()));
                    }
                    preview(&summary)
                } else {
                    preview(&desc.preview)
                }
            } else if let Some(sample) = step
                .map(|i| &self.samples[i as usize])
                .filter(|s| s.seq == node.seq)
            {
                label(sample)
            } else {
                match &row.body {
                    Body::Boundary(Kind::Context) => {
                        kind = "context";
                        let parts = [row.model.as_deref(), row.cwd.as_deref()]
                            .into_iter()
                            .flatten()
                            .filter(|s| !s.is_empty())
                            .collect::<Vec<_>>();
                        if parts.is_empty() {
                            "运行上下文".into()
                        } else {
                            parts.join("  ·  ")
                        }
                    }
                    Body::Boundary(Kind::Compact) => {
                        kind = "compact";
                        "上下文压缩".into()
                    }
                    Body::Boundary(Kind::Abort) => {
                        kind = "error";
                        "回合中断".into()
                    }
                    Body::Error(text) => {
                        kind = "error";
                        if text.is_empty() {
                            "运行错误".into()
                        } else {
                            text.clone()
                        }
                    }
                    Body::Message(msg) => {
                        kind = message_kind(msg);
                        let mut count = msg.attachments;
                        if let Some(pair) = node.pair {
                            if msg.mirror {
                                refs.insert(0, pair);
                                if let Body::Message(other) = &self.rows[pair as usize - 1].body
                                    && other.attachments > 0
                                {
                                    count = other.attachments;
                                }
                            } else {
                                refs.push(pair)
                            }
                        }
                        if let Some(index) = step {
                            refs.push(self.samples[index as usize].seq);
                        }
                        let mut text = msg.preview.clone();
                        if count > 0 {
                            if !text.is_empty() {
                                text.push_str(" · ")
                            }
                            text.push_str(&format!("{count} 个附件"));
                        }
                        if text.is_empty() {
                            "无文本内容".into()
                        } else {
                            text
                        }
                    }
                    _ => return Err(Error::Limit),
                }
            };
            let id: Text = id.into();
            if let Some(index) = node.tool {
                ids.insert(tools[index as usize].id.clone(), id.clone());
            }
            events.push(Trace {
                id,
                kind,
                turn: node.turn,
                turn_id: node.id.map(|i| names[i as usize].clone()),
                timestamp: row.timestamp.clone(),
                preview: text,
                refs,
                tool: node.tool,
                step,
                parent_id,
                stored,
            })
        }
        Ok((events, inferred))
    }
}
