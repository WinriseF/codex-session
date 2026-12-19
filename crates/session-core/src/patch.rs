//! Unified-diff statistics, including headerless Codex fragments.
use serde::{Deserialize, Serialize};
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Patch {
    pub(crate) path: String,
    pub(crate) old_path: Option<String>,
    pub(crate) operation: String,
    pub(crate) diff: Option<String>,
}

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "PatchAnalysis", optional_fields)
)]
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Analysis {
    #[cfg_attr(feature = "bindings", ts(type = "FilePatch['diffMode']"))]
    pub mode: &'static str,
    pub additions: usize,
    pub deletions: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub normalized_patch: Option<String>,
}

fn path(prefix: &str, name: &str) -> String {
    format!(
        "{prefix}/{}",
        name.replace(['\r', '\n'], "").replace('\\', "/")
    )
}

fn range_count(field: &str, sign: char) -> Option<usize> {
    let mut range = field.strip_prefix(sign)?.split(',');
    range.next()?.parse::<usize>().ok()?;
    let count = range.next().unwrap_or("1").parse().ok()?;
    range.next().is_none().then_some(count)
}

// Validate each hunk independently. Never attribute another file's lines to
// the path on a single patch event. Ignore mail footers after a complete hunk.
fn hunk_stats(text: &str) -> Option<(usize, usize)> {
    let (mut old, mut new, mut added, mut removed) = (0usize, 0usize, 0, 0);
    let mut started = false;
    for line in text.split('\n') {
        if let Some(header) = line.strip_prefix("@@ ") {
            if old != 0 || new != 0 {
                return None;
            }
            let (ranges, _) = header.split_once(" @@")?;
            let (left, right) = ranges.split_once(' ')?;
            old = range_count(left, '-')?;
            new = range_count(right, '+')?;
            started = true;
        } else if started {
            if old == 0 && new == 0 && line == "-- " {
                break;
            }
            match line.as_bytes().first() {
                Some(b'+') => {
                    new = new.checked_sub(1)?;
                    added += 1;
                }
                Some(b'-') => {
                    old = old.checked_sub(1)?;
                    removed += 1;
                }
                Some(b' ') => {
                    old = old.checked_sub(1)?;
                    new = new.checked_sub(1)?;
                }
                _ if line == "\\ No newline at end of file" || (old == 0 && new == 0) => {}
                _ => return None,
            }
        }
    }
    (started && old == 0 && new == 0).then_some((added, removed))
}

impl Patch {
    pub fn analyze(self) -> Analysis {
        let mut a = Analysis {
            mode: "missing",
            ..Default::default()
        };
        let Some(diff) = self.diff.filter(|s| !s.trim().is_empty()) else {
            return a;
        };
        let text = diff.replace("\r\n", "\n").replace('\r', "\n");
        let text = text.trim_end_matches('\n');
        let (mut lines, mut added, mut removed) = (0, 0, 0);
        let mut hunk = None;
        let mut offset = 0;
        let mut old_header = false;
        let mut full = false;
        let mut ambiguous = false;
        for line in text.split('\n') {
            if line.starts_with("@@ ") {
                hunk.get_or_insert(offset);
            }
            let new_header = line.starts_with("+++ ");
            if old_header && new_header && !full {
                // A header pair anywhere suppresses implicit file headers.
                // Without a preceding file header the first hunk is ambiguous.
                full = true;
                if hunk.is_some() {
                    ambiguous = true;
                }
            }
            old_header = line.starts_with("--- ") && line.len() > 4;
            if line != "\\ No newline at end of file" {
                lines += 1;
                added += usize::from(line.starts_with('+'));
                removed += usize::from(line.starts_with('-'));
                a.additions += usize::from(line.starts_with('+') && !new_header);
                a.deletions += usize::from(line.starts_with('-') && !line.starts_with("--- "));
            }
            offset += line.len() + 1;
        }
        a.mode = "fragment";
        if ambiguous {
            return a;
        }
        let old = if self.operation == "create" {
            "/dev/null".into()
        } else {
            path("a", self.old_path.as_deref().unwrap_or(&self.path))
        };
        let new = if self.operation == "delete" {
            "/dev/null".into()
        } else {
            path("b", &self.path)
        };
        let headers = format!("--- {old}\n+++ {new}");
        let normalized = if full {
            text.to_owned()
        } else if let Some(i) = hunk {
            format!("{headers}\n{}", &text[i..])
        } else if self.operation == "create" && lines > 0 && lines == added {
            format!("{headers}\n@@ -0,0 +1,{lines} @@\n{text}")
        } else if self.operation == "delete" && lines > 0 && lines == removed {
            format!("{headers}\n@@ -1,{lines} +0,0 @@\n{text}")
        } else {
            return a;
        };
        let Some((added, removed)) = hunk_stats(&normalized) else {
            return a;
        };
        a.additions = added;
        a.deletions = removed;
        a.normalized_patch = Some(normalized);
        a.mode = "parsed";
        a
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn normalize_fragments_and_preserve_hunk_content() {
        let run = |operation: &str, diff: &str| {
            Patch {
                operation: operation.into(),
                path: "a\\b".into(),
                old_path: None,
                diff: Some(diff.into()),
            }
            .analyze()
        };
        let full = run(
            "modify",
            "--- a/file\r\n+++ b/file\r\n@@ -1 +1 @@\r\n--- text\r\n+++ text\r\n",
        );
        assert_eq!(
            (full.mode, full.additions, full.deletions),
            ("parsed", 1, 1)
        );
        assert_eq!(
            run("create", "+新\n+行").normalized_patch.unwrap(),
            "--- /dev/null\n+++ b/a/b\n@@ -0,0 +1,2 @@\n+新\n+行"
        );
        assert_eq!(run("modify", "-a\n+b").mode, "fragment");
        assert_eq!(run("modify", "").mode, "missing");
        for invalid in [
            "@@ broken\n-a\n+b",
            "@@ -1 +1 @@",
            "@@ -1 +1 @@\n-a\n+b\n+c",
            "@@ -1,2 +1,2 @@\n-a\n+b",
            "@@ -1 +1 @@\n?invalid\n-a\n+b",
        ] {
            assert_eq!(run("modify", invalid).mode, "fragment");
        }
        assert_eq!(run("modify", "@@ -1 +1 @@\n--- x\n+++ y").mode, "fragment");
        let two = run(
            "modify",
            "--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\n--- a/b\n+++ b/b\n@@ -1 +1 @@\n-x\n+y",
        );
        assert_eq!((two.mode, two.additions, two.deletions), ("fragment", 2, 2));
        assert_eq!(run("create", "+++ new").additions, 1);
        let multiple = run(
            "modify",
            "-intro\n@@ -1 +1 @@ label\n-a\n+b\n@@ -3 +3 @@\n-c\n+d\n-- \n2.0",
        );
        assert_eq!(
            (multiple.mode, multiple.additions, multiple.deletions),
            ("parsed", 2, 2)
        );
    }
}
