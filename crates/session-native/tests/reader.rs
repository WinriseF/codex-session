use codex_session_native::{
    ActivityReader, Compression, Error, Options, Tools, summarize, summarize_with,
};
use flate2::{Compression as Level, write::GzEncoder};
use std::{
    io::{self, Read, Write},
    ops::ControlFlow,
};

const META: &[u8] = b"\xef\xbb\xbf{\"type\":\"session_meta\",\"payload\":{\"id\":\"test\"}}\r\n";
const STEP: &[u8] =
    b"{\"type\":\"token_usage_record\",\"payload\":{\"usage\":{\"total_tokens\":50}}}";

fn pack(bytes: &[u8], format: Compression) -> Vec<u8> {
    match format {
        Compression::Plain => bytes.to_vec(),
        Compression::Gzip => {
            let mut enc = GzEncoder::new(Vec::new(), Level::fast());
            enc.write_all(bytes).unwrap();
            enc.finish().unwrap()
        }
        Compression::Zstd => {
            // A single-segment Zstd frame containing one raw block.
            assert!(bytes.len() <= 255);
            let mut raw = b"\x28\xb5\x2f\xfd\x20".to_vec();
            raw.push(bytes.len() as u8);
            raw.extend_from_slice(&((bytes.len() as u32 * 8 + 1).to_le_bytes())[..3]);
            raw.extend_from_slice(bytes);
            raw
        }
    }
}

struct Single<'a>(&'a [u8]);
impl Read for Single<'_> {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        self.0.read(&mut out[..1])
    }
}

#[test]
fn exact_offsets_for_fragmented_frames_and_unterminated_step() {
    for format in [Compression::Plain, Compression::Gzip, Compression::Zstd] {
        let bytes = [pack(META, format), pack(STEP, format)].concat();
        for read_ahead in [true, false] {
            let mut calls = Vec::new();
            let file = summarize_with(
                Single(&bytes),
                format,
                Options {
                    read_ahead,
                    inspection: true,
                    ..Default::default()
                },
                |p| {
                    calls.push(p);
                    ControlFlow::Continue(())
                },
            )
            .unwrap();
            let last = calls.last().unwrap();
            assert_eq!(last.source_bytes, bytes.len() as u64);
            assert_eq!(last.decoded_bytes, (META.len() + STEP.len()) as u64);
            assert_eq!(file.source_bytes, last.source_bytes);
            assert_eq!(file.result.bytes_read, last.decoded_bytes);
            assert!(file.result.inspection.is_some());
            let step = &file.result.token_usage.steps[0];
            assert_eq!(step.source_ref.byte_start, META.len() as u64);
            assert_eq!(step.usage.total, 50);
            assert_eq!(step.source_ref.line, 2);
        }
    }
}

#[test]
fn no_partial_result_on_error_or_cancellation() {
    struct Broken;
    impl Read for Broken {
        fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
            Err(io::ErrorKind::PermissionDenied.into())
        }
    }
    for format in [Compression::Plain, Compression::Gzip, Compression::Zstd] {
        let bytes = pack(META, format);
        let options = Options::default();
        assert_eq!(
            summarize(Broken, format, options).err(),
            Some(Error::Input(io::ErrorKind::PermissionDenied))
        );
        if format != Compression::Plain {
            let damaged = [bytes.clone(), bytes[..bytes.len() - 1].to_vec()].concat();
            assert_eq!(
                summarize(&damaged[..], format, options).err(),
                Some(Error::Decompression)
            );
        }
        assert_eq!(
            summarize(
                &bytes[..],
                format,
                Options {
                    max_decoded_bytes: 2,
                    ..options
                }
            )
            .err()
            .unwrap()
            .code(),
            "RESOURCE_LIMIT"
        );
        let large = bytes.repeat(18000);
        let result = summarize_with(&large[..], format, options, |p| {
            if p.decoded_bytes > 0 {
                ControlFlow::Break(())
            } else {
                ControlFlow::Continue(())
            }
        });
        assert_eq!(result.err(), Some(Error::Cancelled));
    }
}

#[test]
fn timeline_respects_literal_policy_and_explicit_date_fallback() {
    let data=br#"{"type":"turn_context","timestamp":"local","payload":{"model":"sample","turn_id":"t"}}
{"type":"response_item","timestamp":"1970-01-01T00:00:00.002Z","payload":{"type":"custom_tool_call","name":"exec","input":"await tools.lookup({key:'v'})","call_id":"x"}}
{"type":"token_usage_record","timestamp":"1970-01-01T00:00:00.005Z","payload":{"turn_id":"t","usage":{"total_tokens":3}}}"#;
    for tools in [Tools::Opaque, Tools::Literals] {
        let reader = ActivityReader {
            tools,
            fallback: Some(&|s| (s == "local").then_some(1)),
            ..Default::default()
        };
        let file = reader.analyze(&data[..], Compression::Plain).unwrap();
        let value = serde_json::to_value(file).unwrap();
        assert_eq!(value["requests"][0]["spanMs"], 4.);
        assert_eq!(
            value["executions"][0]["names"][0],
            if tools == Tools::Opaque {
                "exec"
            } else {
                "lookup"
            }
        );
        assert_eq!(value["opaqueExecs"], usize::from(tools == Tools::Opaque));
    }
}

#[cfg(feature = "scripts")]
#[test]
fn detail_pages_keep_decoded_references_and_do_not_publish_after_errors() {
    use codex_session_native::detail::{DetailReader, Page};
    let msg = b"{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":\"ok\"}}\r\n";
    for format in [Compression::Plain, Compression::Gzip, Compression::Zstd] {
        let bytes = [pack(META, format), pack(msg, format), pack(STEP, format)].concat();
        let mut reader = DetailReader::default();
        let mut output = reader.analyze(Single(&bytes), format).unwrap();
        assert_eq!(output.locations.len(), 3);
        assert_eq!(output.location(2).unwrap().byte_start, META.len() as u64);
        assert!(output.location(0).is_none() && output.location(4).is_none());
        assert_eq!(output.location(3).unwrap().byte_end, output.decoded_bytes);
        assert_eq!(output.source_bytes, bytes.len() as u64);
        assert_eq!(output.step_count, 1);
        assert!(matches!(output.page(),Some(Page::Requests(r)) if r.len()==1));
        assert!(matches!(output.page(),Some(Page::Trace(r)) if r.len()==2));
        assert!(output.page().is_none());
        assert_eq!(
            reader
                .analyze_with(Single(&bytes), format, |p| if p.decoded_bytes > 0 {
                    ControlFlow::Break(())
                } else {
                    ControlFlow::Continue(())
                })
                .err(),
            Some(Error::Cancelled)
        );
        reader.max_record_bytes = msg.len() - 3;
        assert_eq!(
            reader.analyze(Single(&bytes), format).err().unwrap().code(),
            "RESOURCE_LIMIT"
        );
    }
}

#[test]
fn compact_timeline_visits_each_sample_once_and_reports_physical_and_decoded_sizes() {
    let source = [META, STEP].concat();
    for format in [Compression::Plain, Compression::Gzip, Compression::Zstd] {
        let bytes = pack(&source, format);
        let reader = ActivityReader::default();
        let mut snapshot = reader
            .analyze(Single(&bytes), format)
            .unwrap()
            .into_snapshot("key".into())
            .unwrap();
        let report = serde_json::to_value(&snapshot.report).unwrap();
        assert_eq!(report["sourceId"], "key");
        assert_eq!(report["sessionId"], "test");
        assert_eq!(report["stepCount"], 1);
        assert_eq!(report["bytesRead"], source.len());
        assert_eq!(report["sizeBytes"], bytes.len());
        let sample = serde_json::to_value(snapshot.samples().next().unwrap()).unwrap();
        assert_eq!(sample["total"], 50);
        assert_eq!(sample["toolCallCount"], 0);
        assert!(sample.get("sourceRef").is_none());
        assert_eq!(snapshot.samples().len(), 0);
        assert_eq!(
            snapshot.timings().count(),
            report["turnCount"].as_u64().unwrap() as usize
        );
    }
}
