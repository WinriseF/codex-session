use super::respond;
use codex_session_core::{
    Error,
    media::{
        Scanner,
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
                Command::Add(id) => state.id = Some(id),
                Command::Finish => serde_json::to_writer(
                    &mut b.output,
                    &std::mem::take(&mut state.archive).finish()?,
                )
                .unwrap(),
                Command::Restore {
                    raw,
                    hash,
                    body,
                    max,
                } => {
                    serde_json::to_writer(&mut b.output, &archive::restore(&raw, &hash, body, max)?)
                        .unwrap()
                }
            }
            Ok(())
        })
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn media_v1(len: usize, first: bool, last: bool, images: bool) -> i32 {
    respond(|b| {
        STATE.with_borrow_mut(|state| {
            b.output.clear();
            if first {
                state.scanner = Some(Scanner::new(images))
            }
            state
                .scanner
                .as_mut()
                .ok_or(Error::Limit)?
                .push(b.input.get(..len).ok_or(Error::Limit)?)?;
            if last {
                let report = state.scanner.take().ok_or(Error::Limit)?.finish();
                if let Some(id) = state.id.take() {
                    let ranges = state.archive.append(id, report)?;
                    serde_json::to_writer(&mut b.output, &ranges).unwrap()
                } else {
                    serde_json::to_writer(&mut b.output, &report).unwrap()
                }
            }
            Ok(())
        })
    })
}
