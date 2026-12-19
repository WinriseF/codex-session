//! A printed number is evidence only after a proven projection in the
//! corresponding script. Record aliases when script patches are committed,
//! then use them at most once in physical order, even across page boundaries.
use super::{Event, Kind};
use crate::{audit::results::printed_alias, text::units};
use serde::Deserialize;
use std::collections::HashMap;

#[derive(Copy, Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Alias {
    Id,
    Sid,
    Number,
    OutputThenId,
}

#[derive(Clone, Debug)]
struct Candidate {
    id: String,
    kind: Alias,
    numeric_tail: bool,
    running: bool,
}

#[derive(Clone, Debug, Default)]
pub(super) struct Binding {
    pub needs_patch: bool,
    pub script: bool,
    pub decoded: Decoded,
    pub truncated: bool,
    pub can_run: bool,
    pub alias: Option<Alias>,
    printed: Option<Box<Candidate>>,
}

#[derive(Default, Clone, Copy, Debug)]
pub(super) enum Decoded {
    #[default]
    Ordinary,
    Opaque,
    Known,
    Partial,
}

impl Binding {
    pub(super) fn resolve(&mut self, known: bool, partial: bool, alias: Option<&str>) {
        if matches!(self.decoded, Decoded::Ordinary) {
            return;
        }
        self.decoded = if partial {
            Decoded::Partial
        } else if known {
            Decoded::Known
        } else {
            Decoded::Opaque
        };
        self.alias = match alias {
            Some("number") => Some(Alias::Number),
            Some("id") => Some(Alias::Id),
            Some("sid") => Some(Alias::Sid),
            Some("outputThenId") => Some(Alias::OutputThenId),
            _ => None,
        }
    }
    pub fn pending() -> Self {
        Self {
            needs_patch: true,
            ..Self::default()
        }
    }
    pub fn printed(&mut self, last: &str, numeric_tail: bool, running: bool) {
        for (kind, key) in [
            (Alias::Number, "number"),
            (Alias::Id, "id"),
            (Alias::Sid, "sid"),
        ] {
            if let Some(id) = printed_alias(last, key, false) {
                self.printed = Some(Box::new(Candidate {
                    id,
                    kind,
                    numeric_tail,
                    running,
                }));
                break;
            }
        }
    }
    pub fn bytes(&self) -> usize {
        self.printed
            .as_ref()
            .map_or(0, |p| size_of::<Candidate>() + p.id.len())
    }
}

#[derive(Default)]
pub struct Bindings(HashMap<String, Alias>);
impl Bindings {
    pub fn apply(&mut self, event: &mut Event, provisional: bool) {
        let binding = &mut event.binding;
        if binding.script && !provisional {
            let fallback;
            let id = if let Some(id) = event.call.as_deref() {
                id
            } else {
                fallback = event.source.sequence.to_string();
                &fallback
            };
            if let Some(alias) = binding.alias
                && self.0.len() < 128
                && units(id) <= 256
            {
                self.0.insert(id.to_owned(), alias);
            } else {
                self.0.remove(id);
            }
        }
        if event.kind != Kind::Result {
            return;
        }
        let candidate = binding.printed.take();
        let Some(id) = event.call.as_ref().filter(|id| !id.is_empty()) else {
            return;
        };
        // A snapshot can only have one provisional physical record.
        let alias = if provisional {
            self.0.get(id).copied()
        } else {
            self.0.remove(id)
        };
        if let Some(alias) = alias
            && let Some(printed) = candidate
            && event.handle.is_none()
            && (printed.kind == alias
                || alias == Alias::OutputThenId
                    && printed.kind == Alias::Number
                    && printed.numeric_tail)
        {
            event.handle = Some(format!("session:{}", printed.id));
            event.running |= printed.running;
        }
    }
}
