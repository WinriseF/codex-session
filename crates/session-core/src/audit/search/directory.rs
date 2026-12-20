//! The existing, optional directory search index. All queries for one
//! directory share a budget. Partial candidates stay private to each import;
//! failing, cancelling or exceeding the budget cannot publish a partial hit.
use super::lines::Lines;
use crate::{Error, MAX_SAFE, audit::document::Value, text::units, trace::Trace};
use indexmap::IndexMap;
use memchr::memmem::Finder;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap, HashSet};

const LIMIT: usize = 20;
const TOOL_BYTES: usize = 1024 * 1024;
#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "SearchResult"))]
#[derive(Default, Serialize)]
pub struct Matches {
    lines: Vec<u64>,
    count: u64,
    skipped: u64,
}
impl Matches {
    fn add(&mut self, line: u64) {
        if self.lines.len() < LIMIT {
            self.lines.push(line)
        }
        self.count += 1;
    }
    fn paths(lines: BTreeSet<u64>, skipped: u64) -> Self {
        Self {
            count: lines.len() as u64,
            lines: lines.into_iter().take(LIMIT).collect(),
            skipped,
        }
    }
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Messages,
    Tools,
    Files,
}

#[derive(Deserialize, Serialize)]
pub struct Paths(pub(crate) Vec<String>, pub(crate) Vec<u64>);
impl Paths {
    fn cost(&self) -> u64 {
        160 + self.1.len() as u64 * 8 + self.0.iter().map(|s| 48 + 2 * units(s) as u64).sum::<u64>()
    }
    fn normalize(&mut self) {
        for s in &mut self.0 {
            *s = normalize(s)
        }
    }
    fn lookup(&self, query: &str, lines: &mut BTreeSet<u64>) {
        if self.0.iter().any(|s| s.contains(query)) {
            lines.extend(&self.1)
        }
    }
}
fn normalize(s: &str) -> String {
    s.replace('\\', "/").to_lowercase()
}

#[derive(Default)]
struct Entry {
    fields: Vec<(u64, String)>,
    paths: Vec<Paths>,
    skipped: u64,
    bytes: u64,
}
impl Entry {
    fn lookup(&self, query: &str) -> Matches {
        if !self.paths.is_empty() {
            let needle = normalize(query);
            let mut lines = BTreeSet::new();
            for p in &self.paths {
                p.lookup(&needle, &mut lines)
            }
            return Matches::paths(lines, self.skipped);
        }
        let needle = query.to_lowercase();
        let finder = Finder::new(&needle);
        let mut result = Matches {
            skipped: self.skipped,
            ..Matches::default()
        };
        for (line, text) in &self.fields {
            if finder.find(text.as_bytes()).is_some() {
                result.add(*line)
            }
        }
        result
    }
}

struct Candidate {
    limit: u64,
    value: Option<Entry>,
}
impl Candidate {
    fn charge(&mut self, cost: u64) -> Option<&mut Entry> {
        if self.value.as_ref()?.bytes + cost > self.limit {
            self.value = None;
            return None;
        }
        let entry = self.value.as_mut()?;
        entry.bytes += cost;
        Some(entry)
    }
    fn field(&mut self, line: u64, text: String) {
        if let Some(entry) = self.charge(text.len() as u64 + 160) {
            entry.fields.push((line, text))
        }
    }
    fn messages(&mut self, fields: Vec<(u64, String)>) {
        for (line, text) in fields {
            self.field(line, text);
        }
    }
}

struct Tools {
    lines: Lines,
    pattern: Finder<'static>,
    result: Matches,
}

// Tool search displays verbatim arguments and result data. Normalization
// and the indexed version use exactly the same field as a one-shot scan.
fn tool_text(source: &str) -> Result<Option<String>, Error> {
    // A result usually identifies its type before the potentially very
    // large output. Always check the full row if that prefix is inconclusive.
    let relevant = |bytes: &[u8]| {
        [
            b"_call\"".as_slice(),
            b"_output\"",
            b"_end\"",
            b"\"error\"",
            b"\\u",
        ]
        .iter()
        .any(|s| memchr::memmem::find(bytes, s).is_some())
    };
    let bytes = source.as_bytes();
    if !bytes.get(..256).is_some_and(relevant) && !relevant(bytes) {
        return Ok(None);
    }
    let record = Value::parse(source).ok_or(Error::Limit)?;
    let p = &record["payload"];
    let kind = p["type"].text().unwrap_or_default();
    let field = match record["type"].text() {
        Some("response_item") if kind.ends_with("_call") => {
            let args = ["name", "arguments", "input", "action"].map(|key| {
                if p[key].missing() {
                    "null".into()
                } else {
                    p[key].stringify(false, false)
                }
            });
            format!("[{}]", args.join(","))
        }
        Some("response_item") if kind.ends_with("_output") => {
            let data = p["output"].or(&p["result"]);
            if data.nullish() {
                return Ok(None);
            }
            data.text()
                .map_or_else(|| data.stringify(false, false), str::to_owned)
        }
        Some("event_msg") if kind == "error" || kind.ends_with("_end") => p.stringify(false, false),
        _ => return Ok(None),
    };
    Ok(Some(lower(field)))
}

// A single non-ASCII character should not force Unicode conversion of
// every subsequent ASCII byte in a long log. Skip ASCII runs, and take
// the standard whole-string path as soon as a non-ASCII letter changes.
// This preserves expansions and context-dependent forms such as final sigma.
fn lower(mut text: String) -> String {
    let mut rest = text.as_str();
    while !rest.is_empty() {
        let n = rest.floor_char_boundary(128.min(rest.len()));
        let block = &rest[..n];
        if !block.is_ascii()
            && block
                .chars()
                .any(|c| !c.is_ascii() && !c.to_lowercase().eq([c]))
        {
            return text.to_lowercase();
        }
        rest = &rest[n..];
    }
    text.make_ascii_lowercase();
    text
}

impl Tools {
    fn feed(&mut self, bytes: &[u8], last: bool, candidate: &mut Candidate) {
        let visit = |line, text: Option<&str>| {
            match text.ok_or(Error::Limit).and_then(tool_text) {
                Ok(Some(lower)) => {
                    if self.pattern.find(lower.as_bytes()).is_some() {
                        self.result.add(line)
                    }
                    candidate.field(line, lower);
                }
                Err(_) => self.result.skipped += 1,
                _ => {}
            }
            true
        };
        if last {
            self.lines.finish(visit)
        } else {
            self.lines.read(bytes, TOOL_BYTES, visit);
        }
    }
}

enum Source {
    Messages(Box<Trace>),
    Tools(Box<Tools>),
    Files(String, BTreeSet<u64>),
}
struct Job {
    id: String,
    source: Source,
    candidate: Candidate,
}
#[derive(Default)]
pub struct Directory {
    entries: IndexMap<String, Entry>,
    jobs: HashMap<u32, Job>,
    counter: u32,
    used: u64,
}

impl Directory {
    pub fn clear(&mut self) {
        self.entries.clear();
        self.used = 0;
        for job in self.jobs.values_mut() {
            job.candidate.value = None;
        }
    }
    pub fn prune(&mut self, versions: HashSet<String>) {
        let retained = |key: &str| {
            key.split_once(':')
                .is_some_and(|(_, v)| versions.contains(v))
        };
        // An in-flight caller still receives its result, but may no longer
        // publish an index after its version has been removed.
        for job in self.jobs.values_mut() {
            if !retained(&job.id) {
                job.candidate.value = None;
            }
        }
        self.entries.retain(|key, entry| {
            let keep = retained(key);
            if !keep {
                self.used -= entry.bytes;
            }
            keep
        });
    }
    pub fn get(&mut self, key: &str, query: &str) -> Option<Matches> {
        let i = self.entries.get_index_of(key)?;
        self.entries.move_index(i, self.entries.len() - 1);
        Some(self.entries.last()?.1.lookup(query))
    }
    pub fn begin(
        &mut self,
        mode: Mode,
        id: String,
        query: String,
        budget: u64,
    ) -> Result<u32, Error> {
        let source = match mode {
            Mode::Messages => {
                let mut trace = Trace::new(&query, LIMIT)?;
                trace.project_messages();
                Source::Messages(Box::new(trace))
            }
            Mode::Tools => Source::Tools(Box::new(Tools {
                lines: Lines::default(),
                pattern: Finder::new(&query.to_lowercase()).into_owned(),
                result: Matches::default(),
            })),
            Mode::Files => Source::Files(normalize(&query), BTreeSet::new()),
        };
        if budget > MAX_SAFE {
            return Err(Error::Limit);
        }
        let token = self.counter.wrapping_add(1);
        if self.jobs.contains_key(&token) {
            return Err(Error::Limit);
        }
        self.counter = token;
        let value = (budget >= 128).then(|| Entry {
            bytes: 128,
            ..Entry::default()
        });
        self.jobs.insert(
            token,
            Job {
                id,
                source,
                candidate: Candidate {
                    limit: budget,
                    value,
                },
            },
        );
        Ok(token)
    }
    pub fn push(&mut self, token: u32, bytes: &[u8]) -> Result<bool, Error> {
        let job = self.jobs.get_mut(&token).ok_or(Error::Limit)?;
        match &mut job.source {
            Source::Messages(trace) => {
                trace.push(bytes)?;
                job.candidate.messages(trace.take_messages());
            }
            Source::Tools(tools) => {
                tools.feed(bytes, false, &mut job.candidate);
                // Once over budget, the host may skip directly to the LF.
                // The delimiter itself must still be observed by Lines.
                return Ok(tools.lines.skipping());
            }
            _ => return Err(Error::Limit),
        }
        Ok(false)
    }
    pub fn paths(&mut self, token: u32, paths: Vec<Paths>) -> Result<(), Error> {
        let job = self.jobs.get_mut(&token).ok_or(Error::Limit)?;
        let Source::Files(needle, lines) = &mut job.source else {
            return Err(Error::Limit);
        };
        for mut row in paths {
            let size = row.cost();
            row.normalize();
            row.lookup(needle, lines);
            if let Some(entry) = job.candidate.charge(size) {
                entry.paths.push(row)
            }
        }
        Ok(())
    }
    pub fn cancel(&mut self, token: u32) {
        self.jobs.remove(&token);
    }
    pub fn finish(&mut self, token: u32, skipped: u64) -> Result<Matches, Error> {
        let Job {
            id,
            source,
            mut candidate,
        } = self.jobs.remove(&token).ok_or(Error::Limit)?;
        let result = match source {
            Source::Messages(trace) => {
                let report = trace.finish_with_messages(|fields| candidate.messages(fields))?;
                if report.truncated_records != 0 {
                    candidate.value = None;
                }
                Matches {
                    lines: report.messages.iter().map(|m| m.source.line).collect(),
                    count: report.matching_messages,
                    skipped: report.invalid_records + report.truncated_records,
                }
            }
            Source::Tools(mut tools) => {
                tools.feed(&[], true, &mut candidate);
                tools.result
            }
            Source::Files(_, lines) => Matches::paths(lines, skipped),
        };
        if let Some(mut entry) = candidate.value {
            entry.skipped = result.skipped;
            if let Some(previous) = self.entries.shift_remove(&id) {
                self.used -= previous.bytes;
            }
            while self.used + entry.bytes > candidate.limit {
                let (_, old) = self.entries.shift_remove_index(0).ok_or(Error::Limit)?;
                self.used -= old.bytes;
            }
            self.used += entry.bytes;
            self.entries.insert(id, entry);
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn folding_matches_unicode_across_fast_path_boundaries() {
        for n in 121..=132 {
            for token in [
                "✉️中文🦀",
                "ΑΣ",
                "ΟΣ.",
                "İK",
                "JÚLIO",
                "Σ\u{301}",
                "ΔΣ!",
                "ß",
            ] {
                let text = format!("{}{token}{}", "Q".repeat(n), " XYZ".repeat(100));
                assert_eq!(lower(text.clone()), text.to_lowercase());
            }
        }
    }

    #[test]
    fn late_escaped_type_and_invalid_utf8_still_match() {
        let mut job = Directory::default();
        let token = job
            .begin(Mode::Tools, "tools:key".to_owned(), "x�y".into(), 4096)
            .unwrap();
        let raw = format!(
            r#"{{"pad":"{}","type":"response_item","payload":{{"type":"function_call_out\u0070ut","output":"X!Y"}}}}"#,
            ".".repeat(300)
        );
        let mut bytes = raw.into_bytes();
        let marker = bytes.iter().position(|b| *b == b'!').unwrap();
        bytes[marker] = 0xff;
        for page in bytes.chunks(17) {
            job.push(token, page).unwrap();
        }
        let hits = job.finish(token, 0).unwrap();
        assert_eq!(hits.lines, vec![1]);
        assert_eq!(hits.skipped, 0);
        assert_eq!(job.get("tools:key", "X�Y").unwrap().lines, hits.lines);
    }

    #[test]
    fn concurrent_tool_jobs_publish_complete_entries_only() {
        let mut dir = Directory::default();
        let a = dir
            .begin(Mode::Tools, "tools:a".into(), "🦀".into(), 4096)
            .unwrap();
        let b = dir
            .begin(Mode::Tools, "tools:b".into(), "test".into(), 128)
            .unwrap();
        let script =
            r#"{"type":"response_item","payload":{"type":"custom_tool_call","input":"test🦀"}}"#;
        for byte in script.as_bytes() {
            dir.push(a, &[*byte]).unwrap();
            dir.push(b, &[*byte]).unwrap();
        }
        assert!(dir.get("tools:a", "test").is_none());
        assert_eq!(dir.finish(b, 0).unwrap().count, 1);
        assert!(dir.get("tools:b", "test").is_none());
        assert_eq!(dir.finish(a, 0).unwrap().count, 1);
        assert_eq!(dir.get("tools:a", "TEST").unwrap().lines, vec![1]);
        dir.prune(HashSet::new());
        assert_eq!(dir.used, 0);
    }
}
