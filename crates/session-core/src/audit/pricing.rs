//! Optional catalog supplied by the consumer. Never infer a partial bill.
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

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
#[derive(Serialize)]
pub struct Estimate {
    total: f64,
    parts: Rates<f64>,
    steps: Vec<Step>,
}
#[derive(Serialize)]
struct Step {
    step: usize,
    model: String,
    cost: f64,
    cumulative: f64,
}
impl Pricing {
    pub fn estimate(self) -> Option<Estimate> {
        if self.unit <= 0. || self.samples.is_empty() {
            return None;
        }
        let mut lookup = HashMap::new();
        for (name, m) in &self.models {
            lookup.insert(name.as_str(), m);
        }
        for (_, m) in &self.models {
            for a in &m.aliases {
                lookup.entry(a).or_insert(m);
            }
        }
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
                let value = n as f64 * rate.filter(|r| *r >= 0.)? / self.unit;
                cost += value;
                *part += value;
            }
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
