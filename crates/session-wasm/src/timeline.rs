use super::respond;
use codex_session_core::{
    Error,
    timeline::{
        File, Filter, Order, Timeline,
        activity::{Event, Sample, analyze},
    },
};
use serde::Deserialize;
use std::cell::RefCell;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Command {
    Analyze {
        events: Vec<Event>,
        samples: Vec<Sample>,
    },
    Put(File),
    Query(Filter),
    Ranking {
        filter: Filter,
        #[serde(default)]
        order: Order,
        offset: usize,
        limit: usize,
    },
    Remove(String),
    Clear,
}

#[derive(Default)]
struct State {
    pending: Vec<u8>,
    store: Timeline,
}
thread_local! {static STATE:RefCell<State>=RefCell::new(State::default());}

// Commands can exceed the 64 KiB input page. No mutation until the complete
// message has been decoded and validated. Each instance has its own store.
#[unsafe(no_mangle)]
pub extern "C" fn timeline_v1(len: usize, first: bool, last: bool) -> i32 {
    respond(|bridge| {
        STATE.with_borrow_mut(|state| {
            let Some((cmd, size)) =
                super::receive::<Command>(bridge, &mut state.pending, len, first, last)?
            else {
                return Ok(());
            };
            let out = &mut bridge.output;
            match cmd {
                Command::Analyze { events, samples } => {
                    serde_json::to_writer(out, &analyze(events, samples)?).unwrap()
                }
                Command::Put(file) => state.store.insert(file, size)?,
                Command::Query(filter) => {
                    serde_json::to_writer(out, &state.store.query(&filter)?).unwrap()
                }
                Command::Ranking {
                    filter,
                    order,
                    offset,
                    limit,
                } => {
                    if limit > 1000 {
                        return Err(Error::Limit);
                    }
                    serde_json::to_writer(out, &state.store.ranking(&filter, order, offset, limit))
                        .unwrap()
                }
                Command::Remove(id) => {
                    serde_json::to_writer(out, &state.store.remove(&id)).unwrap()
                }
                Command::Clear => state.store = Timeline::default(),
            }
            Ok(())
        })
    })
}
