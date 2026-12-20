//! Build compact join facts in physical order, without transferring an
//! intermediate graph or a second copy of tool results to the host.
use super::{Body, Descriptor, Journal, Kind as Trace, Text};
use crate::audit::{exec::Print, results::ResultData};
use crate::{
    Error,
    audit::{
        handles::Target,
        results::Identifiers,
        tools::{Call, Fact, Graph, Handle, Id, Kind, Marker, Role, Row, Status, link_pages},
    },
};
use indexmap::IndexSet;
use std::collections::HashMap;

#[derive(Default)]
struct Names(IndexSet<Text>);
impl Names {
    fn id(&mut self, key: Option<&str>) -> Option<Id> {
        let name = key.filter(|s| !s.is_empty())?;
        let index = self
            .0
            .get_index_of(name)
            .unwrap_or_else(|| self.0.insert_full(Text::from(name)).0);
        Some(index as Id + 1)
    }
    fn handle(&mut self, ids: &Identifiers) -> Handle {
        Handle {
            unresolved: false,
            source: None,
            session: self.id(ids.session_id.as_deref()),
            cell: self.id(ids.cell_id.as_deref()),
            sessions: ids
                .sessions
                .iter()
                .filter_map(|s| self.id(Some(s)))
                .collect(),
        }
    }
    fn call(&mut self, d: &Descriptor) -> Call {
        let mut handle = Handle::default();
        match &d.target {
            Target::Implicit => {}
            Target::Unresolved => handle.unresolved = true,
            Target::Source(seq) => handle.source = Some(*seq),
            Target::Session(id) => handle.session = self.id(Some(id)),
            Target::Cell(id) => handle.cell = self.id(Some(id)),
        }
        Call {
            id: self.id(d.call_id.as_deref()).unwrap_or(0),
            name: d.name.clone(),
            process: d.command.is_some(),
            handle,
        }
    }
}
fn fact(kind: Kind, seq: Row) -> Fact {
    Fact {
        kind,
        seq,
        turn: None,
        at: None,
        call: Call::default(),
        children: vec![],
        status: Status::Pending,
        duration: None,
        synthetic: false,
        script_only: false,
        terminal_process: false,
        exit_code: None,
        wrapper: None,
        usage: None,
    }
}

impl Journal {
    fn resolve_prints(&mut self) {
        if !self
            .rows
            .iter()
            .any(|row| matches!(&row.body, Body::Output(_, data, _) if data.has_json()))
        {
            return;
        }
        fn apply(data: &mut ResultData, print: Print, cells: &mut HashMap<String, Print>) {
            if let Some(cell) = &data.ids.cell_id {
                cells.insert(cell.clone(), print);
            }
            data.resolve(print);
        }
        let mut cells = HashMap::new();
        let mut calls = HashMap::new();
        let mut early: HashMap<&str, Vec<&mut ResultData>> = HashMap::new();
        for row in &mut self.rows {
            match &mut row.body {
                Body::Call(d) => {
                    let Some(id) = d.call_id.as_deref() else {
                        continue;
                    };
                    let print = match &d.target {
                        Target::Cell(cell) if d.name == "wait" => {
                            cells.get(cell).copied().unwrap_or(Print::Other)
                        }
                        _ => d.print,
                    };
                    calls.insert(id, print);
                    for data in early.remove(id).unwrap_or_default() {
                        apply(data, print, &mut cells);
                    }
                }
                Body::Output(id, data, _) if data.has_json() || data.ids.cell_id.is_some() => {
                    if let Some(&print) = calls.get(id.as_ref()) {
                        apply(data, print, &mut cells);
                    } else {
                        early.entry(id).or_default().push(data);
                    }
                }
                _ => {}
            }
        }
        for data in early.into_values().flatten() {
            data.resolve(Print::Other);
        }
    }

    pub(super) fn join(&mut self) -> Result<Graph, Error> {
        if !self.bodies.is_empty() || self.pending.is_some() {
            return Err(Error::Limit);
        }
        self.resolve_prints();
        let mut names = Names::default();
        let mut session_cwd = None;
        let mut cwd = None;
        let mut turn = None;
        let mut steps = self.samples.iter().peekable();
        let mut facts = vec![];
        let mut markers = vec![];
        for (i, row) in self.rows.iter_mut().enumerate() {
            let seq = (i + 1) as Row;
            let mut mark = |role, turn: &Option<Text>| {
                markers.push(Marker(seq, names.id(turn.as_deref()), role))
            };
            if matches!(row.body, Body::Boundary(Trace::Start | Trace::Context))
                && row.turn.is_some()
                && row.turn != turn
            {
                turn = row.turn.clone();
                cwd = session_cwd.clone();
            }
            match &row.body {
                Body::Metadata => {
                    if row.cwd.is_some() {
                        session_cwd = row.cwd.clone();
                        cwd = session_cwd.clone();
                    }
                }
                Body::Boundary(Trace::Context) => {
                    if row.cwd.is_some() {
                        cwd = row.cwd.clone();
                    }
                    if row.timestamp.is_some() {
                        mark(Role::Start, &turn);
                    }
                }
                Body::Boundary(Trace::Start) => {
                    if row.started.is_some() || row.timestamp.is_some() {
                        mark(Role::Start, &turn);
                    }
                }
                Body::Boundary(Trace::Abort) => facts.push(Fact {
                    turn: names.id(row.turn.as_deref().or(turn.as_deref())),
                    ..fact(Kind::Abort, seq)
                }),
                Body::Reasoning => mark(Role::Reasoning, &turn),
                Body::Message(m) => match m.role.as_deref() {
                    Some("user") if row.timestamp.is_some() => mark(Role::User, &turn),
                    Some("assistant") if !m.mirror => mark(Role::Assistant, &turn),
                    _ => {}
                },
                Body::Call(d) => {
                    row.scope = turn.clone();
                    row.cwd = cwd.clone();
                    facts.push(Fact {
                        turn: names.id(turn.as_deref()),
                        at: row.at,
                        call: names.call(d),
                        children: d.children.iter().map(|c| names.call(c)).collect(),
                        synthetic: d.synthetic,
                        ..fact(Kind::Call, seq)
                    });
                }
                Body::Web(d, status) => {
                    row.scope = turn.clone();
                    facts.push(Fact {
                        turn: names.id(turn.as_deref()),
                        at: row.at,
                        call: names.call(d),
                        status: *status,
                        ..fact(Kind::Web, seq)
                    })
                }
                Body::FileChange => {
                    row.cwd = if row.turn.is_some() && turn.is_some() && row.turn != turn {
                        session_cwd.clone()
                    } else {
                        cwd.clone()
                    };
                }
                Body::End(d, status) => {
                    row.scope = row.turn.clone().or_else(|| turn.clone());
                    row.cwd = cwd.clone();
                    facts.push(Fact {
                        turn: names.id(row.scope.as_deref()),
                        at: row.at,
                        call: names.call(d),
                        status: *status,
                        duration: row.duration,
                        ..fact(Kind::End, seq)
                    });
                }
                Body::ProcessEnd(id) => facts.push(Fact {
                    turn: names.id(row.turn.as_deref()),
                    call: Call {
                        handle: Handle {
                            session: names.id(Some(id)),
                            ..Handle::default()
                        },
                        ..Call::default()
                    },
                    ..fact(Kind::ProcessEnd, seq)
                }),
                Body::Output(id, data, synthetic) => {
                    facts.push(Fact {
                        call: Call {
                            id: names.id(Some(id)).unwrap_or(0),
                            handle: names.handle(&data.ids),
                            ..Call::default()
                        },
                        at: row.at,
                        duration: row.duration,
                        status: data.status,
                        script_only: data.script_only,
                        terminal_process: data.terminal_process(),
                        exit_code: data.exit_code,
                        wrapper: data.wrapper_status(),
                        synthetic: *synthetic,
                        ..fact(Kind::Result, seq)
                    });
                }
                _ => {}
            }
            if let Some(step) = steps.next_if(|step| step.seq == seq) {
                row.scope = step.turn.clone().or_else(|| turn.clone());
                facts.push(Fact {
                    turn: names.id(row.scope.as_deref()),
                    usage: Some((
                        step.usage.output,
                        step.usage.reasoning_output,
                        step.timestamp.is_some(),
                    )),
                    ..fact(Kind::Request, seq)
                })
            }
        }
        drop(names);
        link_pages(&[facts], markers, |graph| self.mcp.apply(&self.rows, graph))
    }
}
