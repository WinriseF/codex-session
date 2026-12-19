use codex_session_core::{Analyzer, Error, Summary};
use serde_json::{Value, json};

const INPUT: &str = include_str!("../../../tests/fixtures/usage.jsonl");

fn parse(bytes: &[u8], n: usize) -> Summary {
    let mut analyzer = Analyzer::default();
    for chunk in bytes.chunks(n) {
        analyzer.push(chunk).unwrap();
    }
    analyzer.finish().unwrap()
}

fn check(id: &str, rows: &[Value]) -> Summary {
    let expected: Value =
        serde_json::from_str(include_str!("../../../tests/fixtures/usage.json")).unwrap();
    let text = rows
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n");
    let result = parse(text.as_bytes(), 17);
    let u = &result.token_usage;
    // The thread counter in A06 only reports the total. Category breakdowns
    // belong to the reconciled model steps, not to an unobserved prefix.
    let fresh: u64 = u.steps.iter().map(|s| s.usage.fresh_input).sum();
    let visible: u64 = u.steps.iter().map(|s| s.usage.visible_output).sum();
    let observed = json!({
        "steps":u.steps.len(),"total":u.total.unwrap().total,"freshInput": fresh,
        "visibleOutput":visible,"scope":u.scope,"totalSource":u.total_source,
        "unallocatedTokens":u.unallocated_tokens,"diagnostic":result.diagnostics.samples.first().map(|d|d.code)
    });
    for (field, value) in expected[id].as_object().unwrap() {
        assert_eq!(&observed[field], value, "{id}: {field}");
    }
    result
}

fn legacy(total: u64, last: u64) -> Value {
    json!({"type":"event_msg","payload":{"type":"token_count","info":{
        "total_token_usage":{"total_tokens":total},"last_token_usage":{"total_tokens":last}
    }}})
}

#[test]
fn a06_order_and_chunking() {
    let mut rows: Vec<Value> = INPUT
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let first = check("A06", &rows);
    assert_eq!(first.token_usage.steps[0].response_ref.unwrap().line, 4);
    rows.swap(2, 3);
    assert_eq!(
        check("A06", &rows).token_usage.steps[0]
            .response_ref
            .unwrap()
            .line,
        3
    );
    let base = serde_json::to_value(parse(INPUT.as_bytes(), INPUT.len())).unwrap();
    for chunk in [1, 2, 3, 7, 123, 256, 512] {
        assert_eq!(
            serde_json::to_value(parse(INPUT.as_bytes(), chunk)).unwrap(),
            base
        );
    }
}

#[test]
fn a07_one_to_one_with_duplicate_responses() {
    let mut rows: Vec<Value> = INPUT
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let mut second = rows[2].clone();
    second["payload"]["info"]["total_token_usage"]["total_tokens"] = json!(300);
    let mut response = rows[3].clone();
    response["payload"]["response_id"] = json!("r2");
    response["payload"]["thread_token_usage"]["total_tokens"] = json!(300);
    rows.extend([second, response.clone(), response]);
    let result = check("A07", &rows);
    assert_eq!(result.token_usage.steps[1].response_ref.unwrap().line, 6);
    assert_eq!(result.token_usage.total_ref.unwrap().line, 6);
}

#[test]
fn a08_reset_and_a09_inheritance() {
    check("A08", &[legacy(100, 100), legacy(180, 80), legacy(40, 40)]);
    check(
        "A09",
        &[
            json!({"type":"session_meta","payload":{"thread_source":{"parent_thread_id":"p"}}}),
            legacy(500, 120),
        ],
    );
}

#[test]
fn matches_all_six_counters_and_turn() {
    for field in [
        "input_tokens",
        "cached_input_tokens",
        "cache_write_input_tokens",
        "output_tokens",
        "reasoning_output_tokens",
        "total_tokens",
        "turn_id",
    ] {
        let mut rows: Vec<Value> = INPUT
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        if field == "turn_id" {
            rows[3]["payload"][field] = json!("different");
        } else {
            rows[3]["payload"]["usage"][field] = json!(1);
        }
        let s = rows
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n");
        let parsed = parse(s.as_bytes(), 13);
        assert_eq!(parsed.token_usage.steps.len(), 2, "{field}");
        assert_eq!(parsed.token_usage.total_source, Some("samples"));
    }
}

#[test]
fn skipped_invalid_and_limited_inputs() {
    let cases: Vec<Value> =
        serde_json::from_str(include_str!("../../../tests/fixtures/reader.json")).unwrap();
    let case = |i: usize| cases[i]["text"].as_str().unwrap().as_bytes();
    let mut unknown = Analyzer::default();
    unknown.push(case(0)).unwrap();
    assert_eq!(unknown.finish().unwrap_err(), Error::NoSession);
    assert_eq!(parse(case(2), 1).meta.id.as_deref(), Some("中文🌊\"\\x"));
    let broken = parse(case(3), 2);
    assert!(broken.token_usage.total.is_none());
    assert!(!broken.token_usage.complete);
    assert_eq!(parse(case(4), 3).meta.id.as_deref(), Some("s"));
    let mut capped = Analyzer::new(0, 1);
    assert_eq!(capped.push(INPUT.as_bytes()), Err(Error::Limit));
    let mut capped = Analyzer::new(10, 1);
    capped
        .push(b"!\ninvalid\n{\"type\":\"turn_context\"}")
        .unwrap();
    let result = capped.finish().unwrap();
    assert_eq!(result.diagnostics.count, 2);
    assert_eq!(result.diagnostics.samples.len(), 1);
}

#[test]
fn shared_context_is_budgeted_per_output_step() {
    let mut analyzer = Analyzer::default();
    let context = json!({"type": "turn_context", "payload": {"cwd": "a".repeat(16384)}});
    analyzer.push(format!("{context}\n").as_bytes()).unwrap();
    let row = b"{\"type\":\"token_usage_record\",\"payload\":{\"usage\":{\"total_tokens\":1}}}\n";
    for _ in 0..1024 {
        analyzer.push(row).unwrap();
    }
    assert_eq!(analyzer.push(row), Err(Error::Limit));
}

#[test]
fn parent_session_id_is_retained_inside_thread_source() {
    let row = br#"{"payload":{"session_id":"child","thread_source":{"parent_session_id":"parent"}},"type":"session_meta"}"#;
    let summary = parse(row, 1);
    assert_eq!(summary.meta.id.as_deref(), Some("child"));
    assert_eq!(summary.meta.forked_from_id.as_deref(), Some("parent"));
    assert_eq!(summary.token_usage.scope, "possibly-inherited");
}

#[test]
fn numeric_forms_match_safe_nonnegative_javascript_integers() {
    let row = |n: &str| {
        format!(r#"{{"type":"token_usage_record","payload":{{"usage":{{"total_tokens":{n}}}}}}}"#)
    };
    for (n, value) in [
        ("1.0", 1),
        ("1.50e2", 150),
        ("-0", 0),
        ("9007199254740991", 9007199254740991),
    ] {
        let summary = parse(row(n).as_bytes(), 1);
        assert_eq!(
            summary.token_usage.total.map(|c| c.total),
            Some(value),
            "{n}"
        );
    }
    for n in ["1.2", "-1", "9007199254740992", "null", "true", r#""1""#] {
        let summary = parse(row(n).as_bytes(), 3);
        assert!(summary.token_usage.total.is_none(), "{n}");
        assert!(!summary.token_usage.complete);
        assert_eq!(
            summary.diagnostics.samples[0].code,
            "TOKEN_SAMPLE_MALFORMED"
        );
    }
}

#[test]
fn invalid_tail_cannot_commit_usage_or_reserve_response_ids() {
    let row = r#"{"type":"token_usage_record","payload":{"usage":{"total_tokens":1},"response_id":"r1"}}"#;
    let input = format!("{row}!\n{row}\n{row}");
    let s = parse(input.as_bytes(), 1);
    assert_eq!(s.invalid_records, 1);
    assert!(!s.token_usage.complete);
    assert_eq!(s.token_usage.steps.len(), 1);
    assert_eq!(s.token_usage.steps[0].source_ref.line, 2);
}

#[test]
fn duplicate_pairs_keep_source_order_and_do_not_merge_surplus_responses() {
    let mut rows =
        vec![json!({"type":"turn_context","payload":{"turn_id":"a","model":"original"}})];
    for i in 1..=5 {
        rows.push(json!({"type":"token_usage_record", "payload":{
            "turn_id":"a", "model":format!("m{i}"), "usage":{"total_tokens":10}
        }}));
    }
    for total in [10, 20, 30, 40] {
        rows.push(legacy(total, 10));
    }
    let input = rows
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n");
    let usage = parse(input.as_bytes(), 11).token_usage;
    assert_eq!(usage.step_totals.total, 50);
    assert_eq!(usage.steps.len(), 5);
    let positions: Vec<_> = usage
        .steps
        .iter()
        .map(|s| {
            (
                s.source_ref.line,
                s.response_ref.unwrap().line,
                s.model.as_deref().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        positions,
        [
            (6, 6, "m5"),
            (7, 2, "m1"),
            (8, 3, "m2"),
            (9, 4, "m3"),
            (10, 5, "m4")
        ]
    );
}

#[test]
fn prefix_snapshots_match_full_replay_without_committing_partial_lines() {
    let input = format!(
        "\u{feff}{}{}",
        "{\"type\":\"event_msg\",\"payload\":{\"text\":\"中文🌊\"}}\r\n",
        INPUT.replace('\n', "\r\n")
    );
    let mut live = Analyzer::default();
    for (i, byte) in input.as_bytes().iter().enumerate() {
        live.push(std::slice::from_ref(byte)).unwrap();
        let mut fresh = Analyzer::default();
        fresh.push(&input.as_bytes()[..=i]).unwrap();
        let as_json = |s: Summary| serde_json::to_value(s).unwrap();
        assert_eq!(
            live.snapshot().map(as_json),
            fresh.finish().map(as_json),
            "prefix {}",
            i + 1
        );
    }
    let result = live.finish().unwrap();
    assert_eq!(result.token_usage.steps.len(), 1);
    assert_eq!(result.diagnostics.count, 0);
}

#[test]
fn conflicting_response_is_counted_once_and_only_confirmed_by_a_complete_line() {
    let mut analyzer = Analyzer::default();
    analyzer.push(b"{\"type\":\"token_usage_record\",\"payload\":{\"response_id\":\"r\",\"usage\":{\"total_tokens\":3}}}\r\n").unwrap();
    let row =
        r#"{"type":"token_usage_record","payload":{"response_id":"r","usage":{"total_tokens":4}}}"#;
    for part in row.as_bytes().chunks(3) {
        analyzer.push(part).unwrap();
    }
    let conflict = analyzer.snapshot().unwrap();
    assert_eq!(conflict.token_usage.steps.len(), 1);
    assert_eq!(conflict.token_usage.step_totals.total, 3);
    assert!(!conflict.token_usage.complete);
    assert_eq!(
        conflict.diagnostics.samples[0].code,
        "TOKEN_RESPONSE_CONFLICT"
    );
    assert_eq!(conflict.diagnostics.samples[0].source_ref.line, 2);
    analyzer.push(b"!\n").unwrap();
    let replay = analyzer.finish().unwrap();
    assert_eq!(replay.invalid_records, 1);
    assert_eq!(replay.diagnostics.count, 1);
    assert_ne!(
        replay.diagnostics.samples[0].code,
        "TOKEN_RESPONSE_CONFLICT"
    );
}
