//! Drive both native and browser grammars with the same session dialect
//! plan. One answer can request another syntax tree for a nested command.
use super::{
    Analysis, Syntax,
    session::{Answer, Job, Request},
};
use crate::{
    Error,
    audit::command::dialect::{Dialect, Plan},
    text::units,
};
use serde::Deserialize;
use std::{
    collections::{HashMap, VecDeque},
    rc::Rc,
};

#[derive(Deserialize)]
pub struct Input {
    pub id: String,
    pub source: Rc<str>,
    pub hint: Option<String>,
    pub direct: bool,
    pub argv: Option<Vec<String>>,
}

pub enum Step {
    Parse {
        source: Rc<str>,
        dialect: Dialect,
        nested: bool,
    },
    Ready(Analysis),
    End,
}

type Key = (Dialect, Dialect, Rc<str>);
struct Active {
    input: Input,
    label: Dialect,
    parser: Dialect,
    key: Option<Key>,
    nested: bool,
}

#[derive(Default)]
pub struct Batch {
    plan: Plan,
    inputs: VecDeque<Input>,
    choices: Option<std::vec::IntoIter<(Dialect, Dialect)>>,
    active: Option<Active>,
    job: Job,
    // Only successful, short analyses in this batch can be shared.
    completed: HashMap<Key, (String, Analysis)>,
}

impl Batch {
    pub fn push(&mut self, mut input: Input) -> Result<(), Error> {
        if self.choices.is_some() {
            return Err(Error::Limit);
        }
        self.plan
            .push(&input.source, input.hint.take().as_deref())?;
        self.inputs.push_back(input);
        Ok(())
    }

    /// Start the next command with None. Supply exactly one grammar
    /// response for every Parse. Commands complete in input order.
    pub fn step(&mut self, syntax: Option<Syntax>) -> Result<Step, Error> {
        let mut active = if let Some(active) = self.active.take() {
            if syntax.is_none() {
                return Err(Error::Limit);
            }
            active
        } else {
            if syntax.is_some() {
                return Err(Error::Limit);
            }
            let choices = self
                .choices
                .get_or_insert_with(|| std::mem::take(&mut self.plan).finish().into_iter());
            let Some(input) = self.inputs.pop_front() else {
                self.completed.clear();
                return Ok(Step::End);
            };
            let (label, parser) = choices.next().ok_or(Error::Limit)?;
            let key = (!input.direct && units(&input.source) <= 4096)
                .then(|| (label, parser, input.source.clone()));
            if let Some((old, result)) = key.as_ref().and_then(|k| self.completed.get(k)) {
                let mut result = result.clone();
                let rebase = |s: &str| format!("{}{}", input.id, &s[old.len()..]);
                for command in &mut result.commands {
                    command.id = rebase(&command.id);
                    command.parent_id = command.parent_id.as_ref().map(|id| rebase(id).into());
                }
                return Ok(Step::Ready(result));
            }
            let active = Active {
                input,
                label,
                parser,
                key,
                nested: false,
            };
            if !active.input.direct {
                let source = active.input.source.clone();
                self.active = Some(active);
                return Ok(Step::Parse {
                    source,
                    dialect: parser,
                    nested: false,
                });
            }
            active
        };
        let request = if active.nested {
            Request::Resume(syntax.ok_or(Error::Limit)?)
        } else {
            Request::Begin {
                id: active.input.id.clone(),
                source: active.input.source.clone(),
                parser: active.parser,
                label: active.label,
                tree: syntax,
                direct: active.input.direct,
                argv: active.input.argv.take(),
            }
        };
        match self.job.request(request)? {
            Answer::Parse { source, dialect } => {
                active.nested = true;
                self.active = Some(active);
                Ok(Step::Parse {
                    source,
                    dialect,
                    nested: true,
                })
            }
            Answer::Done(result) => {
                if let Some(key) = active.key
                    && result.error_count == 0
                    && result.commands.len() <= 32
                {
                    if self.completed.len() == 512 {
                        self.completed.clear()
                    }
                    self.completed
                        .insert(key, (active.input.id, result.clone()));
                }
                Ok(Step::Ready(result))
            }
        }
    }
}
