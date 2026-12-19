//! Opt-in local verifier. stdin contains explicit [path, length, encoding]
//! tuples, never a directory. No record, text or file names reach stdout.
use codex_session_native::{ActivityReader, Compression, Options, Tools, summarize};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{self, Read, Write},
    time::{Duration, Instant},
};

struct Json;
impl serde_json::ser::Formatter for Json {
    fn write_f64<W: ?Sized + Write>(&mut self, out: &mut W, n: f64) -> io::Result<()> {
        out.write_all(ryu_js::Buffer::new().format(n).as_bytes())
    }
}
struct Sink(Sha256);
impl Write for Sink {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        self.0.update(data);
        Ok(data.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
fn fingerprint(item: &impl Serialize) -> Result<String, serde_json::Error> {
    let mut out = io::BufWriter::new(Sink(Sha256::new()));
    item.serialize(&mut serde_json::Serializer::with_formatter(&mut out, Json))?;
    out.flush().map_err(serde_json::Error::io)?;
    use std::fmt::Write as _;
    let mut text = String::with_capacity(64);
    for byte in out.get_ref().0.clone().finalize() {
        write!(&mut text, "{byte:02x}").unwrap();
    }
    Ok(text)
}

#[derive(Default, Serialize)]
struct Stats {
    digests: Vec<String>,
    steps: usize,
    decoded: u64,
    records: u64,
    ms: f64,
}

#[cfg(feature = "scripts")]
fn check_detail(
    input: impl Read + Send,
    format: Compression,
    stats: &mut Stats,
    start: Instant,
    time: &mut Duration,
    size: u64,
    reader: &codex_session_native::detail::DetailReader<'_>,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut detail = reader.analyze(input, format)?;
    *time += start.elapsed();
    if detail.source_bytes != size {
        return Err("length".into());
    }
    stats.records += detail.locations.len() as u64;
    stats.decoded += detail.decoded_bytes;
    stats.steps += detail.step_count;
    let refs: Vec<_> = detail
        .locations
        .iter()
        .map(|loc| [loc.line, loc.byte_start, loc.byte_end])
        .collect();
    let mut hashes = vec![
        fingerprint(&[size, detail.decoded_bytes, detail.line_count])?,
        fingerprint(&refs)?,
        fingerprint(&detail.metrics)?,
        fingerprint(&detail.overview)?,
        fingerprint(&detail.files)?,
        fingerprint(&detail.files.command_stats)?,
        fingerprint(&detail.resolved)?,
    ];
    #[cfg(feature = "shell")]
    if let Some(shell) = &detail.shell {
        hashes.push(fingerprint(&shell.diagnostics)?);
        for analysis in &shell.analyses {
            hashes.push(fingerprint(analysis)?);
        }
    }
    loop {
        let t = Instant::now();
        let page = detail.page();
        *time += t.elapsed();
        let Some(page) = page else { break };
        hashes.push(fingerprint(&page)?)
    }
    stats.digests.push(fingerprint(&hashes)?);
    Ok(())
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let mode = std::env::args().nth(1).ok_or("mode")?;
    let manifest: Vec<(String, u64, String)> = serde_json::from_reader(io::stdin().lock())?;
    let options = Options {
        read_ahead: std::env::var_os("NATIVE_SERIAL").is_none(),
        ..Options::default()
    };
    let mut stats = Stats::default();
    let mut time = Duration::ZERO;
    for (path, size, encoding) in manifest {
        let format = match encoding.as_str() {
            "none" => Compression::Plain,
            "zstd" => Compression::Zstd,
            "gzip" => Compression::Gzip,
            _ => return Err("format".into()),
        };
        let start = Instant::now();
        let file = File::open(path)?;
        if !file.metadata()?.is_file() {
            return Err("input".into());
        }
        let input = file.take(size);
        #[cfg(feature = "scripts")]
        if matches!(mode.as_str(), "detail" | "shell") {
            let reader = codex_session_native::detail::DetailReader {
                max_record_bytes: 512 << 20,
                options: Options {
                    max_diagnostics: 1024,
                    ..options
                },
                #[cfg(feature = "shell")]
                shell: mode == "shell",
                ..Default::default()
            };
            check_detail(input, format, &mut stats, start, &mut time, size, &reader)?;
            continue;
        }
        let (digest, source, summary) = match mode.as_str() {
            "summary" => {
                let file = summarize(input, format, options)?;
                time += start.elapsed();
                (fingerprint(&file.result)?, file.source_bytes, file.result)
            }
            "opaque" | "literal" | "timeline" | "snapshot" => {
                let reader = ActivityReader {
                    options,
                    tools: match mode.as_str() {
                        "opaque" => Tools::Opaque,
                        "literal" => Tools::Literals,
                        #[cfg(feature = "scripts")]
                        "timeline" | "snapshot" => Tools::Static,
                        _ => return Err("scripts feature required".into()),
                    },
                    ..Default::default()
                };
                let file = reader.analyze(input, format)?;
                if mode == "snapshot" {
                    stats.records += file.summary.record_count;
                    stats.decoded += file.summary.bytes_read;
                    let mut snap = file.into_snapshot("projected".into())?;
                    let samples: Vec<_> = snap.samples().collect();
                    let turns: Vec<_> = snap.timings().collect();
                    stats.steps += samples.len();
                    time += start.elapsed();
                    stats
                        .digests
                        .push(fingerprint(&(snap.header, snap.report, samples, turns))?);
                    continue;
                }
                time += start.elapsed();
                (fingerprint(&file)?, file.size_bytes, file.summary)
            }
            _ => return Err("mode".into()),
        };
        if source != size {
            return Err("length".into());
        }
        stats.digests.push(digest);
        stats.records += summary.record_count;
        stats.steps += summary.token_usage.steps.len();
        stats.decoded += summary.bytes_read;
    }
    stats.ms = time.as_secs_f64() * 1e3;
    serde_json::to_writer(io::stdout().lock(), &stats)?;
    Ok(())
}
fn main() {
    if let Err(e) = run() {
        eprintln!(
            "{}",
            e.downcast_ref::<codex_session_native::Error>()
                .map_or("Native check failed", |e| e.code())
        );
        std::process::exit(1)
    }
}
