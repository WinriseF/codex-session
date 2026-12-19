//! Scope the expensive input conversion to detail users. Timeline analysis
//! reads two scalar keys directly and never materializes the other fields.
//! Only stored helpers need a resolved input returned to the host, because
//! their invocation range does not contain the argument expression.
use super::{
    Execution,
    values::{Special, Value, number_text},
};
use crate::audit::{
    document::Value as Document,
    handles::{Id, Target},
};
use serde::Serialize;
use std::borrow::Cow;

impl super::eval::Call {
    pub(super) fn target(&self) -> Target {
        match &self.input {
            Value::Text(s) => Target::raw(&self.name, s),
            Value::Object(fields, open) if !self.input.hidden() => {
                let target = Target::fields(&self.name, |key| match fields.get(key) {
                    None => Id::Missing,
                    Some(Value::Null | Value::Undefined) => Id::Null,
                    Some(Value::Text(s)) => Id::text(s),
                    Some(Value::Number(n)) => Id::number(*n),
                    Some(Value::SessionRef(n)) if *n != 0 => Id::Source(*n),
                    _ => Id::Invalid,
                });
                if *open && target == Target::Implicit {
                    Target::Unresolved
                } else {
                    target
                }
            }
            Value::Undefined if self.input_source.is_none() => Target::Implicit,
            _ => Target::Unresolved,
        }
    }
}

impl Value {
    // Match JSON's object/array distinction for insufficiently known
    // leaves. The public decoder restores special values separately.
    fn document(&self) -> Document<'_> {
        match self {
            Self::Text(s) => Document::Text(Cow::Borrowed(s)),
            Self::Number(n) if n.is_finite() => Document::Number(Cow::Owned(number_text(*n))),
            Self::Bool(b) => Document::Bool(*b),
            Self::Array(items) => Document::Array(items.iter().map(Self::document).collect()),
            Self::Object(fields, _) if !self.hidden() => Document::Object(
                fields
                    .iter()
                    .filter(|(_, v)| !v.hidden())
                    .map(|(k, v)| (Cow::Borrowed(k.as_ref()), v.document()))
                    .collect(),
            ),
            _ => Document::Null,
        }
    }
}

fn no_special(items: &&[Special]) -> bool {
    items.is_empty()
}
#[derive(Serialize)]
struct Restored<'a> {
    key: &'a str,
    input: &'a Value,
    #[serde(skip_serializing_if = "no_special")]
    special: &'a [Special],
}

impl Execution {
    pub(crate) fn activity(&self) -> Vec<(String, Option<String>)> {
        self.calls
            .iter()
            .map(|c| (c.name.to_string(), c.target().key()))
            .collect()
    }
    pub(crate) fn alias(&self) -> Option<&'static str> {
        self.session_alias
    }
    pub(crate) fn diagnostics(&self) -> &[String] {
        &self.diagnostics
    }

    pub(crate) fn inputs(&self) -> impl Iterator<Item = (&str, Document<'_>, bool, Target)> {
        self.calls.iter().map(|call| {
            let value = if call.input.hidden() || call.input.nullish() {
                call.input_source
                    .as_deref()
                    .map(|s| Document::Text(Cow::Borrowed(s)))
                    .unwrap_or_default()
            } else {
                call.input.document()
            };
            (call.name.as_ref(), value, call.from_store, call.target())
        })
    }

    pub fn stored<'a>(&'a self, keys: &'a [std::rc::Rc<str>]) -> impl Serialize + 'a {
        self.calls
            .iter()
            .filter(|c| c.from_store)
            .zip(keys)
            .map(|(c, key)| Restored {
                key,
                input: &c.input,
                special: &c.special,
            })
            .collect::<Vec<_>>()
    }
}

#[cfg(feature = "native-js")]
#[derive(Serialize)]
pub struct StoredInput {
    /// Undefined and non-finite leaves have JSON null placeholders.
    pub input: serde_json::Value,
    /// Paths to placeholders with the original value tag. 0 is undefined,
    /// -1 and 1 are infinities and 2 is NaN.
    pub special: Vec<Special>,
}

#[cfg(feature = "native-js")]
impl Execution {
    /// Transfer only values that the current record cannot reproduce.
    pub fn into_stored(self) -> impl Iterator<Item = (usize, StoredInput)> {
        self.calls
            .into_iter()
            .enumerate()
            .filter(|(_, c)| c.from_store)
            .map(|(ordinal, c)| {
                (
                    ordinal,
                    StoredInput {
                        input: serde_json::to_value(c.input)
                            .expect("serializable projected helper argument"),
                        special: c.special,
                    },
                )
            })
    }
}
