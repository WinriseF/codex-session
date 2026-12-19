//! Audit calls have independent state and cannot mutate a resident timeline.
use super::{respond, write_json};
use codex_session_core::audit::rows::Rows;
use codex_session_core::audit::{archive, command, pricing};
use codex_session_core::{
    Error,
    audit::search::{
        Search,
        conversation::Conversation,
        directory::{Directory, Mode, Paths},
    },
};
use serde::{Deserialize, Serialize};
use std::{cell::RefCell, hash::Hasher};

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
    Conversation(u64, u64),
    Lookup(String, String),
    Gather(Mode, String, String, u64),
    Paths(u32, Vec<Paths>),
    CancelGather(u32),
    FinishGather(u32, u64),
    Prune(std::collections::HashSet<String>),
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
    Pricing(pricing::Quote),
    CostPage(Vec<pricing::Sample>),
    FinishCost,
    Grouping(pricing::Group),
    UsagePage(Vec<pricing::Sample>, Vec<Option<String>>),
    FinishUsage,
    Records(super::records::Control),
    Select(Vec<[serde_json::Value; 2]>),
    Catalog,
    Preset(bool, Vec<(u32, Vec<archive::Rule>)>),
    Compare(archive::checks::Compare),
    Breakdown(u64, Vec<archive::Size>),
    Detail(super::detail::Command),
    Shell(super::shell::Control),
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
    rows: Option<Rows>,
    search: Option<Search>,
    pricing: Option<pricing::Pricing>,
    grouping: Option<pricing::Grouping>,
    directory: Directory,
    conversation: Option<Conversation>,
    records: super::records::Records,
    verify: archive::checks::Verifier,
    shell: command::shell::Batch,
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
                Command::Conversation(bytes, count) => {
                    state.conversation = Some(Conversation::new(bytes, count)?)
                }
                Command::Lookup(key, query) => write_json(out, &state.directory.get(&key, &query)),
                Command::Gather(mode, id, query, budget) => {
                    write_json(out, &state.directory.begin(mode, id, query, budget)?)
                }
                Command::CancelGather(token) => state.directory.cancel(token),
                Command::FinishGather(token, skipped) => {
                    write_json(out, &state.directory.finish(token, skipped)?)
                }
                Command::Paths(token, rows) => state.directory.paths(token, rows)?,
                Command::Prune(versions) => state.directory.prune(versions),
                Command::Search { query, limit } => {
                    state.search = Some(Search::new(limit, query)?);
                    state.rows = Some(Rows::trace());
                }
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
                Command::Grouping(group) => state.grouping = Some(pricing::Grouping::new(group)),
                Command::UsagePage(page, days) => state
                    .grouping
                    .as_mut()
                    .ok_or(Error::Limit)?
                    .add(page, days)?,
                Command::FinishUsage => {
                    write_json(out, &state.grouping.take().ok_or(Error::Limit)?.finish())
                }
                Command::Pricing(request) => {
                    state.pricing = pricing::Pricing::new(request);
                    write_json(out, &state.pricing.is_some());
                }
                Command::CostPage(page) => {
                    let valid = state
                        .pricing
                        .as_mut()
                        .ok_or(Error::Limit)?
                        .add(page)
                        .is_some();
                    if !valid {
                        state.pricing = None
                    }
                    write_json(out, &valid);
                }
                Command::FinishCost => write_json(
                    out,
                    &state.pricing.take().and_then(pricing::Pricing::finish),
                ),
                Command::Records(cmd) => {
                    if matches!(cmd, super::records::Control::Begin(_)) {
                        bridge.fingerprint = Default::default();
                        state.rows = Some(Rows::compaction());
                        state.search = None;
                    }
                    state.records.control(cmd, out)?
                }
                Command::Select(refs) => {
                    write_json(out, &codex_session_core::audit::source::select(refs)?)
                }
                Command::Catalog => write_json(out, &archive::catalog()),
                Command::Preset(deep, rows) => write_json(out, &archive::preset(deep, rows)),
                Command::Compare(page) => {
                    if let Some(checks) = state.verify.apply(page)? {
                        write_json(out, &checks)
                    }
                }
                Command::Breakdown(size, rows) => write_json(out, &archive::breakdown(size, rows)?),
                Command::Detail(cmd) => {
                    super::detail::command(&mut bridge.detail, &mut bridge.log, cmd, out)?
                }
                Command::Shell(request) => super::shell::handle(
                    &mut state.shell,
                    bridge.detail.as_deref_mut(),
                    request,
                    out,
                )?,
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
pub extern "C" fn directory_page_v1(token: u32, len: usize) -> i32 {
    respond(|b| {
        STATE.with_borrow_mut(|state| {
            if state
                .directory
                .push(token, b.input.get(..len).ok_or(Error::Limit)?)?
            {
                b.output.push(1);
            }
            Ok(())
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn conversation_v1(len: usize, last: bool) -> i32 {
    respond(|b| {
        STATE.with_borrow_mut(|state| {
            if last {
                write_json(
                    &mut b.output,
                    &(0, state.conversation.take().ok_or(Error::Limit)?.finish()),
                );
            } else {
                let bytes = b.input.get(..len).ok_or(Error::Limit)?;
                let (used, page) = state.conversation.as_mut().ok_or(Error::Limit)?.read(bytes);
                if let Some(page) = page {
                    write_json(&mut b.output, &(used, page))
                }
            }
            Ok(())
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn rows_page_v1(len: usize, last: bool) -> i32 {
    respond(|b| {
        STATE.with_borrow_mut(|state| {
            let bytes = b.input.get(..len).ok_or(Error::Limit)?;
            let rows = state.rows.as_mut().ok_or(Error::Limit)?;
            if let Some(search) = &mut state.search {
                rows.search(search, bytes, last)?;
            } else {
                b.fingerprint.write(bytes);
                state.records.scan_page(rows, bytes, last, &mut b.output)?;
            }
            if last {
                state.rows = None
            }
            Ok(())
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn record_v2(len: usize, first: bool, last: bool, mode: u32) -> i32 {
    respond(|b| {
        STATE.with_borrow_mut(|state| {
            let part = b.input.get(..len).ok_or(Error::Limit)?;
            let records = &mut state.records;
            if mode == 14 {
                return records.editor.push(part);
            }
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
            records.record(bytes, mode, &mut b.output)
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn media_text_v1(len: usize) -> bool {
    super::BRIDGE.with_borrow(|b| b.input.get(..len).is_some_and(archive::media_text))
}
