//! CSAR1 plans contain byte ranges, not file contents or filesystem paths.
use super::Report;
use crate::{Error, Error::InvalidArchive, MAX_SAFE, checked_sum};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

const MAX_FILES: usize = 10_000;
const MAX_PARTS: usize = 300_000;
const MAX_MANIFEST: usize = 16 * 1024 * 1024;

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "MediaEntry"))]
#[derive(Serialize, Deserialize)]
struct Entry {
    id: String,
    size: u64,
    sha256: String,
    parts: Vec<usize>,
}
#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "MediaManifest"))]
#[derive(Default, Serialize, Deserialize)]
pub struct Manifest {
    files: Vec<Entry>,
    lengths: Vec<u64>,
}
#[derive(Default)]
pub struct Builder {
    manifest: Manifest,
    resources: HashMap<String, usize>,
    ids: HashSet<String>,
    references: usize,
    source_bytes: u64,
    duplicate_bytes: u64,
}
#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "MediaPackage"))]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Package {
    prefix: String,
    source_bytes: u64,
    duplicate_bytes: u64,
    unique_strings: usize,
}

fn valid(id: &str) -> bool {
    !id.is_empty() && id.encode_utf16().count() <= 4096
}

impl Builder {
    pub fn append(&mut self, id: String, report: Report) -> Result<Vec<(u64, u64)>, Error> {
        if self.manifest.files.len() >= MAX_FILES {
            return Err(Error::Limit);
        }
        if !valid(&id) || !self.ids.insert(id.clone()) {
            return Err(InvalidArchive);
        }
        self.source_bytes = checked_sum(self.source_bytes, report.bytes)?;
        let mut ranges = vec![];
        let mut parts = vec![];
        let mut push = |start: u64, end: u64, hash: Option<String>| -> Result<(), Error> {
            if start == end {
                return Ok(());
            }
            self.references += 1;
            if self.references > MAX_PARTS {
                return Err(Error::Limit);
            }
            let len = end.checked_sub(start).ok_or(InvalidArchive)?;
            if let Some(index) = hash.as_ref().and_then(|h| self.resources.get(h)) {
                if self.manifest.lengths[*index] != len {
                    return Err(InvalidArchive);
                }
                parts.push(*index);
                self.duplicate_bytes += len;
            } else {
                let index = self.manifest.lengths.len();
                if let Some(h) = hash {
                    self.resources.insert(h, index);
                }
                parts.push(index);
                self.manifest.lengths.push(len);
                ranges.push((start, end));
            }
            Ok(())
        };
        let mut cursor = 0;
        for img in report.images {
            push(cursor, img.byte_start, None)?;
            push(img.byte_start, img.byte_end, Some(img.raw_sha256))?;
            cursor = img.byte_end;
        }
        push(cursor, report.bytes, None)?;
        self.manifest.files.push(Entry {
            id,
            size: report.bytes,
            sha256: report.sha256,
            parts,
        });
        Ok(ranges)
    }
    pub fn finish(self) -> Result<Package, Error> {
        if self.manifest.files.is_empty() {
            return Err(Error::Limit);
        }
        let raw = serde_json::to_string(&self.manifest).map_err(|_| InvalidArchive)?;
        if raw.len() > MAX_MANIFEST {
            return Err(Error::Limit);
        }
        let prefix = format!(
            "CSAR1\n{:08x}{}{raw}",
            raw.len(),
            super::hex(Sha256::digest(raw.as_bytes()))
        );
        Ok(Package {
            prefix,
            source_bytes: self.source_bytes,
            duplicate_bytes: self.duplicate_bytes,
            unique_strings: self.resources.len(),
        })
    }
}

pub fn restore(raw: &str, hash: &str, body: u64, max: u64) -> Result<Manifest, Error> {
    if raw.len() > MAX_MANIFEST || super::hex(Sha256::digest(raw.as_bytes())) != hash {
        return Err(InvalidArchive);
    }
    let plan: Manifest = serde_json::from_str(raw).map_err(|_| InvalidArchive)?;
    if plan.files.is_empty()
        || plan.files.len() > MAX_FILES
        || plan.lengths.len() > MAX_PARTS
        || body > MAX_SAFE
    {
        return Err(InvalidArchive);
    }
    let mut left = body;
    for len in &plan.lengths {
        if *len == 0 {
            return Err(InvalidArchive);
        }
        left = left.checked_sub(*len).ok_or(InvalidArchive)?;
    }
    if left != 0 {
        return Err(InvalidArchive);
    }
    let mut ids = HashSet::new();
    let mut next = 0;
    let mut remaining = max;
    let mut references = 0;
    for file in &plan.files {
        if !valid(&file.id)
            || !ids.insert(&file.id)
            || file.size > MAX_SAFE
            || file.sha256.len() != 64
            || !file.sha256.bytes().all(|c| c.is_ascii_hexdigit())
        {
            return Err(InvalidArchive);
        }
        remaining = remaining.checked_sub(file.size).ok_or(Error::Limit)?;
        let mut bytes = file.size;
        references += file.parts.len();
        if references > MAX_PARTS {
            return Err(InvalidArchive);
        }
        for index in &file.parts {
            if *index > next {
                return Err(InvalidArchive);
            }
            if *index == next {
                next += 1;
            }
            bytes = bytes
                .checked_sub(*plan.lengths.get(*index).ok_or(InvalidArchive)?)
                .ok_or(InvalidArchive)?;
        }
        if bytes != 0 {
            return Err(InvalidArchive);
        }
    }
    if next != plan.lengths.len() {
        return Err(InvalidArchive);
    }
    Ok(plan)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn share_equal_strings_across_files_only() {
        let mut builder = Builder::default();
        for (i, id) in ["a", "b"].into_iter().enumerate() {
            let mut scanner = crate::media::Scanner::new(true);
            scanner.push(br#"{"type":"response_item","payload":{"image_url":"data:image/png;base64,YQ=="}}"#).unwrap();
            let ranges = builder.append(id.into(), scanner.finish()).unwrap();
            assert_eq!(ranges.len(), 3 - i);
        }
        let size = builder.manifest.lengths.iter().sum();
        let pack = builder.finish().unwrap();
        assert!(pack.duplicate_bytes > 0);
        let raw = &pack.prefix[78..];
        let hash = &pack.prefix[14..78];
        assert_eq!(restore(raw, hash, size, MAX_SAFE).unwrap().files.len(), 2);
        assert!(matches!(
            restore(raw, hash, size + 1, MAX_SAFE),
            Err(InvalidArchive)
        ));
        assert!(matches!(restore(raw, hash, size, 1), Err(Error::Limit)));
    }
}
