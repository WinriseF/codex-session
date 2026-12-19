//! Native SDK adapter. Only consume a supplied Read stream. No directory
//! traversal, filesystem discovery, JavaScript runtime or worker required.
#![forbid(unsafe_code)]
#![doc = include_str!("../../../docs/native.md")]
#[cfg(feature = "scripts")]
pub mod detail;
mod input;
#[cfg(feature = "shell")]
pub mod shell;
mod timeline;
pub use codex_session_core::timeline::activity::snapshot::Snapshot as TimelineSnapshot;
pub use input::{Compression, Error, Options, Progress};
pub use timeline::{ActivityReader, DateParser, TimelineAnalysis, Tools};

use codex_session_core::{Analyzer, Summary};
use std::{io::Read, ops::ControlFlow};

/// Physical sizes refer to the supplied reader. Summary locations refer
/// to the decoded JSONL, including the BOM and original line endings.
pub struct Parsed<T> {
    pub source_bytes: u64,
    pub result: T,
}

/// Read one summary and return only after the decoder validates the last frame.
pub fn summarize<R: Read + Send>(
    source: R,
    format: Compression,
    options: Options,
) -> Result<Parsed<Summary>, Error> {
    summarize_with(source, format, options, |_| ControlFlow::Continue(()))
}

/// Return Break to stop reading. No partial result is committed on cancellation.
pub fn summarize_with<R: Read + Send>(
    source: R,
    format: Compression,
    options: Options,
    progress: impl FnMut(Progress) -> ControlFlow<()>,
) -> Result<Parsed<Summary>, Error> {
    options.validate()?;
    let mut analyzer = if options.inspection {
        Analyzer::with_inspection(options.max_samples, options.max_diagnostics)
    } else {
        Analyzer::new(options.max_samples, options.max_diagnostics)
    };
    let counts = input::read(source, format, &options, progress, |bytes| {
        analyzer.push(bytes)
    })?;
    Ok(Parsed {
        source_bytes: counts.source_bytes,
        result: analyzer.finish()?,
    })
}
