//! Paginated MCP completions supplement a direct invocation. Never create
//! a new tool or infer a Code Mode child from an unrelated runtime ID.
use super::{Body, Entry, Header, Row, Status, Text, text};
use crate::audit::tools::Graph;
use indexmap::IndexMap;
use std::collections::HashMap;

struct Outcome {
    seq: Row,
    server: Text,
    tool: Text,
    status: Status,
    owner: Option<usize>,
}

fn nonempty(value: &Header) -> Option<Text> {
    text(value).filter(|s| !s.is_empty())
}

impl Outcome {
    fn parse(seq: Row, item: &Header) -> Option<Self> {
        let result = &item["result"];
        let failed =
            !item["error"].is_null() || result["isError"] == true || result["is_error"] == true;
        let status = match item["status"].as_str()? {
            "completed" if !failed => Status::Completed,
            "failed" if failed || result.is_null() => Status::Failed,
            _ => return None,
        };
        Some(Self {
            seq,
            server: nonempty(&item["server"])?,
            tool: nonempty(&item["tool"])?,
            status,
            owner: None,
        })
    }
}

#[derive(Default)]
pub(super) struct Evidence {
    servers: HashMap<Row, Text>,
    // A duplicate or invalid outcome makes this (turn, call) unusable.
    outcomes: IndexMap<(Text, Text), Option<Outcome>>,
}

impl Evidence {
    pub(super) fn call(&mut self, seq: Row, namespace: Option<&str>) {
        if let Some(server) = namespace.and_then(|s| s.strip_prefix("mcp__")) {
            self.servers.insert(seq, Text::from(server));
        }
    }

    pub(super) fn outcome(&mut self, seq: Row, turn: &Header, item: &Header) {
        let (Some(turn), Some(id)) = (nonempty(turn), nonempty(&item["id"])) else {
            return;
        };
        self.outcomes
            .entry((turn, id))
            .and_modify(|entry| *entry = None)
            .or_insert_with(|| Outcome::parse(seq, item));
    }

    pub(super) fn apply(&mut self, rows: &[Entry], graph: &mut Graph) {
        if self.outcomes.is_empty() {
            return;
        }
        for (index, tool) in graph.tools.iter().enumerate() {
            let row = &rows[tool.seq as usize - 1];
            let Body::Call(desc) = &row.body else {
                continue;
            };
            if tool.child.is_some() {
                continue;
            }
            let (Some(turn), Some(id)) = (&row.scope, &desc.call_id) else {
                continue;
            };
            let Some(entry) = self.outcomes.get_mut(&(turn.clone(), id.clone())) else {
                continue;
            };
            let Some(end) = entry else { continue };
            if row.turn.as_ref().is_some_and(|explicit| explicit != turn)
                || end.owner.is_some()
                || tool.process.is_some()
                || !tool.logical
                || tool.result_count > 1
                || end.tool.as_ref() != desc.name
                || self.servers.get(&tool.seq) != Some(&end.server)
            {
                *entry = None;
                continue;
            }
            end.owner = Some(index);
        }
        for end in self.outcomes.drain(..).filter_map(|(_, end)| end) {
            let Some(index) = end.owner else { continue };
            let tool = &mut graph.tools[index];
            tool.category = "mcp";
            tool.refs.push(end.seq);
            // Keep the invocation first, then the evidence in physical order.
            tool.refs[1..].sort_unstable();
            tool.result_count += 1;
            let conflict = !matches!(tool.status, Status::Pending | Status::Unknown)
                && tool.status != end.status;
            if conflict {
                graph
                    .diagnostics
                    .push((end.seq, "TOOL_RESULT_CONFLICT", index));
            }
            tool.status = if conflict {
                Status::Unknown
            } else {
                end.status
            };
            tool.evidence = tool.status;
        }
    }
}
