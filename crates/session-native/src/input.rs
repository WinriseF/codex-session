//! Source and decoded byte accounting is intentionally separate. Gzip and
//! Zstd readers can buffer input, so only the final counts imply completion.
use codex_session_compression::ZstdReader;
use codex_session_core::{Error as CoreError, MAX_SAFE};
use flate2::read::MultiGzDecoder;
use std::{
    cell::Cell,
    io::{self, Read},
    ops::ControlFlow,
};

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Compression {
    #[default]
    Plain,
    Gzip,
    Zstd,
}

#[derive(Clone, Copy, Debug)]
pub struct Options {
    pub max_samples: usize,
    pub max_diagnostics: usize,
    pub max_decoded_bytes: u64,
    /// Decode compressed streams on a scoped worker. Disable for inputs
    /// that cannot tolerate bounded prefetch or have blocking reads.
    pub read_ahead: bool,
    /// Include record inventory and recorded timing in the summary only.
    pub inspection: bool,
}
impl Default for Options {
    fn default() -> Self {
        Self {
            max_samples: 100_000,
            max_diagnostics: 32,
            max_decoded_bytes: MAX_SAFE,
            read_ahead: true,
            inspection: false,
        }
    }
}
impl Options {
    pub(crate) fn validate(&self) -> Result<(), Error> {
        if self.max_samples > 100_000
            || self.max_diagnostics > 1024
            || self.max_decoded_bytes > MAX_SAFE
        {
            return Err(Error::Session(CoreError::Limit));
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Default, Debug, Eq, PartialEq)]
pub struct Progress {
    pub source_bytes: u64,
    pub decoded_bytes: u64,
}

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum Error {
    Input(io::ErrorKind),
    Decompression,
    Cancelled,
    Session(CoreError),
}
impl Error {
    pub fn code(self) -> &'static str {
        match self {
            Self::Input(_) => "INPUT_READ",
            Self::Decompression => "DECOMPRESSION_FAILED",
            Self::Cancelled => "ABORTED",
            Self::Session(err) => err.code(),
        }
    }
}
impl From<CoreError> for Error {
    fn from(error: CoreError) -> Self {
        Self::Session(error)
    }
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.code())
    }
}
impl std::error::Error for Error {}

struct Source<'a, R> {
    input: R,
    bytes: &'a Cell<u64>,
    failed: &'a Cell<Option<io::ErrorKind>>,
}
impl<R: Read> Read for Source<'_, R> {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        match self.input.read(out) {
            Ok(n) => {
                let size = self.bytes.get() + n as u64;
                if size > MAX_SAFE {
                    return Err(io::ErrorKind::FileTooLarge.into());
                }
                self.bytes.set(size);
                Ok(n)
            }
            Err(e) => {
                if e.kind() != io::ErrorKind::Interrupted {
                    self.failed.set(Some(e.kind()))
                }
                Err(e)
            }
        }
    }
}

const PAGE: usize = 128 << 10;

pub(super) fn read<R: Read + Send>(
    source: R,
    format: Compression,
    options: &Options,
    mut progress: impl FnMut(Progress) -> ControlFlow<()>,
    mut push: impl FnMut(&[u8]) -> Result<(), CoreError>,
) -> Result<Progress, Error> {
    if progress(Progress::default()).is_break() {
        return Err(Error::Cancelled);
    }
    let mut consume = |state, data: &[u8]| {
        if !data.is_empty() {
            push(data)?
        }
        if progress(state).is_break() {
            return Err(Error::Cancelled);
        }
        Ok(())
    };
    if !options.read_ahead || format == Compression::Plain {
        return decode(source, format, options, |state, buf, n| {
            consume(state, &buf[..n])?;
            Ok(buf)
        });
    }
    // Three reusable pages cap decoded bytes in flight, including the page
    // being filled. A dropped channel wakes either side on failure or abort.
    std::thread::scope(|scope| {
        use std::sync::mpsc::sync_channel;
        let (send, pages) = sync_channel(2);
        let (recycle, free) = sync_channel(3);
        for _ in 0..2 {
            recycle.send(vec![0; PAGE]).map_err(|_| Error::Cancelled)?;
        }
        let worker = std::thread::Builder::new()
            .name("session-decode".into())
            .spawn_scoped(scope, move || {
                decode(source, format, options, |state, buf, n| {
                    send.send((state, buf, n)).map_err(|_| Error::Cancelled)?;
                    free.recv().map_err(|_| Error::Cancelled)
                })
            })
            .map_err(|e| Error::Input(e.kind()))?;
        for (state, buf, n) in pages {
            consume(state, &buf[..n])?;
            // The producer can already have validated the last frame.
            let _ = recycle.send(buf);
        }
        worker.join().map_err(|_| Error::Decompression)?
    })
}

fn decode<R: Read>(
    source: R,
    format: Compression,
    options: &Options,
    mut submit: impl FnMut(Progress, Vec<u8>, usize) -> Result<Vec<u8>, Error>,
) -> Result<Progress, Error> {
    let bytes = Cell::new(0);
    let failed = Cell::new(None);
    let raw = Source {
        input: source,
        bytes: &bytes,
        failed: &failed,
    };
    let mut state = Progress::default();
    let mut reader: Box<dyn Read + '_> = match format {
        Compression::Plain => Box::new(raw),
        Compression::Gzip => Box::new(MultiGzDecoder::new(raw)),
        Compression::Zstd => Box::new(ZstdReader::new(raw)),
    };
    let mut buf = vec![0; PAGE];
    loop {
        let size = match reader.read(&mut buf) {
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => {
                return Err(if let Some(kind) = failed.get() {
                    Error::Input(kind)
                } else if e.kind() == io::ErrorKind::FileTooLarge {
                    Error::Session(CoreError::Limit)
                } else {
                    Error::Decompression
                });
            }
        };
        let previous = state;
        state.source_bytes = bytes.get();
        state.decoded_bytes += size as u64;
        if state.decoded_bytes > options.max_decoded_bytes {
            return Err(Error::Session(CoreError::Limit));
        }
        if state != previous {
            buf = submit(state, buf, size)?;
        }
        if size == 0 {
            return Ok(state);
        }
    }
}
