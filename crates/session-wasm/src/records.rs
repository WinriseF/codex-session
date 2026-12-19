//! Binary pages for selected UTF-8 records. JSONL rows can be larger than
//! the small JSON control channel. A partial row cannot change scan state.
use super::write_json;
use codex_session_core::audit::search::{conversation, display};
use codex_session_core::{
    Error,
    audit::archive::{self, Options, Scanner, plan},
};
use serde::Deserialize;

const MAX: usize = 512 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Control {
    Begin(u64),
    Plan(plan::Source),
    Check(Vec<plan::Candidate>),
    Commit(Vec<(u32, u64)>),
    Options(Options),
    FinishEdit,
    Inspect(Vec<u64>),
    FinishInspection,
    Finish,
}

#[derive(Default)]
pub(super) struct Records {
    scan: Option<Scanner>,
    viewer: Option<display::Viewer>,
    plan: Option<plan::Plan>,
    settings: Options,
    pub editor: archive::editor::Editor,
    expected: Option<Vec<String>>,
    pending: Vec<u8>,
}

impl Records {
    pub fn control(&mut self, command: Control, out: &mut Vec<u8>) -> Result<(), Error> {
        match command {
            Control::Begin(threshold) => {
                *self = Self {
                    scan: Some(Scanner::new(threshold)),
                    ..Self::default()
                }
            }
            Control::Inspect(lines) => self.viewer = Some(display::Viewer::new(lines)),
            Control::FinishInspection => {
                write_json(out, &self.viewer.take().ok_or(Error::Limit)?.finish()?)
            }
            Control::Plan(source) => self.plan = Some(plan::Plan::new(source)?),
            Control::Check(rows) => match self.plan.as_mut().ok_or(Error::Limit)?.check(rows) {
                Ok(page) => write_json(out, &page),
                Err(issue) => {
                    self.plan = None;
                    write_json(out, &issue)
                }
            },
            Control::Commit(applied) => {
                write_json(out, &self.plan.take().ok_or(Error::Limit)?.finish(applied)?)
            }
            Control::Options(options) => {
                self.settings = options;
                self.editor = Default::default();
            }
            Control::FinishEdit => {
                let edit =
                    std::mem::take(&mut self.editor).finish(std::mem::take(&mut self.settings))?;
                write_json(out, &edit);
            }
            Control::Finish => write_json(out, &self.scan.take().ok_or(Error::Limit)?.finish()),
        }
        Ok(())
    }
    pub(super) fn scan_page(
        &mut self,
        rows: &mut codex_session_core::audit::rows::Rows,
        bytes: &[u8],
        last: bool,
        out: &mut Vec<u8>,
    ) -> Result<(), Error> {
        rows.scan(
            self.scan.as_mut().ok_or(Error::Limit)?,
            bytes,
            last,
            |row| {
                out.push(if out.is_empty() { b'[' } else { b',' });
                write_json(out, &row.into_page());
            },
        )?;
        if !out.is_empty() {
            out.push(b']')
        }
        Ok(())
    }
    pub fn accept(
        &mut self,
        bytes: &[u8],
        first: bool,
        last: bool,
    ) -> Result<Option<Vec<u8>>, Error> {
        if first {
            self.pending.clear();
        }
        if self.pending.len() + bytes.len() > MAX {
            self.pending = Vec::new();
            return Err(Error::Limit);
        }
        self.pending.extend_from_slice(bytes);
        Ok(last.then(|| std::mem::take(&mut self.pending)))
    }
    pub fn record(&mut self, bytes: &[u8], mode: u32, out: &mut Vec<u8>) -> Result<(), Error> {
        if mode == 15 {
            return self.viewer.as_mut().ok_or(Error::Limit)?.compact(bytes);
        }
        let text = str::from_utf8(bytes).map_err(|_| Error::Limit)?;
        let settings = std::mem::take(&mut self.settings);
        match mode {
            2 => {
                let (payload, report) = archive::process(text, &settings)?;
                // The first element is already JSON. Do not quote it again.
                out.push(b'[');
                out.extend_from_slice(payload.as_bytes());
                out.push(b',');
                write_json(out, &report);
                out.push(b']');
            }
            3 => {
                if let Some(updated) = archive::edit(text, &settings)? {
                    out.extend_from_slice(updated.as_bytes());
                }
            }
            4 => write_json(out, &archive::without_inline(text)),
            6 => {
                if let Some(viewer) = &mut self.viewer {
                    let input = viewer.push(text)?;
                    if !input.is_empty() {
                        write_json(out, &input);
                    }
                } else {
                    write_json(out, &display::inspect(text)?);
                }
            }
            7 => write_json(out, &display::message(text)?),
            8 => {
                if let Some(item) = conversation::visible(text)? {
                    write_json(out, &item)
                }
            }
            9 => write_json(out, &archive::without_inline(&display::message(text)?)),
            10 => write_json(out, &archive::preview(text, &settings)?),
            11 => self.expected = Some(archive::retained(text, settings)?),
            12 => {
                let expected = self.expected.take().ok_or(Error::Limit)?;
                let actual = if text.is_empty() {
                    Vec::new()
                } else {
                    archive::retained(text, settings)?
                };
                write_json(out, &(actual == expected).then_some(actual.len()));
            }
            13 => out.extend_from_slice(archive::pretty(text)?.as_bytes()),
            _ => return Err(Error::Limit),
        }
        Ok(())
    }
}
