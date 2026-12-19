#![cfg(feature = "shell")]

use codex_session_native::{
    Compression,
    detail::DetailReader,
    shell::{Input, analyze},
};
use serde_json::json;

fn script(id: &str, hint: &str, source: &str) -> Input {
    Input {
        id: id.into(),
        hint: Some(hint.into()),
        source: source.into(),
        direct: false,
        argv: None,
    }
}

#[test]
fn utf16_context_and_repeated_nested_commands() {
    let source = "echo 中文🧩; if true; then bash -c \"git status; docker ps\" | rg status; fi";
    let result = analyze([
        script("例🧩", "bash", source),
        script("another", "bash", source),
    ])
    .unwrap();
    for (analysis, id) in result.into_iter().zip(["例🧩", "another"]) {
        let values = serde_json::to_value(analysis).unwrap();
        let commands = values["commands"].as_array().unwrap();
        let parent = &commands[2];
        assert_eq!(
            parent["start"],
            source[..source.find("bash").unwrap()]
                .encode_utf16()
                .count()
        );
        assert_eq!(parent["id"], format!("{id}:command:2"));
        assert_eq!(commands[3]["parentId"], parent["id"]);
        assert_eq!(commands[4]["parentId"], parent["id"]);
        for item in &commands[2..] {
            assert_eq!(item["inPipeline"], true);
            assert_eq!(item["conditional"], true);
        }
    }
}

#[test]
fn native_dialects_argv_and_damaged_scripts() {
    let mut direct = script("c", "bash", "git commit -m 'fix; docker ps'");
    direct.direct = true;
    direct.argv = Some(vec![
        "git".into(),
        "commit".into(),
        "-m".into(),
        "fix; docker ps".into(),
    ]);
    let out = analyze([
        script(
            "a",
            "powershell",
            "foreach($x in 1..3){ git diff -- \"$x\" }",
        ),
        script("b", "cmd", "git status & docker ps"),
        direct,
        script("d", "powershell", "rg -n \"unterminated; git status"),
    ])
    .unwrap();
    let data = serde_json::to_value(out).unwrap();
    assert_eq!(data[0]["commands"][0]["inLoop"], true);
    assert_eq!(data[1]["commands"][1]["category"], "docker");
    assert_eq!(data[2]["commands"].as_array().unwrap().len(), 1);
    assert_eq!(data[3]["commands"][0]["normalizedName"], "rg");
    assert_eq!(data[3]["commands"].as_array().unwrap().len(), 1);
    assert_eq!(data[3]["status"], "partial");
}

#[test]
fn native_detail_visibility_and_partial_notice_budget() {
    let mut lines =
        vec![json!({"type":"turn_context","payload":{"cwd":"/demo","turn_id":"t"}}).to_string()];
    for i in 0..24 {
        let cmd = if i == 0 {
            "cat a.txt"
        } else {
            "rg README; git diff -- \"unterminated"
        };
        lines.push(json!({"type":"response_item","payload":{"type":"function_call","call_id":format!("p{i}"),"name":"exec_command","arguments":json!({"cmd":cmd,"shell":"bash"}).to_string()}}).to_string());
    }
    let data = lines.join("\n");
    let mut reader = DetailReader::default();
    let result = reader.analyze(data.as_bytes(), Compression::Plain).unwrap();
    let files = serde_json::to_value(result.files).unwrap();
    assert_eq!(files["readOperations"], 1);
    assert_eq!(files["searchOperations"], 23);
    let shell = result.shell.unwrap();
    assert_eq!(shell.analyses.len(), 24);
    assert_eq!(shell.diagnostics.len(), 21);
    assert_eq!(shell.diagnostics[0].source_ref, Some(3));
    assert_eq!(shell.diagnostics[20].code, "SHELL_DIAGNOSTIC_SUMMARY");
    reader.shell = false;
    let plain = reader.analyze(data.as_bytes(), Compression::Plain).unwrap();
    assert!(plain.shell.is_none());
    assert_eq!(
        serde_json::to_value(plain.files).unwrap()["readOperations"],
        0
    );
}
