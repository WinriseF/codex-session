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

#[derive(Deserialize, Clone, Copy)]
pub struct Row {
    pub seq: u32,
    pub kind: Kind,
    pub id: Option<u32>,
    pub key: Option<u32>,
    #[serde(default)]
    pub mirror: bool,
    pub tools: Option<(u32, u32)>,
    pub step: Option<(u32, Option<u32>)>,
}
#[derive(Serialize, Default)]
pub struct Node {
    pub seq: u32,
    pub turn: u32,
    pub id: Option<u32>,
    pub pair: Option<u32>,
    pub tool: Option<u32>,
    pub step: Option<u32>,
}
#[derive(Default)]
struct Segment {
    assistant: Option<usize>,
    first: Option<usize>,
}

/// Interned evidence for model-less compaction responses. The model may
/// arrive later, and any disagreement must invalidate earlier candidates.
/// No hint ever changes the ledger or the inputs to pricing.
#[derive(Default)]
pub struct ModelEvidence {
    turns: HashMap<u32, Model>,
    pending: Option<(u32, u64, u32)>,
    candidates: Vec<(u32, u32)>,
}

#[derive(Default)]
struct Model {
    value: Option<u32>,
    context: bool,
    conflict: bool,
}

impl ModelEvidence {
    pub fn observe(
        &mut self,
        planner: &Planner,
        row: &Row,
        line: u64,
        sample_turn: Option<u32>,
        model: Option<u32>,
        response: bool,
    ) {
        if let Some((seq, previous, turn)) = self.pending.take()
            && row.kind == Kind::Compact
            && planner.turn.id == Some(turn)
            && previous.checked_add(1) == Some(line)
            && seq.checked_add(1) == Some(row.seq)
        {
            self.candidates.push((seq, turn));
        }
        let context = row.kind == Kind::Context;
        let Some(turn) = (if context { row.id } else { sample_turn }) else {
            return;
        };
        if let Some(model) = model {
            let evidence = self.turns.entry(turn).or_default();
            evidence.context |= context;
            evidence.conflict |= evidence.value.is_some_and(|prior| prior != model);
            evidence.value = Some(model);
        } else if response && row.id == Some(turn) && row.step.is_some() {
            self.pending = Some((row.seq, line, turn));
        }
    }

    pub fn finish(self) -> impl Iterator<Item = (u32, u32)> {
        self.candidates.into_iter().filter_map(move |(seq, turn)| {
            let model = self.turns.get(&turn)?;
            if model.context && !model.conflict {
                Some((seq, model.value?))
            } else {
                None
            }
        })
    }
}

#[derive(Default)]
pub struct Planner {
    turn: Turns,
    pending: HashMap<u32, Segment>,
    turns: HashMap<u32, u32>,
    pairs: HashMap<(bool, u32), VecDeque<usize>>,
    nodes: Vec<Node>,
    before: HashMap<usize, Node>,
}

impl Planner {
    pub fn push(&mut self, r: Row) -> Result<(), crate::Error> {
        let Self {
            turn,
            pending,
            turns,
            pairs,
            nodes,
            before,
        } = self;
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
            Kind::Context | Kind::Compact | Kind::Abort | Kind::Error | Kind::Message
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
        Ok(())
    }

    /// Late model steps precede the first tool in their segment. Emit in
    /// order without allocating a second vector of all trajectory nodes.
    pub fn finish(self) -> impl Iterator<Item = Node> {
        let mut before = self.before;
        self.nodes
            .into_iter()
            .enumerate()
            .flat_map(move |(i, node)| before.remove(&i).into_iter().chain(std::iter::once(node)))
    }
}

pub fn plan(rows: Vec<Row>) -> Result<Vec<Node>, crate::Error> {
    let mut planner = Planner::default();
    for row in rows {
        planner.push(row)?;
    }
    Ok(planner.finish().collect())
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
