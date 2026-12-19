//! Display fields are shared by trace inspection and search. Match a
//! single field at a time so terms never span two rows or unrelated values.
use super::Search;
use crate::{
    Error,
    audit::{document::Value, tools::detail::project::input},
    text::prefix,
};
use serde::Serialize;
use std::borrow::Cow;

const LIMIT: usize = 256 * 1024;
const TRUNCATED: &str = "\n… 内容过长，已截断";

pub fn message(source: &str) -> Result<String, Error> {
    let doc = Value::parse(source).ok_or(Error::Limit)?;
    let key = if doc["type"].text() == Some("response_item") {
        "content"
    } else {
        "message"
    };
    Ok(doc["payload"][key].extract().into_owned())
}

fn display(v: &Value<'_>) -> String {
    if let Some(s) = v.text() {
        s.to_owned()
    } else {
        v.stringify(true, false)
    }
}

enum Field<'a> {
    Input(String),
    Output(String),
    Message(Cow<'a, str>),
}
impl Field<'_> {
    fn text(&self) -> &str {
        match self {
            Self::Message(s) => s,
            Self::Output(s) | Self::Input(s) => s,
        }
    }
}

fn image(v: &Value<'_>) -> bool {
    matches!(v["type"].text(), Some("input_image" | "image"))
}

fn body<'a>(doc: &'a Value<'_>) -> Option<Field<'a>> {
    let p = &doc["payload"];
    let root = doc["type"].text().unwrap_or_default();
    let kind = p["type"].text().unwrap_or_default();
    if root == "response_item" && kind == "message" {
        return Some(Field::Message(p["content"].extract()));
    }
    if root == "event_msg" && matches!(kind, "user_message" | "agent_message" | "error") {
        return Some(Field::Message(p["message"].extract()));
    }
    if root == "turn_context" {
        let text = if p.object().is_some() {
            display(p)
        } else {
            "{}".into()
        };
        return Some(Field::Message(text.into()));
    }
    if root == "response_item" && kind.ends_with("_output")
        || root == "event_msg"
            && matches!(
                kind,
                "exec_command_end" | "patch_apply_end" | "web_search_end" | "mcp_tool_call_end"
            )
    {
        let value = p["output"].or(&p["result"]).or(p);
        let text = if let Some(blocks) = value.array() {
            let mut out = String::new();
            for (i, block) in blocks.iter().enumerate() {
                if i > 0 {
                    out.push('\n')
                }
                if image(block) {
                    out.push_str("[图片]")
                } else if let Some(text) = block["text"].text() {
                    out.push_str(text)
                } else {
                    out.push_str(&display(block))
                }
            }
            out
        } else {
            display(value)
        };
        return Some(Field::Output(text));
    }
    if root == "response_item" && kind.ends_with("_call") {
        let raw = input(p, kind);
        let parsed = raw.parsed_object();
        return Some(Field::Input(display(
            parsed.as_ref().unwrap_or(raw).or(&p["action"]),
        )));
    }
    None
}

fn bounded(text: &str) -> String {
    let cut = prefix(text, LIMIT);
    if cut.len() == text.len() {
        text.into()
    } else {
        format!("{cut}{TRUNCATED}")
    }
}

#[derive(Serialize, Default)]
pub struct Inspection {
    message: String,
    input: String,
    output: String,
    raw: String,
    attachments: Vec<String>,
}
pub fn inspect(source: &str) -> Result<Inspection, Error> {
    let doc = Value::parse(source).ok_or(Error::Limit)?;
    let mut view = Inspection::default();
    let p = &doc["payload"];
    if doc["type"].text() == Some("response_item") && p["type"].text() == Some("message") {
        for block in p["content"].array().unwrap_or_default() {
            let ty = block["type"].text().unwrap_or_default();
            if ty.contains("image") || ty.contains("file") {
                let name = block["filename"]
                    .text()
                    .or_else(|| block["name"].text())
                    .unwrap_or_else(|| {
                        if ty.contains("image") {
                            "图片"
                        } else {
                            "文件"
                        }
                    });
                view.attachments.push(prefix(name, 180).to_owned());
                if view.attachments.len() == 100 {
                    break;
                }
            }
        }
    }
    match body(&doc) {
        Some(Field::Message(s)) => view.message = bounded(&s),
        Some(Field::Input(s)) => view.input = bounded(&s),
        Some(Field::Output(s)) => view.output = bounded(&s),
        None => {}
    }
    view.raw = if prefix(source, LIMIT).len() < source.len() {
        bounded(source)
    } else {
        bounded(&display(&doc))
    };
    Ok(view)
}

impl Search {
    // An image-only block is displayed as a label. A generic object can
    // instead display its full JSON; ask for the original bytes in that case.
    pub fn record(&mut self, line: u64, source: &str, projected: bool) -> Result<bool, Error> {
        let doc = Value::parse(source).ok_or(Error::Limit)?;
        if projected && doc["payload"]["type"].text() != Some("message") {
            let p = &doc["payload"];
            if !p["output"].or(&p["result"]).array().is_some_and(|blocks| {
                blocks.iter().all(|v| {
                    image(v)
                        || v["text"].text().is_some()
                        || !matches!(v, Value::Object(_) | Value::Array(_) | Value::Null)
                })
            }) {
                return Ok(true);
            }
        }
        if let Some(field) = body(&doc) {
            self.push(line, field.text().as_bytes(), true)?;
        }
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pretty_print_preserves_property_order_and_input_types() {
        let raw = r#"{"type":"response_item","payload":{"type":"function_call","arguments":"{\"z\":1,\"a\":2}"}}"#;
        let view = inspect(raw).unwrap();
        assert_eq!(view.input, "{\n  \"z\": 1,\n  \"a\": 2\n}");
    }
    #[test]
    fn generic_json_needs_full_field() {
        let raw = r#"{"type":"response_item","payload":{"type":"function_call_output","output":[{"type":"log","image_url":""}]}}"#;
        let mut search = Search::new(500, Some("image_url".into())).unwrap();
        assert!(search.record(3, raw, true).unwrap());
        assert!(!search.record(3, raw, false).unwrap());
        assert_eq!(search.finish(), vec![3]);
    }
}
