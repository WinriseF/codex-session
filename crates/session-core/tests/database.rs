use codex_session_core::{
    Analyzer, Error, MAX_SAFE, Summary,
    database::{Database, Filter},
};

fn analyze(data: &str) -> Summary {
    let mut analyzer = Analyzer::default();
    analyzer.push(data.as_bytes()).unwrap();
    analyzer.finish().unwrap()
}

const MIXED: &str = r#"{"type":"turn_context","payload":{"model":"a","cwd":"/one"}}
{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"total_tokens":3},"total_token_usage":{"total_tokens":10}}}}
{"type":"turn_context","payload":{"model":"b","cwd":"/two"}}
{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"total_tokens":2},"total_token_usage":{"total_tokens":12}}}}"#;
const EMPTY: &str = r#"{"type":"session_meta"}"#;

#[test]
fn attribution_and_storage_use_different_granularity() {
    let mut db = Database::default();
    db.insert("first".into(), Some(100 << 20), analyze(MIXED))
        .unwrap();
    db.insert("second".into(), Some(0), analyze(EMPTY)).unwrap();
    let all = db.query(&Filter::default()).unwrap();
    assert_eq!(all.missing_usage_count, 1);
    assert_eq!(all.total_tokens, Some(12));
    assert_eq!(all.unallocated_tokens, 7);
    assert_eq!(all.storage.median_bytes, Some((50 << 20) as f64));
    assert_eq!(all.storage.buckets[4].count, 1);
    let project = Filter {
        project: Some("/one".into()),
        ..Default::default()
    };
    let selected = db.query(&project).unwrap();
    assert_eq!(selected.file_count, 1);
    assert_eq!(selected.total_tokens, Some(3));
    assert_eq!(selected.storage.large_bytes, 100 << 20);
    assert_eq!(selected.unallocated_tokens, 0);
    let page = db.detail("first", 1, 1).unwrap();
    assert_eq!(page.step_count, 2);
    assert_eq!(page.steps[0].model.as_deref(), Some("b"));
    assert!(db.detail("first", usize::MAX, 10).unwrap().steps.is_empty());
}

#[test]
fn replacement_and_ranking_are_deterministic_even_after_failure() {
    let mut db = Database::default();
    let f = Filter::default();
    for id in ["b", "a"] {
        db.insert(id.into(), Some(42), analyze(MIXED)).unwrap();
    }
    assert_eq!(db.ranking(&f, 1, 1)[0].source_id, "b");
    assert_eq!(
        db.insert("a".into(), Some(MAX_SAFE + 1), analyze(EMPTY)),
        Err(Error::Overflow)
    );
    assert_eq!(db.query(&f).unwrap().total_tokens, Some(24));
    db.insert("a".into(), Some(MAX_SAFE), analyze(EMPTY))
        .unwrap();
    assert_eq!(db.query(&f).unwrap_err(), Error::Overflow);
    assert!(db.remove("b"));
    assert!(!db.remove("b"));
    assert_eq!(db.query(&f).unwrap().total_tokens, None);
}

#[test]
fn counts_cannot_silently_exceed_safe_integers() {
    let mut db = Database::default();
    for id in ["a", "b"] {
        db.insert(id.into(),None,analyze(r#"{"type":"token_usage_record","payload":{"usage":{"total_tokens":9007199254740991}}}"#)).unwrap();
    }
    assert_eq!(db.query(&Filter::default()).unwrap_err(), Error::Overflow);
}
