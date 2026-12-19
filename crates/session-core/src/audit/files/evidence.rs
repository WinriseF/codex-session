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

#[derive(Deserialize)]
pub struct Shell {
    context: Context,
    dialect: String,
    argv: bool,
    // Command, normalized name, displayed category, script fragment.
    commands: Vec<(String, String, String, String)>,
}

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

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "FileAudit"))]
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Audit {
    reads: Vec<ReadGroup>,
    changes: Vec<ChangeGroup>,
    read_operations: usize,
    search_operations: usize,
    patch_attempts: usize,
    failed_patch_attempts: usize,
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
    patches: Vec<PatchInput>,
    tool_reads: Vec<Read>,
    shell_reads: Vec<Read>,
    sources: Vec<(String, Context)>,
}
impl Collector {
    pub(crate) fn patch(
        &mut self,
        seq: u32,
        value: &Value<'_>,
        success: bool,
        call_id: Option<Text>,
        timestamp: Option<Text>,
    ) {
        self.report.patch_attempts += 1;
        let Some(map) = value.object().filter(|_| success) else {
            self.report.failed_patch_attempts += 1;
            return;
        };
        for (path, item) in map {
            let property =
                |a: &str, b: &str| item[a].text().or_else(|| item[b].text()).map(str::to_owned);
            self.patches.push(PatchInput {
                change: Change {
                    path: path.to_string(),
                    cwd: None,
                    target: property("move_path", "movePath"),
                    kind: item["type"].text().unwrap_or("update").to_lowercase(),
                    diff: property("unified_diff", "unifiedDiff"),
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
    pub fn shell(&mut self, rows: Vec<Shell>) -> Vec<Vec<usize>> {
        rows.into_iter()
            .map(|row| {
                let mut visible = vec![];
                for (index, (id, name, category, source)) in row.commands.into_iter().enumerate() {
                    if command::visible(&name, &category) {
                        visible.push(index)
                    }
                    let flags = command::classify(&command::shell::normalize(&name));
                    if flags.search {
                        self.report.search_operations += 1;
                    } else if flags.read {
                        self.report.read_operations += 1;
                        self.shell_reads.push(Read {
                            id: id.clone(),
                            cwd: row.context.cwd.as_deref().map(str::to_owned),
                            command: Some(name),
                            args: vec![],
                            script: Some((source, row.dialect.clone(), row.argv)),
                        });
                        self.sources.push((id, row.context.clone()))
                    }
                }
                visible
            })
            .collect()
    }
    pub fn finish(mut self) -> Result<Audit, Error> {
        // Command IDs and tool call IDs occupy separate namespaces.
        let offset = self.tool_reads.len();
        let mut paths = indexmap::IndexMap::<String, ReadGroup>::new();
        for (base, groups) in [
            (0, reads(self.tool_reads)?),
            (offset, reads(self.shell_reads)?),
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
        Ok(self.report)
    }
}
