#![cfg(feature = "scripts")]
use codex_session_core::audit::exec::Decoder;
use codex_session_native::{ActivityReader, Compression};
use serde_json::{Value, json};

fn decode(engine: &mut Decoder, source: &str) -> Value {
    serde_json::to_value(engine.native(source, true, false).unwrap()).unwrap()
}

#[test]
fn positions_templates_and_sparse_patterns_match_the_public_decoder() {
    let mut engine = Decoder::default();
    let prefix = "const [,name] = ['🌏','目录']; ";
    let command = "tools.read_file({path:`src/${name}/🦀.rs`})";
    let result = decode(&mut engine, &format!("{prefix}{command};"));
    let call = &result["calls"][0];
    assert_eq!(call["input"]["path"], "src/目录/🦀.rs");
    assert_eq!(call["start"], prefix.encode_utf16().count());
    assert_eq!(
        call["end"],
        (prefix.to_owned() + command).encode_utf16().count()
    );
    let command = decode(&mut engine, r#"tools.run({command:String.raw`a\n\`b`})"#);
    assert_eq!(command["calls"][0]["input"]["command"], r#"a\n\`b"#);
}

#[test]
fn stored_functions_and_aliases_stay_input_local() {
    let mut engine = Decoder::default();
    decode(&mut engine, "store('fn','v=>tools.exec_command({cmd:v})')");
    let data = decode(
        &mut engine,
        "const r=await eval(load('fn'))('sample'); text(r.session_id)",
    );
    assert_eq!(data["calls"][0]["input"], json!({"cmd":"sample"}));
    assert_eq!(data["sessionAlias"], "number");
    let empty = decode(&mut Decoder::default(), "eval(load('fn'))('sample')");
    assert_eq!(empty["calls"], json!([]));
    let row = decode(&mut engine, "await tools.invalid(");
    assert_eq!(row["diagnostics"], json!(["EXEC_SYNTAX"]));
}

#[test]
fn unknown_calls_and_excessive_nesting_stay_opaque() {
    let mut engine = Decoder::default();
    for source in ["tools[name](x)", "if (unknown) tools.fake()"] {
        assert_eq!(decode(&mut engine, source)["calls"], json!([]));
    }
    let deep = "!".repeat(100_000) + "tools.fake()";
    assert_eq!(
        decode(&mut engine, &deep)["diagnostics"],
        json!(["EXEC_LIMIT"])
    );
    let data = r#"{"type":"turn_context","payload":{"turn_id":"t"}}
{"type":"response_item","payload":{"type":"custom_tool_call","name":"exec","call_id":"a","input":"const r=await tools.exec_command({cmd:'example'}); text(r.session_id)"}}
{"type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"a","output":"Script completed\n123"}}
{"type":"response_item","payload":{"type":"function_call","name":"write_stdin","call_id":"b","arguments":"{\"session_id\":123}"}}"#;
    let result = ActivityReader::default()
        .analyze(data.as_bytes(), Compression::Plain)
        .unwrap();
    let value = serde_json::to_value(result).unwrap();
    assert_eq!(value["unlinkedContinuations"], 0);
    assert_eq!(value["opaqueExecs"], 0);
    assert_eq!(value["executions"][0]["names"], json!(["exec_command"]));
}

#[test]
fn recovered_and_repeated_scripts_preserve_physical_evidence() {
    use codex_session_native::detail::DetailReader;
    let exec = |script: &str, cwd: &str| {
        json!({"type":"response_item","payload":{"type":"custom_tool_call","name":"exec","call_id":"batch","input":script,"cwd":cwd}}).to_string()
    };
    let large = "x".repeat(70000);
    let data = [
        exec("store('read','path=>tools.read_file({path})')", "/"),
        exec("eval(load('read'))('first.txt')", "/"),
        exec("eval(load('read'))('second.txt')", &large),
        exec("unknown()", &large),
        exec(
            "store('run', `async cmd=>tools.exec_command({cmd:'ROOT=${load('missing')} '+cmd})`)",
            "/",
        ),
        exec("eval(load('run'))('cat unknown')", &large),
    ]
    .join("\n");
    let detail = DetailReader::default()
        .analyze(data.as_bytes(), Compression::Plain)
        .unwrap();
    assert_eq!(detail.resolved["batch:0"].input["path"], "first.txt");
    assert_eq!(detail.resolved["batch:0#3"].input["path"], "second.txt");
    let metrics = serde_json::to_value(detail.metrics).unwrap();
    assert_eq!(metrics["execCount"], 6);
    assert_eq!(metrics["opaqueExecs"], 1);
    assert_eq!(metrics["partialExecs"], 1);
    let overview = serde_json::to_value(detail.overview).unwrap();
    let notice = overview["diagnostics"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["code"] == "EXEC_PARTIAL_INPUT")
        .unwrap();
    assert_eq!(notice["sourceRef"], 6);
    assert!(
        notice["message"]
            .as_str()
            .unwrap()
            .starts_with("有 1 条 exec")
    );
}

#[test]
fn saved_runtime_handles_link_by_source_without_exposing_a_runtime_value() {
    use codex_session_native::detail::DetailReader;
    let data = br#"{"type":"response_item","payload":{"type":"custom_tool_call","call_id":"first","name":"exec","input":"const r=await tools.exec_command({cmd:'first'});store('task',r.session_id)"}}
{"type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"first","output":{"session_id":1}}}
{"type":"response_item","payload":{"type":"function_call","name":"exec_command","call_id":"second","arguments":"{\"cmd\":\"second\"}"}}
{"type":"response_item","payload":{"type":"function_call_output","call_id":"second","output":{"sessionId":2}}}
{"type":"response_item","payload":{"type":"custom_tool_call","name":"exec","call_id":"follow","input":"tools.write_stdin({session_id:load('task')})"}}
{"type":"response_item","payload":{"type":"function_call","name":"write_stdin","call_id":"bad","arguments":"{\"session_id\":9007199254740993}"}}"#;
    let report = ActivityReader::default()
        .analyze(&data[..], Compression::Plain)
        .unwrap();
    let timeline = serde_json::to_value(report).unwrap();
    assert_eq!(timeline["unlinkedContinuations"], 1);
    assert_eq!(timeline["executions"][0]["sourceRefs"][2]["line"], 5);
    let mut detail = DetailReader::default()
        .analyze(&data[..], Compression::Plain)
        .unwrap();
    let page = serde_json::to_value(detail.page().unwrap()).unwrap();
    let tools = page["tools"].as_array().unwrap();
    let follow = tools.iter().find(|t| t["callId"] == "follow:0").unwrap();
    assert_eq!(follow["continuationTargetId"], "tool-first:0");
    assert!(tools.last().unwrap()["continuationTargetId"].is_null());
    assert!(detail.resolved.is_empty());
}
