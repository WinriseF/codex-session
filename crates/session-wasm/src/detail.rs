//! Stateful detail task on the same instance as the timeline reader.
//! Headers are registered before any selected bodies for the current page.
use super::write_json;
use codex_session_core::timeline::activity::Log;
use codex_session_core::{
    Error,
    audit::{
        command::shell::{Step, Syntax},
        files::evidence::{Collector, ShellAudit},
        search::directory::Paths,
        tools::detail::{Journal, Report, Stream},
    },
};
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Command {
    Start(usize),
    StartSelection(usize),
    Paths,
    Commands,
    Next,
    Times(Vec<(u32, i64)>),
    Finish(bool),
    Page,
    Files,
}

pub(super) struct Task {
    stream: Option<Stream>,
    report: Option<Report>,
    files: Option<Collector>,
    shell: Option<ShellAudit>,
    pub selective: bool,
    lines: Vec<u64>,
    paths: std::vec::IntoIter<Paths>,
    commands: std::vec::IntoIter<String>,
}

pub(super) fn command(
    task: &mut Option<Box<Task>>,
    log: &mut Log,
    cmd: Command,
    out: &mut Vec<u8>,
) -> Result<(), Error> {
    if let Command::Start(max) | Command::StartSelection(max) = cmd {
        let selective = matches!(cmd, Command::StartSelection(_));
        let stream = if selective {
            Stream::for_selection(max)?
        } else {
            Stream::new(max)?
        };
        *task = Some(Box::new(Task {
            stream: Some(stream),
            report: None,
            files: None,
            shell: None,
            selective,
            lines: vec![],
            paths: Default::default(),
            commands: Default::default(),
        }));
        return Ok(());
    }
    let t = task.as_mut().ok_or(Error::Limit)?;
    match cmd {
        Command::Start(_) | Command::StartSelection(_) => unreachable!(),
        Command::Next => {
            if let Some(script) = t.stream()?.resume(log)? {
                write_json(out, &script);
            }
        }
        Command::Times(times) => {
            let journal = t.journal()?;
            for (seq, at) in times {
                journal.fallback_time(seq, at)?;
            }
        }
        Command::Commands if t.selective => {
            let journal = t.stream.take().ok_or(Error::Limit)?.finish()?;
            t.commands = journal.finish_commands()?.into_iter();
        }
        Command::Paths if t.selective => {
            let journal = t.stream.take().ok_or(Error::Limit)?.finish()?;
            let (lines, shell, files) = journal.finish_paths()?;
            write_json(out, &shell.has_processes());
            t.lines = lines;
            t.shell = Some(shell);
            t.files = Some(files);
        }
        Command::Finish(shell) if !t.selective => {
            let journal = t.stream.take().ok_or(Error::Limit)?.finish()?;
            let (report, summary, files) = journal.finish()?;
            if shell {
                t.shell = Some(report.shell()?);
            }
            t.report = Some(report);
            t.files = Some(files);
            write_json(out, &summary);
        }
        Command::Page if t.selective => {
            if let Some(files) = t.files.take() {
                t.shell.take().ok_or(Error::Limit)?.finish()?;
                t.paths = files.finish()?.into_paths(&t.lines)?.into_iter();
                t.lines = vec![];
            }
            if !super::write_page(out, t.paths.by_ref(), None)
                && !super::write_page(out, t.commands.by_ref(), None)
            {
                *task = None;
            }
        }
        Command::Page => {
            if let Some(page) = t.report.as_mut().ok_or(Error::Limit)?.page() {
                write_json(out, &page)
            } else {
                t.report = None;
            }
        }
        Command::Commands | Command::Paths | Command::Finish(_) => return Err(Error::Limit),
        Command::Files => {
            let notices = t
                .shell
                .take()
                .map(ShellAudit::finish)
                .transpose()?
                .unwrap_or_default();
            let audit = t.files.take().ok_or(Error::Limit)?.finish()?;
            write_json(out, &(&audit, notices, audit.command_stats));
            *task = None;
        }
    }
    Ok(())
}
impl Task {
    pub fn shell_step(&mut self, syntax: Option<Syntax>) -> Result<Step, Error> {
        self.shell
            .as_mut()
            .ok_or(Error::Limit)?
            .step(self.files.as_mut().ok_or(Error::Limit)?, syntax)
    }

    fn stream(&mut self) -> Result<&mut Stream, Error> {
        self.stream.as_mut().ok_or(Error::Limit)
    }
    pub fn journal(&mut self) -> Result<&mut Journal, Error> {
        Ok(self.stream()?.journal())
    }

    pub fn process(
        &mut self,
        log: &mut Log,
        bytes: &[u8],
        history: bool,
        rows: &mut Vec<Value>,
    ) -> Result<(), Error> {
        let script = self.stream()?.push(log, bytes, history, rows)?;
        // Drop reader-only fields. The JS object referenced by the result
        // has just the physical line and its two original byte offsets.
        for row in rows.iter_mut() {
            let fields = row.as_object_mut().ok_or(Error::Limit)?;
            let source = fields.get_mut("source").ok_or(Error::Limit)?;
            *source = if self.selective {
                source["sequence"].take()
            } else {
                Value::Array(vec![
                    source["line"].take(),
                    source["byteStart"].take(),
                    source["byteEnd"].take(),
                ])
            };
            let activity = fields.contains_key("activity");
            let stamp = activity || fields.contains_key("missing");
            fields.retain(|key, _| match key.as_str() {
                "source" | "activity" | "missing" => true,
                "timestamp" => stamp,
                "start" => activity,
                _ => false,
            });
        }
        if let Some(script) = script {
            rows.first_mut().ok_or(Error::Limit)?["script"] =
                serde_json::to_value(script).map_err(|_| Error::Limit)?;
        }
        if self.selective {
            // No JS source objects are needed for a directory search. Return
            // only work the host actually needs to perform, in input order.
            rows.retain(|r| {
                r.get("script").is_some()
                    || r.get("activity").is_some()
                    || r.get("missing").is_some()
            });
        }
        Ok(())
    }
}
