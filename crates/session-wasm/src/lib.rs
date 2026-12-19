//! One WebAssembly instance per task or resident database, no host imports or JS-managed allocations.
//! Only the designated input slice is writable. Output lives until the next call.
mod audit;
mod database;
mod detail;
mod exec;
mod index;
mod media;
mod records;
mod timeline;

use codex_session_core::{Analyzer, Error, Inspector, Reader, Step, Summary};
use std::{cell::RefCell, hash::Hasher};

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
    fingerprint: twox_hash::XxHash64,
    output: Vec<u8>,
    task: Option<Mode>,
    database: codex_session_core::database::Database,
    v2: bool,
    steps: std::vec::IntoIter<Step>,
    activity: Vec<codex_session_core::timeline::activity::Sample>,
    timed: usize,
    log: timeline::Activity,
    detail: Option<Box<detail::Task>>,
}

thread_local! {
    static BRIDGE: RefCell<Bridge> = RefCell::new(Bridge {
        input: vec![0; CAPACITY],
        fingerprint: Default::default(),
        output: Vec::new(),
        task: None,
        database: Default::default(),
        v2: false,
        steps: Default::default(),
        activity:Vec::new(),
        timed:0,
        log:Default::default(),
        detail:None,
    });
}

fn start(task: Mode, v2: bool) -> *const u8 {
    BRIDGE.with_borrow_mut(|b| {
        b.v2 = v2;
        b.steps = Default::default();
        b.activity = Vec::new();
        b.timed = 0;
        b.log = Default::default();
        b.detail = None;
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
        let bytes = b.input.get(..len).ok_or(Error::Limit)?;
        let query = str::from_utf8(bytes).map_err(|_| Error::Limit)?;
        b.task = Some(Mode::Trace(Box::new(
            codex_session_core::trace::Trace::new(query, max)?,
        )));
        Ok(())
    })
}

// Reuse the trace projection for directory searches. Each field is a
// physical line (f64), byte length (u32) and normalized UTF-8. The final
// page ends with a zero line followed by the ordinary JSON report.
#[unsafe(no_mangle)]
pub extern "C" fn message_page_v1(len: usize, last: bool) -> i32 {
    respond(|b| {
        let Some(Mode::Trace(mut trace)) = b.task.take() else {
            return Err(Error::Limit);
        };
        trace.project_messages();
        trace.push(b.input.get(..len).ok_or(Error::Limit)?)?;
        let out = &mut b.output;
        let mut emit = |fields: Vec<(u64, String)>| {
            for (line, text) in fields {
                out.extend_from_slice(&(line as f64).to_le_bytes());
                out.extend_from_slice(&(text.len() as u32).to_le_bytes());
                out.extend_from_slice(text.as_bytes());
            }
        };
        if last {
            let report = trace.finish_with_messages(emit)?;
            out.extend_from_slice(&0f64.to_le_bytes());
            write_json(out, &report);
        } else {
            emit(trace.take_messages());
            b.task = Some(Mode::Trace(trace));
        }
        Ok(())
    })
}

// A failed literal probe returns zero without committing partial calls.
// The input page is borrowed for the duration of this invocation only.
#[unsafe(no_mangle)]
pub extern "C" fn literal_calls_v1(len: usize) -> i32 {
    respond(|b| {
        let source =
            str::from_utf8(b.input.get(..len).ok_or(Error::Limit)?).map_err(|_| Error::Limit)?;
        if let Some(calls) = codex_session_core::audit::exec::direct(source) {
            write_json(&mut b.output, &calls);
        }
        Ok(())
    })
}

// Incremental version check for immutable compaction inputs. This is not
// the SHA-256 integrity check used by byte-exact archives.
#[unsafe(no_mangle)]
pub extern "C" fn fingerprint_v1(len: usize) -> u64 {
    BRIDGE.with_borrow_mut(|b| {
        if len == 0 {
            return std::mem::take(&mut b.fingerprint).finish();
        }
        if let Some(bytes) = b.input.get(..len) {
            b.fingerprint.write(bytes);
        }
        0
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn begin_headers_v3(compaction: bool) -> *const u8 {
    let reader = if compaction {
        Reader::compaction_headers()
    } else {
        Reader::headers()
    };
    start(Mode::Headers(Box::new(reader)), true)
}

#[unsafe(no_mangle)]
pub extern "C" fn begin_activity_v1(samples: u32, diagnostics: u32, detail: bool) -> *const u8 {
    let mut analyzer = if detail {
        Analyzer::with_detail(samples as usize, diagnostics as usize)
    } else {
        Analyzer::with_events(samples as usize, diagnostics as usize)
    };
    analyzer.enable_activity();
    start(Mode::Summary(Box::new(analyzer)), true)
}

// Enabled only for the bundled default decoder. A caller policy must
// still see the untouched input even for literal-only programs.
#[unsafe(no_mangle)]
pub extern "C" fn enable_literals_v1() {
    BRIDGE.with_borrow_mut(|b| {
        if let Some(Mode::Summary(analyzer)) = &mut b.task {
            analyzer.enable_literals();
        }
    });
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
pub extern "C" fn begin_detail(samples: u32, diagnostics: u32) -> *const u8 {
    let analyzer = Analyzer::with_detail(samples as usize, diagnostics as usize);
    start(Mode::Summary(Box::new(analyzer)), true)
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
            self.activity = Vec::new();
            self.timed = 0;
            self.steps = std::mem::take(&mut summary.token_usage.steps).into_iter();
        }
        write_json(&mut self.output, &summary);
    }

    fn snapshot(&mut self) -> Result<(), Error> {
        let Some(Mode::Summary(analyzer)) = self.task.as_ref() else {
            return Err(Error::Limit);
        };
        match analyzer.snapshot() {
            Ok(mut summary) => {
                self.log
                    .append(std::mem::take(&mut summary.activity_events), true)?;
                self.write_summary(summary);
            }
            Err(Error::NoSession) => return Ok(()),
            Err(e) => return Err(e),
        }
        Ok(())
    }

    fn process(&mut self, len: usize, last: bool) -> Result<(), Error> {
        let bytes = self.input.get(..len).ok_or(Error::Limit)?;
        self.task = match self.task.take().ok_or(Error::Limit)? {
            Mode::Trace(mut trace) => {
                trace.push(bytes)?;
                if last {
                    write_json(&mut self.output, &trace.finish()?);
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
                    write_json(&mut self.output, &inspector.finish()?);
                    None
                } else {
                    Some(Mode::Inspect(inspector))
                }
            }
            Mode::Summary(mut analyzer) => {
                analyzer.push(bytes)?;
                if last {
                    let mut summary = analyzer.finish()?;
                    if let Some(task) = &mut self.detail {
                        task.headers(&mut summary.events)?;
                    }
                    self.log
                        .append(std::mem::take(&mut summary.activity_events), false)?;
                    self.write_summary(summary);
                    None
                } else {
                    let mut events = analyzer.take_events();
                    if let Some(task) = &mut self.detail
                        && !events.is_empty()
                    {
                        task.headers(&mut events)?;
                    }
                    if !events.is_empty() {
                        self.log.append(analyzer.take_activity(), false)?;
                    }
                    if !events.is_empty() {
                        write_json(&mut self.output, &events);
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

#[unsafe(no_mangle)]
pub extern "C" fn history_page_v1() -> bool {
    BRIDGE.with_borrow(|b| matches!(&b.task,Some(Mode::Summary(a)) if a.history_page()))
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
    receive_with(bridge, pending, len, first, last, |bytes| {
        serde_json::from_slice(bytes).ok()
    })
}

fn receive_with<T>(
    bridge: &Bridge,
    pending: &mut Vec<u8>,
    len: usize,
    first: bool,
    last: bool,
    parse: impl Fn(&[u8]) -> Option<T>,
) -> Result<Option<(T, usize)>, Error> {
    if first {
        pending.clear();
    }
    let bytes = bridge.input.get(..len).ok_or(Error::Limit)?;
    let decode = |input: &[u8]| {
        parse(input)
            .map(|v| Some((v, input.len())))
            .ok_or(Error::Limit)
    };
    if first && last {
        return decode(bytes);
    }
    if pending.len() + len > 64 * 1024 * 1024 {
        *pending = Vec::new();
        return Err(Error::Limit);
    }
    pending.extend_from_slice(bytes);
    if !last {
        return Ok(None);
    }
    decode(&std::mem::take(pending))
}

// Responses contain only SDK-owned serializable types. Append directly so
// paged results can share the same buffer without intermediate JSON strings.
fn write_json(out: &mut Vec<u8>, value: &impl serde::Serialize) {
    serde_json::to_writer(out, value).expect("serializable SDK response");
}

fn respond(action: impl FnOnce(&mut Bridge) -> Result<(), Error>) -> i32 {
    BRIDGE.with_borrow_mut(|b| {
        b.output.clear();
        match action(b) {
            Ok(()) => b.output.len() as i32,
            Err(e) => {
                b.output.clear();
                b.output.extend_from_slice(e.code().as_bytes());
                -(b.output.len() as i32)
            }
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn output() -> *const u8 {
    BRIDGE.with_borrow(|b| b.output.as_ptr())
}

// Serialize public steps once. Only timeline readers retain the compact
// projection, moving shared strings out of each step as its page drains.
impl Bridge {
    fn step_page(&mut self, activity: bool) {
        for step in self.steps.by_ref() {
            self.output
                .push(if self.output.is_empty() { b'[' } else { b',' });
            write_json(&mut self.output, &step);
            if activity {
                self.activity.push(step.into());
            }
            if self.output.len() >= CAPACITY {
                break;
            }
        }
        if !self.output.is_empty() {
            self.output.push(b']');
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn next_steps() -> i32 {
    respond(|b| {
        b.step_page(false);
        Ok(())
    })
}

// One little-endian f64 per previous step, NaN for unknown. The host owns
// Date.parse semantics. It never has to reconstruct or send the samples.
#[unsafe(no_mangle)]
pub extern "C" fn next_activity_steps_v1(previous: usize) -> i32 {
    respond(|b| {
        let page = &mut b.activity[b.timed..];
        if previous != page.len() || previous > CAPACITY / 8 {
            return Err(Error::Limit);
        }
        for (sample, bytes) in page.iter_mut().zip(b.input.as_chunks::<8>().0) {
            let ms = f64::from_le_bytes(*bytes);
            if !ms.is_nan() && (ms.abs() > 8.64e15 || ms.fract() != 0.) {
                return Err(Error::Limit);
            }
            sample.set_timestamp(ms.is_finite().then_some(ms as i64));
        }
        b.timed = b.activity.len();
        b.step_page(true);
        Ok(())
    })
}
