//! Unified-diff statistics, including headerless Codex fragments.
use serde::{Deserialize, Serialize};
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Patch {
    path: String,
    old_path: Option<String>,
    operation: String,
    diff: Option<String>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Analysis {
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
        let mut lines = 0;
        let mut hunk = None;
        let mut offset = 0;
        let mut old_header = false;
        let mut full = false;
        for line in text.split('\n') {
            if line.starts_with("@@ ") {
                hunk.get_or_insert(offset);
            }
            if old_header && line.starts_with("+++ ") && hunk.is_none() {
                full = true
            }
            old_header = line.starts_with("--- ");
            if !line.starts_with("\\ No newline at end of file") {
                lines += 1;
                // After the hunk marker, +++ and --- can be literal content.
                if hunk.is_some() || !(old_header || line.starts_with("+++ ")) {
                    a.additions += usize::from(line.starts_with('+'));
                    a.deletions += usize::from(line.starts_with('-'));
                }
            }
            offset += line.len() + 1;
        }
        a.mode = "fragment";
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
        let normalized = if full && hunk.is_some() {
            text.to_owned()
        } else if let Some(i) = hunk {
            format!("{headers}\n{}", &text[i..])
        } else if self.operation == "create" && lines > 0 && lines == a.additions {
            format!("{headers}\n@@ -0,0 +1,{lines} @@\n{text}")
        } else if self.operation == "delete" && lines > 0 && lines == a.deletions {
            format!("{headers}\n@@ -1,{lines} +0,0 @@\n{text}")
        } else {
            return a;
        };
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
    }
}
