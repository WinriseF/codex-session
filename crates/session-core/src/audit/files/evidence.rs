//! File operations retain the original source and outcome. Sorting displayed
//! paths by the user's locale is left to the binding.
use super::{Change, Path, Read, changes, reads};
use crate::{
    Error,
    audit::{command, document::Value, tools::Status},
};
use serde::{Deserialize, Serialize};
use std::rc::Rc;

type Text = Rc<str>;
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Context {
    pub sequence: f64,
    pub timestamp: Option<Text>,
    pub call_id: Option<Text>,
    pub source_ref: u32,
    pub cwd: Option<Text>,
    pub status: Status,
}

mod shell;
pub use shell::{ShellAudit, ShellNotice};

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "FileReadOccurrence", optional_fields)
)]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Occurrence {
    id: String,
    sequence: f64,
    timestamp: Option<Text>,
    call_id: Option<Text>,
    status: Status,
    source_ref: u32,
}
#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "FileRead"))]
#[derive(Serialize)]
struct ReadGroup {
    #[serde(flatten)]
    path: Path,
    count: usize,
    occurrences: Vec<Occurrence>,
}

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "FilePatch", optional_fields)
)]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Patch {
    #[serde(skip)]
    originals: [usize; 2],
    #[cfg_attr(
        feature = "bindings",
        ts(type = "'create' | 'modify' | 'move' | 'delete'")
    )]
    operation: &'static str,
    path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    normalized_patch: Option<String>,
    additions: usize,
    deletions: usize,
    id: String,
    old_path: Option<String>,
    #[cfg_attr(feature = "bindings", ts(type = "'parsed' | 'fragment' | 'missing'"))]
    diff_mode: &'static str,
    sequence: u32,
    timestamp: Option<Text>,
    call_id: Option<Text>,
    diff: Option<Text>,
    source_ref: u32,
}
#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "FileChange"))]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ChangeGroup {
    #[serde(flatten)]
    path: Path,
    #[cfg_attr(feature = "bindings", ts(type = "FilePatch['operation'][]"))]
    operations: Vec<&'static str>,
    original_paths: Vec<String>,
    additions: usize,
    deletions: usize,
    patches: Vec<Patch>,
}

/// Commands count visible statements. Outcomes count processes, including
/// processes without an analysis when the caller has disabled shell parsing.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Default, Copy, Clone, Serialize, Debug, PartialEq, Eq)]
pub struct CommandStats {
    pub count: usize,
    pub successful: usize,
    pub failed: usize,
}

impl CommandStats {
    /// Per-process contributions for the standalone analytics entry.
    #[cfg(feature = "bindings")]
    pub fn outcomes() -> impl Serialize {
        use Status::*;
        [Completed, Failed, Interrupted, Running, Pending, Unknown].map(|status| {
            let mut stats = Self::default();
            stats.observe(status, 0);
            (status, stats)
        })
    }
    pub(crate) fn observe(&mut self, status: Status, commands: usize) {
        self.count += commands;
        match status {
            Status::Completed => self.successful += 1,
            Status::Failed | Status::Interrupted => self.failed += 1,
            Status::Unknown | Status::Pending | Status::Running => {}
        }
    }
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "FileAudit"))]
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Audit {
    #[serde(skip)]
    pub command_stats: CommandStats,
    reads: Vec<ReadGroup>,
    changes: Vec<ChangeGroup>,
    read_operations: usize,
    search_operations: usize,
    patch_attempts: usize,
    failed_patch_attempts: usize,
}
impl Audit {
    /// Consume file evidence, retaining only names and physical source lines.
    /// Read occurrences and patch references use one-based record sequences.
    pub fn into_paths(
        self,
        lines: &[u64],
    ) -> Result<Vec<crate::audit::search::directory::Paths>, Error> {
        use crate::audit::search::directory::Paths;
        let line = |seq: u32| {
            let index = seq.checked_sub(1).ok_or(Error::Limit)?;
            lines.get(index as usize).copied().ok_or(Error::Limit)
        };
        let mut paths = Vec::with_capacity(self.reads.len() + self.changes.len());
        for row in self.reads {
            let refs = row
                .occurrences
                .into_iter()
                .map(|o| line(o.source_ref))
                .collect::<Result<_, _>>()?;
            paths.push(Paths(vec![row.path.path], refs));
        }
        for row in self.changes {
            let mut groups = indexmap::IndexMap::new();
            for patch in row.patches {
                let entry = groups.entry(patch.originals).or_insert_with(|| {
                    let mut names = vec![patch.path];
                    if let Some(old) = patch.old_path {
                        names.push(old);
                    }
                    for i in patch.originals {
                        if !names.contains(&row.original_paths[i]) {
                            names.push(row.original_paths[i].clone());
                        }
                    }
                    Paths(names, vec![])
                });
                entry.1.push(line(patch.source_ref)?);
            }
            paths.extend(groups.into_values());
        }
        Ok(paths)
    }
}
// An absent or contradictory outcome proves neither success nor failure.
fn patch_outcome(event: &Value<'_>, modern: bool) -> Option<bool> {
    let status = match event["status"].text() {
        Some("completed") => true,
        Some("failed" | "declined") => false,
        Some("success" | "succeeded") if !modern => true,
        None if !modern && event["status"].missing() => event["success"].bool()?,
        _ => return None,
    };
    if !event["success"].missing() && event["success"].bool() != Some(status) {
        return None;
    }
    if status
        && ((!event["is_error"].missing() && event["is_error"].bool() != Some(false))
            || (!event["exit_code"].missing() && event["exit_code"].finite() != Some(0.)))
    {
        return None;
    }
    Some(status)
}

struct PatchInput {
    change: Change,
    seq: u32,
    call_id: Option<Text>,
    timestamp: Option<Text>,
}

#[derive(Default)]
pub struct Collector {
    report: Audit,
    visible: Option<CommandStats>,
    patches: Vec<PatchInput>,
    tool_reads: Vec<Read>,
    shell_reads: Vec<Read>,
    sources: Vec<(String, Context)>,
}
impl Collector {
    pub(crate) fn process(&mut self, status: Status) {
        self.report.command_stats.observe(status, 0);
    }
    pub(crate) fn patch(
        &mut self,
        seq: u32,
        event: &Value<'_>,
        timestamp: Option<Text>,
        detail: bool,
    ) {
        let modern = event["type"].text() == Some("FileChange");
        let Some(success) = patch_outcome(event, modern) else {
            return;
        };
        self.report.patch_attempts += 1;
        if !success {
            self.report.failed_patch_attempts += 1;
            return;
        }
        let Some(map) = event["changes"].object() else {
            return;
        };
        let call_id = event[if modern { "id" } else { "call_id" }]
            .text()
            .map(Text::from);
        for (path, item) in map {
            let property =
                |a: &str, b: &str| item[a].text().or_else(|| item[b].text()).map(str::to_owned);
            let Some(kind @ ("add" | "delete" | "update")) = item["type"].text() else {
                continue;
            };
            // Added/deleted files normally have content instead of a diff.
            // Count it here without retaining another copy of the file.
            let diff = if detail {
                property("unified_diff", "unifiedDiff")
            } else {
                None
            };
            let content_lines = if detail && kind != "update" && diff.is_none() {
                item["content"].text().map(|s| s.lines().count())
            } else {
                None
            };
            self.patches.push(PatchInput {
                change: Change {
                    path: path.to_string(),
                    cwd: None,
                    target: if kind == "update" {
                        property("move_path", "movePath").filter(|s| !s.is_empty())
                    } else {
                        None
                    },
                    kind: kind.to_owned(),
                    diff,
                    content_lines,
                },
                seq,
                call_id: call_id.clone(),
                timestamp: timestamp.clone(),
            })
        }
    }
    pub(crate) fn associate(&mut self, cwd: impl Fn(u32) -> Option<Text>) {
        let mut inputs = Vec::new();
        let mut sources = Vec::new();
        for PatchInput {
            mut change,
            seq,
            call_id,
            timestamp,
        } in std::mem::take(&mut self.patches)
        {
            change.cwd = cwd(seq).map(|s| s.to_string());
            sources.push((
                seq,
                call_id,
                timestamp,
                change.diff.as_deref().map(Text::from),
            ));
            inputs.push(change);
        }
        self.report.changes = changes(inputs)
            .into_iter()
            .map(|group| ChangeGroup {
                path: group.path,
                operations: group.operations,
                original_paths: group.original_paths,
                additions: group.additions,
                deletions: group.deletions,
                patches: group
                    .patches
                    .into_iter()
                    .map(|patch| {
                        let (seq, call_id, timestamp, diff) = &sources[patch.index];
                        Patch {
                            originals: patch.originals,
                            operation: patch.operation,
                            path: patch.path,
                            normalized_patch: patch.normalized_patch,
                            additions: patch.additions,
                            deletions: patch.deletions,
                            id: format!("patch-{seq}-{}", patch.ordinal),
                            old_path: patch.old_path,
                            diff_mode: patch.mode,
                            sequence: *seq,
                            timestamp: timestamp.clone(),
                            call_id: call_id.clone(),
                            diff: diff.clone(),
                            source_ref: *seq,
                        }
                    })
                    .collect(),
            })
            .collect()
    }
    pub(crate) fn tool(&mut self, name: &str, paths: Option<Vec<String>>, context: Context) {
        if let Some(paths) = paths {
            self.report.read_operations += 1;
            let id = context
                .call_id
                .as_ref()
                .map_or_else(|| context.sequence.to_string(), ToString::to_string);
            self.tool_reads.push(Read {
                id: id.clone(),
                cwd: context.cwd.as_deref().map(str::to_owned),
                args: paths.into_iter().map(|path| (path, false)).collect(),
                command: None,
                script: None,
            });
            self.sources.push((id, context))
        } else if matches!(
            name,
            "search_files" | "search_file" | "find_files" | "glob" | "grep"
        ) {
            self.report.search_operations += 1;
        }
    }
    pub fn finish(mut self) -> Result<Audit, Error> {
        // Command IDs and tool call IDs occupy separate namespaces.
        let offset = self.tool_reads.len();
        // Count a shell read once per command with at least one explicit
        // path, including repeated paths and multi-operand commands.
        let mut counted = vec![false; self.shell_reads.len()];
        let mut paths = indexmap::IndexMap::<String, ReadGroup>::new();
        for (base, groups, shell) in [
            (0, reads(self.tool_reads)?, false),
            (offset, reads(self.shell_reads)?, true),
        ] {
            for group in groups {
                let row = paths
                    .entry(group.path.key.clone())
                    .or_insert_with(|| ReadGroup {
                        path: group.path,
                        count: 0,
                        occurrences: vec![],
                    });
                for i in group.indices {
                    if shell && !counted[i] {
                        self.report.read_operations += 1;
                        counted[i] = true;
                    }
                    let (id, ctx) = &self.sources[base + i];
                    row.occurrences.push(Occurrence {
                        id: format!("read-{id}-{}", row.path.key),
                        sequence: ctx.sequence,
                        timestamp: ctx.timestamp.clone(),
                        call_id: ctx.call_id.clone(),
                        status: ctx.status,
                        source_ref: ctx.source_ref,
                    })
                }
                row.count = row.occurrences.len();
            }
        }
        for mut group in paths.into_values() {
            group
                .occurrences
                .sort_by(|a, b| a.sequence.total_cmp(&b.sequence));
            self.report.reads.push(group)
        }
        if let Some(visible) = self.visible {
            self.report.command_stats = visible;
        }
        Ok(self.report)
    }
}
