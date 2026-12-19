//! Resolve file access before hiding uninteresting commands. Preserve the
//! source reference of the first process event for partial parse notices.
use super::{Collector, Context, Error, Read, command};
use command::shell::{Analysis, Batch, Input, Step, Syntax};
use serde::Serialize;
use std::collections::VecDeque;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellNotice {
    pub id: String,
    pub severity: &'static str,
    pub code: &'static str,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_ref: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub process_id: Option<String>,
}

struct Process {
    id: String,
    direct: bool,
    context: Context,
    first: u32,
}

#[derive(Default)]
pub struct ShellAudit {
    batch: Batch,
    pending: VecDeque<Process>,
    notices: Vec<ShellNotice>,
    incomplete: usize,
}

impl ShellAudit {
    pub fn has_processes(&self) -> bool {
        !self.pending.is_empty()
    }

    pub(crate) fn push(&mut self, input: Input, context: Context, first: u32) -> Result<(), Error> {
        let process = Process {
            id: input.id.clone(),
            direct: input.direct,
            context,
            first,
        };
        self.batch.push(input)?;
        self.pending.push_back(process);
        Ok(())
    }
    pub fn step(&mut self, files: &mut Collector, syntax: Option<Syntax>) -> Result<Step, Error> {
        let mut step = self.batch.step(syntax)?;
        if let Step::Ready(analysis) = &mut step {
            let process = self.pending.pop_front().ok_or(Error::Limit)?;
            files.collect_shell(&process, analysis);
            let visible = files.visible.get_or_insert_default();
            if !analysis.commands.is_empty() {
                visible.observe(process.context.status, analysis.commands.len());
                if analysis.status != "complete" {
                    self.notice(process, analysis);
                }
            }
        }
        Ok(step)
    }
    fn notice(&mut self, process: Process, analysis: &Analysis) {
        self.incomplete += 1;
        if self.incomplete > 20 {
            return;
        }
        let (severity, code) = if analysis.status == "opaque" {
            ("warning", "SHELL_PARSE_OPAQUE")
        } else if analysis.structural_issue.is_some() {
            ("warning", "SHELL_STRUCTURE_ERROR")
        } else {
            ("info", "SHELL_PARSE_FALLBACK")
        };
        let mut message = analysis.notes.join("；");
        if message.is_empty() {
            message.push_str("Shell 脚本只能部分解析")
        }
        self.notices.push(ShellNotice {
            id: format!("diagnostic-shell-{}", process.id),
            severity,
            code,
            message,
            source_ref: Some(process.first),
            process_id: Some(process.id),
        });
    }
    pub fn finish(mut self) -> Result<Vec<ShellNotice>, Error> {
        if !self.pending.is_empty() {
            return Err(Error::Limit);
        }
        if self.incomplete > 20 {
            self.notices.push(ShellNotice {
                id: "diagnostic-shell-overflow".into(),
                severity: "info",
                code: "SHELL_DIAGNOSTIC_SUMMARY",
                message: format!("另有 {} 个 Shell 批次只能部分解析", self.incomplete - 20),
                source_ref: None,
                process_id: None,
            })
        }
        Ok(self.notices)
    }
}

impl Collector {
    fn collect_shell(&mut self, process: &Process, analysis: &mut Analysis) {
        analysis.commands.retain(|item| {
            let name = &item.normalized_name;
            let flags = command::classify(&command::shell::normalize(name));
            if flags.search {
                self.report.search_operations += 1;
            } else if flags.read {
                self.report.read_operations += 1;
                self.shell_reads.push(Read {
                    id: item.id.clone(),
                    cwd: process.context.cwd.as_deref().map(str::to_owned),
                    command: Some(name.clone()),
                    args: vec![],
                    script: Some((
                        item.raw.clone(),
                        analysis.dialect.name().to_owned(),
                        process.direct,
                    )),
                });
                self.sources
                    .push((item.id.clone(), process.context.clone()));
            }
            command::visible(name, item.category)
        });
    }
}
