//! Per-file timeline facts are replaceable. Only derived metrics cross the
//! worker boundary on repeated queries. Dates use the caller's local calendar.
pub mod activity;
pub mod calendar;
pub mod import;
use crate::database::{RankedFile, Storage as StorageMetrics, StorageStats, rank_files, sort_page};
use crate::{Counts, Error, MAX_SAFE, checked_sum};
use activity::Activity;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Point {
    day: Option<Arc<str>>,
    project: Arc<str>,
    model: Option<Arc<str>>,
    timestamp: Option<String>,
    #[serde(skip)]
    instant_ms: Option<i64>,
    usage: Counts,
    activity: Activity,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Turn {
    day: Option<Arc<str>>,
    project: Arc<str>,
    model: Option<Arc<str>>,
    first_response_latency_ms: Option<f64>,
    duration_ms: Option<f64>,
    output_tokens: u64,
    request_count: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct File {
    id: String,
    size: u64,
    #[serde(skip)]
    projects: Vec<String>,
    unknown: String,
    models: Vec<String>,
    #[serde(skip)]
    primary: String,
    started_ms: Option<i64>,
    ended_ms: Option<i64>,
    #[serde(skip)]
    first_day: Option<String>,
    #[serde(skip)]
    last_day: Option<String>,
    start: Option<String>,
    end: Option<String>,
    last: Option<String>,
    project: String,
    total: Option<u64>,
    #[serde(skip)]
    unallocated: u64,
    samples: Vec<Point>,
    turns: Vec<Turn>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "SessionOrder"))]
#[derive(Deserialize, Default, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub enum Order {
    #[default]
    Largest,
    Smallest,
    Newest,
    Oldest,
    Duration,
    Tokens,
    Steps,
}

impl File {
    // The host supplies local dates. Rust owns membership, tie breaking and
    // attribution of each physical file to exactly one project.
    fn index(&mut self) -> Result<(), Error> {
        // File endpoints reflect physical order, not necessarily the range
        // of actual samples. Keep them intact for unallocated usage.
        let mut dates = self
            .start
            .iter()
            .chain(&self.end)
            .map(String::as_str)
            .chain(self.samples.iter().filter_map(|p| p.day.as_deref()))
            .chain(self.turns.iter().filter_map(|t| t.day.as_deref()));
        if let Some(day) = dates.next() {
            let (lo, hi) = dates.fold((day, day), |(lo, hi), d| (lo.min(d), hi.max(d)));
            self.first_day = Some(lo.to_owned());
            self.last_day = Some(hi.to_owned());
        }
        let mut observed = 0;
        let mut counts = HashMap::<&str, usize>::new();
        let mut models = std::collections::BTreeSet::<&str>::new();
        models.extend(self.models.iter().map(String::as_str));
        let mut best = self.project.as_str();
        let mut highest = 0;
        // Derive these only on insertion, including normalized snapshots
        // received from older bindings. Keep the original string for output.
        for point in &mut self.samples {
            point.instant_ms = point.timestamp.as_deref().and_then(calendar::instant);
            observed = checked_sum(observed, point.usage.total)?;
            if let Some(model) = point.model.as_deref().filter(|s| !s.is_empty()) {
                models.insert(model);
            }
            // Unknown steps are filterable, but never outvote a known
            // project for ownership of the physical file.
            let count = counts.entry(&point.project).or_default();
            if point.project.as_ref() == self.unknown {
                continue;
            }
            *count += 1;
            if self.project == self.unknown && *count > highest {
                highest = *count;
                best = &point.project;
            }
        }
        self.primary = best.to_owned();
        if self.project != self.unknown || counts.is_empty() {
            counts.entry(&self.project).or_default();
        }
        self.projects = counts.keys().map(|s| (*s).to_owned()).collect();
        self.models = models.into_iter().map(str::to_owned).collect();
        // The transient input keeps the recorded counter for diagnostics and
        // pricing. Only the index uses the reconciled value for ranking.
        self.total = self.total.max((observed > 0).then_some(observed));
        self.unallocated = self.total.unwrap_or_default().saturating_sub(observed);
        Ok(())
    }

    fn score(&self, order: Order) -> Option<i64> {
        Some(match order {
            Order::Largest => self.size as i64,
            Order::Smallest => -(self.size as i64),
            Order::Newest => self.started_ms?,
            Order::Oldest => self.started_ms?.checked_neg()?,
            Order::Duration => self.ended_ms?.checked_sub(self.started_ms?)?,
            Order::Tokens => self.total? as i64,
            Order::Steps => self.samples.len() as i64,
        })
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Filter {
    project: Option<String>,
    model: Option<String>,
    min_bytes: Option<u64>,
    max_bytes: Option<u64>,
    date_from: Option<String>,
    date_to: Option<String>,
}
impl Filter {
    pub fn validate(&self) -> Result<(), Error> {
        calendar::validate_range(self.date_from.as_deref(), self.date_to.as_deref())
    }
    fn dates(&self, start: Option<&str>, end: Option<&str>) -> bool {
        if self.date_from.is_none() && self.date_to.is_none() {
            return true;
        }
        let (Some(start), Some(end)) = (start, end.or(start)) else {
            return false;
        };
        self.date_from.as_deref().is_none_or(|v| v <= end)
            && self.date_to.as_deref().is_none_or(|v| v >= start)
    }
    fn matches(&self, project: &str, model: Option<&str>, day: Option<&str>) -> bool {
        self.project.as_deref().is_none_or(|v| v == project)
            && self.model.as_deref().is_none_or(|v| Some(v) == model)
            && self.dates(day, day)
    }
    fn file(&self, f: &File) -> bool {
        self.project.as_ref().is_none_or(|p| f.projects.contains(p))
            && self.model.as_ref().is_none_or(|m| f.models.contains(m))
            && self.min_bytes.is_none_or(|n| n <= f.size)
            && self.max_bytes.is_none_or(|n| n > f.size)
            && self.dates(f.first_day.as_deref(), f.last_day.as_deref())
    }
}

// Sort by instant first, then by the original string for ties and unknowns.
type LastUse<'a> = (Option<i64>, Option<&'a str>);

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "TimelineBucket"))]
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Bucket<'a> {
    key: &'a str,
    #[serde(flatten)]
    counts: Counts,
    session_count: usize,
    unallocated: u64,
    last_used_at: Option<&'a str>,
    #[serde(skip)]
    last_file: usize,
    #[serde(skip)]
    latest: Option<i64>,
}
impl<'a> Bucket<'a> {
    fn add(
        &mut self,
        index: usize,
        key: &'a str,
        usage: Counts,
        missing: u64,
        time: LastUse<'a>,
    ) -> Result<(), Error> {
        self.key = key;
        if self.last_file != index {
            self.session_count += 1;
            self.last_file = index
        }
        self.counts.add(usage)?;
        self.unallocated = checked_sum(self.unallocated, missing)?;
        if time > (self.latest, self.last_used_at) {
            (self.latest, self.last_used_at) = time;
        }
        Ok(())
    }
}

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "TimelineActivity")
)]
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Metrics {
    request_count: u64,
    reasoning_output_tokens: u64,
    visible_output_tokens: u64,
    reasoning_share_of_output: Option<f64>,
    tool_request_count: u64,
    tool_request_rate: Option<f64>,
    logical_tool_call_count: u64,
    tool_execution_count: u64,
    timed_tool_execution_count: u64,
    tool_duration_ms: f64,
    tool_time_coverage: Option<f64>,
    observed_duration_ms: f64,
    tool_time_share: Option<f64>,
    non_tool_duration_ms: f64,
    #[serde(skip)]
    observed_tool: f64,
}
fn ratio(a: f64, b: f64) -> Option<f64> {
    (b > 0.).then(|| a / b)
}
impl Metrics {
    fn add(&mut self, p: &Point) -> Result<(), Error> {
        let a = &p.activity;
        self.request_count += 1;
        self.reasoning_output_tokens =
            checked_sum(self.reasoning_output_tokens, p.usage.reasoning_output)?;
        self.visible_output_tokens = checked_sum(
            self.visible_output_tokens,
            p.usage.output.saturating_sub(p.usage.reasoning_output),
        )?;
        self.tool_request_count += u64::from(a.tool_call_count > 0);
        self.logical_tool_call_count += a.tool_call_count as u64;
        self.tool_execution_count += a.tool_execution_count as u64;
        self.timed_tool_execution_count += a.timed_tool_execution_count as u64;
        self.tool_duration_ms += a.tool_duration_ms;
        if let Some(span) = a.span_ms {
            self.observed_duration_ms += span;
            self.observed_tool += a.tool_duration_ms;
        }
        Ok(())
    }
    fn finish(&mut self) {
        self.reasoning_share_of_output = ratio(
            self.reasoning_output_tokens as f64,
            (self.reasoning_output_tokens + self.visible_output_tokens) as f64,
        );
        self.tool_request_rate = ratio(self.tool_request_count as f64, self.request_count as f64);
        self.tool_time_coverage = ratio(
            self.timed_tool_execution_count as f64,
            self.tool_execution_count as f64,
        );
        self.tool_time_share = ratio(
            self.observed_tool.min(self.observed_duration_ms),
            self.observed_duration_ms,
        );
        self.non_tool_duration_ms = (self.observed_duration_ms - self.observed_tool).max(0.);
    }
}
#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "TimelinePerformance")
)]
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Performance {
    turn_count: usize,
    first_response_count: usize,
    completed_turn_count: usize,
    request_count: u64,
    output_tokens: u64,
    first_response_average_ms: Option<f64>,
    first_response_p50_ms: Option<f64>,
    first_response_p95_ms: Option<f64>,
    average_turn_duration_ms: Option<f64>,
    output_tokens_per_second: Option<f64>,
    #[serde(skip)]
    first: Vec<f64>,
    #[serde(skip)]
    duration: f64,
    #[serde(skip)]
    completed_output: u64,
}
impl Performance {
    fn add(&mut self, t: &Turn) -> Result<(), Error> {
        self.observe(
            t.first_response_latency_ms,
            t.duration_ms,
            t.output_tokens,
            t.request_count,
        )
    }
    fn observe(
        &mut self,
        first_ms: Option<f64>,
        duration: Option<f64>,
        output: u64,
        requests: u64,
    ) -> Result<(), Error> {
        self.turn_count += 1;
        self.request_count = checked_sum(self.request_count, requests)?;
        self.output_tokens = checked_sum(self.output_tokens, output)?;
        if let Some(first) = first_ms {
            self.first.push(first)
        }
        if let Some(ms) = duration.filter(|n| *n > 0.) {
            self.completed_turn_count += 1;
            self.duration += ms;
            self.completed_output += output;
        }
        Ok(())
    }
    fn finish(&mut self) {
        self.first.sort_unstable_by(f64::total_cmp);
        let n = self.first.len();
        self.first_response_count = n;
        if n > 0 {
            self.first_response_average_ms = ratio(self.first.iter().sum(), n as f64);
            self.first_response_p50_ms = Some(self.first[(n - 1) / 2]);
            self.first_response_p95_ms = Some(self.first[(n * 95).div_ceil(100) - 1]);
        }
        self.average_turn_duration_ms = ratio(self.duration, self.completed_turn_count as f64);
        if self.completed_output > 0 {
            self.output_tokens_per_second =
                ratio(self.completed_output as f64, self.duration / 1000.);
        }
    }
}

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "TimelineStorage")
)]
#[derive(Default, Serialize)]
struct Storage<'a> {
    key: &'a str,
    bytes: u64,
    count: usize,
}

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "TimelineMetrics")
)]
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Analytics<'a> {
    storage: StorageMetrics,
    source_ids: Vec<&'a str>,
    total: Counts,
    unallocated_tokens: u64,
    daily: Vec<Bucket<'a>>,
    projects: Vec<Bucket<'a>>,
    file_projects: Vec<Storage<'a>>,
    activity: Metrics,
    performance: Performance,
    active_days: usize,
    cache_rate: Option<f64>,
    output_per_step: Option<f64>,
}

#[derive(Default)]
pub struct Timeline {
    files: BTreeMap<String, (usize, File)>,
    bytes: usize,
}
impl Timeline {
    pub fn remove(&mut self, id: &str) -> bool {
        if let Some((size, _)) = self.files.remove(id) {
            self.bytes -= size;
            true
        } else {
            false
        }
    }
    pub fn insert(&mut self, mut f: File, encoded: usize) -> Result<(), Error> {
        let old = self.files.get(&f.id);
        let bytes = self.bytes - old.map_or(0, |v| v.0) + encoded;
        if bytes > 128 * 1024 * 1024
            || f.id.is_empty()
            || f.id.len() > 4096
            || f.size > MAX_SAFE
            || f.total.is_some_and(|n| n > MAX_SAFE)
            || (old.is_none() && self.files.len() >= 10000)
            || f.samples.len() > 100000
            || f.turns.len() > 100000
        {
            return Err(Error::Limit);
        }
        if f.samples.iter().any(|p| {
            [
                p.usage.input,
                p.usage.fresh_input,
                p.usage.cached_input,
                p.usage.cache_write_input,
                p.usage.output,
                p.usage.reasoning_output,
                p.usage.total,
                p.usage.visible_output,
            ]
            .into_iter()
            .any(|n| n > MAX_SAFE)
                || p.activity.tool_execution_count > 250000
                || p.activity.timed_tool_execution_count > p.activity.tool_execution_count
                || p.activity.tool_call_count > 250000
                || p.activity.tool_duration_ms < 0.
                || p.activity.span_ms.is_some_and(|v| v < 0.)
        }) || f.turns.iter().any(|t| {
            t.output_tokens > MAX_SAFE
                || t.request_count > 100000
                || t.first_response_latency_ms.is_some_and(|v| v < 0.)
                || t.duration_ms.is_some_and(|v| v < 0.)
        }) {
            return Err(Error::Limit);
        }
        f.index()?;
        self.files.insert(f.id.clone(), (encoded, f));
        self.bytes = bytes;
        Ok(())
    }
    pub fn ranking(
        &self,
        filter: &Filter,
        order: Order,
        offset: usize,
        limit: usize,
    ) -> Vec<RankedFile<'_>> {
        if limit == 0 || offset >= self.files.len() {
            return vec![];
        }
        if !matches!(order, Order::Largest) {
            // Iteration already follows source ID order. Keep that ordinal
            // as the final tie break while selecting the requested page.
            let files: Vec<_> = self
                .files
                .values()
                .filter(|(_, f)| filter.file(f))
                .enumerate()
                .map(|(i, (_, f))| (f.score(order), f.size, i, f))
                .collect();
            return sort_page(files, offset, limit, |a, b| {
                b.0.cmp(&a.0)
                    .then_with(|| b.1.cmp(&a.1))
                    .then_with(|| a.2.cmp(&b.2))
            })
            .into_iter()
            .map(|(_, size_bytes, _, f)| RankedFile {
                source_id: &f.id,
                size_bytes,
            })
            .collect();
        }
        rank_files(
            self.files
                .values()
                .filter(|(_, f)| filter.file(f))
                .map(|(_, f)| (f.id.as_str(), f.size)),
            offset,
            limit,
        )
    }

    /// Collection views need every matching identifier, without re-sorting
    /// the same files for each successive page of public ranking objects.
    pub fn ordered_ids(&self, filter: &Filter, order: Order) -> Vec<&str> {
        self.ranking(filter, order, 0, self.files.len())
            .into_iter()
            .map(|row| row.source_id)
            .collect()
    }

    pub fn query<'a>(&'a self, filter: &Filter) -> Result<Analytics<'a>, Error> {
        let mut out = Analytics::default();
        let mut daily = BTreeMap::new();
        let mut projects = BTreeMap::new();
        let mut files = BTreeMap::<&str, Storage>::new();
        let mut storage = StorageStats::default();
        for (_, f) in self.files.values().filter(|(_, f)| filter.file(f)) {
            storage.push(f.size)?;
            let file = files.entry(&f.primary).or_default();
            file.key = &f.primary;
            file.count += 1;
            file.bytes += f.size;
            out.source_ids.push(&f.id);
            let index = out.source_ids.len();
            let mut add = |project: &'a str,
                           day: Option<&'a str>,
                           time: LastUse<'a>,
                           usage: Counts,
                           missing: u64|
             -> Result<(), Error> {
                out.total.add(usage)?;
                projects
                    .entry(project)
                    .or_insert_with(Bucket::default)
                    .add(index, project, usage, missing, time)?;
                if let Some(key) = day {
                    daily
                        .entry(key)
                        .or_insert_with(Bucket::default)
                        .add(index, key, usage, missing, time)?
                }
                Ok(())
            };
            // Adjacent steps often share both buckets. Only combine their
            // integer counts and most recent timestamp. Activity retains
            // the original order, including floating-point duration sums.
            for group in f.samples.chunk_by(|a, b| {
                a.project == b.project
                    && a.day == b.day
                    && (filter.model.is_none() || a.model == b.model)
            }) {
                let first = &group[0];
                let day = first.day.as_deref();
                if !filter.matches(&first.project, first.model.as_deref(), day) {
                    continue;
                }
                let mut usage = Counts::default();
                let mut latest = (None, None);
                for p in group {
                    out.activity.add(p)?;
                    usage.add(p.usage)?;
                    latest = latest.max((p.instant_ms, p.timestamp.as_deref()));
                }
                add(&first.project, day, latest, usage, 0)?;
            }
            if filter.project.is_none()
                && filter.model.is_none()
                && filter.date_from.is_none()
                && filter.date_to.is_none()
                && f.unallocated > 0
            {
                let missing = f.unallocated;
                let last = f.last.as_deref();
                out.unallocated_tokens = checked_sum(out.unallocated_tokens, missing)?;
                add(
                    &f.project,
                    f.end.as_deref().or(f.start.as_deref()),
                    (last.and_then(calendar::instant), last),
                    Counts {
                        total: missing,
                        ..Default::default()
                    },
                    missing,
                )?;
            }
            for t in &f.turns {
                if filter.matches(&t.project, t.model.as_deref(), t.day.as_deref()) {
                    out.performance.add(t)?
                }
            }
        }
        out.storage = storage.finish();
        out.performance.finish();
        out.activity.finish();
        out.active_days = daily.len();
        out.cache_rate = ratio(out.total.cached_input as f64, out.total.input as f64);
        out.output_per_step = ratio(
            out.performance.output_tokens as f64,
            out.performance.request_count as f64,
        );
        out.daily = daily.into_values().collect();
        out.projects = projects.into_values().collect();
        out.projects
            .sort_by_key(|p| std::cmp::Reverse(p.counts.total));
        out.file_projects = files.into_values().collect();
        Ok(out)
    }
}
