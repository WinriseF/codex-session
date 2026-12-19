//! Optional native Tree-sitter frontend. Match the browser's UTF-16
//! offsets and send only grammar facts to the shared command interpreter.
//! Never start a shell, expand a variable or follow a working directory.
use crate::Error;
pub use codex_session_core::audit::{
    command::shell::{Analysis, Input},
    files::evidence::ShellNotice,
};
use codex_session_core::{
    Error as CoreError,
    audit::{
        command::{
            dialect::Dialect,
            shell::{Batch, Node, Step, Syntax},
        },
        files::evidence::Collector,
        tools::detail::Report as DetailReport,
    },
};
use std::{collections::HashMap, ops::ControlFlow};
use tree_sitter::{ParseOptions, Parser, Tree};

/// One analysis per raw process, including entries with no visible command.
/// File operations are collected before command visibility is applied.
#[derive(serde::Serialize)]
pub struct Report {
    pub analyses: Vec<Analysis>,
    pub diagnostics: Vec<ShellNotice>,
}

/// Analyze caller-supplied scripts, without applying the detail view's
/// visibility filter. Only commands in this invocation share a dialect.
pub fn analyze(inputs: impl IntoIterator<Item = Input>) -> Result<Vec<Analysis>, Error> {
    let mut batch = Batch::default();
    for input in inputs {
        batch.push(input)?;
    }
    drive(|tree| batch.step(tree), || ControlFlow::Continue(()))
}

pub(crate) fn inspect(
    report: &DetailReport,
    files: &mut Collector,
    progress: impl FnMut() -> ControlFlow<()>,
) -> Result<Report, Error> {
    let mut job = report.shell()?;
    let analyses = drive(|tree| job.step(files, tree), progress)?;
    Ok(Report {
        analyses,
        diagnostics: job.finish()?,
    })
}

fn drive(
    mut step: impl FnMut(Option<Syntax>) -> Result<Step, CoreError>,
    mut progress: impl FnMut() -> ControlFlow<()>,
) -> Result<Vec<Analysis>, Error> {
    let mut output = Vec::new();
    let mut frontend = Frontend::default();
    let mut syntax = None;
    loop {
        if progress().is_break() {
            return Err(Error::Cancelled);
        }
        match step(syntax.take())? {
            Step::Ready(value) => output.push(value),
            Step::Parse {
                source, dialect, ..
            } => syntax = Some(frontend.parse(&source, dialect)?),
            Step::End => return Ok(output),
        }
    }
}

#[derive(Default)]
struct Frontend {
    parsers: HashMap<Dialect, Parser>,
    utf16: Vec<u16>,
}

impl Frontend {
    fn parse(&mut self, source: &str, dialect: Dialect) -> Result<Syntax, CoreError> {
        // Tree-sitter's native interface takes offsets in bytes. Keep the
        // length bounded before forming the UTF-16 slice, including for
        // entirely non-ASCII or deeply nested untrusted commands.
        const MAX_UNITS: usize = 4 * 1024 * 1024;
        if source.len() > 3 * MAX_UNITS {
            return Err(CoreError::Limit);
        }
        self.utf16.clear();
        self.utf16.extend(source.encode_utf16().take(MAX_UNITS + 1));
        if self.utf16.len() > MAX_UNITS {
            return Err(CoreError::Limit);
        }
        let language = match dialect {
            Dialect::PowerShell => tree_sitter_pwsh::LANGUAGE,
            Dialect::Bash => tree_sitter_bash::LANGUAGE,
            Dialect::Cmd => tree_sitter_batch::LANGUAGE,
            Dialect::Generic => return Err(CoreError::Limit),
        };
        let parser = self.parsers.entry(dialect).or_default();
        if parser.language().is_none() {
            parser
                .set_language(&language.into())
                .map_err(|_| CoreError::Limit)?;
        }
        let mut budget = 500_000usize;
        let mut progress = |_: &tree_sitter::ParseState| {
            budget = budget.saturating_sub(1);
            if budget == 0 {
                ControlFlow::Break(())
            } else {
                ControlFlow::Continue(())
            }
        };
        let text = &self.utf16;
        let tree = parser.parse_utf16_le_with_options(
            &mut |i, _| text.get(i..).unwrap_or_default(),
            None,
            Some(ParseOptions::new().progress_callback(&mut progress)),
        );
        let Some(tree) = tree else {
            parser.reset();
            return if budget == 0 {
                Err(CoreError::Limit)
            } else {
                Ok(Syntax::Missing)
            };
        };
        project(&tree, text, dialect)
    }
}

fn command_name(node: tree_sitter::Node<'_>, text: &[u16], dialect: Dialect) -> Option<String> {
    let name = match dialect {
        Dialect::Bash => node.child_by_field_name("name"),
        Dialect::PowerShell => node.child_by_field_name("command_name"),
        Dialect::Cmd => node
            .named_children(&mut node.walk())
            .find(|n| n.kind() == "command_name"),
        Dialect::Generic => None,
    }?;
    let part = text.get(name.start_byte() / 2..name.end_byte() / 2)?;
    String::from_utf16(part).ok()
}

// Walk a cursor instead of recursing on the host stack. Record ancestors
// only on a path to a command, and only once even for many siblings.
fn project(tree: &Tree, text: &[u16], dialect: Dialect) -> Result<Syntax, CoreError> {
    let root = tree.root_node();
    if root.descendant_count() > 1_000_000 {
        return Err(CoreError::Limit);
    }
    let damaged = root.has_error();
    let mut errors = 0;
    let mut cursor = tree.walk();
    let mut nodes = Vec::new();
    let mut parents = Vec::new();
    let mut path: Vec<(&str, Option<usize>)> = Vec::new();
    let mut emitted = 0;
    let target = if dialect == Dialect::Cmd {
        "cmd"
    } else {
        "command"
    };
    let mut total = 0;
    'visit: loop {
        let node = cursor.node();
        if damaged {
            errors += usize::from(node.is_error() || node.is_missing());
        } else if node.kind() == target {
            let start = node.start_byte() / 2;
            let end = node.end_byte() / 2;
            total += end - start;
            if total > 64 * 1024 * 1024 || nodes.len() >= 250_000 {
                return Err(CoreError::Limit);
            }
            while emitted < path.len() {
                let parent = if emitted == 0 {
                    None
                } else {
                    path[emitted - 1].1
                };
                let (kind, index) = &mut path[emitted];
                *index = Some(parents.len());
                parents.push((kind.to_string(), parent));
                emitted += 1;
            }
            nodes.push(Node(
                start,
                end,
                command_name(node, text, dialect),
                path.last().and_then(|x| x.1),
            ));
        }
        if cursor.goto_first_child() {
            path.push((node.kind(), None));
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                break 'visit;
            }
            path.pop();
            emitted = emitted.min(path.len());
        }
    }
    if damaged {
        Ok(Syntax::Errors(errors))
    } else {
        Ok(Syntax::Nodes(nodes, parents))
    }
}
