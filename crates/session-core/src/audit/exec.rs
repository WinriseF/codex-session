//! Strict data-only subset for direct tools calls. Reject the entire input
//! on any unsupported token so the general parser can process all statements,
//! including scope changes, alias bindings and stored helpers, in order.
mod ast;
mod calls;
mod eval;
mod mutation;
mod projection;
pub use eval::Execution;
#[cfg(feature = "native-js")]
pub use projection::StoredInput;
mod state;
mod statements;
mod values;
use super::handles::{Id, Target};
use serde::{Serialize, Serializer, ser::SerializeMap};
pub use state::{Decoder, Reply, Request};

#[derive(Default, Clone, Copy, Debug)]
pub(crate) enum Decoded {
    #[default]
    Ordinary,
    Opaque,
    Known,
    Partial,
}

/// Only unwrapped legacy results can carry JSON evidence without a print.
/// Once any print has unknown provenance, the combined body is ambiguous.
#[derive(Default, Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Print {
    #[default]
    Absent,
    Results,
    Other,
}
impl Print {
    fn observe(&mut self, whole: bool) {
        *self = if whole && *self != Self::Other {
            Self::Results
        } else {
            Self::Other
        };
    }
    pub(crate) fn accepts(self, script: bool) -> bool {
        self == Self::Results || (!script && self == Self::Absent)
    }
}

impl Execution {
    pub(crate) fn classification(&self) -> Decoded {
        if self.partial {
            Decoded::Partial
        } else if !self.calls.is_empty() || self.tool_free {
            Decoded::Known
        } else {
            Decoded::Opaque
        }
    }
}

#[derive(Serialize, Debug)]
pub struct Call<'a> {
    name: &'a str,
    start: usize,
    end: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    argument: Option<(usize, usize, Literal<'a>)>,
}

#[derive(Serialize, Debug)]
#[serde(untagged)]
enum Literal<'a> {
    Str(String),
    Number(i64),
    Boolean(bool),
    Null,
    List(Vec<Literal<'a>>),
    Object(#[serde(serialize_with = "ordered")] Vec<(&'a str, Literal<'a>)>),
}

// Some consumers render the raw object as their preview. Retain property
// order and allow JSON.parse to resolve ordinary duplicate keys.
fn ordered<S: Serializer>(props: &[(&str, Literal<'_>)], s: S) -> Result<S::Ok, S::Error> {
    let mut map = s.serialize_map(Some(props.len()))?;
    for (name, value) in props {
        map.serialize_entry(name, value)?;
    }
    map.end()
}

impl Call<'_> {
    pub(crate) fn argument(&self) -> Option<String> {
        self.argument
            .as_ref()
            .map(|(_, _, v)| serde_json::to_string(v).expect("literal data"))
    }
    // Only the target name and any continuation handle affect the
    // timeline. Never serialize a command or a patch just to recover them.
    pub(crate) fn activity(&self) -> (String, Option<String>) {
        (self.name.into(), self.target().key())
    }

    pub(crate) fn target(&self) -> Target {
        let Some((_, _, value)) = &self.argument else {
            return Target::Implicit;
        };
        match value {
            Literal::Str(raw) => Target::raw(self.name, raw),
            Literal::Object(fields) => Target::fields(self.name, |key| {
                match fields.iter().rev().find(|(k, _)| *k == key).map(|(_, v)| v) {
                    None => Id::Missing,
                    Some(Literal::Null) => Id::Null,
                    Some(Literal::Str(v)) => Id::text(v),
                    Some(Literal::Number(v)) => Id::number(*v as f64),
                    _ => Id::Invalid,
                }
            }),
            _ => Target::Unresolved,
        }
    }
}

struct Parser<'a> {
    source: &'a str,
    at: usize,
    units: usize,
    counted: usize,
    remaining: usize,
    calls: Vec<Call<'a>>,
    print: Print,
}
impl<'a> Parser<'a> {
    fn rest(&self) -> &'a str {
        &self.source[self.at..]
    }
    fn position(&mut self) -> usize {
        self.units += self.source[self.counted..self.at].encode_utf16().count();
        self.counted = self.at;
        self.units
    }
    fn skip(&mut self) -> bool {
        let start = self.at;
        while matches!(
            self.source.as_bytes().get(self.at),
            Some(b' ' | b'\t' | b'\n' | b'\r')
        ) {
            self.at += 1;
        }
        self.source[start..self.at].contains(['\n', '\r'])
    }
    fn eat(&mut self, word: &str) -> bool {
        if self.rest().starts_with(word) {
            self.at += word.len();
            true
        } else {
            false
        }
    }
    fn expect(&mut self, word: &str) -> Option<()> {
        self.skip();
        self.eat(word).then_some(())
    }
    fn ident(&mut self) -> Option<&'a str> {
        let s = self.rest();
        let head = |c: u8| c.is_ascii_alphabetic() || c == b'_' || c == b'$';
        if !head(*s.as_bytes().first()?) {
            return None;
        }
        let len = s
            .bytes()
            .take_while(|&c| head(c) || c.is_ascii_digit())
            .count();
        self.at += len;
        Some(&s[..len])
    }
    fn string(&mut self, raw: bool) -> Option<String> {
        let quote = *self.rest().as_bytes().first()?;
        if !matches!(quote, b'\'' | b'"' | b'`') || (raw && quote != b'`') {
            return None;
        }
        self.at += 1;
        let bytes = self.source.as_bytes();
        let mut value = String::new();
        let mut from = self.at;
        while let Some(&b) = bytes.get(self.at) {
            self.at += 1;
            match b {
                0 | b'\r' => return None,
                b'\n' if quote != b'`' => return None,
                b'$' if quote == b'`' && bytes.get(self.at) == Some(&b'{') => return None,
                c if c == quote => {
                    value.push_str(&self.source[from..self.at - 1]);
                    return Some(value);
                }
                b'\\' => {
                    let escape = *bytes.get(self.at)?;
                    if raw {
                        if !escape.is_ascii() || matches!(escape, 0 | b'\r') {
                            return None;
                        }
                        self.at += 1;
                        continue;
                    }
                    value.push_str(&self.source[from..self.at - 1]);
                    value.push(match escape {
                        b'n' => '\n',
                        b'r' => '\r',
                        b't' => '\t',
                        b'b' => '\x08',
                        b'f' => '\x0c',
                        b'"' | b'\'' | b'\\' | b'/' | b'`' | b'$' => escape as char,
                        _ => return None,
                    });
                    self.at += 1;
                    from = self.at;
                }
                _ => {}
            }
        }
        None
    }
    fn property(&mut self) -> Option<&'a str> {
        let key = if matches!(self.rest().as_bytes().first(), Some(b'\'' | b'"')) {
            let quote = self.rest().as_bytes()[0] as char;
            self.at += 1;
            let (name, _) = self.rest().split_once(quote)?;
            if name.contains(['\\', '\r', '\n', '\0']) {
                return None;
            }
            self.at += name.len() + 1;
            name
        } else {
            self.ident()?
        };
        (!matches!(key, "__proto__" | "constructor" | "prototype" | "kind")).then_some(key)
    }
    fn value(&mut self, depth: usize) -> Option<Literal<'a>> {
        if depth > 16 || self.remaining == 0 {
            return None;
        }
        self.remaining -= 1;
        self.skip();
        Some(match *self.rest().as_bytes().first()? {
            b'"' | b'\'' | b'`' => Literal::Str(self.string(false)?),
            b'S' if self.eat("String.raw") => Literal::Str(self.string(true)?),
            b't' if self.eat("true") => Literal::Boolean(true),
            b'f' if self.eat("false") => Literal::Boolean(false),
            b'n' if self.eat("null") => Literal::Null,
            b'0'..=b'9' | b'-' => {
                let start = self.at;
                let negative = self.eat("-");
                let digits = self.rest().bytes().take_while(u8::is_ascii_digit).count();
                if digits == 0
                    || digits > 15
                    || ((negative || digits > 1) && self.rest().starts_with('0'))
                {
                    return None;
                }
                self.at += digits;
                Literal::Number(self.source[start..self.at].parse().ok()?)
            }
            b'{' => {
                self.at += 1;
                let mut pairs = Vec::new();
                self.skip();
                while !self.eat("}") {
                    let key = self.property()?;
                    self.expect(":")?;
                    pairs.push((key, self.value(depth + 1)?));
                    self.skip();
                    if self.eat("}") {
                        break;
                    }
                    self.expect(",")?;
                    self.skip();
                }
                Literal::Object(pairs)
            }
            b'[' => {
                self.at += 1;
                let mut list = Vec::new();
                self.skip();
                while !self.eat("]") {
                    list.push(self.value(depth + 1)?);
                    self.skip();
                    if self.eat("]") {
                        break;
                    }
                    self.expect(",")?;
                    self.skip();
                }
                Literal::List(list)
            }
            _ => return None,
        })
    }
    fn await_prefix(&mut self) -> Option<bool> {
        self.skip();
        let awaited = self.eat("await");
        if awaited {
            let old = self.at;
            self.skip();
            if self.at == old {
                return None;
            }
        }
        Some(awaited)
    }
    fn call(&mut self) -> Option<()> {
        if self.calls.len() >= 128 {
            return None;
        }
        let start = self.position();
        if !self.eat("tools.") {
            return None;
        }
        let name = self.ident()?;
        self.expect("(")?;
        self.skip();
        let argument = if self.eat(")") {
            None
        } else {
            let first = self.position();
            let value = self.value(0)?;
            let last = self.position();
            self.skip();
            self.eat(",");
            self.expect(")")?;
            Some((first, last, value))
        };
        let end = self.position();
        self.calls.push(Call {
            name,
            start,
            end,
            argument,
        });
        Some(())
    }
    fn result(&mut self) -> Option<bool> {
        let awaited = self.await_prefix()?;
        if self.eat("Promise.all") {
            self.expect("(")?;
            self.expect("[")?;
            self.skip();
            while !self.eat("]") {
                self.await_prefix()?;
                self.call()?;
                self.skip();
                if self.eat("]") {
                    break;
                }
                self.expect(",")?;
                self.skip();
            }
            self.expect(")")?;
        } else {
            self.call()?;
        }
        Some(awaited)
    }
    fn boundary(&mut self) -> Option<()> {
        let newline = self.skip();
        if !self.eat(";") && !newline && !self.rest().is_empty() {
            return None;
        }
        self.skip();
        Some(())
    }
    fn statement(&mut self) -> Option<()> {
        let print = self.eat("text");
        if print {
            self.expect("(")?;
            self.skip();
        }
        let wrapped = print && self.eat("(");
        let mut whole = self.result()?;
        if wrapped {
            self.expect(")")?;
            self.skip();
            whole &= !self.eat(".output");
        }
        if print {
            self.print.observe(whole);
            self.expect(")")?;
        }
        self.boundary()
    }

    // A single local result followed by a pure display operation. Decline
    // all writes, additional declarations and session_id prints so alias
    // inference and lexical shadowing stay with the full interpreter.
    fn binding(&mut self) -> Option<&'a str> {
        self.skip();
        if !(self.eat("const") || self.eat("let")) {
            return None;
        }
        let before = self.at;
        self.skip();
        if before == self.at {
            return None;
        }
        let id = self.ident()?;
        if matches!(
            id,
            "tools"
                | "text"
                | "Promise"
                | "String"
                | "arguments"
                | "eval"
                | "await"
                | "break"
                | "case"
                | "catch"
                | "class"
                | "const"
                | "continue"
                | "debugger"
                | "default"
                | "delete"
                | "do"
                | "else"
                | "enum"
                | "export"
                | "extends"
                | "false"
                | "finally"
                | "for"
                | "function"
                | "if"
                | "implements"
                | "import"
                | "in"
                | "instanceof"
                | "interface"
                | "let"
                | "new"
                | "null"
                | "package"
                | "private"
                | "protected"
                | "public"
                | "return"
                | "static"
                | "super"
                | "switch"
                | "this"
                | "throw"
                | "true"
                | "try"
                | "typeof"
                | "var"
                | "void"
                | "while"
                | "with"
                | "yield"
        ) {
            return None;
        }
        Some(id)
    }
    fn local_result(&mut self) -> Option<()> {
        let result = self.binding()?;
        self.expect("=")?;
        let awaited = self.result()?;
        self.boundary()?;
        if self.rest().is_empty() {
            return Some(());
        }
        let printed = if self.eat("for") {
            self.expect("(")?;
            let item = self.binding()?;
            if item == result {
                return None;
            }
            self.expect("of")?;
            let before = self.at;
            self.skip();
            if self.at == before || self.ident()? != result {
                return None;
            }
            self.expect(")")?;
            item
        } else {
            result
        };
        self.expect("text")?;
        self.expect("(")?;
        self.skip();
        if self.ident()? != printed {
            return None;
        }
        self.skip();
        let output = self.eat(".output");
        self.print.observe(awaited && !output);
        self.expect(")")?;
        self.boundary()?;
        self.rest().is_empty().then_some(())
    }
}

pub fn direct(source: &str) -> Option<Vec<Call<'_>>> {
    direct_with_print(source).map(|(calls, _)| calls)
}
pub(crate) fn direct_with_print(source: &str) -> Option<(Vec<Call<'_>>, Print)> {
    if source.len() > 65536 {
        return None;
    }
    let mut parser = Parser {
        source,
        at: 0,
        units: 0,
        counted: 0,
        remaining: 4096,
        calls: Vec::new(),
        print: Print::Absent,
    };
    parser.skip();
    if parser.rest().starts_with("const") || parser.rest().starts_with("let") {
        parser.local_result()?;
    } else {
        while !parser.rest().is_empty() {
            parser.statement()?;
        }
    }
    (!parser.calls.is_empty()).then_some((parser.calls, parser.print))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ordered_data_and_utf16() {
        let s = "text(await tools.run({z:'🦀',a:[true,null,-2]}));\ntools.x()";
        let calls = direct(s).unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(
            calls[1].start,
            s[..s.find("tools.x").unwrap()].encode_utf16().count()
        );
        assert!(
            serde_json::to_string(&calls)
                .unwrap()
                .contains(r#"{"z":"🦀","a":[true,null,-2]}"#)
        );
    }
    #[test]
    fn display_only_results() {
        for s in [
            "const r=await tools.log('🦀'); text(r.output)",
            "let rows=await Promise.all([tools.read({x:2})])\nfor (const r of rows) text(r)",
            "text((await tools.exec_command({cmd:'noop'})).output);",
        ] {
            let calls = direct(s).unwrap();
            assert_eq!(calls.len(), 1);
            assert_eq!(calls[0].start, s.find("tools.").unwrap());
        }
    }
    #[test]
    fn reject_incomplete_or_dynamic_programs() {
        for s in [
            "tools.a(); store('a',1)",
            "const text = await tools.a(); text(text)",
            "let Promise=await tools.a();",
            "let r=await tools.exec_command();text(r.session_id)",
            "let r=await tools.exec_command();text(r.output);text(r.session_id)",
            "let rows=await tools.a();for(const i ofrows) text(i)",
            "let const=await tools.a()",
            "let r=await tools.a();text(elsewhere)",
            "const result=await tools.a(); store('a', result)",
            "tools.a({x: f()})",
            "tools.a({__proto__:1})",
            "tools.a({x:01})",
            "tools.a()tools.b()",
            "tools.a({x:`${value}`})",
            "tools.x('\u{0}')",
            "tools.x(); let tools",
            "tools.x([1,,2])",
            "tools.a(); // comment",
        ] {
            assert!(direct(s).is_none(), "{s}");
        }
        assert!(direct(&"tools.x();".repeat(129)).is_none());
    }
}
