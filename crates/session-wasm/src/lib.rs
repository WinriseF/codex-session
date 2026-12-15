//! One WebAssembly instance per task, no host imports or JS-managed allocations.
//! Only the designated input slice is writable. Output lives until the next call.
use codex_session_core::{Analyzer, Error, MAX_SAFE, Reader, Record, Step, Summary};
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
    v2: bool,
    steps: std::vec::IntoIter<Step>,
}
thread_local! {
    static BRIDGE: RefCell<Bridge> = RefCell::new(Bridge {
        input: vec![0; CAPACITY],
        output: Vec::new(),
        task: None,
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

// V2 index: three exact JS numbers, terminator width, then a type tag.
// Known kinds have no string payload. Other tags below 0x8000 are UTF-8
// lengths (the projected field limit is 16 KiB). See decodeIndex in src/index.ts.
fn encode_index(row: Record, output: &mut Vec<u8>) {
    let loc = row.location;
    let mut tail = "";
    let tag: u16 = match row.kind.as_deref() {
        Some("session_meta") => 0x8000,
        Some("turn_context") => 0x8001,
        Some("event_msg") => 0x8002,
        Some("response_item") => 0x8003,
        Some("token_usage_record") => 0x8004,
        Some("compacted") => 0x8005,
        Some("world_state") => 0x8006,
        Some("rollback") => 0x8007,
        Some(text) => {
            tail = text;
            text.len() as u16
        }
        None => match row.diagnostic {
            Some("JSON_DEPTH_LIMIT") => 0xff01,
            Some("JSON_FIELD_LIMIT") => 0xff02,
            _ => 0xff00,
        },
    };
    output.reserve(28 + tail.len());
    for n in [loc.line, loc.byte_start, loc.byte_end] {
        output.extend_from_slice(&(n as f64).to_le_bytes());
    }
    output.extend_from_slice(&((loc.line_end - loc.byte_end) as u16).to_le_bytes());
    output.extend_from_slice(&tag.to_le_bytes());
    output.extend_from_slice(tail.as_bytes());
}

fn batch(
    reader: Box<Reader>,
    bytes: &[u8],
    last: bool,
    v2: bool,
    output: &mut Vec<u8>,
) -> Result<Option<Mode>, Error> {
    let mut reader = reader;
    if reader.bytes_read() + bytes.len() as u64 > MAX_SAFE {
        return Err(Error::Overflow);
    }
    let mut emit = |row: Record| {
        if v2 {
            return encode_index(row, output);
        }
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
    if !v2 && !output.is_empty() {
        output.push(b']');
    }
    Ok(next)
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
            Mode::Index(reader) => batch(reader, bytes, last, self.v2, &mut self.output)?,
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
