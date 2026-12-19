//! Per-input scalar store. A helper parse suspends a read-only attempt;
//! successful completion is the only point at which writes are committed.
use super::{
    ast::{Layout, Op, Program, Tree},
    eval::{Evaluation, Execution, MAX_EXPANSION, Stop},
    values::{Fields, Value, units},
};
use crate::Error;
use indexmap::IndexMap;
use serde::Serialize;
use std::rc::Rc;

const MAX_KEYS: usize = 128;
const MAX_UNITS: usize = 1024 * 1024;
pub(super) const MAX_HELPER: usize = 16 * 1024;
pub(super) type Helpers = IndexMap<Rc<str>, Option<Rc<Program>>>;

#[derive(Clone, Default)]
pub(super) struct Store {
    data: Fields,
    size: usize,
}
fn cost(key: &str, value: &Value) -> usize {
    units(key) + value.pattern().map_or(1, units)
}
impl Store {
    fn bind_session(&mut self, sequence: u32, done: &Execution) {
        // A shared result does not identify any one child. A subsequent
        // write_stdin may pass on an already established dependency.
        for value in self.data.values_mut() {
            if !matches!(value, Value::SessionRef(0)) {
                continue;
            }
            *value = match done.calls.as_slice() {
                [c] if sequence != 0 && c.name.as_ref() == "exec_command" => {
                    Value::SessionRef(sequence)
                }
                [c] if sequence != 0 && c.name.as_ref() == "write_stdin" => match c.target() {
                    crate::audit::handles::Target::Source(seq) => Value::SessionRef(seq),
                    _ => Value::Unknown,
                },
                _ => Value::Unknown,
            }
        }
    }

    pub fn invalidate_prefix(&mut self, prefix: &str) {
        self.data.retain(|key, value| {
            if key.starts_with(prefix) {
                self.size -= cost(key, value);
                false
            } else {
                true
            }
        });
    }

    pub fn load(&mut self, key: &Value) -> Value {
        let Some(key) = key.key() else {
            return Value::Unknown;
        };
        let Some(index) = self.data.get_index_of(key) else {
            return Value::Unknown;
        };
        let value = self.data[index].clone();
        self.data.move_index(index, self.data.len() - 1);
        value
    }
    pub fn write(&mut self, key: &Value, value: &Value) {
        let Value::Text(key) = key else {
            *self = Self::default();
            return;
        };
        if let Some(old) = self.data.shift_remove(key.as_ref()) {
            self.size -= cost(key, &old)
        }
        if !matches!(
            value,
            Value::Null
                | Value::Bool(_)
                | Value::Number(_)
                | Value::Text(_)
                | Value::Pattern(_)
                | Value::SessionRef(_)
        ) {
            return;
        }
        let size = cost(key, value);
        if units(key) > 256 || size > MAX_UNITS {
            return;
        }
        while self.data.len() >= MAX_KEYS || self.size + size > MAX_UNITS {
            let Some((name, item)) = self.data.shift_remove_index(0) else {
                break;
            };
            self.size -= cost(&name, &item);
        }
        self.data.insert(key.clone(), value.clone());
        self.size += size;
    }
}

pub enum Request {
    Schema,
    // Original source, parsed nodes, diagnostics, provisional snapshot.
    Begin(String, Tree, bool, bool),
    Helper(Option<Tree>),
    Invalidate,
    Failure(&'static str),
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum Reply {
    Schema(Layout),
    Done(Execution),
    Parse { parse: Rc<str> },
    Empty,
}

struct Attempt {
    main: Rc<Program>,
    diagnostics: bool,
    provisional: bool,
    requested: Rc<str>,
    helpers: Helpers,
    retries: usize,
}

#[derive(Default)]
pub struct Decoder {
    store: Store,
    helpers: Helpers,
    pending: Option<Attempt>,
}

impl Decoder {
    pub fn request(&mut self, request: Request) -> Result<Reply, Error> {
        self.request_at(request, 0)
    }

    /// Sequence numbers are local to one input. The standalone decoder
    /// has no result stream, so it cannot bind a runtime process.
    pub fn request_at(&mut self, request: Request, sequence: u32) -> Result<Reply, Error> {
        let mut attempt = match request {
            Request::Failure(diagnostic) => {
                self.pending = None;
                return Ok(Reply::Done(Execution {
                    diagnostics: vec![diagnostic.to_owned()],
                    ..Execution::default()
                }));
            }
            Request::Schema => return Ok(Reply::Schema(Op::LAYOUT)),
            Request::Invalidate => {
                *self = Self::default();
                return Ok(Reply::Empty);
            }
            Request::Begin(source, tree, diagnostics, provisional) => {
                self.pending = None;
                let main = tree.program(source.into()).ok_or(Error::Limit)?;
                Attempt {
                    main,
                    diagnostics,
                    provisional,
                    requested: "".into(),
                    helpers: self.helpers.clone(),
                    retries: 0,
                }
            }
            Request::Helper(tree) => {
                let mut prior = self.pending.take().ok_or(Error::Limit)?;
                let source = prior.requested.clone();
                let parsed = tree
                    .and_then(|t| t.program(format!("({source}\n)").into()))
                    .filter(|p| p.helper().is_some());
                // Cache grammar only, never captured scopes or tool outputs.
                if self.helpers.len() >= 16 {
                    self.helpers.clear()
                }
                self.helpers.insert(source.clone(), parsed.clone());
                prior.helpers.insert(source, parsed);
                prior.retries += 1;
                prior
            }
        };
        let mut store = self.store.clone();
        let outcome =
            Evaluation::new(&attempt.main, &mut store, &attempt.helpers).run(attempt.diagnostics);
        match outcome {
            Ok(done) => {
                if !attempt.provisional {
                    store.bind_session(sequence, &done);
                    self.store = store;
                }
                Ok(Reply::Done(done))
            }
            Err(Stop::Parse(parse)) if attempt.retries < MAX_EXPANSION => {
                attempt.requested = parse.clone();
                self.pending = Some(attempt);
                Ok(Reply::Parse { parse })
            }
            Err(_) => {
                if !attempt.provisional && attempt.main.source.contains("store") {
                    self.store = Store::default()
                }
                Ok(Reply::Done(Execution::limit()))
            }
        }
    }
}
