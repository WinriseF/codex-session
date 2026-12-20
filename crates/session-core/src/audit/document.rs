//! A selected JSON record, independent of the incremental envelope reader.
//! Borrow unescaped fields and numeric tokens from the original row. Ordered
//! objects keep the last value and first position of a repeated key. This
//! matters for previews, displayed command inputs and lossless JSONL edits.
use crate::{reader::ascii::ascii_prefix, text::space};
use indexmap::IndexMap;
use std::{borrow::Cow, ops::Index};

pub(crate) type Fields<'s> = IndexMap<Cow<'s, str>, Value<'s>>;

#[derive(Default, Debug)]
pub(crate) enum Value<'s> {
    #[default]
    Missing,
    Null,
    Bool(bool),
    Number(Cow<'s, str>),
    Text(Cow<'s, str>),
    Array(Vec<Self>),
    Object(Fields<'s>),
}

impl<'s> Index<&str> for Value<'s> {
    type Output = Self;
    fn index(&self, key: &str) -> &Self {
        match self {
            Self::Object(map) => map.get(key).unwrap_or(&Self::Missing),
            _ => &Self::Missing,
        }
    }
}

pub(crate) fn number(n: f64) -> String {
    ryu_js::Buffer::new().format(n).to_owned()
}

// Large unescaped ASCII fields (including Base64) already have their
// final JSON representation. Reuse the reader's vectorized string scan.
fn quote(out: &mut String, s: &str) {
    if ascii_prefix(s.as_bytes()) == s.len() {
        out.push('"');
        out.push_str(s);
        out.push('"');
    } else {
        out.push_str(&serde_json::to_string(s).expect("JSON text"));
    }
}
pub(crate) fn quoted_len(s: &str) -> usize {
    if ascii_prefix(s.as_bytes()) == s.len() {
        return s.len() + 2;
    }
    let mut n = s.len() + 2;
    for b in s.bytes() {
        n += match b {
            b'"' | b'\\' | 8 | 9 | 10 | 12 | 13 => 1,
            0..=31 => 5,
            _ => 0,
        };
    }
    n
}

pub(crate) fn array_index(key: &str) -> u32 {
    if key.is_empty()
        || key.len() > 10
        || (key.len() > 1 && key.starts_with('0'))
        || !key.as_bytes()[0].is_ascii_digit()
    {
        return u32::MAX;
    }
    key.parse().unwrap_or(u32::MAX)
}

impl<'s> Value<'s> {
    pub fn parse(s: &'s str) -> Option<Self> {
        Self::project(s, false)
    }
    pub(crate) fn project(s: &'s str, omit_images: bool) -> Option<Self> {
        let mut parser = Parser {
            rest: s,
            omit_images,
            remaining: 2_000_000,
        };
        let value = parser.value(0)?;
        parser.ws();
        parser.rest.is_empty().then_some(value)
    }
    pub fn missing(&self) -> bool {
        matches!(self, Self::Missing)
    }
    pub fn nullish(&self) -> bool {
        matches!(self, Self::Missing | Self::Null)
    }
    pub fn or<'a>(&'a self, other: &'a Self) -> &'a Self {
        if self.nullish() { other } else { self }
    }
    pub fn text(&self) -> Option<&str> {
        if let Self::Text(v) = self {
            Some(v)
        } else {
            None
        }
    }
    pub fn bool(&self) -> Option<bool> {
        if let Self::Bool(v) = self {
            Some(*v)
        } else {
            None
        }
    }
    pub fn finite(&self) -> Option<f64> {
        if let Self::Number(v) = self {
            return v.parse::<f64>().ok().filter(|v| v.is_finite());
        }
        None
    }
    pub fn identifier(&self) -> Option<String> {
        self.text()
            .map(str::to_owned)
            .or_else(|| self.finite().map(number))
    }
    pub fn array(&self) -> Option<&[Self]> {
        if let Self::Array(v) = self {
            Some(v)
        } else {
            None
        }
    }
    pub fn object(&self) -> Option<&Fields<'s>> {
        if let Self::Object(v) = self {
            Some(v)
        } else {
            None
        }
    }

    // Only JSON objects replace a string-valued argument. A script, a
    // malformed object and a string containing an array stay raw.
    pub fn parsed_object(&self) -> Option<Value<'_>> {
        let text = self.text()?;
        if !text.trim_start_matches(space).starts_with('{') {
            return None;
        }
        Value::parse(text).filter(|v| matches!(v, Value::Object(_)))
    }

    pub(crate) fn completion(&self) -> Option<crate::reader::Completion> {
        if self["type"].text() != Some("item_completed") {
            return None;
        }
        let item = &self["item"];
        crate::reader::Completion::classify(item["type"].text(), item["delivery"].text())
    }

    /// Keep question metadata, tool arguments and other block types out of the message.
    pub(crate) fn async_text(&self) -> Option<String> {
        if self.completion() != Some(crate::reader::Completion::AsyncMessage) {
            return None;
        }
        let mut text = String::new();
        for block in self["item"]["content"].array()? {
            if block["type"].text() == Some("Text")
                && let Some(s) = block["text"].text()
            {
                if !text.is_empty() {
                    text.push('\n');
                }
                text.push_str(s);
            }
        }
        (!text.is_empty()).then_some(text)
    }

    pub fn extract(&self) -> Cow<'_, str> {
        self.extract_at(0)
    }
    fn extract_at(&self, depth: usize) -> Cow<'_, str> {
        if depth > 5 {
            return Cow::Borrowed("");
        }
        match self {
            Self::Missing | Self::Null => Cow::Borrowed(""),
            Self::Text(text) => Cow::Borrowed(text),
            Self::Number(v) => Cow::Owned(number(v.parse().unwrap_or(f64::NAN))),
            Self::Bool(b) => Cow::Borrowed(if *b { "true" } else { "false" }),
            Self::Array(values) => {
                let mut out = Cow::Borrowed("");
                for item in values {
                    let next = item.extract_at(depth + 1);
                    if next.is_empty() {
                        continue;
                    }
                    if out.is_empty() {
                        out = next
                    } else {
                        out.to_mut().push('\n');
                        out.to_mut().push_str(&next)
                    }
                }
                out
            }
            Self::Object(_) => {
                for k in ["text", "message", "content", "output"] {
                    let text = self[k].extract_at(depth + 1);
                    if !text.is_empty() {
                        return text;
                    }
                }
                Cow::Borrowed("")
            }
        }
    }

    // Conversion of array elements in the recorded display format. Objects
    // from a transcript never supply a toString implementation.
    pub fn string(&self) -> String {
        match self {
            Self::Missing => "undefined".into(),
            Self::Null => "null".into(),
            Self::Object(_) => "[object Object]".into(),
            Self::Array(a) => join(a, ","),
            _ => self.extract().into_owned(),
        }
    }
    pub fn object_mut(&mut self) -> Option<&mut Fields<'s>> {
        match self {
            Self::Object(map) => Some(map),
            _ => None,
        }
    }
    // Byte count of compact, lossless JSON. Avoid allocating a serialized
    // replacement history just to decide how many bytes it can remove.
    pub fn exact_len(&self) -> usize {
        match self {
            Self::Missing => 0,
            Self::Null | Self::Bool(true) => 4,
            Self::Bool(false) => 5,
            Self::Number(s) => s.len(),
            Self::Text(s) => quoted_len(s),
            Self::Array(a) => {
                2 + a.len().saturating_sub(1) + a.iter().map(Self::exact_len).sum::<usize>()
            }
            Self::Object(map) => {
                let mut len = 2;
                for (key, value) in map {
                    if !value.missing() {
                        len += usize::from(len > 2) + quoted_len(key) + 1 + value.exact_len()
                    }
                }
                len
            }
        }
    }
    pub fn stringify(&self, pretty: bool, exact: bool) -> String {
        let mut out = String::new();
        if !self.missing() {
            self.write(&mut out, pretty, exact, 0)
        }
        out
    }
    fn write(&self, out: &mut String, pretty: bool, exact: bool, depth: usize) {
        let line = |out: &mut String, d: usize| {
            if pretty {
                out.push('\n');
                for _ in 0..d {
                    out.push_str("  ")
                }
            }
        };
        let separator = |out: &mut String, i: usize| {
            if i > 0 {
                out.push(',')
            }
            line(out, depth + 1)
        };
        match self {
            Self::Missing | Self::Null => out.push_str("null"),
            Self::Bool(v) => out.push_str(if *v { "true" } else { "false" }),
            Self::Text(s) => quote(out, s),
            Self::Number(s) if exact => out.push_str(s),
            Self::Number(_) => match self.finite() {
                Some(v) => out.push_str(ryu_js::Buffer::new().format_finite(v)),
                None => out.push_str("null"),
            },
            Self::Array(a) => {
                out.push('[');
                for (i, v) in a.iter().enumerate() {
                    separator(out, i);
                    v.write(out, pretty, exact, depth + 1);
                }
                if !a.is_empty() {
                    line(out, depth)
                }
                out.push(']')
            }
            Self::Object(map) => {
                out.push('{');
                let mut n = 0;
                for (key, value) in map {
                    if value.missing() {
                        continue;
                    }
                    separator(out, n);
                    n += 1;
                    quote(out, key);
                    out.push_str(if pretty { ": " } else { ":" });
                    value.write(out, pretty, exact, depth + 1);
                }
                if n != 0 {
                    line(out, depth)
                }
                out.push('}')
            }
        }
    }
}

pub(crate) fn join(values: &[Value<'_>], glue: &str) -> String {
    let mut s = String::new();
    for (i, v) in values.iter().enumerate() {
        if i != 0 {
            s.push_str(glue);
        }
        if !v.nullish() {
            s.push_str(&v.string());
        }
    }
    s
}

pub(crate) fn attachments(p: &Value<'_>) -> usize {
    let blocks = p["content"]
        .array()
        .unwrap_or_default()
        .iter()
        .filter(|item| {
            item["type"]
                .text()
                .is_some_and(|t| t.contains("image") || t.contains("file"))
        })
        .count();
    blocks
        + p["images"].array().map_or(0, <[Value]>::len)
        + p["local_images"].array().map_or(0, <[Value]>::len)
}

struct Parser<'s> {
    rest: &'s str,
    remaining: usize,
    omit_images: bool,
}

impl<'s> Parser<'s> {
    fn ws(&mut self) {
        self.rest = self.rest.trim_start_matches([' ', '\n', '\r', '\t']);
    }
    fn take(&mut self, token: &str) -> bool {
        if let Some(rem) = self.rest.strip_prefix(token) {
            self.rest = rem;
            true
        } else {
            false
        }
    }
    fn string(&mut self) -> Option<Cow<'s, str>> {
        let original = self.rest;
        let body = original.strip_prefix('"')?;
        let first = ascii_prefix(body.as_bytes());
        if body.as_bytes().get(first) == Some(&b'"') {
            self.rest = &body[first + 1..];
            return Some(Cow::Borrowed(&body[..first]));
        }
        let mut pos = 0;
        loop {
            let i = pos + memchr::memchr2(b'"', b'\\', body.as_bytes().get(pos..)?)?;
            if body.as_bytes()[i] == b'"' {
                self.rest = &body[i + 1..];
                if pos != 0 {
                    return serde_json::from_str::<String>(&original[..i + 2])
                        .ok()
                        .map(Cow::Owned);
                }
                if body.as_bytes()[..i].iter().any(|&b| b < 32) {
                    return None;
                }
                return Some(Cow::Borrowed(&body[..i]));
            }
            pos = i + 2;
        }
    }
    fn digits(&mut self) -> Option<()> {
        let n = self.rest.bytes().take_while(u8::is_ascii_digit).count();
        self.rest = &self.rest[n..];
        (n > 0).then_some(())
    }
    fn number(&mut self) -> Option<Value<'s>> {
        let original = self.rest;
        self.take("-");
        if !self.take("0") {
            self.digits()?;
        }
        if self.take(".") {
            self.digits()?;
        }
        if self.take("e") || self.take("E") {
            if !self.take("-") {
                self.take("+");
            }
            self.digits()?;
        }
        Some(Value::Number(Cow::Borrowed(
            &original[..original.len() - self.rest.len()],
        )))
    }
    fn value(&mut self, depth: usize) -> Option<Value<'s>> {
        if depth > 128 {
            return None;
        }
        self.remaining = self.remaining.checked_sub(1)?;
        self.ws();
        Some(match *self.rest.as_bytes().first()? {
            b'"' => Value::Text(self.string()?),
            b'n' if self.take("null") => Value::Null,
            b't' if self.take("true") => Value::Bool(true),
            b'f' if self.take("false") => Value::Bool(false),
            b'-' | b'0'..=b'9' => return self.number(),
            b'[' => {
                self.take("[");
                self.ws();
                let mut values = vec![];
                if !self.take("]") {
                    loop {
                        values.push(self.value(depth + 1)?);
                        self.ws();
                        if self.take("]") {
                            break;
                        }
                        if !self.take(",") {
                            return None;
                        }
                    }
                }
                Value::Array(values)
            }
            b'{' => {
                self.take("{");
                self.ws();
                let mut fields = Fields::new();
                let mut indexed = false;
                if !self.take("}") {
                    loop {
                        self.ws();
                        let key = self.string()?;
                        indexed |= array_index(&key) != u32::MAX;
                        self.ws();
                        if !self.take(":") {
                            return None;
                        }
                        let mut value = self.value(depth + 1)?;
                        // Display-only projection. Only drop an unescaped
                        // data URL in an unescaped image_url field. Edits
                        // and source inspections always parse the full value.
                        if self.omit_images
                            && matches!(key, Cow::Borrowed("image_url"))
                            && let Value::Text(Cow::Borrowed(s)) = &value
                            && s.len() >= 4096
                            && s.starts_with("data:image/")
                        {
                            value = Value::Text(Cow::Borrowed(""));
                        }
                        fields.insert(key, value);
                        self.ws();
                        if self.take("}") {
                            break;
                        }
                        if !self.take(",") {
                            return None;
                        }
                    }
                }
                if indexed {
                    fields.sort_by(|a, _, b, _| array_index(a).cmp(&array_index(b)))
                }
                Value::Object(fields)
            }
            _ => return None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn object_order_and_literal_spelling_are_independent() {
        let data =
            Value::parse(r#"{"b":1,"10":false,"2":true,"b":1.00,"v":[9007199254740993,-0,1e500]}"#)
                .unwrap();
        assert_eq!(
            data.stringify(false, true),
            r#"{"2":true,"10":false,"b":1.00,"v":[9007199254740993,-0,1e500]}"#
        );
        assert_eq!(
            data.stringify(false, false),
            r#"{"2":true,"10":false,"b":1,"v":[9007199254740992,0,null]}"#
        );
    }
    #[test]
    fn embedded_inputs_are_also_checked() {
        for s in [
            "1e-",
            "03",
            "-.1",
            "[1,]",
            r#"{"a":[false}]}"#,
            r#""\x00""#,
            "truex",
            r#""\""#,
            "\"\t\"",
        ] {
            assert!(Value::parse(s).is_none(), "{s}");
        }
        let valid = Value::parse(r#"[{"text":"🧩\n"},"",null,{"content":[true,12.3]}]"#).unwrap();
        assert_eq!(valid.extract(), "🧩\n\ntrue\n12.3");
    }
}
