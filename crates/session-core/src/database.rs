//! Resident summaries keyed by the caller's file identity, never by transcript ID.
mod groups;
use crate::{Counts, Error, MAX_SAFE, Step, Summary, checked_sum};
use serde::{Deserialize, Serialize};
use std::{cmp::Ordering, collections::BTreeMap};

const MIB: u64 = 1024 * 1024;
const MAX_ENTRIES: usize = 10_000;
const BUDGET: usize = 128 * 1024 * 1024;

#[derive(Default)]
pub struct Database {
    files: BTreeMap<String, Entry>,
    index_charge: usize,
    charge: usize,
}

struct Entry {
    size: u64,
    charge: usize,
    header: Summary,
    steps: Box<[Step]>,
    groups: Vec<groups::Group>,
}

impl Entry {
    fn index_charge(&self) -> usize {
        self.groups.capacity() * size_of::<groups::Group>()
    }

    fn any(&self, match_step: impl Fn(&Step) -> bool) -> bool {
        if self.groups.is_empty() {
            self.steps.iter().any(match_step)
        } else {
            self.groups.iter().any(|g| match_step(&self.steps[g.index]))
        }
    }

    fn accumulate(&self, filter: &Filter, metrics: &mut Metrics) -> Result<(), Error> {
        if self.groups.is_empty() {
            for step in self.steps.iter().filter(|s| filter.step(self, s)) {
                metrics.step_totals.add(step.usage)?;
                metrics.step_count += 1;
            }
        } else {
            for g in &self.groups {
                if filter.step(self, &self.steps[g.index]) {
                    metrics.step_totals.add(g.totals)?;
                    metrics.step_count += g.count;
                }
            }
        }
        Ok(())
    }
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
        + s.inspection.as_ref().map_or(0, |m| m.charge())
        + id.len()
        + text
        + m.turn_model_indices.capacity() * size_of::<u16>()
        + m.models.capacity() * size_of::<String>()
        + m.models.iter().map(String::capacity).sum::<usize>()
        + s.diagnostics.samples.capacity() * size_of::<crate::Diagnostic>()
        + steps.len() * size_of::<Step>()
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
                meta.models.contains(m) || file.any(|s| s.model.as_deref() == Some(m))
            })
            && self.project.as_deref().is_none_or(|p| {
                meta.cwd.as_deref() == Some(p) || file.any(|s| s.cwd.as_deref() == Some(p))
            })
    }
}

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "DatabaseMetrics")
)]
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

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "DatabaseStorage")
)]
#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Storage {
    pub total_bytes: u64,
    pub average_bytes: Option<f64>,
    pub median_bytes: Option<f64>,
    pub p95_bytes: Option<u64>,
    pub max_bytes: Option<u64>,
    pub top5_bytes: u64,
    pub top10_bytes: u64,
    pub large_count: usize,
    pub large_bytes: u64,
    #[cfg_attr(feature = "bindings", ts(as = "Vec<Bucket>"))]
    pub buckets: [Bucket; 7],
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "StorageBucket"))]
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
        let mut groups = groups::build(&summary.token_usage.steps)?;
        let extra = groups.capacity() * size_of::<groups::Group>();
        // Summaries take priority over optional indexes, even when earlier
        // files consumed all remaining space with their groups.
        self.index_charge -= old.map_or(0, Entry::index_charge);
        if next + self.index_charge > BUDGET {
            for file in self.files.values_mut() {
                file.groups = Vec::new();
            }
            self.index_charge = 0;
        }
        if extra <= BUDGET - next - self.index_charge {
            self.index_charge += extra;
        } else {
            groups = Vec::new();
        }
        let steps = std::mem::take(&mut summary.token_usage.steps).into_boxed_slice();
        self.files.insert(
            id,
            Entry {
                size,
                charge: cost,
                header: summary,
                steps,
                groups,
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
        self.index_charge -= file.index_charge();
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
        if limit == 0 || offset >= self.files.len() {
            return vec![];
        }
        rank_files(
            self.files
                .iter()
                .filter(|(_, e)| filter.file(e))
                .map(|(id, e)| (id.as_str(), e.size)),
            offset,
            limit,
        )
    }

    pub fn query(&self, filter: &Filter) -> Result<Metrics, Error> {
        let mut result = Metrics::default();
        let mut storage = StorageStats::default();

        let by_step = filter.model.is_some() || filter.project.is_some();
        for file in self.files.values().filter(|e| filter.file(e)) {
            let usage = &file.header.token_usage;
            result.missing_usage_count += usize::from(usage.total.is_none());
            result.incomplete_count += usize::from(!usage.complete);
            if by_step {
                file.accumulate(filter, &mut result)?;
            } else {
                result.step_totals.add(usage.step_totals)?;
                result.step_count += file.steps.len();
                result.unallocated_tokens = checked_sum(
                    result.unallocated_tokens,
                    usage.unallocated_tokens.unwrap_or(0),
                )?;
            }
            storage.push(file.size)?;
        }
        let n = storage.sizes.len();
        result.file_count = n;
        if result.step_count > 0 || (!by_step && result.missing_usage_count < n) {
            result.total_tokens = Some(checked_sum(
                result.step_totals.total,
                result.unallocated_tokens,
            )?);
        }
        result.storage = storage.finish();
        Ok(result)
    }
}

#[derive(Default)]
pub(crate) struct StorageStats {
    sizes: Vec<u64>,
    totals: Storage,
}

impl StorageStats {
    pub(crate) fn push(&mut self, size: u64) -> Result<(), Error> {
        let storage = &mut self.totals;
        storage.total_bytes = checked_sum(storage.total_bytes, size)?;
        self.sizes.push(size);
        let idx = [1, 10, 50, 100, 500, 1024].partition_point(|&upper| size >= upper * MIB);
        storage.buckets[idx].count += 1;
        storage.buckets[idx].bytes += size;
        if size >= 100 * MIB {
            storage.large_count += 1;
            storage.large_bytes += size;
        }
        Ok(())
    }

    pub(crate) fn finish(self) -> Storage {
        let Self {
            mut sizes,
            totals: mut storage,
        } = self;
        let n = sizes.len();
        if n > 0 {
            sizes.sort_unstable();
            storage.max_bytes = sizes.last().copied();
            storage.top5_bytes = sizes.iter().rev().take(5).sum();
            storage.top10_bytes = sizes.iter().rev().take(10).sum();
            storage.average_bytes = Some(storage.total_bytes as f64 / n as f64);
            storage.median_bytes = Some((sizes[(n - 1) / 2] + sizes[n / 2]) as f64 / 2.);
            storage.p95_bytes = Some(sizes[(n * 95).div_ceil(100) - 1]);
        }
        storage
    }
}

pub(crate) fn rank_files<'a>(
    files: impl Iterator<Item = (&'a str, u64)>,
    offset: usize,
    limit: usize,
) -> Vec<RankedFile<'a>> {
    if limit == 0 {
        return Vec::new();
    }
    let rows: Vec<_> = files
        .map(|(source_id, size_bytes)| RankedFile {
            source_id,
            size_bytes,
        })
        .collect();
    sort_page(rows, offset, limit, |a, b| {
        b.size_bytes
            .cmp(&a.size_bytes)
            .then_with(|| a.source_id.cmp(b.source_id))
    })
}

// Partition before sorting. Include the unique source ID in the comparison
// so equal scores cannot move between pages when selection reorders rows.
pub(crate) fn sort_page<T>(
    mut rows: Vec<T>,
    offset: usize,
    limit: usize,
    key: impl Fn(&T, &T) -> Ordering + Copy,
) -> Vec<T> {
    if limit == 0 || offset >= rows.len() {
        return vec![];
    }
    if offset > 0 {
        rows.select_nth_unstable_by(offset, key);
        rows.drain(..offset);
    }
    if limit < rows.len() {
        rows.select_nth_unstable_by(limit, key);
        rows.truncate(limit);
    }
    rows.sort_unstable_by(key);
    rows
}
