//! Lexical evidence only. No filesystem operations or shell expansion.
pub mod evidence;
use super::command::{file_tokens, shell, surrounded};
use crate::Error;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

fn clean(s: &str) -> &str {
    let s = s.trim();
    let s = s.strip_prefix(['\'', '"']).unwrap_or(s);
    let s = s.strip_suffix(['\'', '"']).unwrap_or(s);
    s.strip_suffix([';', ',']).unwrap_or(s)
}
fn drive(s: &str) -> bool {
    s.as_bytes().first().is_some_and(u8::is_ascii_alphabetic) && s.get(1..3) == Some(":/")
}
#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "FilePath"))]
#[derive(Serialize)]
pub struct Path {
    key: String,
    path: String,
}
pub fn normalize(value: &str, cwd: Option<&str>) -> Option<Path> {
    let raw = clean(value);
    let lower = raw.to_ascii_lowercase();
    if raw.is_empty()
        || raw == "-"
        || ["--", "http:", "https:", "data:"]
            .iter()
            .any(|p| lower.starts_with(p))
        || raw.contains(['$', '*', '?'])
        || surrounded(raw, '%')
        || surrounded(raw, '!')
    {
        return None;
    }
    let extension = raw.rsplit_once('.').is_some_and(|(_, ext)| {
        (1..=16).contains(&ext.len())
            && ext
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
    });
    if !raw.contains(['/', '\\'])
        && !extension
        && !matches!(
            lower.as_str(),
            "dockerfile" | "makefile" | "license" | "readme"
        )
    {
        return None;
    }
    resolve_path(raw, cwd)
}

// A structured patch key is already a literal path. Shell heuristics
// would discard valid extensionless names and filenames containing '$'.
fn resolve_path(raw: &str, cwd: Option<&str>) -> Option<Path> {
    if raw.is_empty() {
        return None;
    }
    let mut s = raw.replace('\\', "/");
    if !s.starts_with('/')
        && !drive(&s)
        && let Some(base) = cwd
    {
        let base = clean(base).replace('\\', "/");
        let base = base.strip_suffix('/').unwrap_or(&base);
        if !base.is_empty() {
            s = format!("{base}/{s}")
        }
    }
    let root = if drive(&s) {
        3
    } else if s.starts_with("//") {
        2
    } else if s.starts_with('/') {
        1
    } else {
        0
    };
    let mut parts = Vec::new();
    for part in s[root..].split('/') {
        match part {
            "" | "." => {}
            ".." if parts.last().is_some_and(|p| *p != "..") => {
                parts.pop();
            }
            ".." if root != 0 => {}
            _ => parts.push(part),
        }
    }
    let mut path = format!("{}{}", &s[..root], parts.join("/"));
    if path.ends_with('/') {
        path.pop();
    }
    if matches!(path.as_str(), "" | "." | "..") {
        return None;
    }
    Some(Path {
        key: if drive(&path) {
            path.to_lowercase()
        } else {
            path.clone()
        },
        path,
    })
}

#[derive(Deserialize)]
pub struct Read {
    id: String,
    cwd: Option<String>,
    // (value, can expand unquoted literal brace groups)
    #[serde(default)]
    args: Vec<(String, bool)>,
    command: Option<String>,
    script: Option<(String, String, bool)>,
}

// Keep shell quoting and brace expansion decisions next to the path
// parser. Token vectors never have to cross the host boundary twice.
fn script_args(source: &str, dialect: &str, argv: bool, name: &str) -> Vec<(String, bool)> {
    let expand = !argv && matches!(dialect, "bash" | "generic");
    let tokens = file_tokens(source, dialect, argv);
    let start = tokens
        .iter()
        .position(|t| shell::normalize(&t.value) == name)
        .unwrap_or(0);
    tokens
        .into_iter()
        .skip(start + 1)
        .map(|t| {
            let brace = expand && !t.dynamic && !t.quoted && t.raw == t.value;
            (t.value, brace)
        })
        .collect()
}

fn expand(s: &str) -> Vec<String> {
    if !s.contains('{') {
        return vec![s.into()];
    }
    if s.encode_utf16().count() > 16_384 {
        return vec![];
    }
    let mut paths = vec![String::new()];
    let mut rest = s;
    while let Some((prefix, tail)) = rest.split_once('{') {
        let Some((choices, suffix)) = tail.split_once('}') else {
            break;
        };
        if prefix.contains('}') || choices.contains('{') || !choices.contains(',') {
            if tail.contains('{') {
                return vec![s.into()];
            }
            break;
        }
        if paths.len().saturating_mul(choices.split(',').count()) > 256 {
            return vec![];
        }
        let mut next = Vec::new();
        for path in paths {
            for choice in choices.split(',') {
                next.push(format!("{path}{prefix}{choice}"))
            }
        }
        paths = next;
        rest = suffix;
    }
    for path in &mut paths {
        path.push_str(rest)
    }
    paths
}

#[derive(Serialize)]
pub struct Group {
    #[serde(flatten)]
    path: Path,
    indices: Vec<usize>,
}
pub fn reads(rows: Vec<Read>) -> Result<Vec<Group>, Error> {
    let mut groups: Vec<Group> = vec![];
    let mut keys = HashMap::new();
    let mut seen = HashSet::new();
    let mut budget = 64usize * 1024 * 1024;
    for (index, row) in rows.into_iter().enumerate() {
        let mut script = false;
        let mut options = true;
        let mut args = match (&row.script, &row.command) {
            (Some((source, dialect, argv)), Some(name)) => {
                script_args(source, dialect, *argv, name)
            }
            _ => row.args,
        }
        .into_iter();
        while let Some((mut value, mut brace)) = args.next() {
            if let Some(cmd) = row.command.as_deref()
                && options
            {
                if value == "--" {
                    options = false;
                    // Without -e or -f the first positional argument is the script.
                    if cmd == "sed" && !script {
                        args.next();
                    }
                    continue;
                }
                if cmd == "nl" {
                    // A formatter without a file reads stdin. Neither a
                    // numbering style nor the output target is an operand.
                    if value == "-" {
                        continue;
                    }
                    if value.starts_with('-') {
                        match value.as_str() {
                            "-p" | "--no-renumber" => {}
                            "-b"
                            | "-d"
                            | "-f"
                            | "-h"
                            | "-i"
                            | "-l"
                            | "-n"
                            | "-s"
                            | "-v"
                            | "-w"
                            | "--body-numbering"
                            | "--section-delimiter"
                            | "--footer-numbering"
                            | "--header-numbering"
                            | "--line-increment"
                            | "--join-blank-lines"
                            | "--number-format"
                            | "--number-separator"
                            | "--starting-line-number"
                            | "--number-width" => {
                                args.next();
                            }
                            v if v.starts_with("--") && v.contains('=') => {}
                            v if v
                                .as_bytes()
                                .get(1)
                                .is_some_and(|c| b"bdfhilnsvw".contains(c)) => {}
                            _ => break,
                        }
                        continue;
                    }
                } else if cmd == "sed" {
                    match value.as_str() {
                        "-e" | "--expression" => {
                            script = true;
                            args.next();
                            continue;
                        }
                        "-f" | "--file" => {
                            script = true;
                            let Some(next) = args.next() else { break };
                            (value, brace) = next;
                        }
                        v if v.starts_with('-') => continue,
                        _ if !script => {
                            script = true;
                            continue;
                        }
                        _ => {}
                    }
                } else {
                    match value.to_ascii_lowercase().as_str() {
                        "-path" | "-literalpath" => {
                            let Some(next) = args.next() else { break };
                            (value, brace) = next;
                        }
                        "-n" if cmd == "cat" => continue,
                        "-encoding" | "-delimiter" | "-filter" | "-include" | "-exclude"
                        | "-totalcount" | "-tail" | "-readcount" | "-stream" | "-n" | "--lines"
                        | "-c" | "--bytes" => {
                            args.next();
                            continue;
                        }
                        v if v.starts_with('-') => continue,
                        _ => {}
                    }
                }
            }
            let values = if brace { expand(&value) } else { vec![value] };
            for v in values {
                budget = budget
                    .checked_sub(
                        v.len() + row.id.len() + row.cwd.as_ref().map_or(0, String::len) + 16,
                    )
                    .ok_or(Error::Limit)?;
                let Some(path) = normalize(&v, row.cwd.as_deref()) else {
                    continue;
                };
                let g = *keys.entry(path.key.clone()).or_insert_with(|| {
                    groups.push(Group {
                        path,
                        indices: vec![],
                    });
                    groups.len() - 1
                });
                if seen.insert((g, row.id.clone())) {
                    groups[g].indices.push(index)
                }
            }
        }
    }
    Ok(groups)
}

#[derive(Deserialize)]
pub struct Change {
    path: String,
    cwd: Option<String>,
    target: Option<String>,
    kind: String,
    diff: Option<String>,
    #[serde(skip)]
    content_lines: Option<usize>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PatchSummary {
    #[serde(skip)]
    originals: [usize; 2],
    index: usize,
    ordinal: usize,
    operation: &'static str,
    path: String,
    old_path: Option<String>,
    mode: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    normalized_patch: Option<String>,
    additions: usize,
    deletions: usize,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Changes {
    #[serde(flatten)]
    path: Path,
    operations: Vec<&'static str>,
    original_paths: Vec<String>,
    patches: Vec<PatchSummary>,
    additions: usize,
    deletions: usize,
}
pub fn changes(input: Vec<Change>) -> Vec<Changes> {
    let mut groups = indexmap::IndexMap::<String, Changes>::new();
    let mut ordinal = 0;
    for (index, c) in input.into_iter().enumerate() {
        let Some(target) = resolve_path(c.target.as_deref().unwrap_or(&c.path), c.cwd.as_deref())
        else {
            continue;
        };
        let moved = c.target.as_ref().is_some_and(|s| !s.is_empty());
        let operation = if moved {
            "move"
        } else {
            match c.kind.as_str() {
                "add" => "create",
                "delete" => "delete",
                _ => "modify",
            }
        };
        let old_path = if moved {
            resolve_path(&c.path, c.cwd.as_deref()).map(|p| p.path)
        } else {
            None
        };
        let path = target.path.clone();
        let mut stats = crate::patch::Patch {
            path: path.clone(),
            old_path: old_path.clone(),
            operation: operation.into(),
            diff: c.diff,
        }
        .analyze();
        if let Some(lines) = c.content_lines {
            match operation {
                "create" => stats.additions = lines,
                "delete" => stats.deletions = lines,
                _ => {}
            }
        }
        let group = groups.entry(target.key.clone()).or_insert_with(|| Changes {
            path: target,
            operations: vec![],
            original_paths: vec![],
            patches: vec![],
            additions: 0,
            deletions: 0,
        });
        // Keep the exact aliases for this operation. Grouping by destination
        // must not make a previous name match every later modification.
        let mut intern = |name: String| {
            group
                .original_paths
                .iter()
                .position(|p| *p == name)
                .unwrap_or_else(|| {
                    group.original_paths.push(name);
                    group.original_paths.len() - 1
                })
        };
        let source = intern(c.path);
        let target = c.target.map(intern).unwrap_or(source);
        if !group.operations.contains(&operation) {
            group.operations.push(operation)
        }
        group.additions += stats.additions;
        group.deletions += stats.deletions;
        group.patches.push(PatchSummary {
            originals: [source, target],
            index,
            ordinal,
            path,
            old_path,
            operation,
            mode: stats.mode,
            normalized_patch: stats.normalized_patch,
            additions: stats.additions,
            deletions: stats.deletions,
        });
        ordinal += 1;
    }
    groups.into_values().collect()
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn lexical_reads() {
        assert_eq!(
            normalize("../F.ts", Some("C:\\Demo\\sub")).unwrap().key,
            "c:/demo/f.ts"
        );
        assert!(normalize("%TEMP%/a.ts", None).is_none());
        assert!(normalize("https://a/b", None).is_none());
        assert_eq!(
            expand("src/{a,b}.{ts,js}"),
            ["src/a.ts", "src/a.js", "src/b.ts", "src/b.js"]
        );
        assert!(expand(&"{x,y}".repeat(10)).is_empty());
        let op = || Read {
            id: "x".into(),
            cwd: None,
            args: vec![("1,2p".into(), false), ("a.ts".into(), false)],
            command: Some("sed".into()),
            script: None,
        };
        let groups = reads(vec![op(), op()]).unwrap();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].indices, vec![0]);
    }
}
