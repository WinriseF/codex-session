use super::{respond, write_json};
use codex_session_core::{
    Error,
    timeline::{
        File, Filter, Order, Timeline,
        activity::{Event, Sample, analyze_mode},
    },
};
use serde::Deserialize;
use std::cell::RefCell;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Command {
    EventPage(Vec<Event>),
    Analyze {
        events: Vec<Event>,
        samples: Option<Vec<Sample>>,
        #[serde(default)]
        detail: bool,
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
    pages: Vec<Vec<Event>>,
    staged_bytes: usize,
    event_count: usize,
}
thread_local! {static STATE:RefCell<State>=RefCell::new(State::default());}

// Commands can exceed the 64 KiB input page. No mutation until the complete
// message has been decoded and validated. Each instance has its own store.
#[unsafe(no_mangle)]
pub extern "C" fn timeline_v2(len: usize, first: bool, last: bool) -> i32 {
    respond(|bridge| {
        STATE.with_borrow_mut(|state| {
            let Some((cmd, size)) =
                super::receive::<Command>(bridge, &mut state.pending, len, first, last)?
            else {
                return Ok(());
            };
            let out = &mut bridge.output;
            match cmd {
                Command::EventPage(events) => {
                    // Account for the original array separator, excluding the
                    // private page envelope. A failed task drops its instance.
                    state.staged_bytes += size.saturating_sub(r#"{"eventPage":[]}"#.len()) + 1;
                    state.event_count += events.len();
                    if events.is_empty()
                        || state.event_count > 250_000
                        || state.staged_bytes > 64 << 20
                    {
                        return Err(Error::Limit);
                    }
                    state.pages.push(events);
                }
                Command::Analyze {
                    events,
                    samples,
                    detail,
                } => {
                    let samples = if let Some(samples) = samples {
                        samples
                    } else {
                        if bridge.timed != bridge.activity.len() || bridge.steps.len() != 0 {
                            return Err(Error::Limit);
                        }
                        bridge.timed = 0;
                        std::mem::take(&mut bridge.activity)
                    };
                    let mut pages = std::mem::take(&mut state.pages);
                    state.event_count = 0;
                    if std::mem::take(&mut state.staged_bytes) + size > 64 << 20 {
                        return Err(Error::Limit);
                    }
                    pages.push(events);
                    let mut result = analyze_mode(&pages, samples, detail)?;
                    drop(pages);
                    if detail {
                        result.omit_executions();
                    }
                    write_json(out, &result)
                }
                Command::Put(file) => state.store.insert(file, size)?,
                Command::Query(filter) => write_json(out, &state.store.query(&filter)?),
                Command::Ranking {
                    filter,
                    order,
                    offset,
                    limit,
                } => {
                    if limit > 1000 {
                        return Err(Error::Limit);
                    }
                    write_json(out, &state.store.ranking(&filter, order, offset, limit))
                }
                Command::Remove(id) => write_json(out, &state.store.remove(&id)),
                Command::Clear => state.store = Timeline::default(),
            }
            Ok(())
        })
    })
}
