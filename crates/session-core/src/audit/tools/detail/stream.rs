//! Stream validated bodies into the journal. If the grammar frontend needs
//! the input buffer, defer only later selected records on the same page.
//! The grammar response must be joined before any subsequent output.
use super::{Header, Journal, Row};
use crate::{Error, Location, audit::fragments::Fragments, timeline::activity::Log};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;

#[derive(Serialize)]
pub struct Script {
    pub sequence: u32,
    pub source: String,
}

struct Deferred {
    seq: Row,
    bytes: Vec<u8>,
    omit_images: bool,
}

pub struct Stream {
    journal: Journal,
    fragments: Fragments,
    deferred: VecDeque<Deferred>,
}

impl Stream {
    pub fn new(max: usize) -> Result<Self, Error> {
        Ok(Self {
            journal: Journal::new(max)?,
            fragments: Fragments::default(),
            deferred: VecDeque::new(),
        })
    }
    /// Path and command projections never render process output.
    pub fn for_selection(max: usize) -> Result<Self, Error> {
        let mut stream = Self::new(max)?;
        stream.journal.outputs.selection = true;
        Ok(stream)
    }

    pub fn journal(&mut self) -> &mut Journal {
        &mut self.journal
    }

    /// A completed page returns at most one pending request at a time.
    /// Supply its decoded evidence before calling resume.
    pub fn push(
        &mut self,
        log: &mut Log,
        bytes: &[u8],
        history: bool,
        rows: &mut [Header],
    ) -> Result<Option<Script>, Error> {
        if !self.deferred.is_empty() {
            return Err(Error::Limit);
        }
        let max = self.journal.limit;
        self.journal.headers(rows)?;
        let mut script = None;
        for row in rows.iter_mut() {
            if row["body"] != true {
                continue;
            }
            let loc = Location::deserialize(&row["source"]).map_err(|_| Error::Limit)?;
            let seq = loc.sequence as Row;
            if self.journal.rows[seq as usize - 1].at.is_none()
                && row["timestamp"].as_str().is_some_and(|s| !s.is_empty())
            {
                row["missing"] = Header::Bool(true);
            }
            let body = self.fragments.record(bytes, loc, max)?;
            let omit_images = body.len() >= 65536
                && row["kind"] == "response_item"
                && row["sub"]
                    .as_str()
                    .is_some_and(|s| s == "message" || s.ends_with("_output"));
            if script.is_none() {
                script = self.journal.select(log, seq, body, omit_images)?;
            } else {
                self.deferred.push_back(Deferred {
                    seq,
                    bytes: body.to_vec(),
                    omit_images,
                });
            }
        }
        let end = rows.last().and_then(|h| h["source"]["lineEnd"].as_u64());
        self.fragments.advance(bytes, end, history, max)?;
        Ok(script)
    }
    pub fn resume(&mut self, log: &mut Log) -> Result<Option<Script>, Error> {
        if self.journal.pending.is_some() {
            return Err(Error::Limit);
        }
        while let Some(row) = self.deferred.pop_front() {
            if let Some(script) = self
                .journal
                .select(log, row.seq, &row.bytes, row.omit_images)?
            {
                return Ok(Some(script));
            }
        }
        Ok(None)
    }
    pub fn finish(self) -> Result<Journal, Error> {
        if self.journal.pending.is_some()
            || !self.journal.bodies.is_empty()
            || !self.deferred.is_empty()
        {
            return Err(Error::Limit);
        }
        Ok(self.journal)
    }
}

impl Journal {
    fn select(
        &mut self,
        log: &mut Log,
        seq: Row,
        bytes: &[u8],
        omit_images: bool,
    ) -> Result<Option<Script>, Error> {
        let source = std::str::from_utf8(bytes).map_err(|_| Error::Limit)?;
        if let Some(hint) = self.body(seq, source, omit_images)? {
            if let Some(source) = hint.exec {
                return Ok(Some(Script {
                    sequence: seq,
                    source,
                }));
            }
            log.attach(seq, |event| {
                if let Some(id) = hint.session_id {
                    event.process_id(id)
                }
                if !hint.native.is_empty() {
                    event.literal(hint.native, hint.print)
                }
            })?;
        }
        Ok(None)
    }

    pub fn fallback_time(&mut self, seq: u32, at: i64) -> Result<(), Error> {
        if seq == 0 || at.unsigned_abs() > 8_640_000_000_000_000 {
            return Err(Error::Limit);
        }
        let row = self.rows.get_mut(seq as usize - 1).ok_or(Error::Limit)?;
        if row.at.is_some() {
            return Err(Error::Limit);
        }
        row.at = Some(at);
        Ok(())
    }
}
