//! Hash literal inline image URLs in a bounded buffer. Keep raw and decoded
//! identities separate: equal pixels or bytes need not have equal JSON text.
use crate::{Error, MAX_SAFE, Reader, Record};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};
use memchr::memchr3_iter;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
pub mod archive;
use sha2::{Digest, Sha256};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Image {
    byte_start: u64,
    byte_end: u64,
    line: u64,
    snapshot: bool,
    raw_sha256: String,
    binary_sha256: String,
    binary_bytes: u64,
    distance_bytes: Option<u64>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    bytes: u64,
    sha256: String,
    images: Vec<Image>,
    unique_strings: usize,
    unique_images: usize,
    duplicate_bytes: u64,
    snapshot_bytes: u64,
}

const BLOCK: usize = 8192;
#[derive(Default)]
struct Candidate {
    start: u64,
    raw: Sha256,
    binary: Sha256,
    header: bool,
    buffer: Vec<u8>,
    decoded: u64,
}
impl Candidate {
    fn append(&mut self, mut bytes: &[u8]) -> bool {
        const PREFIX: &[u8] = b"data:image/";
        if !self.header {
            while let Some((&ch, rest)) = bytes.split_first() {
                let n = self.buffer.len();
                if n >= 128 || (n < PREFIX.len() && !ch.eq_ignore_ascii_case(&PREFIX[n])) {
                    return false;
                }
                self.buffer.push(ch);
                bytes = rest;
                if ch == b',' {
                    self.buffer.make_ascii_lowercase();
                    if !self.buffer.ends_with(b";base64,") {
                        return false;
                    }
                    self.header = true;
                    self.buffer.clear();
                    break;
                }
            }
        }
        while !bytes.is_empty() {
            let n = (BLOCK - self.buffer.len()).min(bytes.len());
            self.buffer.extend_from_slice(&bytes[..n]);
            bytes = &bytes[n..];
            if self.buffer.len() == BLOCK && !bytes.is_empty() && !self.flush(false) {
                return false;
            }
        }
        true
    }
    fn flush(&mut self, last: bool) -> bool {
        if !last && self.buffer.contains(&b'=') {
            return false;
        }
        let mut bytes = [0u8; BLOCK / 4 * 3];
        let codec = if last && !self.buffer.len().is_multiple_of(4) {
            STANDARD_NO_PAD
        } else {
            STANDARD
        };
        let Ok(n) = codec.decode_slice(&self.buffer, &mut bytes) else {
            return false;
        };
        self.binary.update(&bytes[..n]);
        self.decoded += n as u64;
        self.buffer.clear();
        true
    }
    fn finish(mut self, end: u64) -> Option<Image> {
        if !self.header || !self.flush(true) || self.decoded == 0 {
            return None;
        }
        Some(Image {
            byte_start: self.start,
            byte_end: end,
            line: 0,
            snapshot: false,
            raw_sha256: format!("{:x}", self.raw.finalize()),
            binary_sha256: format!("{:x}", self.binary.finalize()),
            binary_bytes: self.decoded,
            distance_bytes: None,
        })
    }
}

#[derive(Default)]
struct Images {
    quoted: bool,
    // A fixed prefix suffices to recognize media keys. The independent
    // JSON reader remains authoritative for validation and row boundaries.
    key: Vec<u8>,
    media_value: bool,
    containers: Vec<bool>,
    escape: bool,
    current: Option<Candidate>,
    found: Vec<Image>,
    committed: usize,
}
impl Images {
    fn bytes(&mut self, bytes: &[u8]) {
        if !self.quoted {
            for &b in bytes {
                match b {
                    b':' => {
                        self.media_value = matches!(
                            self.key.as_slice(),
                            b"image_url"
                                | b"imageUrl"
                                | b"image"
                                | b"images"
                                | b"local_images"
                                | b"url"
                                | b"data"
                        )
                    }
                    b'[' | b'{' => {
                        if self.containers.len() < 128 {
                            self.containers.push(b == b'[' && self.media_value)
                        }
                        self.media_value = self.containers.last() == Some(&true)
                    }
                    b'}' | b']' => {
                        self.containers.pop();
                        self.media_value = false
                    }
                    b',' => self.media_value = self.containers.last() == Some(&true),
                    _ => {}
                }
            }
            return;
        }
        if self.key.len() < 24 {
            self.key
                .extend_from_slice(&bytes[..bytes.len().min(24 - self.key.len())]);
        }
        if let Some(c) = self.current.as_mut() {
            c.raw.update(bytes);
            if !c.append(bytes) {
                self.current = None
            }
        }
    }
    fn push(&mut self, input: &[u8], offset: u64) -> Result<(), Error> {
        let mut pos = 0;
        for i in memchr3_iter(b'"', b'\\', b'\n', input) {
            if i > pos {
                if self.escape {
                    if input[pos] != b'/' {
                        self.current = None
                    }
                    self.escape = false
                }
                self.bytes(&input[pos..i]);
            }
            match input[i] {
                b'\n' => {
                    self.quoted = false;
                    self.media_value = false;
                    self.containers.clear();
                    self.escape = false;
                    self.current = None;
                }
                _ if self.escape => {
                    self.current = None;
                    self.escape = false;
                }
                b'\\' if self.quoted => {
                    if let Some(c) = self.current.as_mut() {
                        c.raw.update(b"\\")
                    }
                    self.escape = true
                }
                b'"' if self.quoted => {
                    self.quoted = false;
                    if let Some(image) = self
                        .current
                        .take()
                        .and_then(|c| c.finish(offset + i as u64))
                    {
                        if self.found.len() >= 100_000 {
                            return Err(Error::Limit);
                        }
                        self.found.push(image)
                    }
                }
                b'"' => {
                    self.quoted = true;
                    self.key.clear();
                    self.current = self.media_value.then(|| Candidate {
                        start: offset + i as u64 + 1,
                        ..Default::default()
                    })
                }
                _ => {}
            }
            pos = i + 1;
        }
        if pos < input.len() {
            if self.escape {
                if input[pos] != b'/' {
                    self.current = None
                }
                self.escape = false;
            }
            self.bytes(&input[pos..])
        }
        Ok(())
    }
    fn commit(&mut self, row: Record) {
        while let Some(image) = self.found.get_mut(self.committed) {
            if image.byte_start >= row.location.line_end {
                break;
            }
            image.snapshot = row.kind.as_deref() == Some("compacted");
            if row.diagnostic.is_none() {
                image.line = row.location.line
            }
            self.committed += 1;
        }
    }
}
#[derive(Default)]
pub struct Scanner {
    hash: Sha256,
    offset: u64,
    reader: Option<Reader>,
    images: Images,
}
impl Scanner {
    pub fn new(images: bool) -> Self {
        Self {
            reader: images.then(Reader::index_only),
            ..Default::default()
        }
    }
    pub fn push(&mut self, bytes: &[u8]) -> Result<(), Error> {
        if self.offset + bytes.len() as u64 > MAX_SAFE {
            return Err(Error::Overflow);
        }
        self.hash.update(bytes);
        if let Some(reader) = &mut self.reader {
            self.images.push(bytes, self.offset)?;
            reader.push(bytes, |r| self.images.commit(r))
        }
        self.offset += bytes.len() as u64;
        Ok(())
    }
    pub fn finish(mut self) -> Report {
        if let Some(reader) = self.reader {
            reader.finish(|r| self.images.commit(r));
        }
        self.images.found.retain(|i| i.line != 0);
        let mut raw = HashSet::new();
        let mut previous = HashMap::new();
        let mut duplicate_bytes = 0;
        let mut snapshot_bytes = 0;
        for image in &mut self.images.found {
            let size = image.byte_end - image.byte_start;
            if image.snapshot {
                snapshot_bytes += size;
            }
            if !raw.insert(&image.raw_sha256) {
                duplicate_bytes += size;
            }
            image.distance_bytes = previous
                .insert(&image.binary_sha256, image.byte_start)
                .map(|prev| image.byte_start - prev);
        }
        Report {
            unique_strings: raw.len(),
            unique_images: previous.len(),
            duplicate_bytes,
            snapshot_bytes,
            bytes: self.offset,
            sha256: format!("{:x}", self.hash.finalize()),
            images: self.images.found,
        }
    }
}
