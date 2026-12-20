use crate::reader::FieldValue;
use crate::{Diagnostics, Error, Location, Record, checked_sum};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

type Text = Arc<str>;

fn shared(value: &str, current: &Option<Text>) -> Text {
    match current {
        Some(text) if text.as_ref() == value => text.clone(),
        _ => value.into(),
    }
}

fn update_text(current: &mut Option<Text>, value: &FieldValue) {
    if let Some(text) = value.as_str() {
        *current = Some(shared(text, current));
    }
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Clone, Copy, Debug, Default, Hash, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Counts {
    pub input: u64,
    pub cached_input: u64,
    pub cache_write_input: u64,
    pub output: u64,
    pub reasoning_output: u64,
    pub total: u64,
    pub fresh_input: u64,
    #[serde(default)]
    pub visible_output: u64,
}

impl Counts {
    fn read(v: &FieldValue) -> Option<Self> {
        let optional = |key: &str| v.get(key).map_or(Some(0), FieldValue::as_counter);
        let input = optional("input_tokens")?;
        let output = optional("output_tokens")?;
        let cached_input = optional("cached_input_tokens")?;
        let reasoning_output = optional("reasoning_output_tokens")?;
        Some(Self {
            input,
            output,
            cached_input,
            reasoning_output,
            total: v["total_tokens"].as_counter()?,
            cache_write_input: optional("cache_write_input_tokens")?,
            fresh_input: input.saturating_sub(cached_input),
            visible_output: output.saturating_sub(reasoning_output),
        })
    }

    pub(crate) fn add(&mut self, rhs: Self) -> Result<(), Error> {
        self.input = checked_sum(self.input, rhs.input)?;
        self.cached_input = checked_sum(self.cached_input, rhs.cached_input)?;
        self.cache_write_input = checked_sum(self.cache_write_input, rhs.cache_write_input)?;
        self.output = checked_sum(self.output, rhs.output)?;
        self.reasoning_output = checked_sum(self.reasoning_output, rhs.reasoning_output)?;
        self.fresh_input = checked_sum(self.fresh_input, rhs.fresh_input)?;
        self.visible_output = checked_sum(self.visible_output, rhs.visible_output)?;
        self.total = checked_sum(self.total, rhs.total)?;
        Ok(())
    }
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Clone, Debug, Serialize, serde::Deserialize)]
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

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    #[cfg_attr(feature = "bindings", ts(type = "'available' | 'missing' | 'invalid'"))]
    pub status: &'static str,
    #[cfg_attr(feature = "bindings", ts(type = "'session' | 'possibly-inherited'"))]
    pub scope: &'static str,
    pub complete: bool,
    pub total: Option<Counts>,
    pub step_totals: Counts,
    /// The recorded total trails observed steps, or equal totals disagree on billable classes.
    #[cfg_attr(feature = "bindings", ts(optional))]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pricing_conflict: Option<bool>,
    #[cfg_attr(feature = "bindings", ts(type = "'cumulative' | 'samples' | null"))]
    pub total_source: Option<&'static str>,
    pub total_ref: Option<Location>,
    pub unallocated_tokens: Option<u64>,
    pub context_window: Option<u64>,
    pub steps: Vec<Step>,
}

#[derive(Clone, Default)]
pub(super) struct Ledger {
    turn: Option<Text>,
    model: Option<Text>,
    cwd: Option<Text>,
    session_model: Option<Text>,
    session_cwd: Option<Text>,
    // Only an unterminated response can modify the ID index in a snapshot.
    ids: Arc<HashMap<String, usize>>,
    // A response-only log often repeats a small number of model names.
    response_models: HashSet<Text>,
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

fn attach(mirror: &mut Step, response: Step) {
    if response.model.is_some() {
        mirror.model = response.model;
    }
    mirror.response_ref = response.response_ref;
}

// Preserve legacy locations and count the steps without a response mirror.
// Only a fully matched legacy stream can use the thread total.
fn merge_steps(mut steps: Vec<Step>, responses: Vec<Step>) -> (Vec<Step>, usize) {
    let legacy_len = steps.len();
    if steps.is_empty() {
        return (responses, 0);
    }
    if responses.is_empty() {
        return (steps, legacy_len);
    }

    // When both streams agree in order, this is precisely FIFO pairing,
    // including duplicate signatures. No signature table or target list.
    if responses.len() == legacy_len
        && steps
            .iter()
            .zip(&responses)
            .all(|(a, b)| a.turn_id == b.turn_id && a.usage == b.usage)
    {
        for (mirror, response) in steps.iter_mut().zip(responses) {
            attach(mirror, response);
        }
        return (steps, 0);
    }
    let mut unmatched = legacy_len;
    let targets = pair_responses(&steps, &responses);
    for (response, target) in responses.into_iter().zip(targets) {
        if let Some(i) = target {
            attach(&mut steps[i], response);
            unmatched -= 1;
        } else {
            steps.push(response);
        }
    }
    if steps.len() > legacy_len {
        steps.sort_unstable_by_key(|step| step.source_ref.sequence);
    }
    (steps, unmatched)
}

impl Ledger {
    fn enter_turn(&mut self, id: &FieldValue) {
        if let Some(next) = id.as_str()
            && self.turn.as_deref() != Some(next)
        {
            self.turn = Some(next.into());
            self.model = self.session_model.clone();
            self.cwd = self.session_cwd.clone();
        }
    }

    pub fn observe(
        &mut self,
        row: &Record,
        diagnostics: &mut Diagnostics,
        max_steps: usize,
    ) -> Result<(), Error> {
        let p = row.fields();
        let step = match row.kind.as_deref() {
            Some("session_meta" | "turn_context") => {
                if row.kind.as_deref() == Some("turn_context") {
                    self.enter_turn(&p["turn_id"]);
                } else {
                    update_text(&mut self.session_model, &p["model"]);
                    update_text(&mut self.session_cwd, &p["cwd"]);
                }
                update_text(&mut self.model, &p["model"]);
                update_text(&mut self.cwd, &p["cwd"]);
                None
            }
            Some("event_msg") => match row.activity_type() {
                Some("task_started") => {
                    self.enter_turn(&p["turn_id"]);
                    None
                }
                Some("token_count") => self.legacy_step(row, diagnostics),
                _ => None,
            },
            Some("token_usage_record") => self.response_step(row, diagnostics),
            _ => None,
        };
        if let Some(step) = step {
            self.append(max_steps, step)?;
        }
        Ok(())
    }

    fn legacy_step(&mut self, row: &Record, diagnostics: &mut Diagnostics) -> Option<Step> {
        let loc = row.location;
        let info = &row.fields()["info"];
        if !info.is_object() {
            return None;
        }
        self.context = info["model_context_window"].as_counter().or(self.context);
        let Some(total) = Counts::read(&info["total_token_usage"]) else {
            self.incomplete = true;
            diagnostics.add("TOKEN_USAGE_MALFORMED", loc);
            return None;
        };
        let previous = self.latest.replace((total, loc));
        if let Some((old, _)) = previous {
            if old.total == total.total {
                return None;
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
            return None;
        };
        Some(Step {
            source_ref: loc,
            response_ref: None,
            turn_id: self.turn.clone(),
            model: self.model.clone(),
            cwd: self.cwd.clone(),
            timestamp: row.timestamp().map(String::from),
            usage,
        })
    }

    fn response_step(&mut self, row: &Record, diagnostics: &mut Diagnostics) -> Option<Step> {
        let loc = row.location;
        let p = row.fields();
        let Some(usage) = Counts::read(&p["usage"]) else {
            self.incomplete = true;
            diagnostics.add("TOKEN_SAMPLE_MALFORMED", loc);
            return None;
        };
        if let Some(id) = p["response_id"].as_str().filter(|id| !id.is_empty()) {
            if let Some(&index) = self.ids.get(id) {
                let prior = &self.responses[index];
                let differs = |old: Option<&str>, new: Option<&str>| matches!((old,new), (Some(a),Some(b)) if a != b);
                if prior.usage != usage
                    || differs(prior.model.as_deref(), p["model"].as_str())
                    || differs(prior.turn_id.as_deref(), p["turn_id"].as_str())
                {
                    self.incomplete = true;
                    diagnostics.add("TOKEN_RESPONSE_CONFLICT", loc);
                }
                return None;
            }
            Arc::make_mut(&mut self.ids).insert(id.to_owned(), self.responses.len());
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
        Some(Step {
            source_ref: loc,
            response_ref: Some(loc),
            turn_id,
            cwd,
            model: p["model"].as_str().map(|s| {
                if let Some(existing) = self.response_models.get(s) {
                    return existing.clone();
                }
                let model = shared(s, &self.model);
                self.response_models.insert(model.clone());
                model
            }),
            timestamp: row.timestamp().map(String::from),
            usage,
        })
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
        let (steps, other) = if step.response_ref.is_some() {
            (&mut self.responses, self.legacy.len())
        } else {
            (&mut self.legacy, self.responses.len())
        };
        // Do not let geometric growth reserve more slots than we can admit.
        if steps.len() == steps.capacity() && steps.capacity().saturating_mul(2) > max_steps - other
        {
            steps.reserve_exact(max_steps - other - steps.len());
        }
        steps.push(step);
        Ok(())
    }

    pub fn finish(self, inherited: bool, damaged: bool) -> Result<TokenUsage, Error> {
        drop(self.ids);
        drop(self.response_models);
        let has_responses = !self.responses.is_empty();
        let (steps, unmatched) = merge_steps(self.legacy, self.responses);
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
            pricing_conflict: total
                .is_some_and(|t| {
                    t.total < sum.total
                        || t.total == sum.total
                            && (t.input, t.cached_input, t.cache_write_input, t.output)
                                != (
                                    sum.input,
                                    sum.cached_input,
                                    sum.cache_write_input,
                                    sum.output,
                                )
                })
                .then_some(true),
            total_source,
            total_ref,
            steps,
        })
    }
}
