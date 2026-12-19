//! Assemble command trees in source order. Tree-sitter supplies only the
//! ranges of command nodes, their names and a shared table of ancestors.
use super::{Command, Script, recover};
use crate::{
    Error,
    audit::command::{dialect::Dialect, summary},
    text::{Offsets, space, units},
};
use serde::{Deserialize, Serialize};
use std::rc::Rc;

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "CommandContext"))]
#[derive(Clone, Copy, Default, Serialize, Debug)]
#[serde(rename_all = "camelCase")]
struct Context {
    in_loop: bool,
    conditional: bool,
    in_pipeline: bool,
}

impl Context {
    fn enter(mut self, kind: &str, count: usize) -> Self {
        match kind {
            "for_statement" | "foreach_statement" | "while_statement" | "do_statement"
            | "until_statement" | "for_stmt" => self.in_loop = true,
            "if_statement"
            | "switch_statement"
            | "case_statement"
            | "conditional_expression"
            | "if_stmt"
            | "else_clause"
            | "cond_exec"
            | "try_statement" => self.conditional = true,
            "pipeline" | "pipe_stmt" if count > 1 => self.in_pipeline = true,
            _ => {}
        }
        self
    }
}

#[derive(Deserialize)]
pub struct Node(pub usize, pub usize, pub Option<String>, pub Option<usize>);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Syntax {
    Nodes(Vec<Node>, Vec<(String, Option<usize>)>),
    Errors(usize),
    Unavailable(String),
    Missing,
}

// An ancestor is emitted before its descendants. Count commands bottom-up
// once, then propagate loop, condition and pipeline flags top-down.
fn contexts(
    nodes: &[Node],
    parents: &[(String, Option<usize>)],
    inherited: Context,
) -> Result<Vec<Context>, Error> {
    let mut counts = vec![0; parents.len()];
    for node in nodes {
        if let Some(i) = node.3 {
            *counts.get_mut(i).ok_or(Error::Limit)? += 1;
        }
    }
    for (i, (_, parent)) in parents.iter().enumerate().rev() {
        if let Some(p) = *parent {
            if p >= i {
                return Err(Error::Limit);
            }
            counts[p] += counts[i]
        }
    }
    let mut flags = Vec::with_capacity(parents.len());
    for ((kind, parent), count) in parents.iter().zip(counts) {
        let prior = parent.map_or(inherited, |p| flags[p]);
        flags.push(prior.enter(kind, count))
    }
    Ok(flags)
}

pub(super) enum Request {
    Begin {
        id: String,
        source: Rc<str>,
        label: Dialect,
        parser: Dialect,
        tree: Option<Syntax>,
        direct: bool,
        argv: Option<Vec<String>>,
    },
    Resume(Syntax),
}

pub(super) enum Answer {
    Parse { source: Rc<str>, dialect: Dialect },
    Done(Analysis),
}

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "ParsedCommand", optional_fields)
)]
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Parsed {
    pub(crate) id: String,
    name: String,
    pub(crate) normalized_name: String,
    subcommand: Option<String>,
    #[cfg_attr(
        feature = "bindings",
        ts(
            type = "'git' | 'docker' | 'package' | 'build' | 'runtime' | 'search' | 'file' | 'network' | 'system' | 'other'"
        )
    )]
    pub(crate) category: &'static str,
    summary: String,
    pub(crate) raw: String,
    start: usize,
    end: usize,
    depth: usize,
    pub(crate) parent_id: Option<Rc<str>>,
    #[cfg_attr(feature = "bindings", ts(type = "'confirmed' | 'partial'"))]
    confidence: &'static str,
    #[serde(flatten)]
    context: Context,
}

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "ShellAnalysis", optional_fields)
)]
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Analysis {
    pub(crate) dialect: Dialect,
    #[cfg_attr(feature = "bindings", ts(type = "'complete' | 'partial' | 'opaque'"))]
    pub(crate) status: &'static str,
    pub(crate) commands: Vec<Parsed>,
    pub(crate) error_count: usize,
    pub(crate) structural_issue: Option<&'static str>,
    pub(crate) notes: Vec<String>,
}

#[derive(Clone)]
struct Level {
    depth: usize,
    parent: Option<Rc<str>>,
    context: Context,
}
impl Level {
    fn root() -> Self {
        Self {
            depth: 0,
            parent: None,
            context: Context::default(),
        }
    }
}
struct Input {
    source: Rc<str>,
    dialect: Dialect,
    level: Level,
}
struct Item {
    command: Command,
    raw: String,
    start: usize,
    end: usize,
    level: Level,
    partial: bool,
}

struct Process {
    id: String,
    original: Rc<str>,
    direct: bool,
    result: Analysis,
    pending: Vec<Item>,
    next: Option<Input>,
    size: usize,
}

impl Process {
    fn new(id: String, source: Rc<str>, label: Dialect, direct: bool) -> Self {
        Self {
            id,
            original: source,
            direct,
            result: Analysis {
                dialect: if direct { Dialect::Generic } else { label },
                status: "complete",
                commands: vec![],
                error_count: 0,
                structural_issue: None,
                notes: vec![],
            },
            pending: vec![],
            next: None,
            size: 0,
        }
    }
    fn direct(&mut self, argv: Option<Vec<String>>, fallback: bool) {
        let dialect = if self.result.dialect == Dialect::Generic {
            Dialect::Bash
        } else {
            self.result.dialect
        };
        let parsed = Script {
            source: if argv.as_ref().is_some_and(|v| !v.is_empty()) {
                String::new()
            } else {
                self.original.to_string()
            },
            dialect: dialect.name().into(),
            name: None,
            argv,
            direct: true,
            nested: !fallback,
        }
        .analyze();
        if let Some(command) = parsed {
            self.pending.push(Item {
                command,
                raw: self.original.to_string(),
                start: 0,
                end: units(&self.original),
                level: Level::root(),
                partial: fallback,
            });
        } else {
            self.result.status = "opaque";
            self.result.error_count = 1;
            if !fallback {
                self.result.notes.push("直接执行参数为空".into());
            }
        }
    }
    fn unavailable(&mut self, cause: String) {
        self.pending.clear();
        let result = &mut self.result;
        result.commands.truncate(usize::from(self.direct));
        result.structural_issue = None;
        result.error_count = 1;
        result.notes.clear();
        result.status = "partial";
        if self.direct {
            result
                .notes
                .push(format!("嵌套 Shell AST 解析不可用：{cause}"));
        } else {
            result.notes.push(format!("Shell AST 解析不可用：{cause}"));
            if self
                .original
                .contains(['\r', '\n', ';', '|', '&', '{', '}', '(', ')'])
            {
                result.status = "opaque";
            } else {
                self.direct(None, true);
            }
        }
    }

    fn ingest(&mut self, input: Input, tree: Syntax) -> Result<(), Error> {
        let Input {
            source,
            dialect,
            level,
        } = input;
        let offsets = Offsets::new(&source);
        let dialect = dialect.name();
        let result = &mut self.result;
        let from = self.pending.len();
        match tree {
            Syntax::Unavailable(error) => self.unavailable(error),
            Syntax::Missing => {
                result.error_count += 1;
                result.notes.push("Shell 语法树生成失败".into());
            }
            Syntax::Errors(count) => {
                let recovery = recover(&source, dialect);
                result.error_count = result.error_count.saturating_add(count.max(1));
                result.structural_issue = result.structural_issue.or(recovery.issue);
                result.notes.push(match recovery.issue {
                    Some(issue) => format!("{dialect} 脚本结构异常：{issue}"),
                    None => format!("{dialect} 语法包未覆盖部分写法，已用安全分词补充已知命令"),
                });
                for f in recovery.fragments {
                    let mut child = level.clone();
                    child.context.in_pipeline |= f.pipeline;
                    self.pending.push(Item {
                        raw: offsets
                            .slice(&source, f.start, f.end)
                            .ok_or(Error::Limit)?
                            .trim_matches(space)
                            .into(),
                        level: child,
                        partial: recovery.issue.is_some(),
                        start: f.start,
                        end: f.end,
                        command: f.command,
                    });
                }
                self.pending[from..].reverse();
            }
            Syntax::Nodes(mut nodes, parents) => {
                let contexts = contexts(&nodes, &parents, level.context)?;
                nodes.sort_by_key(|node| node.0);
                for Node(start, end, name, parent) in nodes.into_iter().rev() {
                    let raw = offsets
                        .slice(&source, start, end)
                        .ok_or(Error::Limit)?
                        .trim_matches(space);
                    self.size = self.size.saturating_add(raw.len());
                    if self.size > 64 * 1024 * 1024 {
                        return Err(Error::Limit);
                    }
                    let command = Script {
                        source: raw.into(),
                        dialect: dialect.into(),
                        name,
                        direct: false,
                        argv: None,
                        nested: level.depth < 3,
                    }
                    .analyze();
                    if let Some(command) = command {
                        let mut child = level.clone();
                        if let Some(i) = parent {
                            child.context = contexts[i]
                        }
                        self.pending.push(Item {
                            partial: command.dynamic,
                            command,
                            raw: raw.to_owned(),
                            start,
                            end,
                            level: child,
                        });
                    }
                }
            }
        }
        Ok(())
    }
    fn advance(&mut self) -> Result<Option<Answer>, Error> {
        let commands = &mut self.result.commands;
        while let Some(item) = self.pending.pop() {
            let Item {
                command,
                raw,
                start,
                end,
                level,
                partial,
            } = item;
            let id = format!("{}:command:{}", self.id, commands.len());
            self.size = self
                .size
                .saturating_add(id.len() + level.parent.as_ref().map_or(0, |p| p.len()));
            if self.size > 128 * 1024 * 1024 {
                return Err(Error::Limit);
            }
            let label = if command.dynamic {
                "运行动态命令".into()
            } else {
                summary(&command.normalized_name, command.subcommand.as_deref())
            };
            let nested = command.nested;
            commands.push(Parsed {
                id,
                name: command.name,
                normalized_name: command.normalized_name,
                subcommand: command.subcommand,
                category: command.category,
                summary: label,
                raw,
                start,
                end,
                depth: level.depth,
                parent_id: level.parent,
                confidence: if partial { "partial" } else { "confirmed" },
                context: level.context,
            });
            if let Some(child) = nested {
                let source: Rc<str> = child.source.into();
                let dialect = Dialect::hint(child.dialect).ok_or(Error::Limit)?;
                self.next = Some(Input {
                    source: source.clone(),
                    dialect,
                    level: Level {
                        depth: level.depth + 1,
                        parent: Some(Rc::from(commands.last().unwrap().id.as_str())),
                        context: level.context,
                    },
                });
                return Ok(Some(Answer::Parse { source, dialect }));
            }
        }
        Ok(None)
    }
}

#[derive(Default)]
pub(super) struct Job(Option<Process>);
impl Job {
    pub fn request(&mut self, request: Request) -> Result<Answer, Error> {
        let mut process = match request {
            Request::Begin {
                id,
                source,
                parser,
                label,
                direct,
                argv,
                tree,
            } => {
                self.0 = None;
                let mut p = Process::new(id, source.clone(), label, direct);
                if direct {
                    p.direct(argv, false)
                } else {
                    p.ingest(
                        Input {
                            source,
                            dialect: parser,
                            level: Level::root(),
                        },
                        tree.ok_or(Error::Limit)?,
                    )?;
                }
                p
            }
            Request::Resume(tree) => {
                let mut p = self.0.take().ok_or(Error::Limit)?;
                let pending = p.next.take().ok_or(Error::Limit)?;
                p.ingest(pending, tree)?;
                p
            }
        };
        if let Some(answer) = process.advance()? {
            self.0 = Some(process);
            return Ok(answer);
        }
        let mut result = process.result;
        if result.error_count > 0 && result.status == "complete" {
            result.status = "partial";
        }
        let mut seen = std::collections::HashSet::new();
        result.notes.retain(|note| seen.insert(note.clone()));
        Ok(Answer::Done(result))
    }
}
