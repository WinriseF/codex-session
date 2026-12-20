use crate::{Error, Record};
use serde::Serialize;
use std::collections::HashMap;

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Clone, Default, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Metadata {
    pub id: Option<String>,
    pub cwd: Option<String>,
    pub started_at: Option<String>,
    pub ended_at: Option<String>,
    pub cli_version: Option<String>,
    pub git_branch: Option<String>,
    pub forked_from_id: Option<String>,
    pub is_subagent: bool,
    pub models: Vec<String>,
    /// Indices into models, in order of first appearance in turn_context.
    pub turn_model_indices: Vec<u16>,
}

impl Metadata {
    /// Declaration order from turn contexts, excluding response-only model labels.
    pub(crate) fn turn_models(&self) -> Vec<String> {
        self.turn_model_indices
            .iter()
            .filter_map(|&i| self.models.get(i as usize).cloned())
            .collect()
    }
}

#[derive(Default, Clone)]
pub(super) struct MetadataCollector {
    pub(super) meta: Metadata,
    models: HashMap<String, (u16, bool)>,
}

fn assign(target: &mut Option<String>, value: Option<&str>) {
    if let Some(s) = value {
        s.clone_into(target.get_or_insert_with(String::new));
    }
}

impl MetadataCollector {
    pub(super) fn observe(&mut self, row: &Record) -> Result<bool, Error> {
        let m = &mut self.meta;
        if m.started_at.is_none() {
            assign(&mut m.started_at, row.timestamp());
        }
        assign(&mut m.ended_at, row.timestamp());
        let p = row.fields();
        match row.kind.as_deref() {
            Some("session_meta") => {
                assign(&mut m.id, p["id"].as_str().or(p["session_id"].as_str()));
                assign(
                    &mut m.started_at,
                    p["timestamp"].as_str().or(row.timestamp()),
                );
                assign(&mut m.cli_version, p["cli_version"].as_str());
                assign(&mut m.git_branch, p["git"]["branch"].as_str());
                assign(
                    &mut m.forked_from_id,
                    p["forked_from_id"]
                        .as_str()
                        .or(p["parent_session_id"].as_str())
                        .or(p["thread_source"]["parent_thread_id"].as_str())
                        .or(p["thread_source"]["parent_session_id"].as_str())
                        .or_else(|| {
                            ["source", "thread_source"].iter().find_map(|key| {
                                ["subagent", "sub_agent"].iter().find_map(|kind| {
                                    p[*key][*kind]["thread_spawn"]["parent_thread_id"].as_str()
                                })
                            })
                        }),
                );
                m.is_subagent |= ["source", "thread_source", "originator"].iter().any(|k| {
                    let source = p[k].json().to_string().to_ascii_lowercase();
                    ["subagent", "sub_agent", "fork"]
                        .iter()
                        .any(|s| source.contains(s))
                });
            }
            Some(
                "turn_context"
                | "response_item"
                | "event_msg"
                | "compacted"
                | "world_state"
                | "rollback"
                | "token_usage_record"
                | "dynamic_tools_updated"
                | "inter_agent_communication"
                | "inter_agent_communication_metadata"
                | "retained_context"
                | "security_risk_score"
                | "realtime_item",
            ) => {}
            _ => return Ok(false),
        }
        if matches!(row.kind.as_deref(), Some("turn_context" | "session_meta")) {
            assign(&mut m.cwd, p["cwd"].as_str());
        }
        if matches!(
            row.kind.as_deref(),
            Some("turn_context" | "session_meta" | "token_usage_record")
        ) && let Some(model) = p["model"].as_str().filter(|v| !v.is_empty())
        {
            let turn = row.kind.as_deref() == Some("turn_context");
            if let Some((index, seen_in_turn)) = self.models.get_mut(model) {
                if turn && !*seen_in_turn {
                    m.turn_model_indices.push(*index);
                    *seen_in_turn = true;
                }
            } else {
                if self.models.len() >= 1024 {
                    return Err(Error::Limit);
                }
                let index = m.models.len() as u16;
                self.models.insert(model.to_owned(), (index, turn));
                m.models.push(model.to_owned());
                if turn {
                    m.turn_model_indices.push(index);
                }
            }
        }
        Ok(true)
    }
}
