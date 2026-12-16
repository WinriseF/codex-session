//! Local, incremental reading of Codex rollout files.
#![forbid(unsafe_code)]

mod analysis;
pub mod database;
mod reader;

pub use analysis::{
    Analyzer, Breakdown, Bucket, Counts, Diagnostic, Diagnostics, Distribution, Inspection,
    Inspector, Inventory, Metadata, RecordedTiming, Step, Summary, TokenUsage,
};
pub use reader::{Location, Reader, Record};

pub const MAX_SAFE: u64 = (1 << 53) - 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    NoSession,
    Limit,
    Overflow,
}

impl Error {
    pub fn code(self) -> &'static str {
        match self {
            Self::NoSession => "NO_CODEX_RECORDS",
            Self::Limit => "RESOURCE_LIMIT",
            Self::Overflow => "UNSAFE_INTEGER",
        }
    }
}
