//! Static command semantics. Never spawn a process or resolve a path.
pub mod dialect;
mod labels;
pub mod shell;
pub use labels::{summary, visible};
use serde::{Deserialize, Serialize};
const PACKAGE_COMMANDS: &[&str] = &["npm", "pnpm", "yarn", "bun", "pip", "pip3", "uv"];
const BUILD_COMMANDS: &[&str] = &[
    "cargo", "go", "dotnet", "mvn", "mvnw", "gradle", "gradlew", "make", "cmake", "tsc", "rustc",
];
const RUNTIME_COMMANDS: &[&str] = &[
    "node", "deno", "python", "python3", "py", "ruby", "php", "java",
];
const SEARCH_COMMANDS: &[&str] = &["rg", "grep", "findstr", "select-string", "find"];
const READ_COMMANDS: &[&str] = &[
    "get-content",
    "gc",
    "cat",
    "head",
    "tail",
    "nl",
    "sed",
    "type",
];
const FILE_MUTATION_COMMANDS: &[&str] = &[
    "set-content",
    "add-content",
    "out-file",
    "copy-item",
    "move-item",
    "remove-item",
    "new-item",
    "cp",
    "mv",
    "rm",
    "touch",
    "mkdir",
    "rmdir",
    "del",
    "erase",
    "ren",
    "rename",
];
const NETWORK_COMMANDS: &[&str] = &[
    "curl",
    "wget",
    "invoke-webrequest",
    "invoke-restmethod",
    "ssh",
    "scp",
    "ping",
    "netstat",
    "get-nettcpconnection",
    "get-netipaddress",
];
const SYSTEM_COMMANDS: &[&str] = &[
    "pwsh",
    "powershell",
    "bash",
    "sh",
    "zsh",
    "cmd",
    "start-process",
    "get-process",
    "stop-process",
    "taskkill",
    "write-output",
    "select-object",
    "where-object",
    "foreach-object",
    "sort-object",
    "measure-object",
    "format-table",
    "format-list",
    "test-path",
    "join-path",
];
const INSPECTION_COMMANDS: &[&str] = &[
    "get-childitem",
    "ls",
    "dir",
    "tree",
    "pwd",
    "get-location",
    "test-path",
    "where",
    "which",
    "stat",
    "wc",
];
const HELPER_COMMANDS: &[&str] = &[
    "write-output",
    "echo",
    "printf",
    "select-object",
    "where-object",
    "foreach-object",
    "sort-object",
    "measure-object",
    "format-table",
    "format-list",
    "join-path",
    "split-path",
    "convertfrom-json",
    "convertto-json",
    "cd",
    "pushd",
    "popd",
    "set-location",
    "sleep",
    "start-sleep",
    "true",
    "false",
    "source",
    ".",
    "export",
    "set",
    "unset",
    "alias",
    "unalias",
    "awk",
    "cut",
    "tr",
    "sort",
    "uniq",
    "jq",
    "tee",
];
const SHELL_WRAPPERS: &[&str] = &[
    "pwsh",
    "powershell",
    "bash",
    "sh",
    "zsh",
    "cmd",
    "wsl",
    "env",
    "command",
    "exec",
    "nohup",
    "time",
    "xargs",
];
const IMPORTANT_SYSTEM_COMMANDS: &[&str] = &[
    "start-process",
    "stop-process",
    "taskkill",
    "kill",
    "killall",
    "systemctl",
    "service",
    "chmod",
    "chown",
    "winget",
    "choco",
    "scoop",
];
const CONTROL_WORDS: &[&str] = &[
    "if", "then", "else", "elseif", "fi", "for", "foreach", "while", "do", "done", "case", "esac",
    "function", "return",
];

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "CommandFlags"))]
#[derive(Serialize)]
pub struct Flags {
    #[cfg_attr(feature = "bindings", ts(type = "ParsedCommand['category']"))]
    category: &'static str,
    pub read: bool,
    pub search: bool,
    visibility: &'static str,
    simple: bool,
}

fn cmdlet(name: &str) -> bool {
    name.split_once('-').is_some_and(|(verb, noun)| {
        !verb.is_empty()
            && verb.bytes().all(|b| b.is_ascii_lowercase())
            && noun.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
            && noun
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    })
}

pub fn classify(name: &str) -> Flags {
    let read = READ_COMMANDS.contains(&name);
    let search = SEARCH_COMMANDS.contains(&name);
    let change = FILE_MUTATION_COMMANDS.contains(&name);
    let category = match name {
        "git" => "git",
        "docker" | "docker-compose" => "docker",
        n if PACKAGE_COMMANDS.contains(&n) => "package",
        n if BUILD_COMMANDS.contains(&n) => "build",
        n if RUNTIME_COMMANDS.contains(&n) => "runtime",
        _ if search => "search",
        "get-childitem" | "ls" | "dir" => "file",
        _ if read || change => "file",
        n if NETWORK_COMMANDS.contains(&n) => "network",
        n if SYSTEM_COMMANDS.contains(&n) || cmdlet(n) => "system",
        _ => "other",
    };
    let visibility = if name.is_empty()
        || read
        || search
        || [
            INSPECTION_COMMANDS,
            HELPER_COMMANDS,
            SHELL_WRAPPERS,
            CONTROL_WORDS,
        ]
        .iter()
        .any(|set| set.contains(&name))
    {
        "hide"
    } else if change || IMPORTANT_SYSTEM_COMMANDS.contains(&name) {
        "show"
    } else {
        "category"
    };
    Flags {
        category,
        read,
        search,
        visibility,
        simple: name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.@+-".contains(&b)),
    }
}

#[derive(Deserialize)]
pub struct Invocation {
    name: String,
    args: Vec<String>,
}

impl Invocation {
    pub fn subcommand(&self) -> Option<String> {
        let mut args = self.args.iter().map(String::as_str);
        if self.name == "git" {
            while let Some(arg) = args.next() {
                if matches!(
                    arg,
                    "-c" | "-C" | "--git-dir" | "--work-tree" | "--namespace" | "--config-env"
                ) {
                    args.next();
                } else if !arg.starts_with('-') {
                    return Some(arg.to_lowercase());
                }
            }
            return None;
        }
        if matches!(self.name.as_str(), "docker" | "docker-compose") {
            let mut words = args.filter(|s| !s.is_empty()).map(str::to_lowercase);
            let mut next = || {
                while let Some(arg) = words.next() {
                    if matches!(
                        arg.as_str(),
                        "-c" | "--config"
                            | "--context"
                            | "-h"
                            | "--host"
                            | "-l"
                            | "--log-level"
                            | "--tlscacert"
                            | "--tlscert"
                            | "--tlskey"
                            | "-f"
                            | "--file"
                            | "--project-directory"
                            | "-p"
                            | "--project-name"
                            | "--profile"
                    ) {
                        words.next();
                    } else if !arg.starts_with('-') {
                        return Some(arg);
                    }
                }
                None
            };
            let first = next()?;
            if first == "compose"
                && let Some(action) = next()
            {
                return Some(format!("compose {action}"));
            }
            return Some(first);
        }
        let action = args.find(|s| !s.starts_with(['-', '/']))?.to_lowercase();
        if action == "run"
            && PACKAGE_COMMANDS.contains(&self.name.as_str())
            && let Some(script) = self.args.iter().skip(1).find(|s| !s.starts_with('-'))
            && !script.is_empty()
        {
            return Some(format!("run {script}"));
        }
        Some(action)
    }
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "CommandToken"))]
#[derive(Serialize)]
pub struct Token<'a> {
    pub raw: &'a str,
    pub value: String,
    pub dynamic: bool,
    pub quoted: bool,
}
pub(super) fn surrounded(s: &str, ch: char) -> bool {
    s.split(ch)
        .skip(1)
        .zip(s.match_indices(ch).skip(1))
        .any(|(part, _)| !part.is_empty())
}
fn dynamic(raw: &str, dialect: &str) -> bool {
    if matches!(dialect, "bash" | "powershell") && raw.starts_with('\'') && raw.ends_with('\'') {
        return false;
    }
    if dialect == "cmd" {
        return surrounded(raw, '%')
            || surrounded(raw, '!')
            || raw
                .as_bytes()
                .windows(3)
                .any(|s| s.starts_with(b"%%") && s[2].is_ascii_alphabetic());
    }
    raw.as_bytes()
        .windows(2)
        .any(|s| s[0] == b'$' && (s[1].is_ascii_alphabetic() || b"{(_".contains(&s[1])))
        || surrounded(raw, '\x60')
}

pub fn tokenize<'a>(s: &'a str, dialect: &str) -> Vec<Token<'a>> {
    tokenize_inner(s, dialect, false)
}

pub(super) fn file_tokens<'a>(s: &'a str, dialect: &str, argv: bool) -> Vec<Token<'a>> {
    tokenize_inner(s, dialect, !argv && s.contains(['<', '>']))
}

// Only the file operand view omits redirect targets. Public token offsets,
// literal argv and quoted or escaped operators retain their original meaning.
fn tokenize_inner<'a>(s: &'a str, dialect: &str, redirects: bool) -> Vec<Token<'a>> {
    let escape = match dialect {
        "powershell" => '\x60',
        "cmd" => '^',
        _ => '\\',
    };
    let mut iter = s.char_indices().peekable();
    let redirect = |i: usize, c: char| {
        redirects && (matches!(c, '<' | '>') || c == '&' && s[i..].starts_with("&>"))
    };
    let mut skip_target = false;
    let mut out = vec![];
    while let Some(&(start, c)) = iter.peek() {
        let space = |c: char| c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace());
        if space(c) {
            iter.next();
            continue;
        }
        if redirect(start, c) {
            let rest = &s[start..];
            // A here-document or process substitution isn't a filename.
            if rest.starts_with("<<") || rest.starts_with("<(") || rest.starts_with(">(") {
                break;
            }
            if c == '&' {
                iter.next();
            }
            iter.next();
            iter.next_if(|(_, op)| matches!(op, '>' | '&' | '|'));
            skip_target = true;
            continue;
        }
        let (mut quote, mut quoted, mut value) = (None, false, String::new());
        let mut end = s.len();
        while let Some(&(i, ch)) = iter.peek() {
            if quote.is_none() && redirect(i, ch) {
                end = i;
                break;
            }
            iter.next();
            if quote == Some(ch) {
                if dialect == "powershell"
                    && ch == '\''
                    && iter.next_if(|(_, c)| *c == ch).is_some()
                {
                    value.push(ch)
                } else {
                    quote = None
                }
            } else if quote.is_none() && matches!(ch, '\'' | '"') {
                quote = Some(ch);
                quoted = true;
            } else if ch == escape
                && quote != Some('\'')
                && let Some((_, literal)) = iter.next()
            {
                value.push(literal)
            } else if quote.is_none() && space(ch) {
                end = i;
                break;
            } else {
                value.push(ch)
            }
        }
        if skip_target {
            skip_target = false;
            continue;
        }
        let raw = &s[start..end];
        // A descriptor adjacent to a redirect is not a positional argument.
        if redirects && s[end..].starts_with(['<', '>']) && raw.bytes().all(|b| b.is_ascii_digit())
        {
            continue;
        }
        out.push(Token {
            raw,
            value,
            quoted,
            dynamic: dynamic(raw, dialect),
        });
    }
    out
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn redirect_targets_are_excluded_only_from_script_file_operands() {
        let text = r#"cat 2>"error log.txt" src/a.txt>>out.txt 'b>c.txt' d\>e.txt"#;
        let values =
            |tokens: Vec<Token<'_>>| tokens.into_iter().map(|t| t.value).collect::<Vec<_>>();
        assert_eq!(
            values(file_tokens(text, "generic", false)),
            ["cat", "src/a.txt", "b>c.txt", "d>e.txt"]
        );
        assert_eq!(
            values(file_tokens(text, "generic", true)),
            values(tokenize(text, "generic"))
        );
        assert_eq!(
            values(file_tokens(
                "cat a.txt <<END\nignored.txt\nEND",
                "bash",
                false
            )),
            ["cat", "a.txt"]
        );
    }

    #[test]
    fn semantics() {
        assert_eq!(classify("get-content").visibility, "hide");
        assert_eq!(classify("read-host").category, "system");
        assert_eq!(classify("remove-item").visibility, "show");
        for (name, args, expected) in [
            ("git", "-C dir status", "status"),
            ("docker", "compose -f f up", "compose up"),
            ("npm", "run Build", "run Build"),
        ] {
            assert_eq!(
                Invocation {
                    name: name.into(),
                    args: args.split_whitespace().map(String::from).collect()
                }
                .subcommand()
                .as_deref(),
                Some(expected)
            );
        }
    }
}
