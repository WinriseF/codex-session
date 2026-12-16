//! Plan trace order without inserting into the middle of a growing vector.
//! Only indices and interned identifiers cross the boundary. The caller owns
//! previews, timestamps, source positions and each tool/step exactly once.
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};

#[derive(Deserialize, Clone, Copy, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    Start,
    Context,
    User,
    Assistant,
    Message,
    Compact,
    Error,
    Abort,
    End,
    #[default]
    Other,
}

#[derive(Default)]
pub struct Turns {
    pub number: u32,
    pub id: Option<u32>,
    ended: bool,
}
impl Turns {
    pub fn advance(&mut self, kind: Kind, id: Option<u32>, force: bool) -> bool {
        let message = matches!(kind, Kind::User | Kind::Assistant);
        let new_message = message && id.is_some() && id != self.id;
        if force
            || matches!(kind, Kind::Start | Kind::Context)
            || new_message
            || (kind == Kind::User && (self.number == 0 || self.ended))
        {
            let open = self.number == 0
                || self.ended
                || (id.is_some() && self.id.is_some() && id != self.id)
                || (kind == Kind::Start && id.is_none());
            if open {
                self.number += 1;
                self.id = None;
            }
            self.id = id.or(self.id);
            self.ended = false;
            return open;
        }
        false
    }
    pub fn close(&mut self, kind: Kind) {
        if matches!(kind, Kind::End | Kind::Abort) {
            self.ended = true;
        }
    }
}

#[derive(Deserialize)]
pub struct Row {
    seq: u32,
    kind: Kind,
    id: Option<u32>,
    key: Option<u32>,
    #[serde(default)]
    mirror: bool,
    tools: Option<(u32, u32)>,
    step: Option<(u32, Option<u32>)>,
}
#[derive(Serialize, Default)]
pub struct Node {
    seq: u32,
    turn: u32,
    id: Option<u32>,
    pair: Option<u32>,
    tool: Option<u32>,
    step: Option<u32>,
}
#[derive(Default)]
struct Segment {
    assistant: Option<usize>,
    first: Option<usize>,
}

pub fn plan(rows: Vec<Row>) -> Result<Vec<Node>, crate::Error> {
    let mut turn = Turns::default();
    let mut pending: HashMap<u32, Segment> = HashMap::new();
    let mut turns = HashMap::new();
    let mut pairs: HashMap<(bool, u32), VecDeque<usize>> = HashMap::new();
    let mut nodes: Vec<Node> = Vec::with_capacity(rows.len());
    let mut before: HashMap<usize, Node> = HashMap::new();
    for r in rows {
        let step_id = r.step.and_then(|(_, id)| id);
        let id = r.id.or(step_id);
        let force = turn.number == 0 && (r.tools.is_some() || r.step.is_some())
            || (r.step.is_some()
                && id.is_some_and(|i| !turns.contains_key(&i))
                && turn.id.is_some()
                && id != turn.id);
        if turn.advance(r.kind, id, force) {
            pairs.clear()
        }
        if let Some(t) = turn.id {
            turns.insert(t, turn.number);
        }
        let number = step_id
            .and_then(|id| turns.get(&id).copied())
            .unwrap_or(turn.number);
        let segment = pending.entry(number).or_default();
        let node = || Node {
            seq: r.seq,
            turn: turn.number,
            id: turn.id,
            ..Default::default()
        };
        if let Some(key) = r.key {
            if let Some(index) = pairs
                .get_mut(&(!r.mirror, key))
                .and_then(VecDeque::pop_front)
            {
                nodes[index].pair = Some(r.seq);
                if !r.mirror {
                    nodes[index].id = nodes[index].id.or(turn.id);
                }
            } else {
                if r.kind == Kind::Assistant {
                    segment.assistant = Some(nodes.len())
                }
                pairs
                    .entry((r.mirror, key))
                    .or_default()
                    .push_back(nodes.len());
                nodes.push(node());
            }
        } else if matches!(
            r.kind,
            Kind::Context | Kind::Compact | Kind::Abort | Kind::Error
        ) {
            nodes.push(node())
        }
        if let Some((start, count)) = r.tools {
            let end = start.checked_add(count).ok_or(crate::Error::Limit)?;
            if nodes.len() + count as usize > 1_000_000 {
                return Err(crate::Error::Limit);
            }
            for tool in start..end {
                segment.first.get_or_insert(nodes.len());
                nodes.push(Node {
                    tool: Some(tool),
                    ..node()
                })
            }
        }
        if let Some((step, _)) = r.step {
            let segment = pending.remove(&number).unwrap_or_default();
            if let Some(i) = segment.assistant {
                let target = &mut nodes[i];
                target.turn = number;
                target.id = step_id.or(target.id);
                target.step = Some(step);
            } else {
                let target = Node {
                    turn: number,
                    id: step_id.or(turn.id),
                    step: Some(step),
                    ..node()
                };
                if let Some(i) = segment.first {
                    before.insert(i, target);
                } else {
                    nodes.push(target)
                }
            }
        }
        turn.close(r.kind);
    }
    if before.is_empty() {
        return Ok(nodes);
    }
    let mut ordered = Vec::with_capacity(nodes.len() + before.len());
    for (i, node) in nodes.into_iter().enumerate() {
        ordered.extend(before.remove(&i));
        ordered.push(node);
    }
    Ok(ordered)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fifo_and_late_steps() {
        let rows=serde_json::from_value(serde_json::json!([
     {"kind":"user","seq":1,"key":1,"id":1},{"kind":"user","seq":2,"key":1},
     {"kind":"user","seq":3,"key":1,"mirror":true},{"kind":"user","seq":4,"key":1,"mirror":true},
     {"kind":"other","seq":5,"tools":[0,2]},{"kind":"context","seq":6,"id":2},
     {"kind":"other","seq":7,"step":[0,1]},{"kind":"user","seq":8,"key":1,"mirror":true}
   ])).unwrap();
        let out = plan(rows).unwrap();
        assert_eq!(
            out.iter().map(|n| n.seq).collect::<Vec<_>>(),
            vec![1, 2, 7, 5, 5, 6, 8]
        );
        assert_eq!(
            (out[0].pair, out[1].pair, out[2].turn, out[6].turn),
            (Some(3), Some(4), 1, 2)
        );
    }
}
