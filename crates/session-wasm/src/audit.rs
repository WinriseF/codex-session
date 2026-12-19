//! Audit calls have independent state and cannot mutate a resident timeline.
use super::{respond, write_json};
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
    IndexSearch,
    FinishSearch,
    Pricing(pricing::Pricing),
    Grouping(pricing::Grouping),
    Compaction(u64, Vec<archive::Record>),
    RuleStats,
    Catalog,
    Preset(bool, Vec<(u32, Vec<archive::Rule>)>),
    Links(Vec<archive::Link>, Vec<archive::Link>),
    Breakdown(u64, Vec<archive::Size>),
    ToolPage(Vec<tools::Fact>, Vec<tools::Marker>),
    Tools(Vec<tools::Fact>, Vec<tools::Marker>),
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
    Changes(Vec<files::Change>),
    Reads(Vec<files::Read>),
    Patch(codex_session_core::patch::Patch),
}

#[derive(Default)]
struct State {
    search: Option<Search>,
    scan: archive::Scan,
    shell: command::shell::Job,
    dialects: command::dialect::Plan,
    pending: Vec<u8>,
    tool_pages: Vec<Vec<tools::Fact>>,
    markers: Vec<tools::Marker>,
    tool_bytes: usize,
    trace: trajectory::Planner,
    models: trajectory::ModelEvidence,
    trace_bytes: usize,
}
thread_local! {static STATE:RefCell<State>=RefCell::new(State::default());}

#[unsafe(no_mangle)]
pub extern "C" fn audit_v1(len: usize, first: bool, last: bool) -> i32 {
    respond(|bridge| {
        STATE.with_borrow_mut(|state| {
            let Some((cmd, size)) =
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
                Command::RuleStats => write_json(out, state.scan.stats()),
                Command::Catalog => write_json(out, &archive::catalog()),
                Command::Preset(deep, rows) => write_json(out, &archive::preset(deep, rows)),
                Command::Compaction(threshold, rows) => {
                    write_json(out, &state.scan.push(threshold, rows)?)
                }
                Command::Links(a, b) => write_json(out, &archive::compare_links(a, b)),
                Command::Breakdown(size, rows) => write_json(out, &archive::breakdown(size, rows)?),
                Command::ToolPage(facts, markers) => {
                    // Preserve the original 64 MiB budget across pages, excluding
                    // page wrappers and counting only separators between arrays.
                    if facts.is_empty() && markers.is_empty() {
                        return Err(Error::Limit);
                    }
                    state.tool_bytes += size.saturating_sub(r#"{"toolPage":[[],[]]}"#.len())
                        + usize::from(!facts.is_empty() && !state.tool_pages.is_empty())
                        + usize::from(!markers.is_empty() && !state.markers.is_empty());
                    if state.tool_bytes > 64 << 20 {
                        return Err(Error::Limit);
                    }
                    if !facts.is_empty() {
                        state.tool_pages.push(facts);
                    }
                    state.markers.extend(markers);
                }
                Command::Tools(facts, markers) => {
                    let mut pages = std::mem::take(&mut state.tool_pages);
                    let mut all = std::mem::take(&mut state.markers);
                    let separators = usize::from(!facts.is_empty() && !pages.is_empty())
                        + usize::from(!markers.is_empty() && !all.is_empty());
                    if std::mem::take(&mut state.tool_bytes) + size + separators > 64 << 20 {
                        return Err(Error::Limit);
                    }
                    pages.push(facts);
                    all.extend(markers);
                    let graph = tools::analyze_pages(&pages, all)?;
                    drop(pages);
                    write_json(out, &graph)
                }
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
                Command::Changes(changes) => write_json(out, &files::changes(changes)),
                Command::Reads(rows) => write_json(out, &files::reads(rows)?),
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
pub extern "C" fn media_text_v1(len: usize) -> bool {
    super::BRIDGE.with_borrow(|b| b.input.get(..len).is_some_and(archive::media_text))
}

// Private little-endian ABI shared with audit/trajectory.ts. Twelve u32
// words per row. Output starts with the hint count and (seq, model)
// pairs followed by six words per node. All optional indices use MAX for None.
#[unsafe(no_mangle)]
pub extern "C" fn trajectory_v2(len: usize, last: bool) -> i32 {
    use trajectory::Kind;
    respond(|b| {
        STATE.with_borrow_mut(|s| {
            let input = b.input.get(..len).ok_or(Error::Limit)?;
            let (rows, extra) = input.as_chunks::<48>();
            if !extra.is_empty() || s.trace_bytes + len > 96 << 20 {
                return Err(Error::Limit);
            }
            s.trace_bytes += len;
            let optional = |x| (x != u32::MAX).then_some(x);
            for row in rows {
                let [
                    seq,
                    tag,
                    id,
                    key,
                    start,
                    count,
                    step,
                    turn,
                    lo,
                    hi,
                    sample_turn,
                    model,
                ] = row
                    .as_chunks::<4>()
                    .0
                    .first_chunk::<12>()
                    .unwrap()
                    .map(u32::from_le_bytes);
                let kind = match tag & !0x180 {
                    0 => Kind::Other,
                    1 => Kind::Start,
                    2 => Kind::Context,
                    3 => Kind::User,
                    4 => Kind::Assistant,
                    5 => Kind::Message,
                    6 => Kind::Compact,
                    7 => Kind::Error,
                    8 => Kind::Abort,
                    9 => Kind::End,
                    _ => return Err(Error::Limit),
                };
                let row = trajectory::Row {
                    seq,
                    kind,
                    id: optional(id),
                    key: optional(key),
                    mirror: tag & 0x80 != 0,
                    tools: (count != 0).then_some((start, count)),
                    step: optional(step).map(|n| (n, optional(turn))),
                };
                s.trace.push(row)?;
                s.models.observe(
                    &s.trace,
                    &row,
                    (hi as u64) << 32 | lo as u64,
                    optional(sample_turn),
                    optional(model),
                    tag & 0x100 != 0,
                );
            }
            if last {
                s.trace_bytes = 0;
                b.output.extend_from_slice(&0u32.to_le_bytes());
                for (seq, model) in std::mem::take(&mut s.models).finish() {
                    b.output.extend_from_slice(&seq.to_le_bytes());
                    b.output.extend_from_slice(&model.to_le_bytes());
                }
                let count = ((b.output.len() - 4) / 8) as u32;
                b.output[..4].copy_from_slice(&count.to_le_bytes());
                let node_start = b.output.len();
                for node in std::mem::take(&mut s.trace).finish() {
                    if b.output.len() - node_start >= 24_000_000 {
                        return Err(Error::Limit);
                    }
                    let fields = [
                        Some(node.seq),
                        Some(node.turn),
                        node.id,
                        node.pair,
                        node.tool,
                        node.step,
                    ];
                    for field in fields {
                        b.output
                            .extend_from_slice(&field.unwrap_or(u32::MAX).to_le_bytes());
                    }
                }
            }
            Ok(())
        })
    })
}
