//! Streaming compaction decisions. Scope mirror queues and duplicate payloads
//! to a single turn. Only compare exact JSON strings, never preview hashes.
use super::trajectory::{Kind, Turns};
use crate::Error;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};

#[derive(Deserialize)]
#[serde(default)]
#[derive(Default)]
pub struct Record {
    seq: u32,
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
#[derive(Default, Serialize)]
pub struct Decision {
    turn: u32,
    pair: Option<(u32, u32, usize)>,
    duplicate: bool,
    limits: usize,
    fields: Vec<(usize, usize)>,
}

#[derive(Default)]
pub struct Scan {
    turns: Turns,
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
    pub fn push(&mut self, batch: Vec<Record>) -> Result<Vec<Decision>, Error> {
        let mut out = Vec::with_capacity(batch.len());
        for row in batch {
            if self
                .turns
                .advance(row.kind, row.id, row.anchor && self.turns.number == 0)
            {
                self.pairs.clear();
                self.retained = 0;
                self.developer = None;
                self.token = None;
            }
            let mut d = Decision {
                turn: self.turns.number,
                ..Default::default()
            };
            if let Some(text) = row.message {
                let mut key = (row.kind == Kind::User, !row.mirror, text);
                let size = key.2.len();
                if let Some(queue) = self.pairs.get_mut(&key) {
                    let (seq, protected) = queue.pop_front().ok_or(Error::Limit)?;
                    self.retained -= size + 32;
                    if queue.is_empty() {
                        self.pairs.remove(&key);
                    }
                    if self.turns.id.is_some() || seq.abs_diff(row.seq) <= 2 {
                        let (event, message) = if row.mirror {
                            (row.seq, seq)
                        } else {
                            (seq, row.seq)
                        };
                        d.pair = Some((
                            event,
                            message,
                            if protected || row.protected { 0 } else { size },
                        ));
                    }
                } else {
                    key.1 = row.mirror;
                    self.retained += size + 32;
                    if self.retained > 64 * 1024 * 1024 {
                        return Err(Error::Limit);
                    }
                    self.pairs
                        .entry(key)
                        .or_default()
                        .push_back((row.seq, row.protected));
                }
            }
            if let Some(fields) = row.context {
                for (i, v) in fields.into_iter().enumerate() {
                    let bytes = repeated(&mut self.context[i], v);
                    if bytes != 0 {
                        d.fields.push((i, bytes))
                    }
                }
            }
            if row.token.is_some() {
                d.duplicate = repeated(&mut self.token, row.token) > 0;
                d.limits = repeated(&mut self.limits, row.limits);
            } else if row.developer.is_some() {
                d.duplicate = repeated(&mut self.developer, row.developer) > 0;
            }
            self.turns.close(row.kind);
            out.push(d);
        }
        Ok(out)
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
#[derive(Serialize)]
pub struct Breakdown {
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
        add(group, len - media)?;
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
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn batch_boundaries_and_attachments() {
        let mut scan = Scan::default();
        let mut push = |v| scan.push(serde_json::from_value(v).unwrap()).unwrap();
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
