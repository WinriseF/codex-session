//! A compaction plan is tied to one immutable source. Check all raw bounds
//! before slicing, and charge only edits which produced a replacement or a
//! deletion. Bytes between records (including blank lines) are preserved.
use super::Rule;
use crate::{Error, MAX_SAFE, checked_sum};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "SessionCompressionRuleStat")
)]
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Stat {
    id: Rule,
    #[serde(flatten)]
    counts: super::Stat,
}

impl Stat {
    pub(super) fn ordered(mut counts: std::collections::HashMap<Rule, super::Stat>) -> Vec<Self> {
        super::ORDER
            .iter()
            .map(|&id| Self {
                id,
                counts: counts.remove(&id).unwrap_or_default(),
            })
            .collect()
    }
}

#[derive(Deserialize)]
pub struct Source {
    size: u64,
    records: usize,
    invalid: usize,
    rules: Vec<Stat>,
    bom: bool,
}

// Bounds come from public, potentially cloned objects. Invalid, fractional
// or missing offsets have to fail as a source mismatch, not as zero.
#[derive(Deserialize)]
pub struct Candidate([Value; 5], Option<Choice>);
#[derive(Deserialize)]
struct Choice(u64, Vec<Rule>, Vec<Value>, Option<Vec<Value>>, usize);

/// The host reads only these validated decisions during asynchronous Blob
/// operations. Re-reading a mutable rule or retention array could apply a
/// different revision from the one charged to the output manifest.
#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "ArchiveOperation", optional_fields)
)]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Operation {
    seq: u32,
    drop: bool,
    actions: Vec<Rule>,
    #[serde(skip_serializing_if = "Option::is_none")]
    retained: Option<Vec<usize>>,
    skip_history: bool,
    budgeted: bool,
    require_saving: bool,
}

struct Action {
    seq: u32,
    start: u64,
    stop: u64,
    drop: bool,
    selected: Vec<Rule>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "ArchiveProblem"))]
#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Problem {
    Mismatch,
    Invalid(u64),
    InvalidMedia(u64),
    Conflict,
}

pub struct Plan {
    source: Source,
    previous: u64,
    seen: usize,
    selected: Vec<Action>,
}

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "SessionCompressionReport")
)]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Report {
    source_bytes: u64,
    output_bytes: u64,
    source_records: usize,
    output_records: usize,
    dropped_records: usize,
    rewritten_records: usize,
    invalid_records: usize,
    rules: Vec<Stat>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "ArchiveExport"))]
#[derive(Serialize)]
pub struct Export {
    manifest: String,
    // Each tuple is an unchanged source range followed by an optional
    // replacement. Zero means no Blob to append after the slice.
    parts: Vec<(u64, u64, u32)>,
    report: Report,
}

#[derive(Serialize)]
struct Selection {
    rule_id: Rule,
    records: u64,
}
#[derive(Serialize)]
struct Payload {
    version: u8,
    source_bytes: u64,
    selections: Vec<Selection>,
}
#[derive(Serialize)]
struct Manifest {
    r#type: &'static str,
    payload: Payload,
}

impl Plan {
    pub fn new(source: Source) -> Result<Self, Error> {
        if source.size > MAX_SAFE || source.bom && source.size < 3 {
            return Err(Error::Limit);
        }
        Ok(Self {
            source,
            previous: 0,
            seen: 0,
            selected: Vec::new(),
        })
    }

    pub fn check(&mut self, rows: Vec<Candidate>) -> Result<Vec<Operation>, Problem> {
        let mut choices = Vec::new();
        for Candidate(bounds, choice) in rows {
            let [Some(seq), Some(start), Some(end), Some(tail), Some(size)] =
                bounds.map(|v| v.as_u64())
            else {
                return Err(Problem::Mismatch);
            };
            if seq != self.seen as u64 + 1
                || seq > self.source.records as u64
                || start < self.previous
                || start >= end
                || end - start != size
                || tail < end
                || tail - end > 2
                || tail > self.source.size
                || self.source.bom && start < 3
            {
                return Err(Problem::Mismatch);
            }
            self.previous = tail;
            self.seen += 1;
            let Some(Choice(line, allowed, rules, keep, media)) = choice else {
                continue;
            };
            if rules.is_empty() {
                continue;
            }
            let mut selected = Vec::with_capacity(rules.len().min(super::ORDER.len()));
            for value in rules {
                let rule = Rule::deserialize(value).map_err(|_| Problem::Invalid(line))?;
                if !allowed.contains(&rule) {
                    return Err(Problem::Invalid(line));
                }
                if !selected.contains(&rule) {
                    selected.push(rule);
                }
            }
            let drop = selected.iter().any(|r| r.deletes_record());
            if drop && selected.len() != 1 {
                return Err(Problem::Conflict);
            }
            let retained = keep
                .map(|values| {
                    values
                        .into_iter()
                        .map(|value| {
                            value
                                .as_u64()
                                .and_then(|i| usize::try_from(i).ok())
                                .filter(|&i| i < media)
                                .ok_or(Problem::InvalidMedia(line))
                        })
                        .collect::<Result<Vec<_>, _>>()
                })
                .transpose()?;
            let skip_history = selected.contains(&Rule::CompactionHistory)
                && retained.as_ref().is_none_or(Vec::is_empty);
            choices.push(Operation {
                seq: seq as u32,
                drop,
                actions: selected.clone(),
                retained,
                skip_history,
                budgeted: selected.contains(&Rule::ToolOutputs),
                require_saving: selected == [Rule::ToolOutputs],
            });
            self.selected.push(Action {
                seq: seq as u32,
                start,
                stop: if drop { tail } else { end },
                drop,
                selected,
            });
        }
        Ok(choices)
    }

    pub fn finish(self, applied: Vec<(u32, u64)>) -> Result<Export, Error> {
        let source = self.source;
        if self.seen != source.records {
            return Err(Error::Limit);
        }
        let mut counts = IndexMap::<Rule, u64>::new();
        let mut output = source.size;
        let mut parts = Vec::with_capacity(applied.len() + 1);
        let mut dropped = 0;
        let mut rewritten = 0;
        let mut cursor = if source.bom { 3 } else { 0 };
        let mut applied = applied.into_iter().peekable();
        for edit in self.selected {
            let Some((_, len)) = applied.next_if(|(seq, _)| *seq == edit.seq) else {
                // A field edit can be a no-op. A selected whole-record
                // deletion must always be in the applied list.
                if edit.drop {
                    return Err(Error::Limit);
                }
                continue;
            };
            if edit.drop != (len == 0) {
                return Err(Error::Limit);
            }
            parts.push((cursor, edit.start, if edit.drop { 0 } else { edit.seq }));
            cursor = edit.stop;
            output = checked_sum(output - (edit.stop - edit.start), len)?;
            dropped += usize::from(edit.drop);
            rewritten += usize::from(!edit.drop);
            for rule in edit.selected {
                *counts.entry(rule).or_default() += 1;
            }
        }
        if applied.next().is_some() {
            return Err(Error::Limit);
        }
        let mut manifest = String::new();
        if !counts.is_empty() {
            if cursor < source.size {
                parts.push((cursor, source.size, 0));
            }
            let selections = counts
                .iter()
                .map(|(&rule_id, &records)| Selection { rule_id, records })
                .collect();
            manifest = serde_json::to_string(&Manifest {
                r#type: "audit_compaction_meta",
                payload: Payload {
                    version: 2,
                    source_bytes: source.size,
                    selections,
                },
            })
            .map_err(|_| Error::Limit)?;
            manifest.push('\n');
            output = checked_sum(output, manifest.len() as u64)?;
        }
        let rules = source
            .rules
            .into_iter()
            .filter_map(|mut stat| {
                stat.counts.affected_records = *counts.get(&stat.id)?;
                Some(stat)
            })
            .collect();
        Ok(Export {
            report: Report {
                source_bytes: source.size,
                output_bytes: output,
                source_records: source.records,
                output_records: source.records - dropped + usize::from(!counts.is_empty()),
                dropped_records: dropped,
                rewritten_records: rewritten,
                invalid_records: source.invalid,
                rules,
            },
            parts,
            manifest,
        })
    }
}
