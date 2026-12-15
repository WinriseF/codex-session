//! One WebAssembly instance per task, no host imports or JS-managed allocations.
//! Only the designated input slice is writable. Output lives until the next call.
use codex_session_core::{Analyzer, Error, MAX_SAFE, Reader, Record, Step};
use std::cell::RefCell;

const CAPACITY: usize = 64 * 1024;
enum Mode {
    Summary(Box<Analyzer>),
    Index(Box<Reader>),
}
struct Bridge {
    input: Vec<u8>,
    output: Vec<u8>,
    task: Option<Mode>,
    paged: bool,
    steps: std::vec::IntoIter<Step>,
}
thread_local! {
    static BRIDGE: RefCell<Bridge> = RefCell::new(Bridge {
        input: vec![0; CAPACITY],
        output: Vec::new(),
        task: None,
        paged: false,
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

fn start(index: bool, samples: u32, diagnostics: u32, paged: bool) -> *const u8 {
    BRIDGE.with_borrow_mut(|b| {
        b.paged = paged;
        b.steps = Default::default();
        b.task = Some(if index {
            Mode::Index(Box::default())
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

fn batch(
    reader: Box<Reader>,
    bytes: &[u8],
    last: bool,
    output: &mut Vec<u8>,
) -> Result<Option<Mode>, Error> {
    let mut reader = reader;
    if reader.bytes_read() + bytes.len() as u64 > MAX_SAFE {
        return Err(Error::Overflow);
    }
    let mut emit = |row: Record| {
        output.push(if output.is_empty() { b'[' } else { b',' });
        serde_json::to_writer(&mut *output, &row).expect("serializable index");
    };
    reader.push(bytes, &mut emit);
    let next = if last {
        reader.finish(emit);
        None
    } else {
        Some(Mode::Index(reader))
    };
    if !output.is_empty() {
        output.push(b']');
    }
    Ok(next)
}

impl Bridge {
    fn process(&mut self, len: usize, last: bool) -> Result<(), Error> {
        let bytes = self.input.get(..len).ok_or(Error::Limit)?;
        self.output.clear();
        self.task = match self.task.take().ok_or(Error::Limit)? {
            Mode::Index(reader) => batch(reader, bytes, last, &mut self.output)?,
            Mode::Summary(mut analyzer) => {
                analyzer.push(bytes)?;
                if last {
                    let mut summary = analyzer.finish()?;
                    if self.paged {
                        self.steps = std::mem::take(&mut summary.token_usage.steps).into_iter();
                    }
                    serde_json::to_writer(&mut self.output, &summary)
                        .expect("serializable summary");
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
    BRIDGE.with_borrow_mut(|b| match b.process(len, last) {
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
