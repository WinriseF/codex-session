//! Pull-based native adapter for the same bounded decoder as zstd.wasm.
use super::decoder::{Decoder, Failure};
use std::io::{self, Read};

pub struct ZstdReader<R> {
    source: R,
    decoder: Decoder,
    pending: std::ops::Range<usize>,
    eof: bool,
}

impl<R: Read> ZstdReader<R> {
    pub fn new(source: R) -> Self {
        Self {
            source,
            decoder: Decoder::default(),
            pending: 0..0,
            eof: false,
        }
    }

    fn refill(&mut self) -> io::Result<()> {
        let d = &mut self.decoder;
        let size = if d.end == 0 {
            let n = self.source.read(&mut d.input)?;
            self.eof = n == 0;
            n
        } else {
            0
        };
        let produced = d.advance(size, self.eof).map_err(|err| match err {
            Failure::Limit => io::ErrorKind::FileTooLarge,
            Failure::Invalid => io::ErrorKind::InvalidData,
        })?;
        self.pending = 0..produced;
        Ok(())
    }
}
impl<R: Read> Read for ZstdReader<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if buffer.is_empty() {
            return Ok(0);
        }
        while self.pending.is_empty() && !self.eof {
            self.refill()?;
        }
        let n = buffer.len().min(self.pending.len());
        let end = self.pending.start + n;
        buffer[..n].copy_from_slice(&self.decoder.output[self.pending.start..end]);
        self.pending.start = end;
        Ok(n)
    }
}
