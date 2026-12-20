//! Optional catalog supplied by the consumer. Never infer a partial bill.
use crate::{Error, MAX_SAFE, checked_sum, timeline::import::project_key};
use indexmap::IndexMap;
use serde::{Deserialize, Deserializer, Serialize};
use std::collections::HashMap;

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "ApiRates"))]
#[derive(Deserialize, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Rates<T> {
    input: T,
    cached_input: T,
    cache_write_input: T,
    output: T,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Tier {
    #[serde(default)]
    min_input_tokens: Counter,
    rates: Rates<Option<f64>>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Model {
    #[serde(default)]
    aliases: Vec<String>,
    rates: Rates<Option<f64>>,
    long_context: Option<Tier>,
}

// Non-finite values become null on the JSON bridge. Keep malformed or
// unsafe values distinct from zero, including in tier thresholds.
#[derive(Default, Clone, Copy)]
struct Counter(Option<u64>);
impl<'de> Deserialize<'de> for Counter {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        Ok(Self(
            serde_json::Value::deserialize(d)?
                .as_u64()
                .filter(|n| *n <= MAX_SAFE),
        ))
    }
}
#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Numbers {
    input: Counter,
    cached_input: Counter,
    cache_write_input: Counter,
    output: Counter,
    total: Counter,
}
impl Numbers {
    fn values(&self) -> Option<[u64; 5]> {
        Some([
            self.input.0?,
            self.cached_input.0?,
            self.cache_write_input.0?,
            self.output.0?,
            self.total.0?,
        ])
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Catalog {
    unit_tokens: Option<f64>,
    models: IndexMap<String, Model>,
    #[serde(skip)]
    aliases: HashMap<String, usize>,
}
impl Catalog {
    fn prepare(mut self) -> Option<Self> {
        if self.unit_tokens? <= 0. {
            return None;
        }
        for (i, model) in self.models.values().enumerate() {
            if model
                .long_context
                .as_ref()
                .is_some_and(|tier| tier.min_input_tokens.0.is_none())
            {
                return None;
            }
            for alias in &model.aliases {
                self.aliases.entry(alias.clone()).or_insert(i);
            }
        }
        Some(self)
    }
    fn rate(&self, name: &str) -> Option<&Model> {
        if name.is_empty() {
            return None;
        }
        self.models.get(name).or_else(|| {
            self.models
                .get_index(*self.aliases.get(name)?)
                .map(|(_, m)| m)
        })
    }
}

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "ApiCostEstimate")
)]
#[derive(Serialize)]
pub struct Estimate {
    total: f64,
    parts: Rates<f64>,
    steps: Vec<Step>,
}
#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "ApiCostStep"))]
#[derive(Serialize)]
struct Step {
    step: usize,
    model: String,
    cost: f64,
    cumulative: f64,
}
fn price(values: [u64; 5], model: &Model, unit: f64, parts: &mut Rates<f64>) -> Option<f64> {
    let [input, cached, write, output, total] = values;
    if input.checked_add(output)? != total {
        return None;
    }
    let rates = model
        .long_context
        .as_ref()
        .filter(|t| t.min_input_tokens.0.is_some_and(|min| input >= min))
        .map_or(&model.rates, |t| &t.rates);
    let mut cost = 0.;
    for (n, rate, part) in [
        (
            input.checked_sub(cached)?.checked_sub(write)?,
            rates.input,
            &mut parts.input,
        ),
        (cached, rates.cached_input, &mut parts.cached_input),
        (write, rates.cache_write_input, &mut parts.cache_write_input),
        (output, rates.output, &mut parts.output),
    ] {
        let value = n as f64 * rate.filter(|r| *r >= 0.)? / unit;
        cost += value;
        *part += value;
    }
    cost.is_finite().then_some(cost)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Quote {
    status: String,
    scope: String,
    complete: Option<bool>,
    #[serde(default)]
    pricing_conflict: bool,
    total: Option<Numbers>,
    fallback_model: Option<String>,
    catalog: Catalog,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Group {
    cwd: Option<String>,
    scope: String,
    complete: bool,
    #[serde(default)]
    recorded_tokens: Counter,
    #[serde(default)]
    pricing_conflict: bool,
    #[serde(default)]
    tokens: Counter,
    catalog: Option<Catalog>,
}

// The same wire row works with either usage samples or timeline snapshots.
// The host supplies dates according to the caller's local calendar.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Sample {
    cwd: Option<String>,
    model: Option<String>,
    response_only: Option<bool>,
    #[serde(flatten)]
    usage: Numbers,
}

pub struct Pricing {
    catalog: Catalog,
    fallback: Option<String>,
    remaining: [u64; 5],
    result: Estimate,
}
impl Pricing {
    pub fn new(request: Quote) -> Option<Self> {
        if request.status != "available"
            || request.scope != "session"
            || request.complete == Some(false)
            || request.pricing_conflict
        {
            return None;
        }
        Some(Self {
            catalog: request.catalog.prepare()?,
            fallback: request.fallback_model,
            remaining: request.total?.values()?,
            result: Estimate {
                total: 0.,
                parts: Rates::default(),
                steps: Vec::new(),
            },
        })
    }
    pub fn add(&mut self, page: Vec<Sample>) -> Option<()> {
        let unit = self.catalog.unit_tokens?;
        for sample in page {
            let values = sample.usage.values()?;
            for (sum, value) in self.remaining.iter_mut().zip(values) {
                *sum = sum.checked_sub(value)?;
            }
            let name = match sample.model {
                Some(m) => m,
                None if sample.response_only != Some(true) => self.fallback.clone()?,
                None => return None,
            };
            let model = self.catalog.rate(&name)?;
            let result = &mut self.result;
            let cost = price(values, model, unit, &mut result.parts)?;
            result.total += cost;
            result.steps.push(Step {
                step: result.steps.len() + 1,
                model: name,
                cost,
                cumulative: result.total,
            });
        }
        Some(())
    }
    pub fn finish(self) -> Option<Estimate> {
        (self.remaining == [0; 5] && !self.result.steps.is_empty() && self.result.total.is_finite())
            .then_some(self.result)
    }
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "UsageTotals"))]
#[derive(Serialize, Default)]
pub struct Bucket {
    steps: u64,
    tokens: u64,
    input: u64,
    cached: u64,
    output: u64,
    cost: f64,
    priced: u64,
    inherited: u64,
}

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "UsageBucket", optional_fields)
)]
#[derive(Serialize)]
pub struct Row {
    #[serde(flatten)]
    totals: Bucket,
    day: Option<String>,
    project: String,
    model: String,
}

#[derive(PartialEq, Eq, Hash)]
struct Key {
    day: Option<String>,
    project: std::sync::Arc<str>,
    model: String,
}

pub struct Grouping {
    inherited: bool,
    expected: Option<u64>,
    observed: u64,
    catalog: Option<Catalog>,
    root: std::sync::Arc<str>,
    cwd: Option<String>,
    project: std::sync::Arc<str>,
    groups: IndexMap<Key, Bucket>,
    // A bad input/cache split invalidates the entire corresponding model.
    totals: HashMap<String, Option<f64>>,
}

impl Grouping {
    pub fn new(group: Group) -> Self {
        let eligible = group.complete
            && !group.pricing_conflict
            && group.scope == "session"
            && group.recorded_tokens.0.is_some()
            && group.recorded_tokens.0 == group.tokens.0;
        let root: std::sync::Arc<str> = project_key(group.cwd.as_deref()).into();
        Self {
            inherited: group.scope == "possibly-inherited",
            expected: group.recorded_tokens.0,
            observed: 0,
            catalog: group
                .catalog
                .filter(|_| eligible)
                .and_then(Catalog::prepare),
            project: root.clone(),
            cwd: group.cwd,
            root,
            groups: IndexMap::new(),
            totals: HashMap::new(),
        }
    }

    pub fn add(&mut self, page: Vec<Sample>, days: Vec<Option<String>>) -> Result<(), Error> {
        if page.len() != days.len() {
            return Err(Error::Limit);
        }
        for (s, day) in page.into_iter().zip(days) {
            if s.cwd != self.cwd {
                self.project = if s.cwd.is_some() {
                    project_key(s.cwd.as_deref()).into()
                } else {
                    self.root.clone()
                };
                self.cwd = s.cwd;
            }
            let model = s.model.unwrap_or_default();
            let values = s.usage.values().ok_or(Error::Limit)?;
            let [input, cached, _, output, tokens] = values;
            self.observed = checked_sum(self.observed, tokens)?;
            let bucket = self
                .groups
                .entry(Key {
                    day,
                    project: self.project.clone(),
                    model: model.clone(),
                })
                .or_default();
            bucket.steps += 1;
            bucket.input = checked_sum(bucket.input, input)?;
            bucket.cached = checked_sum(bucket.cached, cached)?;
            bucket.output = checked_sum(bucket.output, output)?;
            bucket.tokens = checked_sum(bucket.tokens, tokens)?;
            if self.inherited {
                bucket.inherited = bucket.tokens;
            }
            let Some(catalog) = &self.catalog else {
                continue;
            };
            let Some(rates) = catalog.rate(&model) else {
                continue;
            };
            let total = self.totals.entry(model).or_insert(Some(0.));
            if let Some(sum) = total {
                if let Some(cost) = price(
                    values,
                    rates,
                    catalog.unit_tokens.ok_or(Error::Limit)?,
                    &mut Rates::default(),
                ) && (*sum + cost).is_finite()
                {
                    bucket.cost += cost;
                    bucket.priced += 1;
                    *sum += cost;
                } else {
                    *total = None;
                }
            }
        }
        Ok(())
    }

    pub fn finish(self) -> Vec<Row> {
        self.groups
            .into_iter()
            .map(|(key, mut totals)| {
                if self
                    .expected
                    .is_none_or(|expected| expected < self.observed)
                    || self.totals.get(&key.model) == Some(&None)
                {
                    totals.cost = 0.;
                    totals.priced = 0;
                }
                Row {
                    totals,
                    day: key.day,
                    project: key.project.to_string(),
                    model: key.model,
                }
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn direct_models_win_over_aliases_and_each_counter_must_reconcile() {
        let rates = |v| json!({"input":v,"cachedInput":0,"cacheWriteInput":0,"output":0});
        let calculate = |total| {
            let numbers =
                json!({"input":1,"cachedInput":0,"cacheWriteInput":0,"output":0,"total":total});
            let quote=serde_json::from_value(json!({
              "scope":"session","status":"available","total":numbers,"fallbackModel":"b",
              "catalog":{"unitTokens":1,"models":{"a":{"aliases":["b"],"rates":rates(2)},"b":{"rates":rates(1)}}}
            })).unwrap();
            let mut task = Pricing::new(quote)?;
            task.add(
                serde_json::from_value(
                    json!([{"input":1,"cachedInput":0,"cacheWriteInput":0,"output":0,"total":1}]),
                )
                .unwrap(),
            )?;
            task.finish()
        };
        assert_eq!(calculate(1).unwrap().total, 1.);
        assert!(calculate(2).is_none());
    }
}
