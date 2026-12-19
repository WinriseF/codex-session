//! Audit calls have independent state and cannot mutate a resident timeline.
use super::{respond, write_json};
use codex_session_core::audit::{archive, command, pricing};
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
    IndexSearch,
    FinishSearch,
    Pricing(pricing::Pricing),
    Grouping(pricing::Grouping),
    Records(super::records::Control),
    Catalog,
    Preset(bool, Vec<(u32, Vec<archive::Rule>)>),
    Links(Vec<archive::Link>, Vec<archive::Link>),
    Breakdown(u64, Vec<archive::Size>),
    Detail(super::detail::Command),
    Shell(command::shell::Request),
    Dialects(Vec<(String, Option<String>)>),
    ShellPlan,
    Normalize(String),
    #[serde(rename = "commandSummary")]
    Summary(String, Option<String>),
    Visible(String, String),
    Classify(String),
    Subcommand(command::Invocation),
    Tokenize(String, String),
    Patch(codex_session_core::patch::Patch),
}

#[derive(Default)]
struct State {
    search: Option<Search>,
    records: super::records::Records,
    shell: command::shell::Job,
    dialects: command::dialect::Plan,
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
                } => write_json(
                    out,
                    &state
                        .search
                        .as_ref()
                        .ok_or(Error::Limit)?
                        .find(&query, offset, limit),
                ),
                Command::IndexSearch => {
                    write_json(out, &state.search.as_mut().ok_or(Error::Limit)?.index())
                }
                Command::FinishSearch => {
                    write_json(out, &state.search.take().ok_or(Error::Limit)?.finish())
                }
                Command::Grouping(g) => write_json(out, &g.group()?),
                Command::Pricing(p) => write_json(out, &p.estimate()),
                Command::Records(cmd) => state.records.control(cmd, out)?,
                Command::Catalog => write_json(out, &archive::catalog()),
                Command::Preset(deep, rows) => write_json(out, &archive::preset(deep, rows)),
                Command::Links(a, b) => write_json(out, &archive::compare_links(a, b)),
                Command::Breakdown(size, rows) => write_json(out, &archive::breakdown(size, rows)?),
                Command::Detail(cmd) => super::detail::command(&mut bridge.detail, cmd, out)?,
                Command::Shell(request) => write_json(out, &state.shell.request(request)?),
                Command::Dialects(rows) => state.dialects.extend(rows)?,
                Command::ShellPlan => {
                    write_json(out, &std::mem::take(&mut state.dialects).finish())
                }
                Command::Normalize(name) => write_json(out, &command::shell::normalize(&name)),
                Command::Summary(name, sub) => {
                    write_json(out, &command::summary(&name, sub.as_deref()))
                }
                Command::Visible(name, category) => {
                    write_json(out, &command::visible(&name, &category))
                }
                Command::Classify(name) => write_json(out, &command::classify(&name)),
                Command::Subcommand(inv) => write_json(out, &inv.subcommand()),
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
                Command::Patch(patch) => write_json(out, &patch.analyze()),
            }
            Ok(())
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn search_field_v1(len: usize, line: f64, last: bool) -> i32 {
    respond(|bridge| {
        STATE.with_borrow_mut(|state| {
            let bytes = bridge.input.get(..len).ok_or(Error::Limit)?;
            state
                .search
                .as_mut()
                .ok_or(Error::Limit)?
                .push(line as u64, bytes, last)
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn record_v1(
    len: usize,
    first: bool,
    last: bool,
    mode: u32,
    seq: u32,
    size: u32,
) -> i32 {
    respond(|b| {
        STATE.with_borrow_mut(|state| {
            let part = b.input.get(..len).ok_or(Error::Limit)?;
            let records = &mut state.records;
            let data;
            let bytes = if first && last {
                part
            } else {
                let Some(message) = records.accept(part, first, last)? else {
                    return Ok(());
                };
                data = message;
                data.as_slice()
            };
            records.record(bytes, mode, seq, u64::from(size), &mut b.output)
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn media_text_v1(len: usize) -> bool {
    super::BRIDGE.with_borrow(|b| b.input.get(..len).is_some_and(archive::media_text))
}
