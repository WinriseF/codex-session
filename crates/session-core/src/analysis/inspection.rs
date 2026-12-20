//! Optional per-file measurements. Count physical events, not inferred calls.
use super::{Diagnostics, Metadata};
use crate::{Error, Record, reader::FieldValue};
use serde::Serialize;
use std::collections::BTreeMap;

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "RecordBucket"))]
#[derive(Clone, Default, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Bucket {
    pub records: u64,
    pub bytes: u64,
}

type Groups = BTreeMap<String, Bucket>;

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Default, Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Inventory {
    #[cfg_attr(feature = "bindings", ts(type = "Record<string, RecordBucket>"))]
    pub records: Groups,
    #[cfg_attr(feature = "bindings", ts(type = "Record<string, RecordBucket>"))]
    pub events: Groups,
    #[cfg_attr(feature = "bindings", ts(type = "Record<string, RecordBucket>"))]
    pub responses: Groups,
    #[cfg_attr(feature = "bindings", ts(type = "Record<string, RecordBucket>"))]
    pub completed_items: Groups,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "bindings", ts(optional))]
    pub command_outcomes: Option<CommandOutcomes>,
}

/// Physical item_completed records. A Code Mode child has its own runtime
/// UUID, so this inventory never creates or attaches a logical invocation.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Default, Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CommandOutcomes {
    pub completed: u64,
    pub failed: u64,
    pub declined: u64,
    pub in_progress: u64,
    pub conflicts: u64,
    pub unknown: u64,
    pub with_exit_code: u64,
    pub with_duration: u64,
}
impl CommandOutcomes {
    fn observe(&mut self, item: &FieldValue) {
        let raw = &item["exit_code"];
        let code = raw
            .as_number()
            .filter(|n| n.fract() == 0. && (i32::MIN as f64..=i32::MAX as f64).contains(n));
        self.with_exit_code += u64::from(code.is_some());
        let duration = &item["duration"];
        if duration["secs"].as_counter().is_some()
            && duration["nanos"]
                .as_counter()
                .is_some_and(|n| n < 1_000_000_000)
        {
            self.with_duration += 1;
        }
        if !raw.is_null() && code.is_none() {
            self.unknown += 1;
            return;
        }
        match item["status"].as_str() {
            Some("completed") if code.is_some_and(|n| n != 0.) => self.conflicts += 1,
            Some("failed") if code == Some(0.) => self.conflicts += 1,
            Some("completed") => self.completed += 1,
            Some("failed") => self.failed += 1,
            Some("declined") => self.declined += 1,
            Some("in_progress") => self.in_progress += 1,
            _ => self.unknown += 1,
        }
    }
}

fn tally(groups: &mut Groups, kind: &str, bytes: u64) -> Result<(), Error> {
    let bucket = if let Some(b) = groups.get_mut(kind) {
        b
    } else {
        if groups.len() >= 256 || kind.len() > 256 {
            return Err(Error::Limit);
        }
        groups.entry(kind.to_owned()).or_default()
    };
    bucket.records += 1;
    bucket.bytes += bytes;
    Ok(())
}

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "RecordedDistribution")
)]
#[derive(Default, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Distribution {
    pub count: usize,
    pub average_ms: Option<f64>,
    pub p50_ms: Option<u64>,
    pub p95_ms: Option<u64>,
}

impl Distribution {
    fn collect(mut values: Vec<u64>) -> Self {
        let count = values.len();
        if count == 0 {
            return Self::default();
        }
        values.sort_unstable();
        let sum = values.iter().map(|v| *v as u128).sum::<u128>();
        Self {
            count,
            average_ms: Some(sum as f64 / count as f64),
            p50_ms: Some(values[count.div_ceil(2) - 1]),
            p95_ms: Some(values[(count * 95).div_ceil(100) - 1]),
        }
    }
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordedTiming {
    pub terminal_turns: usize,
    pub missing_turn_id: u64,
    pub first_response: Distribution,
    pub duration: Distribution,
}

#[derive(Default, Clone)]
struct Times {
    first: Option<u64>,
    duration: Option<u64>,
}

#[derive(Default, Clone)]
pub(super) struct Measurements {
    inventory: Inventory,
    turns: BTreeMap<String, Times>,
    id_bytes: usize,
    missing_turn_id: u64,
}

impl Measurements {
    pub(super) fn observe(&mut self, row: &Record) -> Result<(), Error> {
        let Some(kind) = row.kind.as_deref() else {
            return Ok(());
        };
        let bytes = row.location.line_end - row.location.byte_start;
        tally(&mut self.inventory.records, kind, bytes)?;
        let payload = row.fields();
        let Some(sub) = payload["type"].as_str() else {
            return Ok(());
        };
        match kind {
            "response_item" => tally(&mut self.inventory.responses, sub, bytes)?,
            "event_msg" => {
                tally(&mut self.inventory.events, sub, bytes)?;
                if sub == "item_completed"
                    && let Some(item) = payload["item"]["type"].as_str()
                {
                    tally(&mut self.inventory.completed_items, item, bytes)?;
                    if item == "CommandExecution" {
                        self.inventory
                            .command_outcomes
                            .get_or_insert_default()
                            .observe(&payload["item"]);
                    }
                }
                if matches!(row.activity_type(), Some("task_complete" | "turn_aborted")) {
                    self.record_timing(payload)?;
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn record_timing(&mut self, payload: &FieldValue) -> Result<(), Error> {
        let Some(id) = payload["turn_id"].as_str().filter(|id| !id.is_empty()) else {
            self.missing_turn_id += 1;
            return Ok(());
        };
        let times = if let Some(times) = self.turns.get_mut(id) {
            times
        } else {
            self.id_bytes += id.len();
            if self.turns.len() >= 100_000 || self.id_bytes > 8 * 1024 * 1024 {
                return Err(Error::Limit);
            }
            self.turns.entry(id.to_owned()).or_default()
        };
        // Repeated terminal records can supply just one of the two fields.
        times.first = payload["time_to_first_token_ms"]
            .as_counter()
            .or(times.first);
        times.duration = payload["duration_ms"].as_counter().or(times.duration);
        Ok(())
    }

    pub(super) fn finish(self) -> Breakdown {
        let timing = RecordedTiming {
            terminal_turns: self.turns.len(),
            missing_turn_id: self.missing_turn_id,
            first_response: Distribution::collect(
                self.turns.values().filter_map(|t| t.first).collect(),
            ),
            duration: Distribution::collect(
                self.turns.values().filter_map(|t| t.duration).collect(),
            ),
        };
        Breakdown {
            inventory: self.inventory,
            recorded_timing: timing,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Inspection {
    pub bytes_read: u64,
    pub line_count: u64,
    pub record_count: u64,
    pub recognized_records: u64,
    pub invalid_records: u64,
    pub meta: Metadata,
    pub diagnostics: Diagnostics,
    pub inventory: Inventory,
    pub recorded_timing: RecordedTiming,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Breakdown {
    pub inventory: Inventory,
    pub recorded_timing: RecordedTiming,
}

impl Breakdown {
    pub(crate) fn charge(&self) -> usize {
        let i = &self.inventory;
        size_of::<Self>()
            + [&i.records, &i.events, &i.responses, &i.completed_items]
                .into_iter()
                .map(|g| {
                    g.keys()
                        .map(|k| k.capacity() + size_of::<String>() + size_of::<Bucket>())
                        .sum::<usize>()
                })
                .sum::<usize>()
    }
}
