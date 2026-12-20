//! Display fields are shared by trace inspection and search. Match a
//! single field at a time so terms never span two rows or unrelated values.
mod inspection;
use super::Search;
use crate::{
    Error,
    audit::{document::Value, tools::detail::project::input},
    text::prefix,
};
pub use inspection::Viewer;
use serde::Serialize;
use std::borrow::Cow;

const LIMIT: usize = 256 * 1024;
const TRUNCATED: &str = "\n… 内容过长，已截断";

pub fn message(source: &str) -> Result<String, Error> {
    let doc = Value::parse(source).ok_or(Error::Limit)?;
    if doc["type"].text() == Some("event_msg")
        && let Some(text) = doc["payload"].async_text()
    {
        return Ok(text);
    }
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
    if root == "event_msg"
        && let Some(text) = p.async_text()
    {
        return Some(Field::Message(Cow::Owned(text)));
    }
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

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "TraceInspection")
)]
#[derive(Serialize, Default)]
pub struct Inspection {
    message: String,
    input: String,
    output: String,
    raw: String,
    attachments: Vec<String>,
}
fn attachments(doc: &Value<'_>, out: &mut Vec<String>) {
    if out.len() == 100 {
        return;
    }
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
                out.push(prefix(name, 180).to_owned());
                if out.len() == 100 {
                    break;
                }
            }
        }
    }
}

fn raw_text(source: &str, doc: &Value<'_>) -> String {
    if prefix(source, LIMIT).len() < source.len() {
        bounded(source)
    } else {
        bounded(&display(doc))
    }
}

pub fn inspect(source: &str) -> Result<Inspection, Error> {
    let doc = Value::parse(source).ok_or(Error::Limit)?;
    let mut view = Inspection::default();
    attachments(&doc, &mut view.attachments);
    match body(&doc) {
        Some(Field::Message(s)) => view.message = bounded(&s),
        Some(Field::Input(s)) => view.input = bounded(&s),
        Some(Field::Output(s)) => view.output = bounded(&s),
        None => {}
    }
    view.raw = raw_text(source, &doc);
    Ok(view)
}

impl Search {
    // Borrow strings from the validated row. The display projection skips
    // image-only blocks, but preserves generic objects including their URLs.
    pub fn record(&mut self, line: u64, source: &str) -> Result<(), Error> {
        let doc = Value::parse(source).ok_or(Error::Limit)?;
        if let Some(field) = body(&doc) {
            self.push(line, field.text().as_bytes(), true)?;
        }
        Ok(())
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
        search.record(3, raw).unwrap();
        assert_eq!(search.finish(), vec![3]);
    }
}
