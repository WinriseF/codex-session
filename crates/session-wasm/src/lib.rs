//! One WebAssembly instance per task or resident database, no host imports or JS-managed allocations.
//! Only the designated input slice is writable. Output lives until the next call.
mod audit;
mod database;
mod detail;
mod exec;
mod index;
mod media;
mod records;
mod shell;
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
    compact: bool,
    header: Option<Box<Summary>>,
    projection: Option<Box<codex_session_core::timeline::activity::snapshot::Snapshot>>,
    activity: Vec<codex_session_core::timeline::activity::Sample>,
    timed: usize,
    sparse: bool,
    log: codex_session_core::timeline::activity::Log,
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
        compact:false,
        header:None,
        projection:None,
        activity:Vec::new(),
        timed:0,
        sparse:false,
        log:Default::default(),
        detail:None,
    });
}

fn start(task: Mode, v2: bool) -> *const u8 {
    BRIDGE.with_borrow_mut(|b| {
        b.v2 = v2;
        b.steps = Default::default();
        b.header = None;
        b.projection = None;
        b.compact = false;
        b.activity = Vec::new();
        b.timed = 0;
        b.log = Default::default();
        b.sparse = false;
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

// Enable sparse host patches. Only the default decoder opts into literal
// projection. Custom policies always receive the untouched input.
#[unsafe(no_mangle)]
pub extern "C" fn configure_activity_v2(literals: bool) {
    BRIDGE.with_borrow_mut(|b| {
        if let Some(Mode::Summary(analyzer)) = &mut b.task {
            analyzer.configure_activity(literals);
            b.sparse = true;
        }
    });
}

// One-shot imports can keep the entire reconciled ledger in this instance
// until activity has been resolved. Public analyses still return every step.
#[unsafe(no_mangle)]
pub extern "C" fn configure_snapshot_v1() {
    BRIDGE.with_borrow_mut(|b| {
        if b.sparse && b.detail.is_none() && matches!(b.task, Some(Mode::Summary(_))) {
            b.compact = true;
        }
    })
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
        if !self.v2 {
            write_json(&mut self.output, &summary);
            return;
        }
        self.activity = Vec::new();
        self.timed = 0;
        let steps = std::mem::take(&mut summary.token_usage.steps);
        write_json(&mut self.output, &summary);
        if self.compact {
            summary.token_usage.steps = steps;
            self.header = Some(Box::new(summary));
        } else {
            self.steps = steps.into_iter();
        }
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
                    self.log
                        .append(std::mem::take(&mut summary.activity_events), false)?;
                    if let Some(task) = &mut self.detail {
                        task.process(&mut self.log, bytes, false, &mut summary.events)?;
                        task.journal()?.overview(&summary);
                    }
                    self.write_summary(summary);
                    None
                } else {
                    let mut events = analyzer.take_events();
                    let activity = analyzer.take_activity();
                    if !activity.is_empty() {
                        self.log.append(activity, false)?;
                    }
                    if let Some(task) = &mut self.detail {
                        task.process(&mut self.log, bytes, analyzer.history_page(), &mut events)?;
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

// Bound each output page by serialized size. Only the last row can overrun.
fn write_page(
    out: &mut Vec<u8>,
    rows: impl Iterator<Item = impl serde::Serialize>,
    name: Option<&str>,
) -> bool {
    for row in rows {
        if out.is_empty() {
            if let Some(key) = name {
                out.push(b'{');
                write_json(out, &key);
                out.push(b':');
            }
            out.push(b'[');
        } else {
            out.push(b',')
        }
        write_json(out, &row);
        if out.len() >= CAPACITY {
            break;
        }
    }
    if out.is_empty() {
        return false;
    }
    out.push(b']');
    if name.is_some() {
        out.push(b'}');
    }
    true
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

fn step_time(
    out: &mut Vec<u8>,
    sample: &codex_session_core::timeline::activity::Sample,
    step: &Step,
) {
    if sample.missing_timestamp() {
        write_json(out, &step.timestamp);
    } else {
        out.extend_from_slice(b"null");
    }
}

// Serialize public steps once. Only timeline readers retain the compact
// projection, moving shared strings out of each step as its page drains.
impl Bridge {
    fn step_page(&mut self, activity: bool) -> Result<(), Error> {
        if let Some(header) = &self.header {
            if !activity {
                return Err(Error::Limit);
            }
            let steps = header
                .token_usage
                .steps
                .get(self.timed..)
                .ok_or(Error::Limit)?;
            for step in steps.iter().take(CAPACITY / 8) {
                self.output
                    .push(if self.output.is_empty() { b'[' } else { b',' });
                let sample = codex_session_core::timeline::activity::Sample::from(step);
                step_time(&mut self.output, &sample, step);
                self.activity.push(sample);
                if self.output.len() >= CAPACITY {
                    break;
                }
            }
            if !self.output.is_empty() {
                self.output.push(b']');
            }
            return Ok(());
        }
        for step in self.steps.by_ref() {
            self.output
                .push(if self.output.is_empty() { b'[' } else { b',' });
            if activity {
                let sample = codex_session_core::timeline::activity::Sample::from(&step);
                if let Some(task) = &mut self.detail {
                    // The detail journal consumes the original step. Only
                    // fallback timestamps need a round trip through Date.
                    step_time(&mut self.output, &sample, &step);
                    task.journal()?.step(step)?;
                } else {
                    write_json(&mut self.output, &step);
                }
                self.activity.push(sample);
            } else {
                write_json(&mut self.output, &step);
            }
            if self.output.len() >= CAPACITY || self.activity.len() - self.timed == CAPACITY / 8 {
                break;
            }
        }
        if !self.output.is_empty() {
            self.output.push(b']');
        }
        Ok(())
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn next_steps() -> i32 {
    respond(|b| b.step_page(false))
}

// Legacy hosts send one f64 per step. After configure_activity_v2, only
// unrecognized timestamps need Date.parse. Publish a count and the indexes
// in the high word of each 8-byte slot, then consume the f64 replacements
// in the same order. The page never crosses an await with a live JS view.
#[unsafe(no_mangle)]
pub extern "C" fn next_activity_steps_v1(previous: usize) -> i32 {
    respond(|b| {
        let page = &mut b.activity[b.timed..];
        if previous != page.len() || previous > CAPACITY / 8 {
            return Err(Error::Limit);
        }
        let sparse = b.sparse;
        let pending = |sample: &codex_session_core::timeline::activity::Sample| {
            !sparse || sample.missing_timestamp()
        };
        for (sample, bytes) in page
            .iter_mut()
            .filter(|s| pending(s))
            .zip(b.input.as_chunks::<8>().0)
        {
            let ms = f64::from_le_bytes(*bytes);
            if !ms.is_nan() && (ms.abs() > 8.64e15 || ms.fract() != 0.) {
                return Err(Error::Limit);
            }
            sample.set_timestamp(ms.is_finite().then_some(ms as i64));
        }
        b.timed = b.activity.len();
        b.step_page(true)?;
        if sparse {
            let page = &b.activity[b.timed..];
            if page.len() > CAPACITY / 8 {
                return Err(Error::Limit);
            }
            let mut count = 0;
            for (index, sample) in page.iter().enumerate() {
                if pending(sample) {
                    b.input[count * 8 + 4..count * 8 + 8]
                        .copy_from_slice(&(index as u32).to_le_bytes());
                    count += 1;
                }
            }
            b.input[..4].copy_from_slice(&(count as u32).to_le_bytes());
        }
        Ok(())
    })
}
