//! Single-pass detailed analysis. Records, pages and evidence use one-based
//! source sequence numbers. Refer back to the caller's own source for text.
//! The optional shell feature can also analyze the reported commands.
use crate::{
    Compression, DateParser, Error, Options, Progress, input,
    timeline::{sample, time},
};
use codex_session_core::{
    Analyzer, Error as CoreError,
    audit::{
        exec::Decoder,
        tools::detail::{Report, Stream},
    },
    timeline::activity::{Event, Log, projection::Patch},
};
pub use codex_session_core::{
    Location,
    audit::{
        files::evidence::{Audit, CommandStats},
        tools::detail::{Page, Summary},
    },
    timeline::activity::Analysis,
};
use serde::Deserialize;
use serde_json::Value;
use std::{io::Read, ops::ControlFlow};

pub struct DetailReader<'a> {
    pub options: Options,
    pub max_record_bytes: usize,
    pub fallback: Option<DateParser<'a>>,
    #[cfg(feature = "shell")]
    pub shell: bool,
}

impl Default for DetailReader<'_> {
    fn default() -> Self {
        Self {
            options: Options {
                max_diagnostics: 1024,
                ..Options::default()
            },
            max_record_bytes: 64 << 20,
            fallback: None,
            #[cfg(feature = "shell")]
            shell: true,
        }
    }
}

pub use codex_session_core::audit::exec::StoredInput;
use std::collections::BTreeMap;

pub struct Detail {
    pub source_bytes: u64,
    pub decoded_bytes: u64,
    pub line_count: u64,
    pub step_count: usize,
    pub locations: Vec<Location>,
    pub resolved: BTreeMap<String, StoredInput>,
    pub overview: Summary,
    pub metrics: Analysis,
    pub files: Audit,
    #[cfg(feature = "shell")]
    pub shell: Option<crate::shell::Report>,
    report: Report,
}
impl Detail {
    /// Drain tools, requests, processes and trace rows in that order.
    pub fn page(&mut self) -> Option<Page> {
        self.report.page()
    }
    pub fn location(&self, sequence: u64) -> Option<&Location> {
        self.locations
            .get(usize::try_from(sequence.checked_sub(1)?).ok()?)
    }
}

struct Task<'a> {
    stream: Stream,
    decoder: Decoder,
    log: Log,
    locations: Vec<Location>,
    resolved: BTreeMap<String, StoredInput>,
    fallback: Option<DateParser<'a>>,
}

impl Task<'_> {
    fn process(
        &mut self,
        bytes: &[u8],
        history: bool,
        events: Vec<Event>,
        mut headers: Vec<Value>,
    ) -> Result<(), CoreError> {
        self.log.append(events, false)?;
        let mut pending = self
            .stream
            .push(&mut self.log, bytes, history, &mut headers)?;
        while let Some(script) = pending {
            let execution = self
                .decoder
                .native_at(&script.source, true, false, script.sequence)?;
            self.log
                .attach(script.sequence, |event| event.execution(&execution))?;
            let keys = self.stream.journal().decoded(&execution)?;
            for (key, (_, value)) in keys.into_iter().zip(execution.into_stored()) {
                self.resolved.insert(key.to_string(), value);
            }
            pending = self.stream.resume(&mut self.log)?;
        }
        let mut patches = vec![];
        for header in headers {
            let loc = Location::deserialize(&header["source"]).map_err(|_| CoreError::Limit)?;
            self.locations.push(loc);
            let missing = header["missing"] == true;
            let activity = header["activity"] == true;
            if !missing && !activity {
                continue;
            }
            let at = header["timestamp"]
                .as_str()
                .and_then(|s| time(s, self.fallback));
            if missing && let Some(ms) = at {
                self.stream
                    .journal()
                    .fallback_time(loc.sequence as u32, ms)?;
            }
            if activity {
                let start = header["start"]
                    .as_str()
                    .and_then(|s| time(s, self.fallback));
                patches.push(Patch::timestamp(start.or(at)));
            }
        }
        self.log.patch(patches)
    }
}

impl DetailReader<'_> {
    pub fn analyze<R: Read + Send>(&self, source: R, format: Compression) -> Result<Detail, Error> {
        self.analyze_with(source, format, |_| ControlFlow::Continue(()))
    }
    pub fn analyze_with<R: Read + Send>(
        &self,
        source: R,
        format: Compression,
        mut progress: impl FnMut(Progress) -> ControlFlow<()>,
    ) -> Result<Detail, Error> {
        self.options.validate()?;
        let mut analyzer =
            Analyzer::with_detail(self.options.max_samples, self.options.max_diagnostics);
        analyzer.enable_activity();
        analyzer.configure_activity(false);
        let mut task = Task {
            stream: Stream::new(self.max_record_bytes)?,
            decoder: Decoder::default(),
            log: Log::default(),
            locations: Vec::new(),
            resolved: BTreeMap::new(),
            fallback: self.fallback,
        };
        let counts = input::read(source, format, &self.options, &mut progress, |page| {
            analyzer.push(page)?;
            task.process(
                page,
                analyzer.history_page(),
                analyzer.take_activity(),
                analyzer.take_events(),
            )
        })?;
        let mut summary = analyzer.finish()?;
        task.process(
            &[],
            false,
            std::mem::take(&mut summary.activity_events),
            std::mem::take(&mut summary.events),
        )?;
        if task.locations.len() as u64 != summary.record_count {
            return Err(CoreError::Limit.into());
        }
        let mut journal = task.stream.finish()?;
        journal.overview(&summary);
        let step_count = summary.token_usage.steps.len();
        let mut samples = Vec::with_capacity(step_count);
        for step in summary.token_usage.steps {
            samples.push(sample(&step, self.fallback));
            journal.step(step)?;
        }
        let mut metrics = task.log.complete(samples, true, false)?;
        metrics.omit_executions();
        journal.activity(&mut metrics)?;
        let (report, overview, files) = journal.finish()?;
        #[cfg(feature = "shell")]
        let (files, shell) = {
            let mut files = files;
            let shell = if self.shell {
                Some(crate::shell::inspect(&report, &mut files, || {
                    progress(counts)
                })?)
            } else {
                None
            };
            (files, shell)
        };
        Ok(Detail {
            source_bytes: counts.source_bytes,
            #[cfg(feature = "shell")]
            shell,
            decoded_bytes: summary.bytes_read,
            line_count: summary.line_count,
            step_count,
            locations: task.locations,
            resolved: task.resolved,
            overview,
            metrics,
            report,
            files: files.finish()?,
        })
    }
}
