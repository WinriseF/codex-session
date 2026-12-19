//! One static environment per input instance. An interrupted exchange
//! discards its partial message when the next command begins.
use crate::{receive_with, respond, write_json};
use codex_session_core::audit::exec::{Decoder, Reply, Request};
use std::cell::RefCell;

#[derive(Default)]
struct State {
    decoder: Decoder,
    pending: Vec<u8>,
}
thread_local! {static STATE:RefCell<State>=RefCell::new(State::default());}

#[unsafe(no_mangle)]
pub extern "C" fn exec_v1(len: usize, first: bool, last: bool, seq: u32) -> i32 {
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
                let reply = state.decoder.request_at(request, seq)?;
                if seq != 0
                    && let Reply::Done(batch) = &reply
                {
                    bridge.log.attach(seq, |event| event.execution(batch))?;
                    if let Some(task) = &mut bridge.detail {
                        let keys = task.journal()?.decoded(batch)?;
                        if !task.paths_only {
                            write_json(&mut bridge.output, &batch.stored(&keys));
                        }
                    }
                } else {
                    write_json(&mut bridge.output, &reply);
                }
            }
            Ok(())
        })
    })
}
