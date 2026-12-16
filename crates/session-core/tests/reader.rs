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

#[test]
fn lone_final_cr_is_not_a_crlf_terminator() {
    let data = b"{\"type\":\"a\"}\r\n{\"type\":\"b\"}\r";
    for width in 1..=data.len() {
        let (lines, rows) = scan(data, width);
        assert_eq!(lines, 2);
        assert_eq!(rows[0].location.byte_end, 12);
        assert_eq!(rows[1].location.byte_end, data.len() as u64);
        assert_eq!(rows[1].location.line_end, data.len() as u64);
    }
    assert!(scan(b"\r", 1).1.is_empty());
}

#[test]
fn projection_limits_are_inclusive_and_recover_at_the_next_line() {
    let field = |n| format!(r#"{{"type":"a","payload":{{"id":"{}"}}}}"#, "a".repeat(n));
    let nested = |n| {
        format!(
            r#"{{"type":"b","skip":{}0{}}}"#,
            "[".repeat(n),
            "]".repeat(n)
        )
    };
    let number = |n: usize| format!(r#"{{"type":"c","skip":0.{}}}"#, "1".repeat(n - 2));
    let data = [
        field(16384),
        field(16385),
        nested(127),
        nested(128),
        number(256),
        number(257),
        field(1),
    ]
    .join("\n");
    for width in [1, 7, 16384, data.len()] {
        let (_, rows) = scan(data.as_bytes(), width);
        let errors: Vec<_> = rows.iter().map(|r| r.diagnostic).collect();
        assert_eq!(
            errors,
            [
                None,
                Some("JSON_FIELD_LIMIT"),
                None,
                Some("JSON_DEPTH_LIMIT"),
                None,
                Some("JSON_FIELD_LIMIT"),
                None
            ]
        );
    }
}

#[test]
fn field_limit_precedes_a_later_syntax_error_for_every_chunking() {
    let line = format!(
        r#"{{"type":"session_meta","payload":{{"id":"{}\q"}}}}"#,
        "x".repeat(17000)
    );
    for width in [line.len(), 1, 8192, 17000] {
        let (_, rows) = scan(line.as_bytes(), width);
        assert_eq!(rows[0].diagnostic, Some("JSON_FIELD_LIMIT"));
    }
}

#[test]
fn escaped_keys_and_duplicates_do_not_leak_across_lines() {
    let input = concat!(
        r#"{"type":"stale","payload":{"id":"x"},"timestamp":"stale","a":"incomplete"#,
        "\n",
        r#"{"type":null,"t\u0079pe":"session_meta","timestamp":1,"timestamp":"ok","payload":{"i\u0064":"a","id":"b"}}"#,
        "\n",
        r#"{"type":"event_msg","timestamp":null}"#,
        "\n",
        r#"{"type":"event_msg"}"#,
    );
    for chunk in [1, 8, 16, input.len()] {
        let (_, rows) = scan(input.as_bytes(), chunk);
        assert!(rows[0].diagnostic.is_some());
        assert_eq!(rows[1].kind.as_deref(), Some("session_meta"));
        assert_eq!(rows[1].payload()["id"], "b");
        assert_eq!(rows[1].timestamp(), Some("ok"));
        assert!(rows[2].diagnostic.is_some());
        assert_eq!(rows[3].timestamp(), None);
        assert!(rows[3].payload().is_null());
    }
}

#[test]
fn projected_objects_replace_duplicate_subtrees_and_preserve_nulls() {
    let input = br#"{"payload":{"usage":{"total_tokens":33},"usage":{"total_tokens":0,"input_tokens":null},"extra":1,"id":"ok"},"type":"token_usage_record"}"#;
    for width in [1, 7, input.len()] {
        let (_, rows) = scan(input, width);
        assert_eq!(
            rows[0].payload(),
            &json!({"usage":{"total_tokens":0,"input_tokens":null},"id":"ok"})
        );
    }
}
