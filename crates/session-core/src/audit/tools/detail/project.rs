//! Project one selected, reader-validated record. Nothing here retains the
//! backing JSON string, full message contents or arbitrary tool metadata.
use super::{Command, Descriptor, Message, Origin};
use crate::audit::{
    document::{Value, attachments, join},
    handles::Target,
    tools::{command, leaf},
};
use crate::text::space;
use std::rc::Rc;

pub(super) fn preview(text: &str) -> String {
    let mut units = 0;
    let mut out = String::new();
    let mut pending = false;
    for c in text.chars() {
        units += c.len_utf16();
        if units > 360 {
            break;
        }
        if space(c) {
            pending = !out.is_empty();
        } else {
            if pending {
                out.push(' ');
                pending = false;
            }
            out.push(c);
        }
    }
    out
}

pub(super) fn message(p: &Value<'_>, event: bool) -> Message {
    let text = p[if event { "message" } else { "content" }].extract();
    let mut hash = 0i32;
    let mut len = 0;
    for unit in text.encode_utf16() {
        hash = (hash ^ i32::from(unit)).wrapping_mul(16_777_619);
        len += 1
    }
    let role = if event {
        match p["type"].text() {
            Some("user_message") => Some("user"),
            Some("agent_message") => Some("assistant"),
            _ => None,
        }
    } else {
        p["role"].text()
    };
    Message {
        role: role.map(str::to_owned),
        mirror: event,
        hash: (len, hash),
        preview: preview(&text),
        attachments: attachments(p),
    }
}

pub(super) fn call_id(p: &Value<'_>, seq: u32) -> Rc<str> {
    p["call_id"]
        .text()
        .or_else(|| p["id"].text())
        .map_or_else(|| format!("missing-call-id-{seq}").into(), Rc::from)
}

pub(crate) fn input<'a, 's>(p: &'a Value<'s>, kind: &str) -> &'a Value<'s> {
    if kind == "local_shell_call" {
        return p["action"].or(p);
    }
    p["arguments"].or(&p["input"]).or(&p["params"])
}

fn tool_preview(input: &Value<'_>) -> String {
    let search = input["search_query"]
        .array()
        .and_then(|v| v.first())
        .map(|v| &v["q"]);
    let v = search
        .into_iter()
        .chain(
            [
                "cmd",
                "command",
                "patch",
                "file_path",
                "path",
                "query",
                "url",
                "description",
            ]
            .map(|k| &input[k]),
        )
        .find(|v| !v.nullish())
        .unwrap_or(input);
    match v {
        Value::Text(s) => {
            let file = s
                .split(['\n', '\r', '\u{2028}', '\u{2029}'])
                .find_map(|line| {
                    let change = line.strip_prefix("*** ")?;
                    ["Update File: ", "Add File: ", "Delete File: "]
                        .iter()
                        .find_map(|&op| change.strip_prefix(op).filter(|path| !path.is_empty()))
                });
            preview(file.unwrap_or(s))
        }
        Value::Array(items) => preview(&join(items, " ")),
        _ => preview(&v.stringify(false, false)),
    }
}

fn display_arg(text: &str) -> String {
    if !text.is_empty() && !text.contains(|c| space(c) || "\"'`;|&<>(){}[]".contains(c)) {
        return text.into();
    }
    format!(
        "\"{}\"",
        text.replace('"', "\\\"")
            .replace('\r', "\\r")
            .replace('\n', "\\n")
    )
}
fn command_input(value: &Value<'_>) -> Option<Command> {
    let raw = value["cmd"].or(&value["command"]);
    let argv = raw.array().and_then(|v| {
        v.iter()
            .map(|a| a.text().map(str::to_owned))
            .collect::<Option<Vec<_>>>()
    });
    let command = raw.text().map(Rc::<str>::from).or_else(|| {
        Some(
            argv.as_ref()?
                .iter()
                .map(|s| display_arg(s))
                .collect::<Vec<_>>()
                .join(" ")
                .into(),
        )
    })?;
    if command.is_empty() {
        return None;
    }
    Some(Command {
        command,
        argv,
        cwd: ["workdir", "cwd", "working_directory"]
            .iter()
            .find_map(|&k| value[k].text())
            .map(Rc::from),
        shell: value["shell"].text().map(str::to_owned),
    })
}

fn read_paths(value: &Value<'_>) -> Vec<String> {
    if let Some(s) = value.text() {
        return vec![s.into()];
    }
    let mut paths = Vec::new();
    for k in [
        "path",
        "file_path",
        "filePath",
        "filepath",
        "absolute_path",
        "absolutePath",
    ] {
        let field = &value[k];
        if let Some(a) = field.array() {
            paths.extend(a.iter().filter_map(Value::text).map(str::to_owned));
        } else if let Some(path) = field.text() {
            paths.push(path.into());
        }
    }
    paths
}

pub(super) fn describe(
    name: &str,
    id: Option<Rc<str>>,
    parent: Option<Rc<str>>,
    origin: Origin,
    value: &Value<'_>,
    display: Option<&Value<'_>>,
    target: Target,
) -> Descriptor {
    let lower = name.trim_matches(space).to_lowercase();
    let normalized = leaf(&lower);
    let paths = if matches!(
        normalized,
        "read_file" | "read_text_file" | "read_media_file" | "view_image"
    ) {
        Some(read_paths(value))
    } else {
        None
    };
    Descriptor {
        name: name.into(),
        normalized: normalized.to_owned(),
        call_id: id,
        parent,
        origin,
        preview: display.map(tool_preview).unwrap_or_default(),
        command: if command(normalized) {
            command_input(value)
        } else {
            None
        },
        paths,
        target,
        children: vec![],
        synthetic: false,
        print: Default::default(),
        stored: None,
    }
}

pub(super) fn event_name(kind: &str, p: &Value<'_>) -> String {
    match kind {
        "exec_command_end" => "exec_command".into(),
        "web_search_end" => "web_search".into(),
        "patch_apply_end" => "apply_patch".into(),
        _ => {
            let inv = &p["invocation"];
            let parts = [inv["server"].text(), inv["tool"].text()]
                .into_iter()
                .flatten()
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>();
            if parts.is_empty() {
                "mcp_tool".into()
            } else {
                parts.join("/")
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn displayed_args_never_supply_an_extra_command() {
        let p = Value::parse(r#"{"command":["git","commit","-m","a;b","line\n2",""]}"#).unwrap();
        let cmd = command_input(&p).unwrap();
        assert_eq!(cmd.command.as_ref(), r#"git commit -m "a;b" "line\n2" """#);
        assert_eq!(cmd.argv.unwrap().len(), 6);
    }
    #[test]
    fn message_identity_uses_all_utf16_units() {
        let a = format!(r#"{{"content":"{}x"}}"#, "🧩".repeat(200));
        let b = a.replace('x', "y");
        let ma = message(&Value::parse(&a).unwrap(), false);
        let mb = message(&Value::parse(&b).unwrap(), false);
        assert_eq!(ma.preview, mb.preview);
        assert_ne!(ma.hash, mb.hash);
        assert_eq!(ma.hash.0, 401);
    }
}
