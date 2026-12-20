//! Local, incremental reading of Codex rollout files.
#![forbid(unsafe_code)]

mod analysis;
pub mod audit;
pub mod database;
pub mod media;
pub mod patch;
mod reader;
mod text;
pub mod timeline;
pub mod trace;

pub use analysis::{
    Analyzer, Breakdown, Bucket, CommandOutcomes, Counts, Diagnostic, Diagnostics, Distribution,
    Inspection, Inspector, Inventory, Metadata, RecordedTiming, Step, Summary, TokenUsage,
};
pub use reader::{Location, Reader, Record};

pub const MAX_SAFE: u64 = (1 << 53) - 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    NoSession,
    InvalidArchive,
    Limit,
    Overflow,
}

impl Error {
    pub fn code(self) -> &'static str {
        match self {
            Self::InvalidArchive => "INVALID_ARCHIVE",
            Self::NoSession => "NO_CODEX_RECORDS",
            Self::Limit => "RESOURCE_LIMIT",
            Self::Overflow => "UNSAFE_INTEGER",
        }
    }
}

fn checked_sum(a: u64, b: u64) -> Result<u64, Error> {
    a.checked_add(b)
        .filter(|&n| n <= MAX_SAFE)
        .ok_or(Error::Overflow)
}
