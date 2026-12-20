use super::{
    ast::{Expr, Op},
    eval::{Call, Evaluation, MAX_EXPANSION, Result, Stop},
    state::MAX_HELPER,
    values::{Scope, Value, blocked, bounds, index_of, string_slice, units, whitespace},
};
use std::rc::Rc;

fn argument(args: &[Value], i: usize) -> &Value {
    args.get(i).unwrap_or(&Value::Undefined)
}

impl Evaluation<'_> {
    pub fn observe_print(&mut self, n: Expr<'_>, env: &Scope) {
        if n.op() != Op::CallExpression || !n.child(0).named("text") || env.contains_key("text") {
            return;
        }
        self.prints += 1;
        self.result.session_alias = None;
        let arg = n.child(1);
        let (expr, alias) = if arg.op() == Op::ObjectExpression && arg.len() == 1 {
            let prop = arg.child(0);
            if prop.op() != Op::Property
                || prop.word() == "computed"
                || prop.child(0).op() != Op::Identifier
            {
                return;
            }
            let alias = match prop.child(0).word() {
                "id" => "id",
                "sid" => "sid",
                _ => return,
            };
            (prop.child(1), alias)
        } else {
            (arg, "number")
        };
        let owner = expr.child(0);
        if owner.op() != Op::Identifier
            || !matches!(self.lookup(env, owner.word()), Some(Value::Tool(0, true)))
        {
            return;
        }
        match expr.member() {
            Some("output") if self.prints == 1 && expr.index == arg.index => {
                self.printed_output = true
            }
            Some("session_id") if alias != "number" || self.prints == 1 => {
                self.result.session_alias = Some(alias)
            }
            Some("session_id") if self.prints == 2 && self.printed_output => {
                self.result.session_alias = Some("outputThenId")
            }
            _ => {}
        }
    }

    fn args(&mut self, n: Expr<'_>, env: &mut Scope) -> Result<Vec<Value>> {
        n.children().skip(1).map(|a| self.eval(a, env)).collect()
    }

    pub(super) fn await_batch(&mut self, n: Expr<'_>, env: &mut Scope) -> Result<Value> {
        let args = self.args(n, env)?;
        let Some(Value::Array(items)) = args.first() else {
            return Ok(Value::Unknown);
        };
        self.charge(items.len())?;
        let settled = n.child(0).member() == Some("allSettled");
        Ok(Value::Array(
            items
                .iter()
                .map(|v| match v {
                    Value::Tool(..) if settled => Value::Settled,
                    _ if settled => Value::Unknown,
                    Value::Tool(i, _) => Value::Tool(*i, true),
                    other => other.clone(),
                })
                .collect(),
        ))
    }

    fn tool(&mut self, n: Expr<'_>, name: &str, env: &mut Scope) -> Result<Value> {
        let (a, b) = n.span();
        self.charge((b - a) as usize)?;
        let mut values = if self.result.calls.len() < MAX_EXPANSION {
            self.args(n, env)?
        } else {
            vec![]
        };
        // Nested argument calls may consume the final slot.
        if self.result.calls.len() >= MAX_EXPANSION {
            self.result
                .diagnostics
                .push("exec 内工具调用超过安全展开上限，剩余调用保持原始源码".into());
            return Ok(Value::Unknown);
        }
        let (start, end) = self.invocation.unwrap_or((a, b));
        if self.invocation.is_some() {
            self.charge((end - start) as usize)?
        }
        let raw = n.child(1);
        let input_source =
            (raw.op() != Op::Missing && !raw.text().contains('\0')).then(|| raw.text().to_owned());
        let input = if values.len() > 1 {
            Value::Array(values.into())
        } else {
            values.pop().unwrap_or(Value::Undefined)
        };
        let mut special = vec![];
        self.special(&input, &mut Vec::new(), &mut special)?;
        let index = self.result.calls.len();
        self.result.calls.push(Call {
            name: name.into(),
            input,
            input_source,
            start,
            end,
            from_store: self.invocation.is_some(),
            special,
        });
        Ok(Value::Tool(index, false))
    }

    pub fn call(&mut self, n: Expr<'_>, env: &mut Scope) -> Result<Value> {
        let callee = n.child(0);
        if n.is_tool()
            && !env.contains_key("tools")
            && let Some(name) = callee.member().filter(|s| !s.is_empty())
        {
            return self.tool(n, name, env);
        }
        let invoked = if matches!(callee.op(), Op::Identifier | Op::MemberExpression) {
            Value::Undefined
        } else {
            self.eval(callee, env)?
        };
        let args = self.args(n, env)?;
        if let Value::Function(f) = invoked {
            return self.invoke(&f, &args, n);
        }
        let first = argument(&args, 0);
        if callee.op() == Op::Identifier {
            self.note_write(n);
            if let Some(value) = self.lookup(env, callee.word()).cloned() {
                return match value {
                    Value::Function(f) => self.invoke(&f, &args, n),
                    _ => Ok(Value::Unknown),
                };
            }
            return match callee.word() {
                "text" => {
                    let whole = |v: &Value| matches!(v, Value::Tool(_, true) | Value::Settled);
                    let results = match first {
                        Value::Array(items) => {
                            self.charge(items.len())?;
                            !items.is_empty() && items.iter().all(whole)
                        }
                        v => whole(v),
                    };
                    self.result.print.observe(args.len() == 1 && results);
                    self.observe_print(n, env);
                    Ok(Value::Undefined)
                }
                "store" => {
                    self.store.write(first, argument(&args, 1));
                    Ok(Value::Undefined)
                }
                "load" => Ok(self.store.load(first)),
                // Only an explicit load of a recorded function expression
                // can resolve this call. The source is parsed as data only.
                "eval"
                    if n.child(1).op() == Op::CallExpression
                        && n.child(1).child(0).named("load")
                        && !env.contains_key("load") =>
                {
                    let Some(source) = first.pattern() else {
                        return Ok(Value::Unknown);
                    };
                    let len = units(source);
                    self.charge(len)?;
                    if len > MAX_HELPER {
                        return Ok(Value::Unknown);
                    }
                    match self.helpers.get(source) {
                        None => Err(Stop::Parse(Rc::from(source))),
                        Some(Some(program)) if let Some(node) = program.helper() => {
                            self.function(node, env)
                        }
                        _ => Ok(Value::Unknown),
                    }
                }
                _ => Ok(Value::Unknown),
            };
        }
        let Some(name) = callee.member().filter(|v| !v.is_empty() && !blocked(v)) else {
            return Ok(Value::Unknown);
        };
        let target = callee.child(0);
        if target.named("Promise") && name == "all" {
            return Ok(if matches!(first, Value::Array(_)) {
                first.clone()
            } else {
                Value::Unknown
            });
        }
        if target.named("Array") && name == "from" {
            return Ok(if let Value::Array(a) = first {
                self.charge(a.len())?;
                Value::Array(Rc::from(a.as_ref()))
            } else {
                Value::Unknown
            });
        }
        if target.named("Object") && matches!(name, "keys" | "values" | "entries") {
            let Value::Object(fields, false) = first else {
                return Ok(Value::Unknown);
            };
            self.charge(fields.len())?;
            let list = fields
                .iter()
                .map(|(k, v)| match name {
                    "keys" => Value::Text(k.clone()),
                    "values" => v.clone(),
                    _ => Value::Array(Rc::from([Value::Text(k.clone()), v.clone()])),
                })
                .collect::<Vec<_>>();
            return Ok(Value::Array(list.into()));
        }
        if target.named("JSON") && name == "stringify" {
            // Omitting an unresolved ID would turn an explicit request into
            // an implicit one when the JSON is read back as tool arguments.
            if let Value::Object(fields, open) = first
                && (*open
                    || ["session_id", "sessionId", "cell_id", "cellId"]
                        .iter()
                        .any(|key| fields.get(*key).is_some_and(Value::hidden)))
            {
                return Ok(Value::Unknown);
            }
            if first.unknown() || matches!(first, Value::Tool(..)) {
                return Ok(Value::Unknown);
            }
            if first.hidden() {
                return Ok(Value::Undefined);
            }
            let mut s = String::new();
            self.json(first, &mut s, 0)?;
            return Ok(Value::text(s));
        }
        let owner = self.eval(target, env)?;
        if name == "toString"
            && args.is_empty()
            && let Value::Function(f) = &owner
        {
            if f.program.source.contains('\0') {
                return Ok(Value::Unknown);
            }
            return Ok(Value::text(f.program.at(f.node).text()));
        }
        if let Value::Array(items) = &owner {
            return self.array(n, items, name, &args);
        }
        if name == "replace"
            && let Some(base) = owner.pattern()
            && let Value::Text(needle) = first
        {
            let replacement = argument(&args, 1);
            let text = if matches!(replacement, Value::Unknown | Value::SessionRef(_)) {
                "\0"
            } else if let Some(text) = replacement.pattern() {
                text
            } else {
                return Ok(Value::Unknown);
            };
            if text.contains('$') {
                return Ok(Value::Unknown);
            }
            self.charge(units(base) + units(text) + 1)?;
            return Ok(Value::composite(base.replacen(needle.as_ref(), text, 1)));
        }
        if let Value::Text(s) = owner {
            let len = units(&s);
            self.charge(len + 1)?;
            return Ok(match name {
                "trim" => Value::text(s.trim_matches(whitespace)),
                "toLowerCase" => Value::text(s.to_lowercase()),
                "toUpperCase" => Value::text(s.to_uppercase()),
                "slice" => bounds(len, first, argument(&args, 1))
                    .map_or(Value::Unknown, |(a, b)| string_slice(&s, a, b)),
                "indexOf" => index_of(&s, len, first, argument(&args, 1)),
                "concat" => {
                    let mut value = s.to_string();
                    for arg in &args {
                        value.push_str(&self.print(arg)?)
                    }
                    Value::text(value)
                }
                _ => Value::Unknown,
            });
        }
        Ok(Value::Unknown)
    }
    fn array(
        &mut self,
        n: Expr<'_>,
        items: &Rc<[Value]>,
        name: &str,
        args: &[Value],
    ) -> Result<Value> {
        self.charge(items.len() + 1)?;
        let first = argument(args, 0);
        let list = match name {
            "join" => {
                if items.iter().any(Value::unknown) || first.unknown() {
                    return Ok(Value::Unknown);
                }
                return Ok(Value::text(self.join(items, first.key().unwrap_or(","))?));
            }
            "slice" => {
                let Some((a, b)) = bounds(items.len(), first, argument(args, 1)) else {
                    return Ok(Value::Unknown);
                };
                return Ok(Value::Array(Rc::from(&items[a..b])));
            }
            "concat" => {
                let mut out = items.to_vec();
                for v in args {
                    if let Value::Array(values) = v {
                        self.charge(values.len())?;
                        out.extend_from_slice(values)
                    } else {
                        self.charge(1)?;
                        out.push(v.clone())
                    }
                }
                out
            }
            "map" | "flatMap" | "filter" => {
                let Value::Function(f) = first else {
                    return Ok(Value::Unknown);
                };
                let mut known = true;
                let mut values = vec![];
                for (index, item) in items.iter().enumerate() {
                    if name != "filter" && index == MAX_EXPANSION {
                        known = false;
                        break;
                    }
                    let args = [
                        item.clone(),
                        Value::Number(index as f64),
                        Value::Array(items.clone()),
                    ];
                    let value = self.invoke(f, &args, n)?;
                    match (name, value) {
                        ("map", value) => values.push(value),
                        ("flatMap", Value::Array(entries)) => {
                            self.charge(entries.len())?;
                            values.extend_from_slice(&entries);
                        }
                        (_, value) if value.unknown() => known = false,
                        ("flatMap", value) => values.push(value),
                        (_, value) if value.truthy() => values.push(item.clone()),
                        _ => {}
                    }
                }
                if !known {
                    return Ok(Value::Unknown);
                }
                values
            }
            _ => return Ok(Value::Unknown),
        };
        Ok(Value::Array(list.into()))
    }
}
