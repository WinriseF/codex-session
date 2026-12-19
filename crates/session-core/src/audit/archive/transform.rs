//! One traversal defines attachment order for the scan, media picker,
//! selective edits and verification. A field is deleted only after visiting
//! its children so indices still refer to the original, immutable input.
use super::{
    Rule,
    media::{self, Parent},
};
use crate::{
    Error,
    audit::document::{Fields, Value, quoted_len},
};
use serde::{Deserialize, Serialize};
use std::{borrow::Cow, collections::HashSet};

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "ArchiveOutput"))]
#[derive(Deserialize, Serialize)]
pub struct Output {
    threshold: u64,
    head: u64,
    tail: u64,
}
impl Default for Output {
    fn default() -> Self {
        Self {
            threshold: 65536,
            head: 49152,
            tail: 16384,
        }
    }
}
impl Output {
    fn truncate(&self, s: &str) -> Option<String> {
        let len = s.len() as u64;
        if len <= self.threshold || self.head.saturating_add(self.tail) >= len {
            return None;
        }
        let mut end = self.head as usize;
        let mut start = (len - self.tail) as usize;
        while !s.is_char_boundary(end) {
            end -= 1;
        }
        while !s.is_char_boundary(start) {
            start += 1;
        }
        let note = format!("\n…[已省略 {} 字节]…\n", start - end);
        (end + note.len() < start).then(|| format!("{}{note}{}", &s[..end], &s[start..]))
    }
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Options {
    rules: Vec<Rule>,
    options: Output,
    keep: HashSet<usize>,
    preview_index: Option<usize>,
    collect: bool,
    #[serde(skip)]
    retention: Vec<Rule>,
    fields: Vec<String>,
    // Only validated, complete ASCII image fields can be sent by range.
    pub images: Vec<(String, usize)>,
}
impl Options {
    pub(super) fn image(&self, s: &str) -> Option<(&str, usize)> {
        let i = s.strip_prefix('\0')?.parse::<usize>().ok()?;
        self.images.get(i).map(|(t, n)| (t.as_str(), *n))
    }
}
#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "ArchiveMedia"))]
#[derive(Serialize)]
pub(super) struct Attachment {
    #[serde(rename = "type")]
    mime: String,
    bytes: usize,
    history: bool,
}

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "ArchiveTransform")
)]
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Transform {
    pub(super) media: Vec<Attachment>,
    pub(super) media_bytes: usize,
    pub(super) longest: usize,
    pub(super) sensitive: bool,
    preview: Option<String>,
    pub(super) metadata_has_media: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "bindings", ts(as = "Option<Vec<String>>", optional))]
    collected: Vec<String>,
    #[serde(skip)]
    pub(super) history_extra: usize,
    #[serde(skip)]
    changed: bool,
}

struct Walk<'a> {
    settings: &'a Options,
    report: Transform,
    history: bool,
    redact: bool,
    trim: bool,
    remove: bool,
}

fn output_key(name: &str) -> bool {
    matches!(
        name,
        "text"
            | "output"
            | "stdout"
            | "stderr"
            | "aggregated_output"
            | "result"
            | "content"
            | "message"
            | "data"
    )
}
impl Walk<'_> {
    fn attachment(&mut self, text: &str, mime: &str, size: usize) -> Option<String> {
        let index = self.report.media.len();
        let history = self.history;
        self.report.media.push(Attachment {
            mime: mime.to_lowercase(),
            bytes: size,
            history,
        });
        self.report.media_bytes += size;
        if history && text.starts_with('\0') && size > text.len() {
            self.report.history_extra += size.saturating_sub(quoted_len(text) - 2);
        }
        if self.settings.collect
            && !self
                .settings
                .retention
                .iter()
                .any(|r| r.removes_media(history, self.settings.keep.contains(&index)))
        {
            self.report.collected.push(text.to_owned());
        }
        if Some(index) == self.settings.preview_index
            && media::is_image(mime)
            && size <= 16 * 1024 * 1024
        {
            self.report.preview = Some(
                if text
                    .get(..5)
                    .is_some_and(|v| v.eq_ignore_ascii_case("data:"))
                {
                    text.into()
                } else {
                    format!("data:{mime};base64,{text}")
                },
            );
        }
        if self.remove && !self.settings.keep.contains(&index) {
            return Some(format!("[内嵌媒体已裁剪：{mime}，原始 {size} 字节]"));
        }
        None
    }
    fn safe(&mut self, s: &str, keyed: bool) -> Option<String> {
        media::redact(s, keyed, self.redact, &mut self.report.sensitive)
    }

    fn text(&mut self, source: &str, key: &str, parent: &Parent, output: bool) -> Option<String> {
        if let Some((mime, bytes)) = self.settings.image(source) {
            return self.attachment(source, mime, bytes);
        }
        if let Some(mime) = parent.raw_image(key, source) {
            return self.attachment(source, mime, source.len());
        }
        let keyed = media::sensitive(key);
        let mut after = String::new();
        let mut last = 0;
        let mut changed = false;
        for uri in media::uris(source, false) {
            if uri.start == 0 && uri.end == source.len() {
                return self.attachment(source, uri.mime, uri.end);
            }
            let prefix = &source[last..uri.start];
            let block = &source[uri.start..uri.end];
            let safe = self.safe(prefix, keyed);
            let replacement = self.attachment(block, uri.mime, block.len());
            if self.remove || self.redact {
                after.push_str(safe.as_deref().unwrap_or(prefix));
                after.push_str(replacement.as_deref().unwrap_or(block));
                changed |= safe.is_some() || replacement.is_some();
            }
            last = uri.end;
        }
        if last != 0 {
            let tail = &source[last..];
            let safe = self.safe(tail, keyed);
            if !changed && safe.is_none() {
                return None;
            }
            after.push_str(safe.as_deref().unwrap_or(tail));
            return Some(after);
        }
        let safe = self.safe(source, keyed);
        if output && output_key(key) {
            let text = safe.as_deref().unwrap_or(source);
            self.report.longest = self.report.longest.max(text.len());
            if self.trim
                && let Some(v) = self.settings.options.truncate(text)
            {
                return Some(v);
            }
        }
        safe
    }
    fn visit(&mut self, v: &mut Value<'_>, key: &str, parent: &Parent, output: bool) {
        match v {
            Value::Text(s) => {
                if let Some(replacement) = self.text(s, key, parent, output) {
                    *s = Cow::Owned(replacement);
                    self.report.changed = true;
                }
            }
            Value::Array(items) => {
                for item in items {
                    self.visit(item, key, parent, output)
                }
            }
            Value::Object(_) => {
                let next = Parent::new(v);
                if let Some(p) = v.object_mut() {
                    for (name, child) in p {
                        let allow = output
                            && !matches!(
                                name.as_ref(),
                                "changes"
                                    | "patch"
                                    | "diff"
                                    | "arguments"
                                    | "input"
                                    | "invocation"
                                    | "metadata"
                                    | "replacement_history"
                            );
                        self.visit(child, name, &next, allow)
                    }
                }
            }
            _ => {}
        }
    }
}

pub(super) const METADATA: &str = "internal_chat_message_metadata_passthrough";
pub(super) const HISTORY: &str = "replacement_history";

pub(super) fn transform(root: &str, p: &mut Value<'_>, settings: &Options) -> Transform {
    let mut walk = Walk {
        settings,
        report: Transform::default(),
        history: false,
        redact: settings.rules.contains(&Rule::Redact),
        trim: settings.rules.contains(&Rule::ToolOutputs),
        remove: settings.rules.contains(&Rule::InlineMedia),
    };
    let sub = p["type"].text().unwrap_or_default();
    let output = root == "response_item" && sub.ends_with("_output")
        || root == "event_msg" && matches!(sub, "exec_command_end" | "mcp_tool_call_end");
    let parent = Parent::new(p);
    if let Some(fields) = p.object_mut() {
        for (name, value) in fields {
            let before = walk.report.media.len();
            walk.history = root == "compacted" && name == HISTORY;
            walk.visit(value, name, &parent, output && output_key(name));
            if name == METADATA {
                walk.report.metadata_has_media = walk.report.media.len() != before;
            }
        }
    }
    walk.report
}

pub(super) fn record(source: &str) -> Result<Value<'_>, Error> {
    let mut record = Value::parse(source).ok_or(Error::Limit)?;
    if record["payload"].object().is_none() {
        record
            .object_mut()
            .ok_or(Error::Limit)?
            .insert(Cow::Borrowed("payload"), Value::Object(Fields::new()));
    }
    Ok(record)
}

pub fn pretty(text: &str) -> Result<String, Error> {
    Value::parse(text)
        .map(|v| v.stringify(true, true))
        .ok_or(Error::Limit)
}

// Return only the selected output. A preview or an attachment comparison
// must not serialize the entire payload a second time.
fn inspect(source: &str, settings: &Options) -> Result<Transform, Error> {
    let mut doc = record(source)?;
    let kind = doc["type"].text().unwrap_or_default().to_owned();
    let payload = doc
        .object_mut()
        .and_then(|m| m.get_mut("payload"))
        .ok_or(Error::Limit)?;
    Ok(transform(&kind, payload, settings))
}

pub fn preview(source: &str, settings: &Options) -> Result<Option<String>, Error> {
    Ok(inspect(source, settings)?.preview)
}

pub fn retained(source: &str, mut settings: Options) -> Result<Vec<String>, Error> {
    let selection = std::mem::take(&mut settings.rules);
    if selection.iter().any(|r| r.deletes_record()) {
        return Ok(Vec::new());
    }
    settings.retention = selection;
    settings.collect = true;
    Ok(inspect(source, &settings)?.collected)
}

pub fn process(source: &str, settings: &Options) -> Result<(String, Transform), Error> {
    let mut doc = record(source)?;
    let kind = doc["type"].text().unwrap_or_default().to_owned();
    let payload = doc
        .object_mut()
        .and_then(|m| m.get_mut("payload"))
        .ok_or(Error::Limit)?;
    let report = transform(&kind, payload, settings);
    Ok((payload.stringify(false, true), report))
}

pub fn edit(source: &str, settings: &Options) -> Result<Option<String>, Error> {
    let mut doc = record(source)?;
    let kind = doc["type"].text().unwrap_or_default().to_owned();
    let payload = doc
        .object_mut()
        .and_then(|m| m.get_mut("payload"))
        .ok_or(Error::Limit)?;
    let mut changed = settings
        .rules
        .iter()
        .any(|rule| matches!(rule, Rule::InlineMedia | Rule::ToolOutputs | Rule::Redact))
        && transform(&kind, payload, settings).changed;
    let fields = payload.object_mut().ok_or(Error::Limit)?;
    let mut remove = |key: &str| {
        changed |= fields.shift_remove(key).is_some();
    };
    for rule in &settings.rules {
        match rule {
            Rule::CompactionHistory => remove(HISTORY),
            Rule::EventMessages => remove("message"),
            Rule::RuntimeContext => {
                for key in &settings.fields {
                    remove(key)
                }
            }
            Rule::RateLimits => remove("rate_limits"),
            Rule::InternalMetadata => remove(METADATA),
            _ => {}
        }
    }
    Ok(changed.then(|| doc.stringify(false, true)))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn field_edits_never_round_neighboring_numbers() {
        let raw = r#"{"type":"event_msg","payload":{"key":1.00,"n":9007199254740993,"message":"note","v":-0.0}}"#;
        let options = Options {
            rules: vec![Rule::EventMessages],
            ..Default::default()
        };
        assert_eq!(
            edit(raw, &options).unwrap().unwrap(),
            r#"{"type":"event_msg","payload":{"key":1.00,"n":9007199254740993,"v":-0.0}}"#
        )
    }
    #[test]
    fn mixed_attachments_never_become_truncation_targets() {
        let raw = r#"{"type":"response_item","payload":{"type":"function_call_output","output":{"text":"a data:image/png;base64,YWJj end","password":"hidden","metadata":{"message":"unchanged"}}}}"#;
        let options = Options {
            rules: vec![Rule::Redact, Rule::ToolOutputs],
            options: Output {
                threshold: 0,
                head: 0,
                tail: 0,
            },
            ..Default::default()
        };
        let (value, report) = process(raw, &options).unwrap();
        assert!(value.contains("[已隐藏]"));
        assert_eq!(report.longest, 0);
        assert_eq!(report.media.len(), 1);
    }
}
