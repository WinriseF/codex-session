//! Binary pages for selected UTF-8 records. JSONL rows can be larger than
//! the small JSON control channel. A partial row cannot change scan state.
use super::write_json;
use codex_session_core::audit::search::{conversation, display};
use codex_session_core::{
    Error,
    audit::archive::{self, Options, Scanner},
};
use serde::Deserialize;

const MAX: usize = 512 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Control {
    Begin(u64),
    Options(Options),
    Finish,
}

#[derive(Default)]
pub(super) struct Records {
    scan: Option<Scanner>,
    settings: Options,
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
            Control::Options(options) => self.settings = options,
            Control::Finish => write_json(out, &self.scan.take().ok_or(Error::Limit)?.finish()),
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
    pub fn record(
        &mut self,
        bytes: &[u8],
        mode: u32,
        seq: u32,
        size: u64,
        out: &mut Vec<u8>,
    ) -> Result<(), Error> {
        let text = str::from_utf8(bytes).map_err(|_| Error::Limit)?;
        let settings = std::mem::take(&mut self.settings);
        match mode {
            1 => {
                let scan = self.scan.as_mut().ok_or(Error::Limit)?;
                write_json(
                    out,
                    &scan.project((!text.is_empty()).then_some(text), seq, size, &settings)?,
                );
            }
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
            6 => write_json(out, &display::inspect(text)?),
            7 => write_json(out, &display::message(text)?),
            8 => {
                if let Some(item) = conversation::visible(text)? {
                    write_json(out, &item)
                }
            }
            9 => write_json(out, &archive::without_inline(&display::message(text)?)),
            _ => return Err(Error::Limit),
        }
        Ok(())
    }
}
