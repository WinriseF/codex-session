//! Compare semantic evidence in pages. Source positions and generated
//! sequence numbers change after rewriting. Resolve links within each side
//! before comparing their target positions in the ordered tool lists.
use super::{Link, compare_links};
use crate::Error;
use indexmap::IndexSet;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "ArchiveCheck", optional_fields)
)]
#[derive(Serialize)]
pub struct Check {
    label: &'static str,
    before: String,
    after: String,
    equal: bool,
    difference: Option<usize>,
}

#[derive(Default, Deserialize)]
pub struct Progress(usize, usize, Option<usize>);

impl Progress {
    fn compare<T: PartialEq>(&mut self, a: &[T], b: &[T]) {
        if self.2.is_none() {
            let first = a
                .iter()
                .zip(b)
                .position(|(x, y)| x != y)
                .or_else(|| (a.len() != b.len()).then_some(a.len().min(b.len())));
            self.2 = first.map(|i| self.0 + i);
        }
        self.0 += a.len();
        self.1 += b.len();
    }

    fn check(self, label: &'static str) -> Check {
        Check {
            label,
            before: self.0.to_string(),
            after: self.1.to_string(),
            equal: self.2.is_none() && self.0 == self.1,
            difference: self.2.map(|i| i + 1),
        }
    }
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Tool {
    id: String,
    parent_call_id: Option<String>,
    continuation_target_id: Option<String>,
    name: String,
    origin: String,
    call_id: Option<String>,
    status: String,
    duration_ms: Option<f64>,
    duration_source: Option<String>,
    started_at: Option<String>,
    ended_at: Option<String>,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Patch {
    path: String,
    old_path: Option<String>,
    operation: String,
    diff: Option<String>,
    additions: u64,
    deletions: u64,
}
#[derive(Deserialize, PartialEq)]
pub struct Notice {
    code: String,
    severity: String,
}

#[derive(Deserialize)]
pub struct Totals {
    tokens: [Value; 4],
    display: String,
    price: Option<(Option<f64>, String)>,
}

#[derive(Default)]
pub struct Verifier {
    ids: IndexSet<String>,
    links: [Vec<Link>; 2],
    tools: Progress,
    commands: Progress,
    reads: Progress,
    patches: Progress,
    samples: Progress,
    diagnostics: Progress,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Compare {
    Tools(Vec<Tool>, Vec<Tool>),
    Commands(Vec<Value>, Vec<Value>),
    Reads(Vec<Value>, Vec<Value>),
    Patches(Vec<Patch>, Vec<Patch>),
    Samples(Vec<Value>, Vec<Value>),
    Diagnostics(Vec<Notice>, Vec<Notice>),
    Finish(Progress, Progress, Box<[Totals; 2]>),
}

fn sample_fields(samples: &mut [Value]) -> Result<(), Error> {
    for sample in samples {
        let fields = sample.as_object_mut().ok_or(Error::Limit)?;
        for key in ["id", "sequence", "sourceRef"] {
            fields.remove(key);
        }
    }
    Ok(())
}

impl Verifier {
    // IDs without a target must still distinguish one dangling link from
    // another. Share the string table, but resolve positions per graph.
    fn tools(&mut self, side: usize, page: &mut [Tool]) {
        let mut intern = |id: String| self.ids.insert_full(id).0 as u32;
        for tool in page {
            let id = intern(std::mem::take(&mut tool.id));
            let parent = tool
                .parent_call_id
                .take()
                .map(|s| intern(format!("tool-{s}")));
            let target = tool.continuation_target_id.take().map(&mut intern);
            self.links[side].push(Link(id, parent, target));
            if tool.origin != "event" {
                tool.call_id = None;
            }
        }
    }

    pub fn apply(&mut self, page: Compare) -> Result<Option<Vec<Check>>, Error> {
        match page {
            Compare::Tools(mut a, mut b) => {
                self.tools(0, &mut a);
                self.tools(1, &mut b);
                self.tools.compare(&a, &b);
            }
            Compare::Commands(a, b) => self.commands.compare(&a, &b),
            Compare::Reads(a, b) => self.reads.compare(&a, &b),
            Compare::Patches(a, b) => self.patches.compare(&a, &b),
            Compare::Samples(mut a, mut b) => {
                sample_fields(&mut a)?;
                sample_fields(&mut b)?;
                self.samples.compare(&a, &b);
            }
            Compare::Diagnostics(a, b) => self.diagnostics.compare(&a, &b),
            Compare::Finish(messages, calls, totals) => {
                let result = std::mem::take(self).finish(messages, calls, *totals);
                return Ok(Some(result));
            }
        }
        Ok(None)
    }

    fn finish(mut self, messages: Progress, calls: Progress, [a, b]: [Totals; 2]) -> Vec<Check> {
        let [left, right] = self.links;
        drop(self.ids);
        if let Some(index) = compare_links(left, right) {
            self.tools.2 = Some(index.min(self.tools.2.unwrap_or(index)));
        }
        let mut tokens = Progress::default();
        tokens.compare(&a.tokens, &b.tokens);
        let mut result = vec![
            messages.check("对话正文与顺序"),
            calls.check("工具调用原文"),
            self.tools.check("工具与关联"),
            self.commands.check("关键命令"),
            self.reads.check("文件读取"),
            self.patches.check("文件补丁"),
            self.samples.check("模型步骤"),
            Check {
                before: a.display,
                after: b.display,
                ..tokens.check("Token 与缓存")
            },
        ];
        if let (Some((left, before)), Some((right, after))) = (a.price, b.price) {
            result.push(Check {
                label: "API 等价成本",
                before,
                after,
                equal: left == right,
                difference: (left != right).then_some(1),
            });
        }
        result.push(self.diagnostics.check("解析诊断"));
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn late_link_targets_and_first_mismatch_keep_global_positions() {
        let mut verify = Verifier::default();
        let make = |i: usize, target: Option<&str>| Tool {
            id: format!("tool-{i}"),
            parent_call_id: None,
            continuation_target_id: target.map(String::from),
            name: "run".into(),
            origin: "direct".into(),
            call_id: Some(i.to_string()),
            status: "completed".into(),
            duration_ms: None,
            duration_source: None,
            started_at: None,
            ended_at: None,
        };
        verify
            .apply(Compare::Tools(
                vec![make(1, Some("tool-2"))],
                vec![make(9, Some("tool-10"))],
            ))
            .unwrap();
        verify
            .apply(Compare::Tools(
                vec![make(2, None)],
                vec![make(10, Some("tool-9"))],
            ))
            .unwrap();
        verify
            .apply(Compare::Reads(vec![1.into()], vec![1.into()]))
            .unwrap();
        verify
            .apply(Compare::Reads(vec![2.into()], vec![]))
            .unwrap();
        let totals = || Totals {
            tokens: Default::default(),
            display: "0".into(),
            price: None,
        };
        let checks = verify.finish(
            Progress::default(),
            Progress::default(),
            [totals(), totals()],
        );
        assert_eq!(checks[2].difference, Some(2));
        assert_eq!(checks[4].difference, Some(2));
    }
}
