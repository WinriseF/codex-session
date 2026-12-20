//! Demand-driven visible message pages. Keep one exact previous message for
//! pairing event mirrors and stop consuming input at either caller budget.
use super::lines::Lines;
use crate::{Error, MAX_SAFE, audit::document::Value, text::prefix};
use serde::Serialize;

const RECORD_BYTES: usize = 512 * 1024;
const EXCERPT: usize = 2048;

#[derive(Serialize)]
pub struct Visible {
    role: &'static str,
    text: String,
    mirror: bool,
    #[serde(skip)]
    standalone: bool,
}

pub fn visible(source: &str) -> Result<Option<Visible>, Error> {
    let doc = Value::parse(source).ok_or(Error::Limit)?;
    let p = &doc["payload"];
    if doc["type"].text() == Some("event_msg")
        && let Some(text) = p.async_text()
    {
        return Ok(Some(Visible {
            role: "assistant",
            text,
            mirror: false,
            standalone: true,
        }));
    }
    let (role, body, mirror) = match (doc["type"].text(), p["type"].text()) {
        (Some("event_msg"), Some("user_message")) => ("user", &p["message"], true),
        (Some("event_msg"), Some("agent_message")) => ("assistant", &p["message"], true),
        (Some("response_item"), Some("message")) => {
            let role = match p["role"].text() {
                Some("assistant") => "assistant",
                Some("user") => "user",
                _ => return Ok(None),
            };
            (role, &p["content"], false)
        }
        _ => return Ok(None),
    };
    let text = if let Some(s) = body.text() {
        s.to_owned()
    } else if let Some(items) = body.array() {
        items
            .iter()
            .filter_map(|item| {
                if let Some(s) = item.text() {
                    return Some(s);
                }
                if item["type"].missing()
                    || matches!(
                        item["type"].text(),
                        Some("text" | "input_text" | "output_text")
                    )
                {
                    return item["text"].text();
                }
                None
            })
            .collect::<Vec<_>>()
            .join("\n")
    } else {
        return Ok(None);
    };
    Ok((!text.is_empty()).then_some(Visible {
        role,
        text,
        mirror,
        standalone: false,
    }))
}

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "ConversationMessage")
)]
#[derive(Serialize)]
struct Message {
    line: u64,
    #[cfg_attr(feature = "bindings", ts(type = "'user' | 'assistant'"))]
    role: &'static str,
    text: String,
}
#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "ConversationPage")
)]
#[derive(Serialize, Default)]
pub struct Page {
    messages: Vec<Message>,
    through: u64,
    skipped: u64,
    end: bool,
}

pub struct Conversation {
    lines: Lines,
    page: Page,
    last: Option<Visible>,
    used: u64,
    bytes: u64,
    count: u64,
}

fn append(page: &mut Page, previous: &mut Option<Visible>, line: u64, text: Option<&str>) {
    let Some(body) = text else {
        page.skipped += 1;
        return;
    };
    if !body.contains("message") && !body.contains("AgentMessage") && !body.contains("\\u") {
        return;
    }
    let item = match visible(body) {
        Ok(None) => return,
        Ok(Some(item)) => item,
        Err(_) => {
            page.skipped += 1;
            return;
        }
    };
    if previous.as_ref().is_some_and(|prior| {
        !item.standalone
            && !prior.standalone
            && prior.mirror != item.mirror
            && prior.role == item.role
            && prior.text == item.text
    }) {
        *previous = None;
        return;
    }
    let cut = prefix(&item.text, EXCERPT);
    let text = if cut.len() < item.text.len() {
        format!("{cut}…")
    } else {
        cut.to_owned()
    };
    page.messages.push(Message {
        line,
        role: item.role,
        text,
    });
    *previous = Some(item);
}

impl Conversation {
    pub fn new(bytes: u64, count: u64) -> Result<Self, Error> {
        if !(1..=MAX_SAFE).contains(&bytes) || !(1..=MAX_SAFE).contains(&count) {
            return Err(Error::Limit);
        }
        Ok(Self {
            lines: Lines::default(),
            page: Page::default(),
            last: None,
            used: 0,
            bytes,
            count,
        })
    }
    pub fn read(&mut self, bytes: &[u8]) -> (usize, Option<Page>) {
        let available = (self.bytes - self.used).min(bytes.len() as u64) as usize;
        let n = self
            .lines
            .read(&bytes[..available], RECORD_BYTES, |line, text| {
                append(&mut self.page, &mut self.last, line, text);
                (self.page.messages.len() as u64) < self.count
            });
        self.used += n as u64;
        if self.used < self.bytes && (self.page.messages.len() as u64) < self.count {
            return (n, None);
        }
        self.used = 0;
        self.page.through = self.lines.number;
        (n, Some(std::mem::take(&mut self.page)))
    }
    pub fn finish(mut self) -> Page {
        self.lines.finish(|line, text| {
            append(&mut self.page, &mut self.last, line, text);
            true
        });
        self.page.end = true;
        self.page.through = self.lines.number;
        self.page
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn split_utf8_and_escaped_keys_are_visible() {
        let row = r#"{"type":"response_item","payload":{"type":"mess\u0061ge","role":"user","content":["🌲",{"type":"image","text":"hidden"}]}}"#;
        let mut pages = Conversation::new(7, 2).unwrap();
        for b in row.bytes() {
            let (n, page) = pages.read(&[b]);
            assert_eq!(n, 1);
            if let Some(p) = page {
                assert_eq!(p.through, 0);
            }
        }
        let last = pages.finish();
        assert_eq!(last.messages[0].text, "🌲");
        assert_eq!(last.through, 1);
    }
}
