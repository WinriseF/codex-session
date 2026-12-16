//! One WebAssembly instance per task or resident database, no host imports or JS-managed allocations.
//! Only the designated input slice is writable. Output lives until the next call.
mod database;
mod index;

use codex_session_core::{Analyzer, Error, Inspector, Reader, Step, Summary};
use std::cell::RefCell;

const CAPACITY: usize = 64 * 1024;

enum Mode {
    Inspect(Box<Inspector>),
    Summary(Box<Analyzer>),
    Index(Box<Reader>),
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

#[unsafe(no_mangle)]
pub extern "C" fn begin(index: bool, samples: u32, diagnostics: u32) -> *const u8 {
    start(index, samples, diagnostics, false)
}

// The legacy entry point still returns one JSON document for direct callers.
#[unsafe(no_mangle)]
pub extern "C" fn begin_v2(index: bool, samples: u32, diagnostics: u32) -> *const u8 {
    start(index, samples, diagnostics, true)
}

#[unsafe(no_mangle)]
pub extern "C" fn begin_inspect(diagnostics: u32) -> *const u8 {
    BRIDGE.with_borrow_mut(|b| {
        b.steps = Default::default();
        b.task = Some(Mode::Inspect(Box::new(Inspector::new(
            diagnostics as usize,
        ))));
        b.input.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn begin_combined(samples: u32, diagnostics: u32) -> *const u8 {
    BRIDGE.with_borrow_mut(|b| {
        b.v2 = true;
        b.steps = Default::default();
        b.task = Some(Mode::Summary(Box::new(Analyzer::with_inspection(
            samples as usize,
            diagnostics as usize,
        ))));
        b.input.as_ptr()
    })
}

fn start(index: bool, samples: u32, diagnostics: u32, v2: bool) -> *const u8 {
    BRIDGE.with_borrow_mut(|b| {
        b.v2 = v2;
        b.steps = Default::default();
        b.task = Some(if index {
            Mode::Index(Box::new(Reader::index_only()))
        } else {
            Mode::Summary(Box::new(Analyzer::new(
                samples as usize,
                diagnostics as usize,
            )))
        });
        b.input.as_ptr()
    })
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
