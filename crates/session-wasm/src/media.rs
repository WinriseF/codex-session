use super::{respond, write_json};
use codex_session_core::{
    Error,
    media::{
        Report, Scanner,
        archive::{self, Builder},
    },
};
use serde::Deserialize;
use std::cell::RefCell;

#[derive(Default)]
struct State {
    scanner: Option<Scanner>,
    pending: Vec<u8>,
    archive: Builder,
    id: Option<String>,
}
thread_local! {static STATE:RefCell<State>=RefCell::new(State::default());}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Command {
    Add(String),
    Digests(String, Vec<(String, String)>),
    Finish,
    Restore {
        raw: String,
        hash: String,
        body: u64,
        max: u64,
    },
}
#[unsafe(no_mangle)]
pub extern "C" fn archive_v1(len: usize, first: bool, last: bool) -> i32 {
    respond(|b| {
        STATE.with_borrow_mut(|state| {
            let Some((command, _)) =
                super::receive::<Command>(b, &mut state.pending, len, first, last)?
            else {
                return Ok(());
            };
            match command {
                Command::Digests(file, hashes) => {
                    let report = state
                        .scanner
                        .take()
                        .ok_or(Error::Limit)?
                        .finish_host(file, hashes)?;
                    state.complete(report, &mut b.output)?;
                }
                Command::Add(id) => state.id = Some(id),
                Command::Finish => {
                    write_json(&mut b.output, &std::mem::take(&mut state.archive).finish()?)
                }
                Command::Restore {
                    raw,
                    hash,
                    body,
                    max,
                } => write_json(&mut b.output, &archive::restore(&raw, &hash, body, max)?),
            }
            Ok(())
        })
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn media_v1(len: usize, first: bool, last: bool, images: bool) -> i32 {
    respond(|b| {
        STATE.with_borrow_mut(|state| {
            if first {
                state.scanner = Some(if state.id.is_some() {
                    Scanner::for_archive()
                } else {
                    Scanner::new(images)
                })
            }
            state
                .scanner
                .as_mut()
                .ok_or(Error::Limit)?
                .push(b.input.get(..len).ok_or(Error::Limit)?)?;
            if last {
                let report = state.scanner.take().ok_or(Error::Limit)?.finish();
                state.complete(report, &mut b.output)?;
            }
            Ok(())
        })
    })
}

impl State {
    fn complete(&mut self, report: Report, out: &mut Vec<u8>) -> Result<(), Error> {
        if let Some(id) = self.id.take() {
            write_json(out, &self.archive.append(id, report)?)
        } else {
            write_json(out, &report)
        }
        Ok(())
    }
}

// Binary, page-local progress for host SHA-256. Absolute offsets are exact JS
// integers. A zero end marks a candidate that continues on the next page.
#[unsafe(no_mangle)]
pub extern "C" fn media_page_v1(len: usize, first: bool) -> i32 {
    respond(|b| {
        STATE.with_borrow_mut(|state| {
            if first {
                state.scanner = Some(Scanner::with_host_hashes(state.id.is_none()))
            }
            let page = b.input.get(..len).ok_or(Error::Limit)?;
            let out = &mut b.output;
            state
                .scanner
                .as_mut()
                .ok_or(Error::Limit)?
                .push_page(page, |start, end, decoded| {
                    out.extend_from_slice(&(start as f64).to_le_bytes());
                    out.extend_from_slice(&(end.unwrap_or(0) as f64).to_le_bytes());
                    out.extend_from_slice(&(decoded.len() as u32).to_le_bytes());
                    out.extend_from_slice(decoded);
                })
        })
    })
}
