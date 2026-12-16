//! Resident summaries keyed by the caller's file identity, never by transcript ID.
use crate::{Counts, Error, MAX_SAFE, Step, Summary};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

const MIB: u64 = 1024 * 1024;
const MAX_ENTRIES: usize = 10_000;
const BUDGET: usize = 128 * 1024 * 1024;

#[derive(Default)]
pub struct Database {
    files: BTreeMap<String, Entry>,
    charge: usize,
}

struct Entry {
    size: u64,
    charge: usize,
    header: Summary,
    steps: Vec<Step>,
}

// Logical budget, not an allocator measurement. Count shared strings per step,
// including repeated values, and reserve space for unused vector capacity.
fn charge(id: &str, s: &Summary) -> usize {
    let m = &s.meta;
    let text = [
        &m.id,
        &m.cwd,
        &m.started_at,
        &m.ended_at,
        &m.cli_version,
        &m.git_branch,
        &m.forked_from_id,
    ]
    .into_iter()
    .flatten()
    .map(String::capacity)
    .sum::<usize>();
    let steps = &s.token_usage.steps;
    size_of::<Entry>()
        + id.len()
        + text
        + m.turn_model_indices.capacity() * size_of::<u16>()
        + m.models.capacity() * size_of::<String>()
        + m.models.iter().map(String::capacity).sum::<usize>()
        + s.diagnostics.samples.capacity() * size_of::<crate::Diagnostic>()
        + steps.capacity() * size_of::<Step>()
        + steps
            .iter()
            .map(|s| {
                [
                    s.turn_id.as_deref(),
                    s.model.as_deref(),
                    s.cwd.as_deref(),
                    s.timestamp.as_deref(),
                ]
                .into_iter()
                .flatten()
                .map(str::len)
                .sum::<usize>()
            })
            .sum::<usize>()
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Filter {
    pub project: Option<String>,
    pub model: Option<String>,
    pub min_bytes: Option<u64>,
    pub max_bytes: Option<u64>,
}

impl Filter {
    fn step(&self, file: &Entry, step: &Step) -> bool {
        self.model
            .as_deref()
            .is_none_or(|m| step.model.as_deref() == Some(m))
            && self
                .project
                .as_deref()
                .is_none_or(|p| step.cwd.as_deref().or(file.header.meta.cwd.as_deref()) == Some(p))
    }

    fn file(&self, file: &Entry) -> bool {
        let meta = &file.header.meta;
        self.min_bytes.is_none_or(|min| file.size >= min)
            && self.max_bytes.is_none_or(|max| file.size < max)
            && self.model.as_ref().is_none_or(|m| {
                meta.models.contains(m) || file.steps.iter().any(|s| s.model.as_deref() == Some(m))
            })
            && self.project.as_deref().is_none_or(|p| {
                meta.cwd.as_deref() == Some(p)
                    || file.steps.iter().any(|s| s.cwd.as_deref() == Some(p))
            })
    }
}

#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Metrics {
    pub file_count: usize,
    pub missing_usage_count: usize,
    pub incomplete_count: usize,
    pub step_count: usize,
    pub step_totals: Counts,
    pub unallocated_tokens: u64,
    pub total_tokens: Option<u64>,
    pub storage: Storage,
}

#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Storage {
    pub total_bytes: u64,
    pub average_bytes: Option<f64>,
    pub median_bytes: Option<f64>,
    pub p95_bytes: Option<u64>,
    pub max_bytes: Option<u64>,
    pub large_count: usize,
    pub large_bytes: u64,
    pub buckets: [Bucket; 7],
}

#[derive(Serialize, Debug, Default)]
pub struct Bucket {
    pub count: usize,
    pub bytes: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RankedFile<'a> {
    pub source_id: &'a str,
    pub size_bytes: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Detail<'a> {
    pub size_bytes: u64,
    pub step_count: usize,
    pub header: &'a Summary,
    pub steps: &'a [Step],
}

fn add(a: u64, b: u64) -> Result<u64, Error> {
    a.checked_add(b)
        .filter(|&n| n <= MAX_SAFE)
        .ok_or(Error::Overflow)
}

impl Database {
    /// Commit only after parsing and resource checks succeed.
    pub fn insert(
        &mut self,
        id: String,
        size: Option<u64>,
        mut summary: Summary,
    ) -> Result<(), Error> {
        let old = self.files.get(&id);
        if id.is_empty() || id.len() > 4096 || (old.is_none() && self.files.len() >= MAX_ENTRIES) {
            return Err(Error::Limit);
        }
        let size = size.unwrap_or(summary.bytes_read);
        if size > MAX_SAFE {
            return Err(Error::Overflow);
        }
        let cost = charge(&id, &summary);
        let next = self.charge - old.map_or(0, |e| e.charge) + cost;
        if next > BUDGET {
            return Err(Error::Limit);
        }
        let steps = std::mem::take(&mut summary.token_usage.steps);
        self.files.insert(
            id,
            Entry {
                size,
                charge: cost,
                header: summary,
                steps,
            },
        );
        self.charge = next;
        Ok(())
    }

    pub fn remove(&mut self, id: &str) -> bool {
        let Some(file) = self.files.remove(id) else {
            return false;
        };
        self.charge -= file.charge;
        true
    }

    pub fn detail(&self, id: &str, offset: usize, limit: usize) -> Option<Detail<'_>> {
        let file = self.files.get(id)?;
        let step_count = file.steps.len();
        let start = offset.min(step_count);
        Some(Detail {
            size_bytes: file.size,
            step_count,
            header: &file.header,
            steps: &file.steps[start..start.saturating_add(limit).min(step_count)],
        })
    }

    pub fn ranking(&self, filter: &Filter, offset: usize, limit: usize) -> Vec<RankedFile<'_>> {
        let mut rows: Vec<_> = self
            .files
            .iter()
            .filter(|(_, e)| filter.file(e))
            .map(|(id, e)| RankedFile {
                source_id: id,
                size_bytes: e.size,
            })
            .collect();
        // BTreeMap supplies the tie break in source ID order.
        rows.sort_by_key(|r| std::cmp::Reverse(r.size_bytes));
        rows.into_iter().skip(offset).take(limit).collect()
    }

    pub fn query(&self, filter: &Filter) -> Result<Metrics, Error> {
        let mut result = Metrics::default();
        let mut sizes = Vec::new();
        let storage = &mut result.storage;
        let by_step = filter.model.is_some() || filter.project.is_some();
        for file in self.files.values().filter(|e| filter.file(e)) {
            let usage = &file.header.token_usage;
            result.missing_usage_count += usize::from(usage.total.is_none());
            result.incomplete_count += usize::from(!usage.complete);
            if by_step {
                for step in file.steps.iter().filter(|s| filter.step(file, s)) {
                    result.step_totals.add(step.usage)?;
                    result.step_count += 1;
                }
            } else {
                result.step_totals.add(usage.step_totals)?;
                result.step_count += file.steps.len();
                result.unallocated_tokens = add(
                    result.unallocated_tokens,
                    usage.unallocated_tokens.unwrap_or(0),
                )?;
            }
            let size = file.size;
            storage.total_bytes = add(storage.total_bytes, size)?;
            sizes.push(size);
            let idx = [1, 10, 50, 100, 500, 1024].partition_point(|&upper| size >= upper * MIB);
            storage.buckets[idx].count += 1;
            storage.buckets[idx].bytes += size;
            if size >= 100 * MIB {
                storage.large_count += 1;
                storage.large_bytes += size;
            }
        }
        let n = sizes.len();
        result.file_count = n;
        if result.step_count > 0 || (!by_step && result.missing_usage_count < n) {
            result.total_tokens = Some(add(result.step_totals.total, result.unallocated_tokens)?);
        }
        if n > 0 {
            sizes.sort_unstable();
            storage.max_bytes = sizes.last().copied();
            storage.average_bytes = Some(storage.total_bytes as f64 / n as f64);
            storage.median_bytes = Some((sizes[(n - 1) / 2] + sizes[n / 2]) as f64 / 2.);
            storage.p95_bytes = Some(sizes[(n * 95).div_ceil(100) - 1]);
        }
        Ok(result)
    }
}
