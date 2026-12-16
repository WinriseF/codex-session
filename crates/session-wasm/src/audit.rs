//! Audit calls have independent state and cannot mutate a resident timeline.
use super::respond;
use codex_session_core::audit::{archive, command, files, pricing, tools, trajectory};
use codex_session_core::{Error, audit::search::Search};
use serde::{Deserialize, Serialize};
use std::cell::RefCell;

// Plain tokens need neither duplicate strings nor metadata on the wire.
#[derive(Serialize)]
#[serde(untagged)]
enum Word<'a> {
    Plain(&'a str),
    Complex(command::Token<'a>),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Command {
    Search {
        query: Option<String>,
        limit: usize,
    },
    Find {
        query: String,
        offset: usize,
        limit: usize,
    },
    FinishSearch,
    Pricing(pricing::Pricing),
    Compaction(u64, Vec<archive::Record>),
    RuleStats,
    Catalog,
    Preset(bool, Vec<(u32, Vec<archive::Rule>)>),
    Links(Vec<archive::Link>, Vec<archive::Link>),
    Breakdown(u64, Vec<archive::Size>),
    Trajectory(Vec<trajectory::Row>),
    Tools(Vec<tools::Fact>, Vec<tools::Marker>),
    Classify(String),
    Subcommand(command::Invocation),
    Tokenize(String, String),
    Changes(Vec<files::Change>),
    Reads(Vec<files::Read>),
    Patch(codex_session_core::patch::Patch),
}

#[derive(Default)]
struct State {
    search: Option<Search>,
    scan: archive::Scan,
    pending: Vec<u8>,
}
thread_local! {static STATE:RefCell<State>=RefCell::new(State::default());}

#[unsafe(no_mangle)]
pub extern "C" fn audit_v1(len: usize, first: bool, last: bool) -> i32 {
    respond(|bridge| {
        STATE.with_borrow_mut(|state| {
            let Some((cmd, _)) =
                super::receive::<Command>(bridge, &mut state.pending, len, first, last)?
            else {
                return Ok(());
            };
            let out = &mut bridge.output;
            match cmd {
                Command::Search { query, limit } => state.search = Some(Search::new(limit, query)?),
                Command::Find {
                    query,
                    offset,
                    limit,
                } => serde_json::to_writer(
                    out,
                    &state
                        .search
                        .as_ref()
                        .ok_or(Error::Limit)?
                        .find(&query, offset, limit),
                )
                .unwrap(),
                Command::FinishSearch => {
                    serde_json::to_writer(out, &state.search.take().ok_or(Error::Limit)?.finish())
                        .unwrap()
                }
                Command::Pricing(p) => serde_json::to_writer(out, &p.estimate()).unwrap(),
                Command::RuleStats => serde_json::to_writer(out, state.scan.stats()).unwrap(),
                Command::Catalog => serde_json::to_writer(out, &archive::catalog()).unwrap(),
                Command::Preset(deep, rows) => {
                    serde_json::to_writer(out, &archive::preset(deep, rows)).unwrap()
                }
                Command::Compaction(threshold, rows) => {
                    serde_json::to_writer(out, &state.scan.push(threshold, rows)?).unwrap()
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
                Command::Tools(facts, markers) => {
                    serde_json::to_writer(out, &tools::analyze(facts, markers)?).unwrap()
                }
                Command::Classify(name) => {
                    serde_json::to_writer(out, &command::classify(&name)).unwrap()
                }
                Command::Subcommand(inv) => serde_json::to_writer(out, &inv.subcommand()).unwrap(),
                Command::Tokenize(s, d) => {
                    use serde::ser::Serializer;
                    let words = command::tokenize(&s, &d).into_iter().map(|t| {
                        if !t.dynamic && !t.quoted && t.raw == t.value {
                            Word::Plain(t.raw)
                        } else {
                            Word::Complex(t)
                        }
                    });
                    serde_json::Serializer::new(out).collect_seq(words).unwrap()
                }
                Command::Changes(changes) => {
                    serde_json::to_writer(out, &files::changes(changes)).unwrap()
                }
                Command::Reads(rows) => serde_json::to_writer(out, &files::reads(rows)?).unwrap(),
                Command::Patch(patch) => serde_json::to_writer(out, &patch.analyze()).unwrap(),
            }
            Ok(())
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn search_field_v1(len: usize, line: f64, last: bool) -> i32 {
    respond(|bridge| {
        STATE.with_borrow_mut(|state| {
            bridge.output.clear();
            let bytes = bridge.input.get(..len).ok_or(Error::Limit)?;
            state
                .search
                .as_mut()
                .ok_or(Error::Limit)?
                .push(line as u64, bytes, last)
        })
    })
}
