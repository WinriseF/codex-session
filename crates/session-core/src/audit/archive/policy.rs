//! Shared by export, verification and the standalone archive editor. The
//! editor receives the finite decisions as data at package build time.
use super::{DROP, EXTRA, ORDER, Rule, SAFE, transform::Output};
use serde::Serialize;
use std::collections::BTreeMap;

impl Rule {
    pub(super) fn deletes_record(self) -> bool {
        DROP.contains(&self)
    }

    pub(super) fn removes_media(self, history: bool, kept: bool) -> bool {
        match self {
            Self::CompactionHistory => history,
            Self::InlineMedia => !kept,
            _ => self.deletes_record(),
        }
    }
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS), ts(rename = "ArchiveEffect"))]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Effect {
    // None of these previous rules can coexist with the new choice.
    replaces: &'static [Rule],
    clear_keep: bool,
    restore_all: bool,
    // Indexed by history membership, then by explicit retention.
    removed: [[bool; 2]; 2],
}
impl From<Rule> for Effect {
    fn from(rule: Rule) -> Self {
        Self {
            replaces: if rule.deletes_record() { ORDER } else { DROP },
            clear_keep: rule.deletes_record() || rule == Rule::InlineMedia,
            restore_all: rule == Rule::InlineMedia,
            removed: [false, true]
                .map(|history| [false, true].map(|kept| rule.removes_media(history, kept))),
        }
    }
}

// The two labels drive raw trace projection and physical byte attribution.
const KINDS: [(&str, &str, &str); 14] = [
    ("metadata", "meta", "other"),
    ("developer", "developer", "context"),
    ("system", "system", "context"),
    ("context", "context", "context"),
    ("user", "user", "chat"),
    ("assistant", "assistant", "chat"),
    ("reasoning", "reasoning", "reasoning"),
    ("tool-call", "tool", "other"),
    ("tool-result", "result", "tools"),
    ("compaction", "compact", "context"),
    ("token", "token", "other"),
    ("event", "event", "other"),
    ("invalid", "error", "other"),
    ("unknown", "event", "other"),
];

pub(super) fn category(kind: &str) -> &'static str {
    KINDS
        .iter()
        .find(|row| row.0 == kind)
        .map_or("other", |row| row.2)
}

#[derive(Serialize)]
pub struct Catalog {
    safe: &'static [Rule],
    extra: &'static [Rule],
    drop: &'static [Rule],
    defaults: Output,
    effects: indexmap::IndexMap<Rule, Effect>,
    kinds: BTreeMap<&'static str, (&'static str, &'static str)>,
}
pub fn editor_policy() -> Catalog {
    Catalog {
        safe: SAFE,
        extra: EXTRA,
        drop: DROP,
        defaults: Output::default(),
        effects: ORDER.iter().copied().map(|id| (id, id.into())).collect(),
        kinds: KINDS
            .into_iter()
            .map(|(kind, trace, group)| (kind, (trace, group)))
            .collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn all_editor_rows_use_the_same_order_and_deletion_policy_as_export() {
        let policy = editor_policy();
        assert_eq!(policy.effects.len(), ORDER.len());
        for (&rule, effect) in &policy.effects {
            for &other in ORDER {
                assert_eq!(
                    effect.replaces.contains(&other),
                    rule.deletes_record() || other.deletes_record()
                );
            }
            for h in [false, true] {
                for keep in [false, true] {
                    assert_eq!(
                        effect.removed[h as usize][keep as usize],
                        DROP.contains(&rule)
                            || (rule == Rule::CompactionHistory && h)
                            || (rule == Rule::InlineMedia && !keep)
                    );
                }
            }
        }
    }
}
