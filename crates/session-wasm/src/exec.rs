//! One static environment per input instance. An interrupted exchange
//! discards its partial message when the next command begins.
use crate::{receive_with, respond, write_json};
use codex_session_core::audit::exec::{Decoder, Request};
use std::cell::RefCell;

#[derive(Default)]
struct State {
    decoder: Decoder,
    pending: Vec<u8>,
}
thread_local! {static STATE:RefCell<State>=RefCell::new(State::default());}

#[unsafe(no_mangle)]
pub extern "C" fn exec_v1(len: usize, first: bool, last: bool) -> i32 {
    respond(|bridge| {
        STATE.with_borrow_mut(|state| {
            if let Some((request, _)) = receive_with(
                bridge,
                &mut state.pending,
                len,
                first,
                last,
                Request::decode,
            )? {
                write_json(&mut bridge.output, &state.decoder.request(request)?);
            }
            Ok(())
        })
    })
}
