//! Local, incremental reading of Codex rollout files.
#![forbid(unsafe_code)]

mod project;
mod reader;

pub use reader::{Location, Reader, Record};
