use super::{respond, write_json};
use codex_session_core::{
    Error,
    timeline::{
        File, Filter, Order, Timeline,
        activity::{Event, Sample, analyze_mode, projection::Patch},
        import::Import,
    },
};
use serde::Deserialize;
use std::cell::RefCell;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Command {
    Legacy(Vec<codex_session_core::timeline::activity::legacy::Row>),
    LegacyHeaders(codex_session_core::timeline::activity::legacy::Headers),
    EventPage(Vec<Event>),
    Patch(Vec<Patch>),
    Complete {
        detail: bool,
        live: bool,
    },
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
                Command::Legacy(rows) => {
                    let mut truncated = 0;
                    let events: Vec<_> = rows
                        .into_iter()
                        .filter_map(|row| {
                            let (event, cut) = row.project()?;
                            truncated += usize::from(cut);
                            Some(serde_json::to_string(&event).expect("serializable legacy event"))
                        })
                        .collect();
                    write_json(out, &(events, truncated))
                }
                Command::LegacyHeaders(fields) => write_json(out, &fields.resolve()),
                Command::Patch(patches) => bridge.log.patch(patches)?,
                Command::Complete { detail, live } => {
                    if bridge.timed != bridge.activity.len() || bridge.steps.len() != 0 {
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
                    write_json(out, &result)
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
