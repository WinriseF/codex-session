//! Stateful detail task on the same instance as the timeline reader.
//! Headers are registered before any selected bodies for the current page.
use super::{respond, write_json};
use codex_session_core::{
    Error,
    audit::{
        files::evidence::{Collector, Shell},
        tools::detail::{Journal, Report, Sample},
    },
};
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Command {
    Start(usize),
    Samples(Vec<Sample>),
    Finish(u32),
    Page,
    Shell(Vec<Shell>),
    Files,
}

pub(super) struct Task {
    journal: Option<Journal>,
    report: Option<Report>,
    files: Option<Collector>,
    pending: Vec<u8>,
    max: usize,
}

pub(super) fn command(
    task: &mut Option<Box<Task>>,
    cmd: Command,
    out: &mut Vec<u8>,
) -> Result<(), Error> {
    if let Command::Start(max) = cmd {
        *task = Some(Box::new(Task {
            journal: Some(Journal::new(max)?),
            report: None,
            files: None,
            pending: Vec::new(),
            max,
        }));
        return Ok(());
    }
    let t = task.as_mut().ok_or(Error::Limit)?;
    match cmd {
        Command::Start(_) => unreachable!(),
        Command::Samples(samples) => t.journal.as_mut().ok_or(Error::Limit)?.samples(samples)?,
        Command::Finish(count) => {
            let journal = t.journal.take().ok_or(Error::Limit)?;
            let (report, summary, files) = journal.finish(count)?;
            t.report = Some(report);
            t.files = Some(files);
            write_json(out, &summary);
        }
        Command::Page => {
            if let Some(page) = t.report.as_mut().ok_or(Error::Limit)?.page() {
                write_json(out, &page)
            } else {
                t.report = None;
            }
        }
        Command::Shell(rows) => write_json(out, &t.files.as_mut().ok_or(Error::Limit)?.shell(rows)),
        Command::Files => {
            write_json(out, &t.files.take().ok_or(Error::Limit)?.finish()?);
            *task = None;
        }
    }
    Ok(())
}
impl Task {
    pub fn headers(&mut self, rows: &mut [Value]) -> Result<(), Error> {
        self.journal.as_mut().ok_or(Error::Limit)?.headers(rows)
    }
}

// Sequence zero denotes the decoded child projection belonging to the
// preceding exec request. Source bodies use their original one-based ID.
#[unsafe(no_mangle)]
pub extern "C" fn detail_body_v1(len: usize, first: bool, last: bool, seq: u32, at: f64) -> i32 {
    respond(|b| {
        let t = b.detail.as_deref_mut().ok_or(Error::Limit)?;
        let part = b.input.get(..len).ok_or(Error::Limit)?;
        let assembled;
        let bytes = if first && last {
            part
        } else {
            if first {
                t.pending.clear()
            }
            let limit = if seq == 0 { 64 << 20 } else { t.max };
            if t.pending.len() + part.len() > limit {
                return Err(Error::Limit);
            }
            t.pending.extend_from_slice(part);
            if !last {
                return Ok(());
            }
            assembled = std::mem::take(&mut t.pending);
            &assembled
        };
        let source = std::str::from_utf8(bytes).map_err(|_| Error::Limit)?;
        let journal = t.journal.as_mut().ok_or(Error::Limit)?;
        if seq == 0 {
            journal.decoded(source)?;
        } else if let Some(hint) = journal.body(seq, source, at)? {
            write_json(&mut b.output, &hint);
        }
        Ok(())
    })
}
