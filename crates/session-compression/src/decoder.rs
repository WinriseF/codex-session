//! Bounded streaming Zstandard adapter. One decoder per WASM instance.
//! A call consumes complete blocks and returns at most one output page.
#![forbid(unsafe_code)]

use ruzstd::decoding::{BlockDecodingStrategy, FrameDecoder};

use std::io::Read;

const BLOCK: usize = 128 * 1024;
const WINDOW: u64 = 8 * 1024 * 1024;

#[derive(Debug, PartialEq)]
pub(super) enum Failure {
    Invalid,
    Limit,
}

#[derive(Default)]
struct Frame {
    checksum: bool,
    has_size: bool,
    emitted: u64,
}

pub(super) struct Decoder {
    codec: FrameDecoder,
    pub(super) input: Vec<u8>,
    pub(super) output: Vec<u8>,
    start: usize,
    pub(super) end: usize,
    frame: Option<Frame>,
    completed: bool,
    skip: u32,
}

impl Default for Decoder {
    fn default() -> Self {
        let mut codec = FrameDecoder::new();
        codec.set_max_window_size(WINDOW);
        Self {
            codec,
            input: vec![0; 2 * BLOCK],
            output: vec![0; BLOCK],
            start: 0,
            end: 0,
            frame: None,
            completed: false,
            skip: 0,
        }
    }
}

impl Decoder {
    // RFC 8878, section 3.1.1. Never hand the codec a partial block.
    pub(super) fn advance(&mut self, added: usize, eof: bool) -> Result<usize, Failure> {
        use Failure::*;
        if added > self.input.len() - self.end {
            return Err(Invalid);
        }
        self.end += added;
        let mut written = 0;
        while written < BLOCK {
            let bytes = &self.input[self.start..self.end];
            if self.skip != 0 {
                let n = bytes.len().min(self.skip as usize);
                if n == 0 {
                    break;
                }
                self.start += n;
                self.skip -= n as u32;
                continue;
            }
            if let Some(frame) = &mut self.frame {
                if self.codec.can_collect() > 0 {
                    let n = self
                        .codec
                        .read(&mut self.output[written..])
                        .map_err(|_| Invalid)?;
                    if n == 0 {
                        return Err(Invalid);
                    }
                    written += n;
                    frame.emitted += n as u64;
                    continue;
                }
                if self.codec.is_finished() {
                    if (frame.has_size && self.codec.content_size() != frame.emitted)
                        || (frame.checksum
                            && self.codec.get_checksum_from_data()
                                != self.codec.get_calculated_checksum())
                    {
                        return Err(Invalid);
                    }
                    self.frame = None;
                    self.completed = true;
                    continue;
                }
                if bytes.len() < 3 {
                    break;
                }
                let header = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], 0]);
                let size = (header >> 3) as usize;
                if size > BLOCK {
                    return Err(Invalid);
                }
                let encoded = match (header >> 1) & 3 {
                    1 => 1,
                    3 => return Err(Invalid),
                    _ => size,
                };
                let trailer = if header & 1 == 1 && frame.checksum {
                    4
                } else {
                    0
                };
                let len = 3 + encoded + trailer;
                if bytes.len() < len {
                    break;
                }
                self.codec
                    .decode_blocks(&bytes[..len], BlockDecodingStrategy::UptoBlocks(1))
                    .map_err(|_| Invalid)?;
                self.start += len;
            } else {
                if bytes.len() < 5 {
                    break;
                }
                let magic = u32::from_le_bytes(bytes[..4].try_into().unwrap());
                if (0x184d2a50..=0x184d2a5f).contains(&magic) {
                    if bytes.len() < 8 {
                        break;
                    }
                    self.skip = u32::from_le_bytes(bytes[4..8].try_into().unwrap());
                    self.start += 8;
                    continue;
                }
                let flags = bytes[4];
                if magic != 0xfd2fb528 || flags & 8 != 0 {
                    return Err(Invalid);
                }
                let single = flags & 32 != 0;
                let size_bytes = [usize::from(single), 2, 4, 8][(flags >> 6) as usize];
                let len =
                    5 + usize::from(!single) + [0, 1, 2, 4][(flags & 3) as usize] + size_bytes;
                if bytes.len() < len {
                    break;
                }
                self.codec.reset(&bytes[..len]).map_err(|e| match e {
                    ruzstd::decoding::errors::FrameDecoderError::WindowSizeTooBig { .. } => Limit,
                    _ => Invalid,
                })?;
                self.start += len;
                self.frame = Some(Frame {
                    checksum: flags & 4 != 0,
                    has_size: size_bytes != 0,
                    emitted: 0,
                });
            }
        }
        if written < BLOCK {
            if eof
                && (self.frame.is_some()
                    || self.start != self.end
                    || self.skip != 0
                    || !self.completed)
            {
                return Err(Invalid);
            }
            self.input.copy_within(self.start..self.end, 0);
            self.end -= self.start;
            self.start = 0;
        }
        Ok(written)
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
