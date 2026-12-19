//! A script can build a command table before enumerating it. Update aliases
//! within the current evaluation only. Earlier calls keep their own inputs.
use super::{
    ast::{Expr, Op},
    eval::{Evaluation, Result},
    values::{Scope, Value, blocked, number_text},
};
use crate::audit::document::array_index;
use std::rc::Rc;

impl Evaluation<'_> {
    pub(super) fn member_key(&mut self, n: Expr<'_>, env: &mut Scope) -> Result<Option<Rc<str>>> {
        let key = if n.flag() {
            match self.eval(n.child(1), env)? {
                Value::Text(s) => Some(s),
                Value::Number(v) => Some(Rc::from(number_text(v))),
                _ => None,
            }
        } else {
            n.member().map(Rc::from)
        };
        Ok(key.filter(|k| !blocked(k)))
    }

    pub(super) fn write_member(
        &mut self,
        n: Expr<'_>,
        rhs: Expr<'_>,
        env: &mut Scope,
    ) -> Result<Value> {
        let owner = self.eval(n.child(0), env)?;
        let key = self.member_key(n, env)?;
        let value = self.eval(rhs, env)?;
        let next = match (&owner, key) {
            (Value::Object(fields, open), Some(key)) if !owner.strict_eq(&value) => {
                self.charge(fields.len() + 1)?;
                let mut fields = fields.as_ref().clone();
                fields.insert(key, value.clone());
                Value::object(fields, *open)
            }
            (Value::Array(items), Some(key))
                if !owner.strict_eq(&value) && (array_index(&key) as usize) <= items.len() =>
            {
                self.charge(items.len() + 1)?;
                let mut items = items.to_vec();
                let i = array_index(&key) as usize;
                if i == items.len() {
                    items.push(value.clone())
                } else {
                    items[i] = value.clone()
                }
                Value::Array(items.into())
            }
            _ => Value::Unknown,
        };
        self.replace_aliases(owner, next)?;
        Ok(value)
    }

    pub(super) fn forget_owner(&mut self, mut n: Expr<'_>, env: &Scope) -> Result<()> {
        while n.op() == Op::MemberExpression {
            self.charge(1)?;
            n = n.child(0);
        }
        if n.op() == Op::Identifier
            && let Some(owner) = self.lookup(env, n.word()).cloned()
        {
            self.replace_aliases(owner, Value::Unknown)?;
        }
        Ok(())
    }

    fn replace_aliases(&mut self, owner: Value, next: Value) -> Result<()> {
        if !matches!(owner, Value::Object(..) | Value::Array(_) | Value::Tool(..)) {
            return Ok(());
        }
        let mut changes = vec![(owner, next)];
        self.charge(self.slots.len())?;
        for i in 0..self.slots.len() {
            let v = self.slots[i].clone();
            if let Some(updated) = self.rewrite(&v, &mut changes)? {
                self.slots[i] = updated
            }
        }
        Ok(())
    }

    // Reuse the same replacement for every reference, including a member
    // reached through a different container. Traversal shares the AST budget.
    fn rewrite(&mut self, v: &Value, changes: &mut Vec<(Value, Value)>) -> Result<Option<Value>> {
        if !matches!(v, Value::Object(..) | Value::Array(_) | Value::Tool(..)) {
            return Ok(None);
        }
        self.charge(changes.len())?;
        if let Some((_, after)) = changes.iter().find(|(before, _)| before.strict_eq(v)) {
            return Ok(Some(after.clone()));
        }
        self.enter()?;
        let next = match v {
            Value::Array(items) => {
                self.charge(items.len())?;
                let mut next = None;
                for (i, item) in items.iter().enumerate() {
                    if let Some(value) = self.rewrite(item, changes)? {
                        next.get_or_insert_with(|| items.to_vec())[i] = value
                    }
                }
                next.map(|items| Value::Array(items.into()))
            }
            Value::Object(fields, open) => {
                self.charge(fields.len())?;
                let mut next = None;
                for (i, child) in fields.values().enumerate() {
                    if let Some(value) = self.rewrite(child, changes)? {
                        next.get_or_insert_with(|| fields.as_ref().clone())[i] = value
                    }
                }
                next.map(|m| Value::Object(Rc::new(m), *open))
            }
            _ => None,
        };
        self.depth -= 1;
        if let Some(value) = &next {
            changes.push((v.clone(), value.clone()))
        }
        Ok(next)
    }
}
