//! Static shell interpretation. The host supplies syntax tree boundaries
//! and the Rust engine interprets them. Never run commands or expand variables.
mod session;
use super::{Invocation, Token, classify, surrounded, tokenize};
use serde::{Deserialize, Serialize};
#[cfg(feature = "bindings")]
pub use session::Analysis;
pub use session::{Answer, Job, Request};

use crate::text::space;
fn unquote(s: &str) -> &str {
    let s = s.strip_prefix(['\'', '"']).unwrap_or(s);
    s.strip_suffix(['\'', '"']).unwrap_or(s)
}
pub fn normalize(s: &str) -> String {
    let s = s.trim_matches(space);
    let s = s
        .strip_prefix(['@', '&'])
        .map_or(s, |v| v.trim_start_matches(space));
    let mut name = unquote(s)
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .to_lowercase();
    if name.ends_with(".exe") || name.ends_with(".cmd") || name.ends_with(".bat") {
        name.truncate(name.len() - 4)
    }
    name
}

fn dynamic_name(s: &str) -> bool {
    s.contains('$') || surrounded(s, '%') || surrounded(s, '!')
}

#[derive(Serialize, Debug)]
struct Nested {
    dialect: &'static str,
    source: String,
}

fn nested(tokens: &[Token<'_>], name: &str, start: usize, sub: Option<&str>) -> Option<Nested> {
    let mut args = tokens.get(start + 1..)?.iter();
    let mut shell = name.to_owned();
    if name == "wsl"
        || (name == "docker"
            && matches!(sub, Some("exec" | "run" | "compose exec" | "compose run")))
    {
        shell = args.by_ref().find_map(|t| {
            let n = normalize(&t.value);
            (matches!(n.as_str(), "bash" | "sh" | "zsh")
                || (name == "docker" && matches!(n.as_str(), "cmd" | "pwsh" | "powershell")))
            .then_some(n)
        })?;
    }
    let dialect = match shell.as_str() {
        "bash" | "sh" | "zsh" => "bash",
        "cmd" => "cmd",
        "pwsh" | "powershell" => "powershell",
        _ => return None,
    };
    let flag = args.find_map(|t| {
        let f = t.value.to_ascii_lowercase();
        let matches = match dialect {
            "cmd" => matches!(f.as_str(), "/c" | "/k"),
            "powershell" => matches!(f.as_str(), "-c" | "-command" | "-encodedcommand" | "-enc"),
            _ => f
                .strip_prefix('-')
                .is_some_and(|v| v.contains('c') && v.bytes().all(|c| c.is_ascii_lowercase())),
        };
        matches.then_some(f)
    })?;
    let first = args.next()?;
    if first.dynamic {
        return None;
    }
    let source = if matches!(flag.as_str(), "-encodedcommand" | "-enc") {
        use base64::{
            Engine,
            engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
        };
        let clean: String = first
            .value
            .chars()
            .filter(|c| !matches!(c, ' ' | '\t' | '\n' | '\r' | '\x0c'))
            .collect();
        let bytes = STANDARD
            .decode(&clean)
            .or_else(|_| STANDARD_NO_PAD.decode(&clean))
            .ok()?;
        let words = bytes
            .as_chunks::<2>()
            .0
            .iter()
            .map(|n| u16::from_le_bytes(*n))
            .collect::<Vec<_>>();
        String::from_utf16(&words).ok()?
    } else {
        let mut v = first.value.clone();
        for t in args {
            v.push(' ');
            v.push_str(&t.value)
        }
        v
    };
    (!source.trim_matches(space).is_empty()).then_some(Nested { source, dialect })
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Command {
    name: String,
    normalized_name: String,
    subcommand: Option<String>,
    category: &'static str,
    dynamic: bool,
    nested: Option<Nested>,
}

fn describe(
    tokens: &[Token<'_>],
    raw: &str,
    index: usize,
    dynamic: bool,
    allow_nested: bool,
) -> Command {
    let name = normalize(raw);
    let category = classify(&name).category;
    let subcommand = if !dynamic && index + 1 < tokens.len() {
        Invocation {
            name: name.clone(),
            args: tokens[index + 1..]
                .iter()
                .map(|t| t.value.clone())
                .collect(),
        }
        .subcommand()
    } else {
        None
    };
    let nested = if allow_nested {
        nested(tokens, &name, index, subcommand.as_deref())
    } else {
        None
    };
    Command {
        name: raw.to_owned(),
        normalized_name: name,
        subcommand,
        category,
        dynamic,
        nested,
    }
}

#[derive(Deserialize)]
pub struct Script {
    source: String,
    dialect: String,
    name: Option<String>,
    argv: Option<Vec<String>>,
    direct: bool,
    nested: bool,
}
impl Script {
    pub fn analyze(self) -> Option<Command> {
        let mut tokens = if let Some(argv) = self.argv.filter(|args| !args.is_empty()) {
            argv.into_iter()
                .map(|value| Token {
                    value,
                    raw: "",
                    dynamic: false,
                    quoted: false,
                })
                .collect()
        } else {
            tokenize(&self.source, &self.dialect)
        };
        if self.direct {
            for t in &mut tokens {
                t.dynamic = false;
            }
        }
        let raw = match self.name.as_deref() {
            Some(name) => name,
            None => &tokens.first()?.value,
        };
        if raw.is_empty() {
            return None;
        }
        let index = if self.direct {
            0
        } else {
            let name = normalize(raw);
            tokens
                .iter()
                .position(|t| normalize(&t.value) == name)
                .unwrap_or(0)
        };
        let dynamic =
            !self.direct && (tokens.get(index).is_some_and(|t| t.dynamic) || dynamic_name(raw));
        let mut command = describe(&tokens, raw, index, dynamic, self.nested);
        if !self.direct {
            command.name = unquote(raw).to_owned()
        }
        Some(command)
    }
}

fn identifier(s: &str, powershell: bool) -> bool {
    let mut bytes = s.bytes();
    bytes
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == b'_')
        && bytes.all(|c| c.is_ascii_alphanumeric() || c == b'_' || (powershell && c == b':'))
}
fn assignment(s: &str) -> bool {
    s.split_once('=').is_some_and(|(k, _)| identifier(k, false))
}

// Only accept a command at the start, after a well-defined wrapper, or
// immediately after a variable assignment. Never search arbitrary arguments.
fn candidate<'a>(tokens: &'a [Token<'_>], dialect: &str) -> Option<(usize, &'a str, usize)> {
    let first = tokens.first()?.value.as_str();
    let known = |s: &str| !s.is_empty() && classify(&normalize(s)).category != "other";
    if known(first) {
        return Some((0, first, 0));
    }
    if dialect == "powershell"
        && let Some(var) = first.strip_prefix('$')
    {
        if let Some((k, v)) = var.split_once('=')
            && identifier(k, true)
            && known(v)
        {
            return Some((0, v, tokens[0].raw.rfind('=').map_or(0, |i| i + 1)));
        }
        if identifier(var, true) && tokens.get(1)?.value == "=" {
            let name = &tokens.get(2)?.value;
            return known(name).then_some((2, name, 0));
        }
    }
    let index = if dialect == "bash" && assignment(first) {
        tokens.iter().take_while(|t| assignment(&t.value)).count()
    } else if matches!(first, "&" | ".") {
        1
    } else {
        let wrapper = normalize(first);
        if !matches!(
            wrapper.as_str(),
            "command" | "exec" | "nohup" | "time" | "env"
        ) {
            return None;
        }
        1 + tokens[1..]
            .iter()
            .take_while(|t| t.value.starts_with('-') || (wrapper == "env" && assignment(&t.value)))
            .count()
    };
    let name = &tokens.get(index)?.value;
    known(name).then_some((index, name, 0))
}

#[derive(Debug, Serialize)]
pub struct Fragment {
    start: usize,
    end: usize,
    pipeline: bool,
    command: Command,
}
#[derive(Default, Debug, Serialize)]
pub struct Recovery {
    issue: Option<&'static str>,
    fragments: Vec<Fragment>,
}

impl Recovery {
    fn fragment(&mut self, part: &str, base: usize, pipeline: bool, dialect: &str) {
        let trimmed = part.trim_matches(space);
        let tokens = tokenize(trimmed, dialect);
        let Some((index, name, offset)) = candidate(&tokens, dialect) else {
            return;
        };
        let token = &tokens[index];
        let raw_start = trimmed.find(token.raw).unwrap_or_default() + offset;
        let raw = trimmed[raw_start..].trim_matches(space);
        let dynamic = if offset == 0 {
            token.dynamic
        } else {
            dynamic_name(name)
        };
        let command = if raw == trimmed {
            describe(&tokens, name, 0, dynamic, false)
        } else {
            describe(&tokenize(raw, dialect), name, 0, dynamic, false)
        };
        let end = base + part.trim_end_matches(space).encode_utf16().count();
        let start = end - trimmed[raw_start..].encode_utf16().count();
        self.fragments.push(Fragment {
            start,
            end,
            pipeline,
            command,
        });
    }
}

// One pass for structural errors and fallback fragment boundaries. Count
// UTF-16 code units only on disjoint slices, avoiding quadratic rescans.
pub fn recover(source: &str, dialect: &str) -> Recovery {
    let mut result = Recovery::default();
    let escape = match dialect {
        "powershell" => '`',
        "cmd" => '^',
        _ => '\\',
    };
    let mut iter = source.char_indices().peekable();
    let mut quote = None;
    let mut stack = Vec::new();
    let mut previous = None;
    let mut start = 0;
    let mut base = 0;
    let mut piped = false;
    while let Some((i, c)) = iter.next() {
        if let Some(q) = quote {
            if c == q {
                quote = None;
            } else if c == escape {
                iter.next();
            }
            continue;
        }
        if matches!(c, '\'' | '"') {
            quote = Some(c);
            continue;
        }
        let comment = c == '#' && dialect != "cmd";
        let pair = matches!(c, '|' | '&') && iter.peek().is_some_and(|(_, next)| *next == c);
        let pipeline = c == '|' && !pair;
        if !comment {
            match c {
                '(' => stack.push(')'),
                '[' => stack.push(']'),
                '{' => stack.push('}'),
                ')' | ']' | '}' if stack.pop() != Some(c) => {
                    result.issue.get_or_insert("括号或脚本块不完整");
                }
                _ => {}
            }
            if pipeline && matches!(previous, None | Some(';' | '|' | '{' | '}')) {
                result.issue.get_or_insert("管道缺少输入命令");
            }
            if !space(c) {
                previous = Some(c)
            }
        }
        let boundary = |c: char| space(c) || matches!(c, ';' | '|' | '&');
        let block = matches!(c, '{' | '}')
            && (dialect != "bash"
                || (source[..i].chars().next_back().is_none_or(boundary)
                    && iter.peek().is_none_or(|(_, c)| boundary(*c))));
        if !comment
            && !block
            && !pair
            && !matches!(c, ';' | '\n' | '\r' | '|')
            && !(c == '&' && dialect != "powershell")
        {
            continue;
        }
        result.fragment(&source[start..i], base, piped || pipeline, dialect);
        piped = pipeline;
        let end = if comment {
            iter.find(|(_, c)| *c == '\n')
                .map_or(source.len(), |(n, _)| n + 1)
        } else if pair {
            iter.next();
            i + 2
        } else {
            i + 1
        };
        base += source[start..end].encode_utf16().count();
        start = end;
    }
    result.fragment(&source[start..], base, piped, dialect);
    if result.issue.is_none() {
        result.issue = if quote.is_some() {
            Some("字符串引号未闭合")
        } else if !stack.is_empty() {
            Some("括号或脚本块未闭合")
        } else {
            None
        };
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn recovery_tracks_utf16_and_rejects_arguments() {
        let s = "echo 🦀 git log; env A=1 git diff | rg '未闭合";
        let found = recover(s, "bash");
        assert_eq!(found.issue, Some("字符串引号未闭合"));
        let first = &found.fragments[0];
        assert_eq!(
            first.start,
            "echo 🦀 git log; env A=1 ".encode_utf16().count()
        );
        assert_eq!(first.command.subcommand.as_deref(), Some("diff"));
        assert!(first.pipeline && found.fragments[1].pipeline);
        assert_eq!(found.fragments.len(), 2);
    }
    #[test]
    fn wrappers_and_dynamic_sources() {
        let args = tokenize("docker compose exec app sh -lc 'git status'", "bash");
        assert_eq!(
            nested(&args, "docker", 0, Some("compose exec"))
                .unwrap()
                .source,
            "git status"
        );
        let args = tokenize("bash -c \"$SCRIPT\"", "bash");
        assert!(nested(&args, "bash", 0, None).is_none());
    }
}
