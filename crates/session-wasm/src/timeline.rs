use super::{respond, write_json};
use codex_session_core::{
    Error,
    timeline::{
        File, Filter, Order, Timeline,
        activity::{
            Event, Sample, analyze_mode,
            projection::{CustomPatch, Patch},
        },
        import::Import,
    },
};
use serde::Deserialize;
use std::cell::RefCell;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Command {
    LegacyTimes(Vec<(usize, Option<i64>)>),
    EventPage(Vec<Event>),
    Patch(Vec<Patch>),
    Complete {
        detail: bool,
        live: bool,
        snapshot: Option<(String, u64, bool)>,
    },
    SnapshotPage,
    Analyze {
        events: Vec<Event>,
        samples: Option<Vec<Sample>>,
        #[serde(default)]
        detail: bool,
    },
    Put(File),
    Insert(Import),
    Normalize(Import),
    Dates([Option<String>; 2]),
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

struct Bounded<'a>(&'a mut Vec<u8>);
impl std::io::Write for Bounded<'_> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if self.0.len() + bytes.len() > 64 << 20 {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

// Large repeated project names must not inflate one transfer to the size
// of the whole ledger. Only the final row can overrun the target page.
fn snapshot_page(
    out: &mut Vec<u8>,
    rows: impl Iterator<Item = impl serde::Serialize>,
    prefix: &[u8],
) -> bool {
    for row in rows {
        if out.is_empty() {
            out.extend_from_slice(prefix)
        } else {
            out.push(b',')
        }
        write_json(out, &row);
        if out.len() >= super::CAPACITY {
            break;
        }
    }
    if out.is_empty() {
        return false;
    }
    out.extend_from_slice(b"]}");
    true
}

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
                Command::LegacyTimes(times) => {
                    for (index, ms) in times {
                        if ms.is_some_and(|v| v.unsigned_abs() > 8_640_000_000_000_000) {
                            return Err(Error::Limit);
                        }
                        bridge
                            .activity
                            .get_mut(index)
                            .ok_or(Error::Limit)?
                            .set_timestamp(ms)
                    }
                }
                Command::Patch(patches) => bridge.log.patch(patches)?,
                Command::Complete {
                    detail,
                    live,
                    snapshot,
                } => {
                    if bridge.timed != bridge.activity.len()
                        || bridge.steps.len() != 0
                        || bridge.compact != snapshot.is_some()
                        || bridge
                            .header
                            .as_ref()
                            .is_some_and(|h| h.token_usage.steps.len() != bridge.timed)
                    {
                        return Err(Error::Limit);
                    }
                    bridge.timed = 0;
                    let mut result =
                        bridge
                            .log
                            .complete(std::mem::take(&mut bridge.activity), detail, live)?;
                    if detail {
                        result.omit_executions();
                        if let Some(task) = &mut bridge.detail {
                            task.journal()?.activity(&mut result)?;
                        }
                    }
                    if let Some((id, size, full)) = snapshot {
                        if live || detail {
                            return Err(Error::Limit);
                        }
                        let header = bridge.header.take().ok_or(Error::Limit)?;
                        let data = result.snapshot(*header, id, size)?;
                        if full {
                            write_json(out, &(&data.header, &data.report));
                        } else {
                            write_json(out, &(&data.header, &data.report.import));
                        }
                        bridge.projection = Some(Box::new(data));
                    } else {
                        write_json(out, &result)
                    }
                }
                Command::SnapshotPage => {
                    let data = bridge.projection.as_mut().ok_or(Error::Limit)?;
                    if !snapshot_page(out, data.samples(), b"{\"samples\":[")
                        && !snapshot_page(out, data.timings(), b"{\"turns\":[")
                    {
                        bridge.projection = None;
                    }
                }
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
                Command::Insert(import) => state.store.insert(import.prepare()?, size)?,
                Command::Normalize(import) => {
                    let file = import.prepare()?;
                    // Older modules require the normalized JSON form. Repeating
                    // a long root cwd across records must not bypass the cap.
                    serde_json::to_writer(Bounded(out), &file).map_err(|_| Error::Limit)?;
                }
                Command::Dates([lo, hi]) => codex_session_core::timeline::calendar::validate_range(
                    lo.as_deref(),
                    hi.as_deref(),
                )?,
                Command::Query(filter) => {
                    filter.validate()?;
                    write_json(out, &state.store.query(&filter)?)
                }
                Command::Ranking {
                    filter,
                    order,
                    offset,
                    limit,
                } => {
                    filter.validate()?;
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

// Separate from the historical patch ABI, which accepts resolved handles.
#[unsafe(no_mangle)]
pub extern "C" fn custom_patch_v1(len: usize, first: bool, last: bool) -> i32 {
    respond(|bridge| {
        STATE.with_borrow_mut(|state| {
            if let Some((rows, _)) =
                super::receive::<Vec<CustomPatch>>(bridge, &mut state.pending, len, first, last)?
            {
                bridge
                    .log
                    .patch(rows.into_iter().map(Patch::from).collect())?;
            }
            Ok(())
        })
    })
}

// Forward the projected JSON from an older reader directly from one linear
// memory to the other. Only unresolved scripts or timestamps go through JS.
#[unsafe(no_mangle)]
pub extern "C" fn legacy_page_v1(len: usize, first: bool, last: bool, flags: u32) -> i32 {
    respond(|bridge| {
        STATE.with_borrow_mut(|state| {
            if flags == 4 {
                let Some((steps, _)) = super::receive::<Vec<codex_session_core::Step>>(
                    bridge,
                    &mut state.pending,
                    len,
                    first,
                    last,
                )?
                else {
                    return Ok(());
                };
                if bridge.activity.len() + steps.len() > 100_000 {
                    return Err(Error::Limit);
                }
                let mut missing = Vec::new();
                for step in steps {
                    let sample = Sample::from(&step);
                    if sample.missing_timestamp()
                        && let Some(t) = step.timestamp
                    {
                        missing.push((bridge.activity.len(), t));
                    }
                    bridge.activity.push(sample);
                }
                bridge.timed = bridge.activity.len();
                if !missing.is_empty() {
                    write_json(&mut bridge.output, &missing)
                }
            } else {
                let Some((rows, _)) = super::receive::<
                    Vec<codex_session_core::timeline::activity::legacy::Row>,
                >(
                    bridge, &mut state.pending, len, first, last
                )?
                else {
                    return Ok(());
                };
                let mut events = Vec::with_capacity(rows.len());
                let mut host = Vec::new();
                for row in rows {
                    if let Some((event, patch)) = row.project(flags & 1 != 0) {
                        events.push(event);
                        host.extend(patch);
                    }
                }
                bridge.log.append(events, flags & 2 != 0)?;
                if !host.is_empty() {
                    write_json(&mut bridge.output, &host)
                }
            }
            Ok(())
        })
    })
}

/// Return the full ID order in one pass for a directory projection. Public
/// storage ranking continues to use pages of at most 1000 detailed rows.
#[unsafe(no_mangle)]
pub extern "C" fn ordered_ids_v1(len: usize, first: bool, last: bool) -> i32 {
    respond(|bridge| {
        STATE.with_borrow_mut(|state| {
            if let Some(((filter, order), _)) =
                super::receive::<(Filter, Order)>(bridge, &mut state.pending, len, first, last)?
            {
                filter.validate()?;
                write_json(&mut bridge.output, &state.store.ordered_ids(&filter, order));
            }
            Ok(())
        })
    })
}
