use super::respond;
use codex_session_core::audit::pricing;
use codex_session_core::audit::{archive, command, files, tools, trajectory};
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
    Pricing(pricing::Pricing),
    Compaction(Vec<archive::Record>),
    Links(Vec<archive::Link>, Vec<archive::Link>),
    Breakdown(u64, Vec<archive::Size>),
    Trajectory(Vec<trajectory::Row>),
    Tools(Vec<tools::Fact>),
    Analyze {
        events: Vec<Event>,
        samples: Vec<Sample>,
    },
    Classify(String),
    Subcommand(command::Invocation),
    Path {
        value: String,
        cwd: Option<String>,
    },
    Reads(Vec<files::Read>),
    Patch(codex_session_core::patch::Patch),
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
    scan: archive::Scan,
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
            let out = &mut bridge.output;
            out.clear();
            if first {
                state.pending.clear()
            }
            let bytes = bridge.input.get(..len).ok_or(Error::Limit)?;
            if state.pending.len() + len > 64 * 1024 * 1024 {
                return Err(Error::Limit);
            }
            state.pending.extend_from_slice(bytes);
            if !last {
                return Ok(());
            }
            let encoded = std::mem::take(&mut state.pending);
            let cmd = serde_json::from_slice(&encoded).map_err(|_| Error::Limit)?;
            let size = encoded.len();
            drop(encoded);
            match cmd {
                Command::Pricing(p) => serde_json::to_writer(out, &p.estimate()).unwrap(),
                Command::Compaction(rows) => {
                    serde_json::to_writer(out, &state.scan.push(rows)?).unwrap()
                }
                Command::Links(a, b) => {
                    serde_json::to_writer(out, &archive::compare_links(a, b)).unwrap()
                }
                Command::Breakdown(size, rows) => {
                    serde_json::to_writer(out, &archive::breakdown(size, rows)?).unwrap()
                }
                Command::Trajectory(rows) => {
                    serde_json::to_writer(out, &trajectory::plan(rows)?).unwrap()
                }
                Command::Tools(facts) => {
                    serde_json::to_writer(out, &tools::analyze(facts)?).unwrap()
                }
                Command::Analyze { events, samples } => {
                    serde_json::to_writer(out, &analyze(events, samples)?).unwrap()
                }
                Command::Classify(name) => {
                    serde_json::to_writer(out, &command::classify(&name)).unwrap()
                }
                Command::Subcommand(inv) => serde_json::to_writer(out, &inv.subcommand()).unwrap(),
                Command::Path { value, cwd } => {
                    serde_json::to_writer(out, &files::normalize(&value, cwd.as_deref())).unwrap()
                }
                Command::Reads(rows) => serde_json::to_writer(out, &files::reads(rows)?).unwrap(),
                Command::Patch(patch) => serde_json::to_writer(out, &patch.analyze()).unwrap(),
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
