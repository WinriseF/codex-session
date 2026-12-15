use codex_session_core::{Reader, Record};
use serde_json::{Value, json};

fn scan(bytes: &[u8], chunk: usize) -> (u64, Vec<Record>) {
    let mut reader = Reader::default();
    let mut rows = Vec::new();
    for input in bytes.chunks(chunk) {
        reader.push(input, |r| rows.push(r));
    }
    assert_eq!(reader.bytes_read(), bytes.len() as u64);
    (reader.finish(|r| rows.push(r)), rows)
}

#[test]
fn every_chunk_size_matches_reference_offsets() {
    let cases: Vec<Value> =
        serde_json::from_str(include_str!("../../../tests/fixtures/reader.json")).unwrap();
    for case in cases {
        let bytes = case["text"].as_str().unwrap().as_bytes();
        for chunk in 1..=bytes.len() {
            let (lines, rows) = scan(bytes, chunk);
            assert_eq!(lines, case["lines"]);
            let actual: Vec<_> = rows
                .iter()
                .enumerate()
                .map(|(index, row)| {
                    let r = row.location;
                    assert_eq!(r.sequence as usize, index + 1);
                    assert_eq!(row.kind.is_none(), row.diagnostic.is_some());
                    json!([r.line, r.byte_start, r.byte_end, r.line_end, row.kind])
                })
                .collect();
            assert_eq!(
                Value::Array(actual),
                case["records"],
                "{} chunk {chunk}",
                case["case"]
            );
        }
    }
}

#[test]
fn empty_and_invalid_inputs() {
    for bytes in [b"".as_slice(), b"\xef\xbb\xbf"] {
        assert_eq!(scan(bytes, 1).0, 0);
    }
    assert_eq!(scan(b"\r\n\n", 1).0, 2);
    for bytes in [
        b"\xef\xbb".as_slice(),
        b"{}",
        b"[]",
        b"{\"type\":null}",
        b"{\"type\":\"a\",\"timestamp\":null}",
        b" ",
        b"{\"type\":\"a\"}x",
    ] {
        assert_eq!(scan(bytes, 1).1[0].diagnostic, Some("JSONL_LINE_INVALID"));
    }
}

#[test]
fn skipped_payloads_still_validate() {
    for bad in [
        b"[1,]".as_slice(),
        b"[1 2]",
        b"truex",
        b"01",
        b"{\"bad\":}",
        b"\"\\q\"",
        b"\"\\u12\"",
        b"\"\xff\"",
        b"\"\t\"",
        b"\"\xc2\"",
    ] {
        let input = [
            b"{\"type\":\"compacted\",\"history\":".as_slice(),
            bad,
            b"}\n{\"type\":\"ok\"}",
        ]
        .concat();
        for chunk in [1, 7, input.len()] {
            let (_, rows) = scan(&input, chunk);
            assert_eq!(rows[0].diagnostic, Some("JSONL_LINE_INVALID"), "{bad:?}");
            assert_eq!(rows[1].kind.as_deref(), Some("ok"));
        }
    }
}

#[test]
fn ignores_long_strings_and_limits_nesting() {
    let input = format!(
        r#"{{"payload":{{"replacement_history":[{{"data":"{}"}}]}},"type":"compacted"}}"#,
        "a".repeat(2_000_000)
    );
    assert_eq!(
        scan(input.as_bytes(), 8192).1[0].kind.as_deref(),
        Some("compacted")
    );
    assert_eq!(
        scan(&[b'['; 200], 1).1[0].diagnostic,
        Some("JSON_DEPTH_LIMIT")
    );
}
