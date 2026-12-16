use codex_session_core::trace::Trace;

#[test]
fn explicit_evidence_survives_every_split() {
    let bytes = r#"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"a🌲b"}]}}
{"type":"event_msg","payload":{"type":"patch_apply_end","changes":{"escaped\\path":{"type":"update"}},"success":true}}"#.as_bytes();
    for split in 0..=bytes.len() {
        let mut trace = Trace::new("🌲B", 1).unwrap();
        trace.push(&bytes[..split]).unwrap();
        trace.push(&bytes[split..]).unwrap();
        let report = trace.finish().unwrap();
        assert_eq!(report.messages[0].source.line, 1);
        assert_eq!(report.files[0].path, r"escaped\path");
        assert_eq!(report.files[0].source.byte_end, bytes.len() as u64);
    }
}
