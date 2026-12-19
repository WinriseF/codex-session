//! A weak signal helps choose the session's default parser. Only strong
//! signals or explicit shell hints label a command with a dialect.
use crate::Error;
use crate::text::space;
use serde::{Deserialize, Serialize};
use std::borrow::Cow;

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "ShellDialect"))]
#[derive(Clone, Copy, PartialEq, Eq, Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Dialect {
    PowerShell,
    Bash,
    Cmd,
    Generic,
}
const PARSERS: [Dialect; 3] = [Dialect::PowerShell, Dialect::Bash, Dialect::Cmd];

impl Dialect {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::PowerShell => "powershell",
            Self::Bash => "bash",
            Self::Cmd => "cmd",
            Self::Generic => "generic",
        }
    }
    pub(super) fn hint(s: &str) -> Option<Self> {
        let name = s.to_ascii_lowercase();
        if name.contains("powershell") || name.contains("pwsh") {
            Some(Self::PowerShell)
        } else if name.contains("cmd") || name.contains("batch") {
            Some(Self::Cmd)
        } else if name.contains("sh") {
            Some(Self::Bash)
        } else {
            None
        }
    }
}

fn mask(source: &str) -> Cow<'_, str> {
    if !source.contains(['"', '\'']) {
        return Cow::Borrowed(source);
    }
    let mut syntax = String::with_capacity(source.len());
    let mut delimiter = None;
    let mut escaped = false;
    for ch in source.chars() {
        if escaped {
            escaped = false;
        } else if let Some(quote) = delimiter {
            if ch == quote {
                delimiter = None;
            } else if matches!(ch, '\\' | '`' | '^') {
                escaped = true;
            }
        } else if matches!(ch, '"' | '\'') {
            delimiter = Some(ch);
        } else {
            syntax.push(ch);
            continue;
        }
        syntax.push(' ');
    }
    Cow::Owned(syntax)
}
fn word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}
fn has_word(s: &str, needle: &str) -> bool {
    s.match_indices(needle)
        .any(|(i, _)| !s[i + needle.len()..].starts_with(word))
}
fn powershell(s: &str) -> u32 {
    const VERBS: &[&str] = &[
        "Get", "Set", "New", "Remove", "Write", "Select", "Where", "ForEach", "Sort", "Measure",
        "Format", "Test", "Join", "Resolve", "Start", "Stop", "Invoke",
    ];
    let verb = s.match_indices('-').any(|(i, _)| {
        s.as_bytes().get(i + 1).is_some_and(u8::is_ascii_alphabetic)
            && VERBS.contains(&s[..i].rsplit(|c| !word(c)).next().unwrap_or_default())
    });
    let assignment = s.match_indices('$').any(|(i, _)| {
        let val = &s[i + 1..];
        val.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
            && val
                .trim_start_matches(|c| word(c) || c == ':')
                .trim_start_matches(space)
                .starts_with('=')
    });
    let pipeline = s.match_indices('|').any(|(i, _)| {
        s[i + 1..]
            .trim_start_matches(space)
            .strip_prefix('%')
            .is_some_and(|r| r.trim_start_matches(space).starts_with('{'))
    });
    let cmdlet = assignment
        || pipeline
        || s.contains("[pscustomobject]")
        || s.contains("@(")
        || has_word(s, "-ErrorAction");
    let escaped = s.contains("`n") || s.contains("`r") || has_word(s, "$null") || has_word(s, "$_");
    5 * u32::from(verb) + 3 * u32::from(cmdlet) + 2 * u32::from(escaped)
}
fn bash(s: &str) -> u32 {
    let shebang = s.split(['\n', '\r', '\u{2028}', '\u{2029}']).any(|line| {
        line.starts_with("#!")
            && line
                .split(|c| !word(c))
                .any(|w| matches!(w, "bash" | "zsh" | "sh" | "ksh"))
    });
    let expansion = s.match_indices('{').any(|(i, _)| {
        let part = &s[i + 1..];
        let body = part.trim_start_matches(|c| !space(c) && c != '{' && c != '}');
        body.starts_with('}') && part[..part.len() - body.len()].contains(',')
    });
    let keywords = s.contains("[[")
        || s.contains("${")
        || s.contains("$(")
        || s.split(|c| !word(c)).any(|w| {
            matches!(
                w,
                "then" | "fi" | "done" | "do" | "elif" | "export" | "source"
            )
        });
    let opts = |rest: &str| {
        if let Some(flags) = rest.strip_prefix("set -") {
            return flags
                .bytes()
                .take_while(u8::is_ascii_lowercase)
                .any(|b| matches!(b, b'e' | b'u' | b'x'));
        }
        rest.starts_with(|c: char| c == '_' || c.is_ascii_alphabetic())
            && rest.trim_start_matches(word).starts_with('=')
    };
    let assignment = s.contains("/dev/null")
        || opts(s)
        || s.match_indices(|c| space(c) || c == ';')
            .any(|(i, c)| opts(&s[i + c.len()..]));
    6 * u32::from(shebang)
        + 3 * u32::from(expansion)
        + 3 * u32::from(keywords)
        + 2 * u32::from(assignment)
}

fn cmd(s: &str) -> u32 {
    let variables = ['%', '!'].iter().any(|&marker| {
        let mut prior = None;
        for (i, ch) in s.char_indices() {
            if matches!(ch, '\n' | '\r') {
                prior = None;
            } else if ch == marker {
                if let Some(last) = prior
                    && (i > last + 1
                        || marker == '%'
                            && s.as_bytes().get(i + 1).is_some_and(u8::is_ascii_alphabetic))
                {
                    return true;
                }
                prior = Some(i)
            }
        }
        false
    });
    let keyword = s.split(|c| !word(c)).any(|w| {
        ["setlocal", "endlocal", "goto", "call", "errorlevel"]
            .iter()
            .any(|k| w.eq_ignore_ascii_case(k))
    });
    let loop_flag = s.match_indices(['f', 'F']).any(|(i, _)| {
        let rest = &s[i..];
        if s[..i].ends_with(word) || !rest.get(..3).is_some_and(|v| v.eq_ignore_ascii_case("for")) {
            return false;
        }
        let Some(flag) = rest[3..]
            .strip_prefix(space)
            .and_then(|v| v.trim_start_matches(space).strip_prefix('/'))
        else {
            return false;
        };
        flag.starts_with(['f', 'F', 'd', 'D', 'l', 'L', 'r', 'R']) && !flag[1..].starts_with(word)
    });
    let echo = s.match_indices(['e', 'E']).any(|(i, _)| {
        // The separator between echo and off can itself span lines.
        let prefix = s[..i].strip_suffix('@').unwrap_or(&s[..i]);
        let last = prefix
            .chars()
            .rev()
            .find(|&c| !space(c) || matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}'));
        if !matches!(last, None | Some('\n' | '\r' | '\u{2028}' | '\u{2029}')) {
            return false;
        }
        let value = &s[i..];
        if !value
            .get(..4)
            .is_some_and(|v| v.eq_ignore_ascii_case("echo"))
        {
            return false;
        }
        let rest = value[4..].trim_start_matches(space);
        rest.len() < value.len() - 4
            && rest.get(..3).is_some_and(|v| v.eq_ignore_ascii_case("off"))
            && !rest[3..].starts_with(word)
    });
    4 * u32::from(variables) + 4 * u32::from(keyword || loop_flag) + 3 * u32::from(echo)
}

fn strongest(scores: [u32; 3]) -> Dialect {
    let mut index = 0;
    for i in 1..3 {
        if scores[i] > scores[index] {
            index = i;
        }
    }
    PARSERS[index]
}

#[derive(Default)]
pub struct Plan {
    totals: [u32; 3],
    choices: Vec<Dialect>,
}

impl Plan {
    pub fn extend(&mut self, rows: Vec<(String, Option<String>)>) -> Result<(), Error> {
        if self.choices.len() + rows.len() > 250_000 {
            return Err(Error::Limit);
        }
        for (source, hint) in rows {
            let syntax = mask(&source);
            let scores = [powershell(&syntax), bash(&syntax), cmd(&syntax)];
            let explicit = hint.as_deref().and_then(Dialect::hint);
            for (i, score) in scores.iter().enumerate() {
                self.totals[i] += score + if explicit == Some(PARSERS[i]) { 20 } else { 0 };
            }
            let label = explicit.unwrap_or_else(|| {
                if scores.iter().any(|s| *s >= 3) {
                    strongest(scores)
                } else {
                    Dialect::Generic
                }
            });
            self.choices.push(label);
        }
        Ok(())
    }
    pub fn finish(self) -> Vec<(Dialect, Dialect)> {
        let preferred = strongest(self.totals);
        self.choices
            .into_iter()
            .map(|d| (d, if d == Dialect::Generic { preferred } else { d }))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::{Dialect::*, Plan};
    #[test]
    fn fallback_uses_session_signals_and_ignores_quoted_arguments() {
        let mut p = Plan::default();
        p.extend(vec![
            ("echo 'Get-Item'".into(), None),
            ("$files = @(1,2)".into(), None),
            ("git status".into(), Some("/bin/zsh".into())),
            ("@echo off\r\nsetlocal".into(), None),
            ("cat src/{a,b}.rs".into(), None),
        ])
        .unwrap();
        assert_eq!(
            p.finish(),
            [
                (Generic, Bash),
                (PowerShell, PowerShell),
                (Bash, Bash),
                (Cmd, Cmd),
                (Bash, Bash)
            ]
        );
    }
}
