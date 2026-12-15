use crate::{Diagnostics, Error, Location, MAX_SAFE, Record};
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

type Text = Arc<str>;

fn shared(value: &str, current: &Option<Text>) -> Text {
    match current {
        Some(text) if text.as_ref() == value => text.clone(),
        _ => value.into(),
    }
}

#[derive(Clone, Copy, Debug, Default, Hash, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Counts {
    pub input: u64,
    pub cached_input: u64,
    pub cache_write_input: u64,
    pub output: u64,
    pub reasoning_output: u64,
    pub total: u64,
    pub fresh_input: u64,
    pub visible_output: u64,
}

fn counter(v: &Value) -> Option<u64> {
    // JSON may spell an integer as 1.0 or 1e2. Match Number.isSafeInteger.
    let n = v.as_f64()?;
    ((0.0..=MAX_SAFE as f64).contains(&n) && n.fract() == 0.0).then_some(n as u64)
}

impl Counts {
    fn read(v: &Value) -> Option<Self> {
        let optional = |key: &str| v.get(key).map_or(Some(0), counter);
        let input = optional("input_tokens")?;
        let output = optional("output_tokens")?;
        let cached_input = optional("cached_input_tokens")?;
        let reasoning_output = optional("reasoning_output_tokens")?;
        Some(Self {
            input,
            output,
            cached_input,
            reasoning_output,
            total: counter(&v["total_tokens"])?,
            cache_write_input: optional("cache_write_input_tokens")?,
            fresh_input: input.saturating_sub(cached_input),
            visible_output: output.saturating_sub(reasoning_output),
        })
    }

    fn add(&mut self, rhs: Self) -> Result<(), Error> {
        fn sum(a: u64, b: u64) -> Result<u64, Error> {
            (a + b <= MAX_SAFE).then_some(a + b).ok_or(Error::Overflow)
        }
        self.input = sum(self.input, rhs.input)?;
        self.cached_input = sum(self.cached_input, rhs.cached_input)?;
        self.cache_write_input = sum(self.cache_write_input, rhs.cache_write_input)?;
        self.output = sum(self.output, rhs.output)?;
        self.reasoning_output = sum(self.reasoning_output, rhs.reasoning_output)?;
        self.fresh_input = sum(self.fresh_input, rhs.fresh_input)?;
        self.visible_output = sum(self.visible_output, rhs.visible_output)?;
        self.total = sum(self.total, rhs.total)?;
        Ok(())
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Step {
    pub source_ref: Location,
    pub response_ref: Option<Location>,
    pub turn_id: Option<Text>,
    pub model: Option<Text>,
    pub cwd: Option<Text>,
    pub timestamp: Option<String>,
    pub usage: Counts,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    pub status: &'static str,
    pub scope: &'static str,
    pub complete: bool,
    pub total: Option<Counts>,
    pub step_totals: Counts,
    pub total_source: Option<&'static str>,
    pub total_ref: Option<Location>,
    pub unallocated_tokens: Option<u64>,
    pub context_window: Option<u64>,
    pub steps: Vec<Step>,
}

#[derive(Clone, Default)]
pub(crate) struct Ledger {
    turn: Option<Text>,
    model: Option<Text>,
    cwd: Option<Text>,
    // A snapshot only needs to modify the ID set for an unterminated response.
    ids: Arc<HashSet<String>>,
    legacy: Vec<Step>,
    responses: Vec<Step>,
    latest: Option<(Counts, Location)>,
    thread: Option<(Counts, Location)>,
    decreased: bool,
    context: Option<u64>,
    incomplete: bool,
    text_bytes: usize,
}

// Borrow signatures only while matching. Each entry points to the earliest
// matching step, with the remaining duplicates linked by source index.
fn pair_responses(legacy: &[Step], responses: &[Step]) -> Vec<Option<usize>> {
    let mut heads = HashMap::with_capacity(legacy.len());
    let mut next = vec![None; legacy.len()];
    for (i, step) in legacy.iter().enumerate().rev() {
        next[i] = heads.insert((step.turn_id.as_deref(), &step.usage), i);
    }
    responses
        .iter()
        .map(|step| {
            let key = (step.turn_id.as_deref(), &step.usage);
            let i = heads.remove(&key)?;
            if let Some(j) = next[i] {
                heads.insert(key, j);
            }
            Some(i)
        })
        .collect()
}

impl Ledger {
    pub fn observe(
        &mut self,
        row: &Record,
        diagnostics: &mut Diagnostics,
        max_steps: usize,
    ) -> Result<(), Error> {
        let p = row.payload();
        let loc = row.location;
        match (row.kind.as_deref(), p["type"].as_str()) {
            (Some("session_meta" | "turn_context"), _) => {
                if let Some(s) = p["model"].as_str() {
                    self.model = Some(shared(s, &self.model));
                }
                if let Some(s) = p["cwd"].as_str() {
                    self.cwd = Some(shared(s, &self.cwd));
                }
                if row.kind.as_deref() == Some("turn_context")
                    && let Some(s) = p["turn_id"].as_str()
                {
                    self.turn = Some(shared(s, &self.turn));
                }
            }
            (Some("event_msg"), Some("task_started")) => {
                if let Some(s) = p["turn_id"].as_str() {
                    self.turn = Some(shared(s, &self.turn));
                }
            }
            (Some("event_msg"), Some("token_count")) => {
                let info = &p["info"];
                if !info.is_object() {
                    return Ok(());
                }
                self.context = counter(&info["model_context_window"]).or(self.context);
                let Some(total) = Counts::read(&info["total_token_usage"]) else {
                    self.incomplete = true;
                    diagnostics.add("TOKEN_USAGE_MALFORMED", loc);
                    return Ok(());
                };
                let previous = self.latest.replace((total, loc));
                if let Some((old, _)) = previous {
                    if old.total == total.total {
                        return Ok(());
                    }
                    if old.total > total.total {
                        self.decreased = true;
                        diagnostics.add("TOKEN_TOTAL_DECREASED", loc);
                    }
                }
                let Some(usage) = Counts::read(&info["last_token_usage"]) else {
                    self.incomplete = true;
                    if !info["last_token_usage"].is_null() {
                        diagnostics.add("TOKEN_SAMPLE_MALFORMED", loc);
                    }
                    return Ok(());
                };
                self.append(
                    max_steps,
                    Step {
                        source_ref: loc,
                        response_ref: None,
                        turn_id: self.turn.clone(),
                        model: self.model.clone(),
                        cwd: self.cwd.clone(),
                        timestamp: row.timestamp().map(String::from),
                        usage,
                    },
                )?;
            }
            (Some("token_usage_record"), _) => {
                let Some(usage) = Counts::read(&p["usage"]) else {
                    self.incomplete = true;
                    diagnostics.add("TOKEN_SAMPLE_MALFORMED", loc);
                    return Ok(());
                };
                if let Some(id) = p["response_id"].as_str().filter(|id| !id.is_empty()) {
                    if !Arc::make_mut(&mut self.ids).insert(id.to_owned()) {
                        return Ok(());
                    }
                    self.text_bytes += id.len();
                }
                self.thread = Counts::read(&p["thread_token_usage"]).map(|t| (t, loc));
                let turn_id = p["turn_id"]
                    .as_str()
                    .map(|s| shared(s, &self.turn))
                    .or_else(|| self.turn.clone());
                let cwd = if turn_id == self.turn {
                    self.cwd.clone()
                } else {
                    None
                };
                self.append(
                    max_steps,
                    Step {
                        source_ref: loc,
                        response_ref: Some(loc),
                        turn_id,
                        cwd,
                        model: p["model"].as_str().map(|s| shared(s, &self.model)),
                        timestamp: row.timestamp().map(String::from),
                        usage,
                    },
                )?;
            }
            _ => {}
        }
        Ok(())
    }

    fn append(&mut self, max_steps: usize, step: Step) -> Result<(), Error> {
        // Shared strings are repeated on the wire. Budget them for each step.
        self.text_bytes += [
            step.turn_id.as_deref(),
            step.cwd.as_deref(),
            step.model.as_deref(),
            step.timestamp.as_deref(),
        ]
        .into_iter()
        .flatten()
        .map(str::len)
        .sum::<usize>();
        if self.legacy.len() + self.responses.len() >= max_steps
            || self.text_bytes > 16 * 1024 * 1024
        {
            return Err(Error::Limit);
        }
        if step.response_ref.is_some() {
            self.responses.push(step);
        } else {
            self.legacy.push(step);
        }
        Ok(())
    }

    pub fn finish(self, inherited: bool, damaged: bool) -> Result<TokenUsage, Error> {
        drop(self.ids);
        let has_responses = !self.responses.is_empty();
        let mut steps = self.legacy;
        let mut unmatched = steps.len();
        // Pair in source order even if the response stream arrived first.
        if steps.is_empty() {
            // Reuse the original allocation for response-only sessions.
            steps = self.responses;
        } else if has_responses {
            let legacy_len = steps.len();
            let targets = pair_responses(&steps, &self.responses);
            for (response, target) in self.responses.into_iter().zip(targets) {
                if let Some(i) = target {
                    let mirror = &mut steps[i];
                    if response.model.is_some() {
                        mirror.model = response.model;
                    }
                    mirror.response_ref = response.response_ref;
                    unmatched -= 1;
                } else {
                    steps.push(response);
                }
            }
            if steps.len() > legacy_len {
                steps.sort_unstable_by_key(|step| step.source_ref.sequence);
            }
        }
        let mut sum = Counts::default();
        for step in &steps {
            sum.add(step.usage)?;
        }
        let cumulative = self
            .thread
            .filter(|(t, _)| {
                unmatched == 0
                    && t.total >= sum.total
                    && (self.decreased || self.latest.is_none_or(|(old, _)| t.total >= old.total))
            })
            .or(self.latest.filter(|_| !self.decreased));
        let (total, total_source, total_ref) = match cumulative {
            Some((t, loc)) if !has_responses || t.total >= sum.total => {
                (Some(t), Some("cumulative"), Some(loc))
            }
            _ if !steps.is_empty() => (Some(sum), Some("samples"), None),
            _ => (None, None, None),
        };
        Ok(TokenUsage {
            status: if total.is_some() {
                "available"
            } else if self.decreased {
                "invalid"
            } else {
                "missing"
            },
            scope: if inherited {
                "possibly-inherited"
            } else {
                "session"
            },
            complete: !self.incomplete && !damaged,
            unallocated_tokens: total.map(|t| t.total.saturating_sub(sum.total)),
            context_window: self.context,
            total,
            step_totals: sum,
            total_source,
            total_ref,
            steps,
        })
    }
}
