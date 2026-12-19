//! Streaming compaction decisions. Scope mirror queues and duplicate payloads
//! to a single turn. Only compare exact JSON strings, never preview hashes.
pub mod checks;
pub mod editor;
mod media;
pub mod plan;
mod policy;
pub use policy::{Effect, editor_policy};
mod preview;
mod rows;
mod spans;
pub use spans::Scanned;
mod transform;
pub use media::without_inline;
pub use rows::{PageRow, Projection, Scanner, Totals};
pub use transform::{Options, Output, Transform, edit, pretty, preview, process, retained};

use super::trajectory::{Kind, Turns};
use crate::{Error, checked_sum};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};

// The declaration order is also the order of statistics shown in the editor.
macro_rules! rules {
    ($($name:ident),+ $(,)?) => {
        #[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "SessionCompressionRuleId"))]
        #[derive(Deserialize, Serialize, PartialEq, Eq, Hash, Copy, Clone, Debug)]
        #[serde(rename_all = "kebab-case")]
        pub enum Rule { $($name),+ }
        const ORDER: &[Rule] = &[$(Rule::$name),+];
    }
}
rules! {
    EventMessages,
    RuntimeContext,
    DuplicateRecords,
    RateLimits,
    InternalMetadata,
    Reasoning,
    CompactionHistory,
    RuntimeSnapshots,
    ToolOutputs,
    InlineMedia,
    Redact,
    ConversationUser,
    ConversationAssistant,
    ConversationTools,
    Record,
}
use Rule::{
    CompactionHistory, ConversationAssistant, ConversationTools, ConversationUser,
    DuplicateRecords, EventMessages, InlineMedia, InternalMetadata, RateLimits, Reasoning, Redact,
    RuntimeContext, RuntimeSnapshots, ToolOutputs,
};
const SAFE: &[Rule] = &[
    EventMessages,
    RuntimeContext,
    DuplicateRecords,
    RateLimits,
    InternalMetadata,
];
const EXTRA: &[Rule] = &[
    Reasoning,
    CompactionHistory,
    RuntimeSnapshots,
    ToolOutputs,
    InlineMedia,
];
const DROP: &[Rule] = &[
    Rule::Record,
    ConversationUser,
    ConversationAssistant,
    ConversationTools,
    Reasoning,
    RuntimeSnapshots,
    DuplicateRecords,
];

// Stable three-list response for readers of the original audit_v1 ABI.
pub fn catalog() -> (&'static [Rule], &'static [Rule], &'static [Rule]) {
    (SAFE, EXTRA, DROP)
}

pub fn preset(deep: bool, rows: Vec<(u32, Vec<Rule>)>) -> Vec<(u32, Vec<Rule>)> {
    rows.into_iter()
        .filter_map(|(seq, mut actions)| {
            actions.retain(|r| SAFE.contains(r) || deep && EXTRA.contains(r));
            if let Some(&rule) = actions.iter().find(|r| r.deletes_record()) {
                actions.clear();
                actions.push(rule);
            }
            (!actions.is_empty()).then_some((seq, actions))
        })
        .collect()
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "ArchiveCounts"))]
#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stat {
    affected_records: u64,
    occurrences: u64,
    candidate_bytes: u64,
}
#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Record {
    seq: u32,
    category: String,
    size: u64,
    history: Option<u64>,
    metadata: Option<u64>,
    snapshot: bool,
    media_bytes: u64,
    media: u64,
    sensitive: bool,
    longest: u64,
    kind: Kind,
    id: Option<u32>,
    anchor: bool,
    mirror: bool,
    protected: bool,
    message: Option<String>,
    developer: Option<String>,
    token: Option<String>,
    limits: Option<String>,
    context: Option<[Option<String>; 3]>,
}
// Event row, primary message row and removable UTF-8 bytes (zero if protected).
type MessagePair = (u32, u32, usize);

#[derive(Default, Serialize)]
pub struct Decision {
    turn: u32,
    pair: Option<MessagePair>,
    fields: Vec<usize>,
    actions: Vec<Rule>,
}

#[derive(Default)]
pub struct Scan {
    turns: Turns,
    stats: HashMap<Rule, Stat>,
    pairs: HashMap<(bool, bool, String), VecDeque<(u32, bool)>>,
    retained: usize,
    developer: Option<String>,
    token: Option<String>,
    limits: Option<String>,
    context: [Option<String>; 3],
}
fn repeated(last: &mut Option<String>, next: Option<String>) -> usize {
    let size = if next == *last {
        next.as_ref().map_or(0, String::len)
    } else {
        0
    };
    *last = next;
    size
}
impl Scan {
    pub fn stats(&self) -> &HashMap<Rule, Stat> {
        &self.stats
    }
    fn count(&mut self, rule: Rule, bytes: u64, occurrences: u64) -> Result<(), Error> {
        let stat = self.stats.entry(rule).or_default();
        stat.affected_records = checked_sum(stat.affected_records, 1)?;
        stat.occurrences = checked_sum(stat.occurrences, occurrences)?;
        stat.candidate_bytes = checked_sum(stat.candidate_bytes, bytes)?;
        Ok(())
    }

    // Pair opposite sources in arrival order. Without a turn ID, accept only
    // nearby matches. A protected pair still establishes a display link.
    fn pair_message(&mut self, row: &mut Record) -> Result<Option<MessagePair>, Error> {
        let Some(text) = row.message.take() else {
            return Ok(None);
        };
        let size = text.len();
        let weight = size + 32;
        let mut key = (row.kind == Kind::User, !row.mirror, text);
        let Some(queue) = self.pairs.get_mut(&key) else {
            key.1 = row.mirror;
            self.retained += weight;
            if self.retained > 64 * 1024 * 1024 {
                return Err(Error::Limit);
            }
            self.pairs
                .entry(key)
                .or_default()
                .push_back((row.seq, row.protected));
            return Ok(None);
        };
        let (seq, protected) = queue.pop_front().ok_or(Error::Limit)?;
        self.retained -= weight;
        if queue.is_empty() {
            self.pairs.remove(&key);
        }
        if self.turns.id.is_none() && seq.abs_diff(row.seq) > 2 {
            return Ok(None);
        }
        let (event, message) = if row.mirror {
            (row.seq, seq)
        } else {
            (seq, row.seq)
        };
        let removable = if protected || row.protected { 0 } else { size };
        Ok(Some((event, message, removable)))
    }

    pub fn push(&mut self, threshold: u64, batch: Vec<Record>) -> Result<Vec<Decision>, Error> {
        batch
            .into_iter()
            .map(|row| self.decide(threshold, row))
            .collect()
    }

    fn decide(&mut self, threshold: u64, mut row: Record) -> Result<Decision, Error> {
        if self
            .turns
            .advance(row.kind, row.id, row.anchor && self.turns.number == 0)
        {
            self.pairs.clear();
            self.retained = 0;
            self.developer = None;
            self.token = None;
        }
        let mut decision = Decision {
            turn: self.turns.number,
            pair: self.pair_message(&mut row)?,
            ..Default::default()
        };
        if let Some((_, _, bytes)) = decision.pair
            && bytes > 0
        {
            self.count(EventMessages, bytes as u64, 1)?;
        }
        // Update comparison state even when attachments prevent removal.
        let mut context_bytes = 0;
        if let Some(fields) = row.context {
            for (i, v) in fields.into_iter().enumerate() {
                let bytes = repeated(&mut self.context[i], v);
                if bytes != 0 {
                    decision.fields.push(i);
                    context_bytes += bytes as u64;
                }
            }
        }
        let (duplicate, limits) = if row.token.is_some() {
            (
                repeated(&mut self.token, row.token),
                repeated(&mut self.limits, row.limits),
            )
        } else if row.developer.is_some() {
            (repeated(&mut self.developer, row.developer), 0)
        } else {
            (0, 0)
        };

        let mut add = |rule, bytes| {
            decision.actions.push(rule);
            self.count(rule, bytes, if rule == InlineMedia { row.media } else { 1 })
        };
        if context_bytes > 0 && row.media == 0 {
            add(RuntimeContext, context_bytes)?;
        }
        if row.category == "reasoning" {
            add(Reasoning, row.size)?;
        }
        if row.snapshot {
            add(RuntimeSnapshots, row.size)?;
        }
        if let Some(bytes) = row.history {
            add(CompactionHistory, bytes)?;
        }
        if let Some(bytes) = row.metadata {
            add(InternalMetadata, bytes)?;
        }
        if row.media == 0 {
            if duplicate > 0 {
                add(DuplicateRecords, row.size)?;
            }
            if limits > 0 {
                add(RateLimits, limits as u64)?;
            }
        }
        if row.longest > 8192 {
            add(ToolOutputs, row.longest.saturating_sub(threshold))?;
        }
        if row.media_bytes > 0 {
            add(InlineMedia, row.media_bytes)?;
        }
        if row.sensitive {
            add(Redact, row.size)?;
        }
        if row.category != "invalid" && !decision.actions.iter().any(|r| r.deletes_record()) {
            let rule = match row.category.as_str() {
                "user" => ConversationUser,
                "assistant" => ConversationAssistant,
                "tool-call" | "tool-result" => ConversationTools,
                _ => Rule::Record,
            };
            decision.actions.push(rule);
            self.count(rule, row.size, 1)?;
        }
        self.turns.close(row.kind);
        Ok(decision)
    }
}

// IDs generated from physical line numbers can change after compaction.
// Resolve parent and continuation links in each graph independently.
#[derive(Deserialize)]
pub struct Link(u32, Option<u32>, Option<u32>);
fn positions(links: &[Link]) -> HashMap<u32, usize> {
    links
        .iter()
        .enumerate()
        .map(|(i, row)| (row.0, i))
        .collect()
}
pub fn compare_links(a: Vec<Link>, b: Vec<Link>) -> Option<usize> {
    let left = positions(&a);
    let right = positions(&b);
    let resolve =
        |id: Option<u32>, map: &HashMap<u32, usize>| id.map(|id| map.get(&id).copied().ok_or(id));
    a.iter()
        .zip(&b)
        .position(|(x, y)| {
            resolve(x.1, &left) != resolve(y.1, &right)
                || resolve(x.2, &left) != resolve(y.2, &right)
        })
        .or_else(|| (a.len() != b.len()).then_some(a.len().min(b.len())))
}

#[derive(Deserialize)]
pub struct Size(String, u64, u64, Vec<(bool, u64)>);
#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "ArchiveBreakdown")
)]
#[derive(Serialize)]
pub struct Breakdown {
    #[cfg_attr(feature = "bindings", ts(type = "Record<string, number>"))]
    bytes: HashMap<String, i64>,
    count: usize,
    largest: Vec<usize>,
}
pub fn breakdown(size: u64, rows: Vec<Size>) -> Result<Breakdown, Error> {
    if size > crate::MAX_SAFE {
        return Err(Error::Overflow);
    }
    let mut bytes = HashMap::from([("other".to_string(), size as i64)]);
    let mut largest: Vec<usize> = Vec::with_capacity(9);
    let mut count = 0;
    for (i, Size(group, len, media, items)) in rows.iter().enumerate() {
        let len = i64::try_from(*len).map_err(|_| Error::Overflow)?;
        let media = i64::try_from(*media).map_err(|_| Error::Overflow)?;
        let mut add = |k: &str, n: i64| -> Result<(), Error> {
            let v = bytes.entry(k.to_owned()).or_default();
            *v = v
                .checked_add(n)
                .filter(|v| v.unsigned_abs() <= crate::MAX_SAFE)
                .ok_or(Error::Overflow)?;
            Ok(())
        };
        add("other", -len)?;
        add(policy::category(group), len - media)?;
        for (image, n) in items {
            if *image {
                count += 1
            }
            add(
                if *image { "image" } else { "media" },
                i64::try_from(*n).map_err(|_| Error::Overflow)?,
            )?;
        }
        let index = largest.partition_point(|&j| rows[j].1 >= rows[i].1);
        if index < 8 {
            largest.insert(index, i);
            largest.truncate(8)
        }
    }
    Ok(Breakdown {
        bytes,
        count,
        largest,
    })
}

/// Match the character class used by the compaction rule. This counts text,
/// not decoded images. Actual decoding and padding checks live in media.
pub fn media_text(bytes: &[u8]) -> bool {
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    let bytes = {
        use core::arch::wasm32::*;
        let (words, _) = bytes.as_chunks::<8>();
        let (blocks, _) = words.as_chunks::<2>();
        for [a, b] in blocks {
            let v = u64x2(u64::from_le_bytes(*a), u64::from_le_bytes(*b));
            let range =
                |x, start, width| u8x16_lt(u8x16_sub(x, u8x16_splat(start)), u8x16_splat(width));
            let alpha = range(v128_or(v, u8x16_splat(32)), b'a', 26);
            let digit = range(v, b'0', 10);
            let eq = |byte| u8x16_eq(v, u8x16_splat(byte));
            let other = v128_or(eq(b'='), v128_or(eq(b'/'), eq(b'+')));
            if !u8x16_all_true(v128_or(other, v128_or(alpha, digit))) {
                return false;
            }
        }
        &bytes[blocks.len() * 16..]
    };
    bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(*b, b'+' | b'/' | b'='))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn batch_boundaries_and_attachments() {
        let mut scan = Scan::default();
        let mut push = |v| {
            scan.push(65536, serde_json::from_value(v).unwrap())
                .unwrap()
        };
        push(
            serde_json::json!([{"seq":1,"kind":"user","message":"same","mirror":true},{"seq":2,"kind":"user","message":"same","mirror":true}]),
        );
        let out = push(
            serde_json::json!([{"seq":3,"kind":"user","message":"same","protected":true},{"seq":4,"kind":"user","message":"same"},{"seq":5,"kind":"end"},{"seq":6,"kind":"user","message":"same"}]),
        );
        assert_eq!(out[0].pair, Some((1, 3, 0)));
        assert_eq!(out[1].pair, Some((2, 4, 4)));
        assert_eq!(out[3].turn, 2);
    }
    #[test]
    fn distinguish_renumbered_and_broken_links() {
        let a = || vec![Link(1, None, None), Link(2, Some(1), None)];
        assert_eq!(
            compare_links(a(), vec![Link(5, None, None), Link(6, Some(5), None)]),
            None
        );
        assert_eq!(
            compare_links(a(), vec![Link(5, None, None), Link(6, Some(1), None)]),
            Some(1)
        );
    }
}
