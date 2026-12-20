use serde_json::Value;

#[derive(Default, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Selection {
    #[default]
    Summary,
    Index,
    Inspect,
    Combined,
    Timeline,
    Headers,
    Compaction,
    Trace,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Scope {
    Root,
    Payload,
    Item,
    ItemDuration,
    McpResult,
    Git,
    Thread,
    Info,
    Counters,
    Tool,
    Timing,
    Blocks,
    AgentBlocks,
    Changes,
    Change,
    Origin,
    Subagent,
    Spawn,
    Skip,
}

impl Scope {
    pub(super) fn select(self, key: &str, selection: Selection) -> Option<&'static str> {
        // Intern only the bounded set of known keys. Input strings never escape.
        macro_rules! keys {
            ($($k:literal)|+) => {
                match key { $($k => Some($k),)+ _ => None }
            }
        }
        match self {
            Self::Root => keys!("type" | "timestamp" | "payload"),
            Self::Item if matches!(selection, Selection::Inspect | Selection::Combined) => {
                keys!("type" | "status" | "exit_code" | "duration")
            }
            Self::McpResult => keys!("isError" | "is_error"),
            Self::ItemDuration => keys!("secs" | "nanos"),
            Self::Item if selection == Selection::Timeline => {
                keys!(
                    "type"
                        | "status"
                        | "id"
                        | "exit_code"
                        | "source"
                        | "process_id"
                        | "delivery"
                        | "server"
                        | "tool"
                        | "error"
                        | "result"
                )
            }
            Self::Item if selection == Selection::Trace => {
                keys!(
                    "type"
                        | "delivery"
                        | "content"
                        | "status"
                        | "changes"
                        | "success"
                        | "is_error"
                        | "exit_code"
                )
            }
            Self::Item => keys!("type" | "delivery"),
            Self::Change => keys!("type"),
            Self::Blocks | Self::AgentBlocks | Self::Changes => None,
            Self::Payload if selection == Selection::Trace => keys!(
                "type"
                    | "role"
                    | "message"
                    | "content"
                    | "changes"
                    | "item"
                    | "name"
                    | "call_id"
                    | "arguments"
                    | "input"
                    | "success"
                    | "status"
                    | "is_error"
                    | "exit_code"
                    | "output"
                    | "result"
            ),
            Self::Tool if selection == Selection::Trace => keys!(
                "type"
                    | "text"
                    | "path"
                    | "file_path"
                    | "success"
                    | "status"
                    | "is_error"
                    | "exit_code"
            ),
            // Only the first nested result envelope contributes timing.
            // Do not recursively retain arbitrary data/output object trees.
            Self::Timing => keys!("wall_time_seconds" | "wallTimeSeconds"),
            Self::Tool => keys!(
                "secs"
                    | "nanos"
                    | "session_id"
                    | "sessionId"
                    | "cell_id"
                    | "cellId"
                    | "wall_time_seconds"
                    | "wallTimeSeconds"
                    | "exit_code"
                    | "exitCode"
                    | "success"
                    | "is_error"
                    | "isError"
                    | "status"
                    | "text"
                    | "output"
                    | "result"
                    | "data"
            ),
            Self::Payload if selection == Selection::Headers => {
                keys!("type" | "role" | "replacement_history" | "item")
            }
            Self::Payload if selection == Selection::Compaction => {
                keys!("type" | "role" | "replacement_history")
            }
            Self::Payload => match key {
                "info" | "usage" | "response_id" | "thread_token_usage"
                    if selection == Selection::Inspect =>
                {
                    None
                }
                "item" | "duration_ms" | "time_to_first_token_ms"
                    if matches!(selection, Selection::Summary | Selection::Index) =>
                {
                    None
                }
                _ if selection == Selection::Timeline => keys!(
                    "replacement_history"
                        | "role"
                        | "call_id"
                        | "name"
                        | "started_at"
                        | "completed_at"
                        | "duration"
                        | "input"
                        | "arguments"
                        | "params"
                        | "output"
                        | "result"
                        | "wall_time_seconds"
                        | "wallTimeSeconds"
                        | "cell_id"
                        | "cellId"
                        | "sessionId"
                        | "is_error"
                        | "isError"
                        | "success"
                        | "exit_code"
                        | "exitCode"
                        | "status"
                )
                .or_else(|| self.select(key, Selection::Combined)),
                _ => keys!(
                    "id" | "session_id"
                        | "type"
                        | "timestamp"
                        | "model"
                        | "turn_id"
                        | "cwd"
                        | "cli_version"
                        | "git"
                        | "parent_session_id"
                        | "forked_from_id"
                        | "thread_source"
                        | "source"
                        | "originator"
                        | "info"
                        | "usage"
                        | "response_id"
                        | "thread_token_usage"
                        | "item"
                        | "duration_ms"
                        | "time_to_first_token_ms"
                ),
            },
            Self::Git => keys!("branch"),
            Self::Thread => {
                keys!("parent_thread_id" | "parent_session_id" | "subagent" | "sub_agent" | "fork")
            }
            Self::Subagent => keys!("thread_spawn"),
            Self::Spawn => keys!("parent_thread_id"),
            Self::Origin => keys!("subagent" | "sub_agent" | "fork"),
            Self::Info => keys!("total_token_usage" | "last_token_usage" | "model_context_window"),
            Self::Counters => keys!(
                "input_tokens"
                    | "cached_input_tokens"
                    | "cache_write_input_tokens"
                    | "output_tokens"
                    | "reasoning_output_tokens"
                    | "total_tokens"
            ),
            Self::Skip => None,
        }
    }

    pub(super) fn child(self, key: &str) -> Self {
        match (self, key) {
            (Self::Root, "payload") => Self::Payload,
            (
                Self::Payload,
                "input" | "arguments" | "params" | "duration" | "output" | "result",
            )
            | (Self::Blocks | Self::AgentBlocks, _) => Self::Tool,
            (Self::Tool, "output" | "result" | "data") => Self::Timing,
            (Self::Payload | Self::Item, "changes") => Self::Changes,
            (Self::Changes, _) => Self::Change,
            (Self::Payload, "item") => Self::Item,
            (Self::Item, "result") => Self::McpResult,
            (Self::Item, "duration") => Self::ItemDuration,
            (Self::Payload, "git") => Self::Git,
            (Self::Payload, "thread_source") => Self::Thread,
            (Self::Payload, "source" | "originator") => Self::Origin,
            (Self::Origin | Self::Thread, "subagent" | "sub_agent") => Self::Subagent,
            (Self::Subagent, "thread_spawn") => Self::Spawn,
            (Self::Payload, "info") => Self::Info,
            (Self::Info, "last_token_usage" | "total_token_usage")
            | (Self::Payload, "usage" | "thread_token_usage") => Self::Counters,
            _ => Self::Skip,
        }
    }
}

// Each scope has a small, fixed vocabulary. Borrow keys from the schema,
// never from an input chunk. Repeated keys replace their previous value.
#[derive(Debug, Clone, Default)]
pub(crate) struct Fields(Vec<(&'static str, FieldValue)>);

impl Fields {
    // A patch is a map keyed by untrusted path strings. Retain only a
    // bounded list of path and operation pairs, never the diff bodies.
    pub(super) fn change(&mut self, path: String, op: &str) {
        if !self.0.iter().any(|(k, _)| *k == "changes") {
            self.insert(
                "changes",
                FieldValue::Scalar(Value::Object(Default::default())),
            );
        }
        if let Some((_, FieldValue::Scalar(Value::Object(paths)))) =
            self.0.iter_mut().find(|(k, _)| *k == "changes")
        {
            if paths.len() < 1024 {
                paths.insert(path, Value::String(op.into()));
            } else {
                self.insert("_truncated", FieldValue::Scalar(Value::Bool(true)))
            }
        }
    }

    pub(super) fn append_text(&mut self, text: &str, limit: usize) {
        if let Some((_, FieldValue::Scalar(Value::String(body)))) =
            self.0.iter_mut().find(|(key, _)| *key == "text")
        {
            if body.len() + text.len() < limit {
                body.push('\n');
                body.push_str(text)
            } else {
                self.insert("_truncated", FieldValue::Scalar(Value::Bool(true)))
            }
        } else {
            self.insert("text", FieldValue::Scalar(Value::String(text.to_owned())))
        }
    }

    pub(super) fn insert(&mut self, key: &'static str, value: FieldValue) {
        if let Some((_, v)) = self.0.iter_mut().find(|(k, _)| *k == key) {
            *v = value;
        } else {
            self.0.push((key, value));
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) enum FieldValue {
    Scalar(Value),
    Object(Fields),
}
impl Default for FieldValue {
    fn default() -> Self {
        Self::Scalar(Value::Null)
    }
}
impl std::ops::Index<&str> for FieldValue {
    type Output = Self;
    fn index(&self, key: &str) -> &Self {
        self.get(key).unwrap_or(&Self::Scalar(Value::Null))
    }
}

impl FieldValue {
    // Old private readers returned a JSON projection. Normalize that
    // bounded vocabulary without retaining arbitrary input property names.
    pub(super) fn projected(value: Value, scope: Scope) -> Self {
        let Value::Object(object) = value else {
            return Self::Scalar(value);
        };
        let mut fields = Fields::default();
        for (key, child) in object {
            let name = match key.as_str() {
                "_numericTail" if child == true => "_numericTail",
                "_truncated" if child == true => "_truncated",
                "sessionId" => "sessionId",
                "cellId" => "cellId",
                _ => match scope.select(&key, Selection::Timeline) {
                    Some(known) => known,
                    None => continue,
                },
            };
            let field = Self::projected(child, scope.child(name));
            fields.insert(name, field);
        }
        Self::Object(fields)
    }

    pub fn get(&self, key: &str) -> Option<&Self> {
        let Self::Object(fields) = self else {
            return None;
        };
        fields.0.iter().find(|(k, _)| *k == key).map(|(_, v)| v)
    }
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::Scalar(v) => v.as_str(),
            _ => None,
        }
    }
    pub fn as_bool(&self) -> Option<bool> {
        if let Self::Scalar(v) = self {
            v.as_bool()
        } else {
            None
        }
    }
    pub fn as_number(&self) -> Option<f64> {
        if let Self::Scalar(v) = self {
            v.as_f64()
        } else {
            None
        }
    }
    // Match nonnegative JS safe integers, including JSON forms like 1.0 and 1e2.
    pub fn as_counter(&self) -> Option<u64> {
        let n = self.as_number()?;
        ((0.0..=crate::MAX_SAFE as f64).contains(&n) && n.fract() == 0.0).then_some(n as u64)
    }
    pub fn is_object(&self) -> bool {
        matches!(self, Self::Object(_))
    }
    pub fn is_null(&self) -> bool {
        matches!(self, Self::Scalar(Value::Null))
    }
    pub fn json(&self) -> Value {
        match self {
            Self::Scalar(v) => v.clone(),
            Self::Object(fields) => Value::Object(
                fields
                    .0
                    .iter()
                    .map(|(k, v)| (k.to_string(), v.json()))
                    .collect(),
            ),
        }
    }
}
