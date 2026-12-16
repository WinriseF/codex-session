//! One bounded Zstd stream per decoder. libzstd owns frame and checksum validation.
#![forbid(unsafe_code)]
use zstd_safe::{DCtx, DParameter, InBuffer, OutBuffer, is_error_kind, zstd_sys::ZSTD_ErrorCode};

const PAGE: usize = 128 * 1024;
const WINDOW_LOG_MAX: u32 = 23; // 8 MiB

#[derive(Debug, PartialEq)]
pub(super) enum Failure {
    Invalid,
    Limit,
}

pub(super) struct Decoder {
    codec: DCtx<'static>,
    pub(super) input: Vec<u8>,
    pub(super) output: Vec<u8>,
    pub(super) end: usize,
    start: usize,
    boundary: bool,
}

impl Default for Decoder {
    fn default() -> Self {
        let mut codec = DCtx::create();
        codec
            .set_parameter(DParameter::WindowLogMax(WINDOW_LOG_MAX))
            .unwrap();
        Self {
            codec,
            input: vec![0; 2 * PAGE],
            output: vec![0; PAGE],
            end: 0,
            start: 0,
            boundary: false,
        }
    }
}

impl Decoder {
    pub(super) fn advance(&mut self, added: usize, eof: bool) -> Result<usize, Failure> {
        if added > self.input.len() - self.end {
            return Err(Failure::Invalid);
        }
        self.end += added;
        let mut src = InBuffer::around(&self.input[..self.end]);
        src.pos = self.start;
        let size = self.output.len();
        let mut dest = OutBuffer::around(self.output.as_mut_slice());
        while dest.pos() < size && src.pos < self.end {
            let before = (src.pos, dest.pos());
            let remaining = self
                .codec
                .decompress_stream(&mut dest, &mut src)
                .map_err(|code| {
                    if is_error_kind(
                        code,
                        ZSTD_ErrorCode::ZSTD_error_frameParameter_windowTooLarge,
                    ) {
                        Failure::Limit
                    } else {
                        Failure::Invalid
                    }
                })?;
            // A following partial frame must invalidate an earlier successful end.
            self.boundary = remaining == 0;
            if (src.pos, dest.pos()) == before {
                return Err(Failure::Invalid);
            }
        }
        // Keep unconsumed input in place until the next output page is requested.
        let consumed = src.pos;
        self.start = consumed;
        if consumed == self.end {
            self.start = 0;
            self.end = 0;
        }
        if eof && dest.pos() < size && !self.boundary {
            return Err(Failure::Invalid);
        }
        Ok(dest.pos())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Single segment frame, 3 bytes uncompressed, one raw block.
    const FRAME: &[u8] = b"\x28\xb5\x2f\xfd\x20\x03\x19\x00\x00abc";

    fn run(bytes: &[u8], width: usize) -> Result<Vec<u8>, Failure> {
        let mut d = Decoder::default();
        let mut result = Vec::new();
        for part in bytes.chunks(width) {
            d.input[d.end..d.end + part.len()].copy_from_slice(part);
            let n = d.advance(part.len(), false)?;
            result.extend_from_slice(&d.output[..n]);
        }
        let n = d.advance(0, true)?;
        result.extend_from_slice(&d.output[..n]);
        Ok(result)
    }

    #[test]
    fn repeated_frames_and_every_truncation() {
        let pair = FRAME.repeat(2);
        for width in 1..=pair.len() {
            assert_eq!(run(&pair, width).unwrap(), b"abcabc");
        }
        for len in 0..FRAME.len() {
            assert_eq!(run(&FRAME[..len], 1), Err(Failure::Invalid));
        }
    }

    #[test]
    fn validate_before_accepting_frame() {
        let mut data = FRAME.to_vec();
        data[5] = 4;
        assert_eq!(run(&data, 3), Err(Failure::Invalid));
        data[4] = 0;
        data[5] = 112; // 16 MiB window
        assert_eq!(run(&data, 1), Err(Failure::Limit));
        assert_eq!(run(&[FRAME, b"bad"].concat(), 5), Err(Failure::Invalid));
    }
}
