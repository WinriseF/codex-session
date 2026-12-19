//! Optional catalog supplied by the consumer. Never infer a partial bill.
use serde::{Deserialize, Serialize};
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
    min_input_tokens: u64,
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

#[derive(Deserialize)]
pub struct Pricing {
    unit: f64,
    models: Vec<(String, Model)>,
    total: [u64; 5],
    samples: Vec<(Option<String>, [u64; 5])>,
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
fn catalog(models: &[(String, Model)]) -> HashMap<&str, &Model> {
    let mut lookup = HashMap::new();
    for (name, m) in models {
        lookup.insert(name.as_str(), m);
    }
    for (_, m) in models {
        for a in &m.aliases {
            lookup.entry(a).or_insert(m);
        }
    }
    lookup
}
fn price(values: [u64; 5], model: &Model, unit: f64, parts: &mut Rates<f64>) -> Option<f64> {
    let [input, cached, write, output, _] = values;
    let rates = model
        .long_context
        .as_ref()
        .filter(|t| input >= t.min_input_tokens)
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

impl Pricing {
    pub fn estimate(self) -> Option<Estimate> {
        if self.unit <= 0. || self.samples.is_empty() {
            return None;
        }
        let lookup = catalog(&self.models);
        let mut total = 0.;
        let mut parts = Rates::<f64>::default();
        let mut steps = Vec::with_capacity(self.samples.len());
        let mut remaining = self.total;
        for (i, (name, values)) in self.samples.into_iter().enumerate() {
            for (sum, value) in remaining.iter_mut().zip(values) {
                *sum = sum.checked_sub(value)?;
            }
            let name = name.filter(|n| !n.is_empty())?;
            let model = lookup.get(name.as_str())?;
            let cost = price(values, model, self.unit, &mut parts)?;
            total += cost;
            steps.push(Step {
                step: i + 1,
                model: name,
                cost,
                cumulative: total,
            });
        }
        (remaining == [0; 5] && total.is_finite()).then_some(Estimate {
            parts,
            total,
            steps,
        })
    }
}
// The binding interns host-local day, project and model strings once.
// Preserve first appearance and invalidate prices for an entire model if
// one of its steps is inconsistent. Other models remain independent.
#[derive(Deserialize)]
pub struct Grouping {
    inherited: bool,
    unit: Option<f64>,
    models: Vec<(String, Model)>,
    names: Vec<String>,
    samples: Vec<([u32; 3], [u64; 5])>,
}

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

impl Grouping {
    pub fn group(self) -> Result<Vec<([u32; 3], Bucket)>, crate::Error> {
        use crate::checked_sum;
        let lookup = catalog(&self.models);
        let unit = self.unit.filter(|v| *v > 0. && !self.inherited);
        let mut groups = indexmap::IndexMap::<[u32; 3], Bucket>::new();
        let mut totals = HashMap::<u32, Option<f64>>::new();
        for (key, values) in self.samples {
            let model = key[2];
            let bucket = groups.entry(key).or_default();
            let [input, cached, _, output, tokens] = values;
            bucket.steps += 1;
            bucket.input = checked_sum(bucket.input, input)?;
            bucket.cached = checked_sum(bucket.cached, cached)?;
            bucket.output = checked_sum(bucket.output, output)?;
            bucket.tokens = checked_sum(bucket.tokens, tokens)?;
            if self.inherited {
                bucket.inherited = bucket.tokens;
            }
            let Some(unit) = unit else { continue };
            let name = self.names.get(model as usize).ok_or(crate::Error::Limit)?;
            if name.is_empty() {
                continue;
            }
            let Some(rates) = lookup.get(name.as_str()) else {
                continue;
            };
            let total = totals.entry(model).or_insert(Some(0.));
            if let Some(sum) = total {
                if let Some(cost) = price(values, rates, unit, &mut Rates::default())
                    && (*sum + cost).is_finite()
                {
                    bucket.cost += cost;
                    bucket.priced += 1;
                    *sum += cost;
                } else {
                    *total = None;
                }
            }
        }
        for (key, bucket) in &mut groups {
            if totals.get(&key[2]) == Some(&None) {
                bucket.cost = 0.;
                bucket.priced = 0;
            }
        }
        Ok(groups.into_iter().collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn direct_models_win_over_aliases() {
        let rates =
            |v| serde_json::json!({"input":v,"cachedInput":0,"cacheWriteInput":0,"output":0});
        let calculate = |total| {
            serde_json::from_value::<Pricing>(serde_json::json!({"unit":1,"models":[["a",{"aliases":["b"],"rates":rates(2)}],["b",{"rates":rates(1)}]],"total":[1,0,0,0,total],"samples":[["b",[1,0,0,0,1]]]})).unwrap().estimate()
        };
        assert_eq!(calculate(1).unwrap().total, 1.);
        assert!(calculate(2).is_none());
    }
}
