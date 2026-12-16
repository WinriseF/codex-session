//! One WebAssembly instance per task or resident database, no host imports or JS-managed allocations.
//! Only the designated input slice is writable. Output lives until the next call.
mod audit;
mod database;
mod index;
mod timeline;

use codex_session_core::{Analyzer, Error, Inspector, Reader, Step, Summary};
use std::cell::RefCell;

const CAPACITY: usize = 64 * 1024;

enum Mode {
    Inspect(Box<Inspector>),
    Summary(Box<Analyzer>),
    Index(Box<Reader>),
    Headers(Box<Reader>),
    Trace(Box<codex_session_core::trace::Trace>),
}

struct Bridge {
    input: Vec<u8>,
    output: Vec<u8>,
    task: Option<Mode>,
    database: codex_session_core::database::Database,
    v2: bool,
    steps: std::vec::IntoIter<Step>,
}

thread_local! {
    static BRIDGE: RefCell<Bridge> = RefCell::new(Bridge {
        input: vec![0; CAPACITY],
        output: Vec::new(),
        task: None,
        database: Default::default(),
        v2: false,
        steps: Default::default(),
    });
}

fn start(task: Mode, v2: bool) -> *const u8 {
    BRIDGE.with_borrow_mut(|b| {
        b.v2 = v2;
        b.steps = Default::default();
        b.task = Some(task);
        b.input.as_ptr()
    })
}

fn mode(index: bool, samples: u32, diagnostics: u32) -> Mode {
    if index {
        Mode::Index(Box::new(Reader::index_only()))
    } else {
        Mode::Summary(Box::new(Analyzer::new(
            samples as usize,
            diagnostics as usize,
        )))
    }
}

// The legacy entry point still returns one JSON document for direct callers.
#[unsafe(no_mangle)]
pub extern "C" fn begin(index: bool, samples: u32, diagnostics: u32) -> *const u8 {
    start(mode(index, samples, diagnostics), false)
}

#[unsafe(no_mangle)]
pub extern "C" fn begin_v2(index: bool, samples: u32, diagnostics: u32) -> *const u8 {
    start(mode(index, samples, diagnostics), true)
}

#[unsafe(no_mangle)]
pub extern "C" fn begin_inspect(diagnostics: u32) -> *const u8 {
    let inspector = Inspector::new(diagnostics as usize);
    start(Mode::Inspect(Box::new(inspector)), true)
}

#[unsafe(no_mangle)]
pub extern "C" fn begin_trace(len: usize, max: usize) -> i32 {
    respond(|b| {
        b.output.clear();
        let bytes = b.input.get(..len).ok_or(Error::Limit)?;
        let query = str::from_utf8(bytes).map_err(|_| Error::Limit)?;
        b.task = Some(Mode::Trace(Box::new(
            codex_session_core::trace::Trace::new(query, max)?,
        )));
        Ok(())
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn begin_headers() -> *const u8 {
    start(Mode::Headers(Box::new(Reader::headers())), true)
}

#[unsafe(no_mangle)]
pub extern "C" fn begin_events(samples: u32, diagnostics: u32) -> *const u8 {
    start(
        Mode::Summary(Box::new(Analyzer::with_events(
            samples as usize,
            diagnostics as usize,
        ))),
        true,
    )
}

#[unsafe(no_mangle)]
pub extern "C" fn begin_combined(samples: u32, diagnostics: u32) -> *const u8 {
    let analyzer = Analyzer::with_inspection(samples as usize, diagnostics as usize);
    start(Mode::Summary(Box::new(analyzer)), true)
}

#[unsafe(no_mangle)]
pub extern "C" fn capacity() -> usize {
    CAPACITY
}

impl Bridge {
    fn write_summary(&mut self, mut summary: Summary) {
        if self.v2 {
            self.steps = std::mem::take(&mut summary.token_usage.steps).into_iter();
        }
        serde_json::to_writer(&mut self.output, &summary).expect("serializable summary");
    }

    fn snapshot(&mut self) -> Result<(), Error> {
        self.output.clear();
        let Some(Mode::Summary(analyzer)) = self.task.as_ref() else {
            return Err(Error::Limit);
        };
        match analyzer.snapshot() {
            Ok(summary) => self.write_summary(summary),
            Err(Error::NoSession) => return Ok(()),
            Err(e) => return Err(e),
        }
        Ok(())
    }

    fn process(&mut self, len: usize, last: bool) -> Result<(), Error> {
        let bytes = self.input.get(..len).ok_or(Error::Limit)?;
        self.output.clear();
        self.task = match self.task.take().ok_or(Error::Limit)? {
            Mode::Trace(mut trace) => {
                trace.push(bytes)?;
                if last {
                    serde_json::to_writer(&mut self.output, &trace.finish()?).unwrap();
                    None
                } else {
                    Some(Mode::Trace(trace))
                }
            }
            Mode::Headers(reader) => {
                index::headers(reader, bytes, last, &mut self.output)?.map(Mode::Headers)
            }
            Mode::Index(reader) => {
                index::batch(reader, bytes, last, self.v2, &mut self.output)?.map(Mode::Index)
            }
            Mode::Inspect(mut inspector) => {
                inspector.push(bytes)?;
                if last {
                    serde_json::to_writer(&mut self.output, &inspector.finish()?)
                        .expect("serializable inspection");
                    None
                } else {
                    Some(Mode::Inspect(inspector))
                }
            }
            Mode::Summary(mut analyzer) => {
                analyzer.push(bytes)?;
                if last {
                    self.write_summary(analyzer.finish()?);
                    None
                } else {
                    let events = analyzer.take_events();
                    if !events.is_empty() {
                        serde_json::to_writer(&mut self.output, &events).unwrap();
                    }
                    Some(Mode::Summary(analyzer))
                }
            }
        };
        Ok(())
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn feed(len: usize, last: bool) -> i32 {
    respond(|b| b.process(len, last))
}

// Unlike a final feed, this keeps the live analyzer and partial line intact.
#[unsafe(no_mangle)]
pub extern "C" fn snapshot() -> i32 {
    respond(Bridge::snapshot)
}

// Decode a complete private command before touching the store. Small
// commands borrow the input page without allocating an assembly buffer.
fn receive<T: serde::de::DeserializeOwned>(
    bridge: &mut Bridge,
    pending: &mut Vec<u8>,
    len: usize,
    first: bool,
    last: bool,
) -> Result<Option<(T, usize)>, Error> {
    bridge.output.clear();
    if first {
        pending.clear();
    }
    let bytes = bridge.input.get(..len).ok_or(Error::Limit)?;
    if first && last {
        return serde_json::from_slice(bytes)
            .map(|value| Some((value, len)))
            .map_err(|_| Error::Limit);
    }
    if pending.len() + len > 64 * 1024 * 1024 {
        return Err(Error::Limit);
    }
    pending.extend_from_slice(bytes);
    if !last {
        return Ok(None);
    }
    let bytes = std::mem::take(pending);
    serde_json::from_slice(&bytes)
        .map(|value| Some((value, bytes.len())))
        .map_err(|_| Error::Limit)
}

fn respond(action: impl FnOnce(&mut Bridge) -> Result<(), Error>) -> i32 {
    BRIDGE.with_borrow_mut(|b| match action(b) {
        Ok(()) => b.output.len() as i32,
        Err(e) => {
            b.output.clear();
            b.output.extend_from_slice(e.code().as_bytes());
            -(b.output.len() as i32)
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn output() -> *const u8 {
    BRIDGE.with_borrow(|b| b.output.as_ptr())
}

// Bound temporary JSON by the page budget plus at most one oversized step.
// Consuming the iterator releases each step's strings after serialization.
#[unsafe(no_mangle)]
pub extern "C" fn next_steps() -> usize {
    BRIDGE.with_borrow_mut(|b| {
        b.output.clear();
        for step in b.steps.by_ref() {
            b.output.push(if b.output.is_empty() { b'[' } else { b',' });
            serde_json::to_writer(&mut b.output, &step).expect("serializable step");
            if b.output.len() >= CAPACITY {
                break;
            }
        }
        if !b.output.is_empty() {
            b.output.push(b']');
        }
        b.output.len()
    })
}

thread_local! {
    static MEDIA:RefCell<Option<codex_session_core::media::Scanner>>=const { RefCell::new(None) };
}

#[unsafe(no_mangle)]
pub extern "C" fn media_v1(len: usize, first: bool, last: bool, images: bool) -> i32 {
    respond(|bridge| {
        MEDIA.with_borrow_mut(|state| {
            bridge.output.clear();
            if first {
                *state = Some(codex_session_core::media::Scanner::new(images))
            }
            let bytes = bridge.input.get(..len).ok_or(Error::Limit)?;
            state.as_mut().ok_or(Error::Limit)?.push(bytes)?;
            if last {
                serde_json::to_writer(
                    &mut bridge.output,
                    &state.take().ok_or(Error::Limit)?.finish(),
                )
                .unwrap()
            }
            Ok(())
        })
    })
}
