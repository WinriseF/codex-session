//! Drive the same evidence log used by the WASM binding. Parsing a tool
//! declaration never invokes that tool. User-defined dates are opt-in.
use crate::{Compression, Error, Options, Progress, input};
use codex_session_core::{
    Analyzer, Summary,
    timeline::activity::{Analysis, Log, Sample, projection::Patch},
};
use serde::Serialize;
use serde_json::Value;
use std::{io::Read, ops::ControlFlow};

#[derive(Default, Clone, Copy, PartialEq, Eq)]
pub enum Tools {
    /// Same policy as createTimeline({ decodeExec: false }).
    Opaque,
    /// Expand scripts only when the complete literal subset is recognized.
    #[cfg_attr(not(feature = "scripts"), default)]
    Literals,
    /// Parse remaining scripts with Oxc and use the same bounded,
    /// data-only interpreter as the browser SDK.
    #[cfg(feature = "scripts")]
    #[default]
    Static,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineAnalysis {
    #[serde(flatten)]
    pub activity: Analysis,
    pub summary: Summary,
    pub size_bytes: u64,
}

impl TimelineAnalysis {
    /// Consume the full analysis and drain compact samples and timings without
    /// serializing the original references or execution list.
    pub fn into_snapshot(self, id: String) -> Result<crate::TimelineSnapshot, Error> {
        Ok(self.activity.snapshot(self.summary, id, self.size_bytes)?)
    }
}

pub type DateParser<'a> = &'a dyn Fn(&str) -> Option<i64>;

#[derive(Default)]
pub struct ActivityReader<'a> {
    pub tools: Tools,
    pub options: Options,
    /// Invoked only for timestamps outside the standard zoned ISO format.
    /// An absent policy leaves ambiguous local timestamps unknown.
    pub fallback: Option<DateParser<'a>>,
}

impl ActivityReader<'_> {
    pub fn analyze<R: Read + Send>(
        &self,
        input: R,
        format: Compression,
    ) -> Result<TimelineAnalysis, Error> {
        self.analyze_with(input, format, |_| ControlFlow::Continue(()))
    }
    pub fn analyze_with<R: Read + Send>(
        &self,
        input: R,
        format: Compression,
        progress: impl FnMut(Progress) -> ControlFlow<()>,
    ) -> Result<TimelineAnalysis, Error> {
        self.options.validate()?;
        let mut reader =
            Analyzer::with_events(self.options.max_samples, self.options.max_diagnostics);
        reader.enable_activity();
        reader.configure_activity(self.tools != Tools::Opaque);
        let mut log = Log::default();
        #[cfg(feature = "scripts")]
        let mut decoder = codex_session_core::audit::exec::Decoder::default();
        let mut append = |events, rows: Vec<Value>| {
            log.append(events, false)?;
            let mut patches = Vec::with_capacity(rows.len());
            for row in rows {
                #[cfg(feature = "scripts")]
                if self.tools == Tools::Static
                    && let (Some(seq), Some(source)) = (row["exec"].as_u64(), row["input"].as_str())
                {
                    let seq = u32::try_from(seq).map_err(|_| codex_session_core::Error::Limit)?;
                    let execution = decoder.native_at(source, false, false, seq)?;
                    log.attach(seq, |e| e.execution(&execution))?;
                }
                let at = row["start"]
                    .as_str()
                    .and_then(|s| time(s, self.fallback))
                    .or_else(|| {
                        row["timestamp"]
                            .as_str()
                            .and_then(|s| time(s, self.fallback))
                    });
                patches.push(Patch::timestamp(at));
            }
            log.patch(patches)
        };
        let physical = input::read(input, format, &self.options, progress, |page| {
            reader.push(page)?;
            append(reader.take_activity(), reader.take_events())
        })?;
        let mut summary = reader.finish()?;
        append(
            std::mem::take(&mut summary.activity_events),
            std::mem::take(&mut summary.events),
        )?;
        let samples = summary
            .token_usage
            .steps
            .iter()
            .map(|step| sample(step, self.fallback))
            .collect();
        let activity = log.complete(samples, false, false)?;
        Ok(TimelineAnalysis {
            activity,
            summary,
            size_bytes: physical.source_bytes,
        })
    }
}

pub(crate) fn time(text: &str, fallback: Option<DateParser<'_>>) -> Option<i64> {
    if text.is_empty() {
        return None;
    }
    codex_session_core::timeline::calendar::instant(text)
        .or_else(|| fallback?(text).filter(|n| n.unsigned_abs() <= 8_640_000_000_000_000))
}

pub(crate) fn sample(step: &codex_session_core::Step, fallback: Option<DateParser<'_>>) -> Sample {
    let mut sample = Sample::from(step);
    if sample.missing_timestamp() {
        sample.set_timestamp(step.timestamp.as_deref().and_then(|s| time(s, fallback)))
    }
    sample
}
