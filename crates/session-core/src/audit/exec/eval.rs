//! Bounded abstract interpretation of data expressions. Unknown control
//! flow never executes a branch to discover tools.
use super::{
    ast::{Expr, Op, Program, data_only},
    state::{Helpers, Store},
    values::{
        Fields, Function, Scope, Special, Value, blocked, number_text, string_slice, to_number,
        units,
    },
};
use serde::Serialize;
use serde_json::Value as Json;
use std::{collections::HashSet, rc::Rc};

pub(super) const MAX_EXPANSION: usize = 128;
const MAX_DEPTH: usize = 160;
const BUDGET: usize = 1 << 20;

#[derive(Debug)]
pub(super) enum Stop {
    Limit,
    Parse(Rc<str>),
}
pub(super) type Result<T> = std::result::Result<T, Stop>;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Call {
    pub name: Rc<str>,
    pub input: Value,
    pub input_source: Option<String>,
    pub start: u32,
    pub end: u32,
    pub from_store: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub special: Vec<Special>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Execution {
    pub(super) calls: Vec<Call>,
    pub(super) diagnostics: Vec<String>,
    pub(super) tool_free: bool,
    pub(super) partial: bool,
    pub(super) session_alias: Option<&'static str>,
}
impl Execution {
    pub(super) fn limit() -> Self {
        Self {
            diagnostics: vec!["EXEC_LIMIT".into()],
            ..Self::default()
        }
    }
}

pub(super) struct Evaluation<'a> {
    pub main: &'a Rc<Program>,
    pub store: &'a mut Store,
    pub helpers: &'a Helpers,
    pub result: Execution,
    pub invocation: Option<(u32, u32)>,
    pub writes: HashSet<usize>,
    pub expansions: usize,
    pub prints: usize,
    pub printed_output: bool,
    pub depth: usize,
    remaining: usize,
}

impl<'a> Evaluation<'a> {
    pub fn new(main: &'a Rc<Program>, store: &'a mut Store, helpers: &'a Helpers) -> Self {
        Self {
            main,
            store,
            helpers,
            result: Execution::default(),
            invocation: None,
            writes: HashSet::new(),
            expansions: 0,
            prints: 0,
            printed_output: false,
            depth: 0,
            remaining: BUDGET,
        }
    }
    pub fn run(mut self, diagnostics: bool) -> Result<Execution> {
        let root = self.main.root();
        self.statements(root, &mut Scope::new())?;
        let calls = &self.result.calls;
        self.result.tool_free = calls.is_empty() && root.children().all(|n| data_only(n, &[], 0));
        self.result.partial &= !calls.is_empty();
        if calls.len() != 1 || calls[0].name.as_ref() != "exec_command" {
            self.result.session_alias = None;
        }
        // Writes in unresolved conditional branches invalidate a former
        // binding. Walking all syntactic calls also finds uninvoked helpers.
        if diagnostics || self.main.source.contains("store") || self.main.source.contains("\\u") {
            let seen: HashSet<_> = calls.iter().map(|c| c.start).collect();
            let mut unresolved = 0;
            for n in self.main.all() {
                if n.op() != Op::CallExpression {
                    continue;
                }
                if n.is_tool() && !seen.contains(&n.span().0) {
                    unresolved += 1;
                }
                if n.child(0).named("store") && !self.writes.contains(&n.index) {
                    let key = if n.child(1).op() == Op::Literal {
                        n.child(1).literal()
                    } else {
                        Value::Unknown
                    };
                    self.store.write(&key, &Value::Unknown);
                }
            }
            if unresolved != 0 {
                self.result
                    .diagnostics
                    .push(format!("EXEC_UNRESOLVED:{unresolved}"))
            }
        }
        Ok(self.result)
    }
    pub fn charge(&mut self, n: usize) -> Result<()> {
        self.remaining = self.remaining.checked_sub(n).ok_or(Stop::Limit)?;
        Ok(())
    }
    pub fn enter(&mut self) -> Result<()> {
        self.charge(1)?;
        self.depth += 1;
        if self.depth > MAX_DEPTH {
            return Err(Stop::Limit);
        }
        Ok(())
    }
    pub fn capture(&mut self, scope: &Scope) -> Result<Scope> {
        self.charge(scope.len() + 1)?;
        Ok(scope.clone())
    }
    pub fn function(&mut self, node: Expr<'_>, env: &Scope) -> Result<Value> {
        Ok(Value::Function(Rc::new(Function {
            program: node.program.clone(),
            node: node.index,
            env: self.capture(env)?,
        })))
    }
    pub fn print(&mut self, v: &Value) -> Result<String> {
        use Value::*;
        let s = match v {
            Array(list) => return self.join(list, ","),
            Object(_) | Function(_) | Tool(_) => "[object Object]".to_owned(),
            Unknown | Pattern(_) => return Err(Stop::Limit),
            Null => "null".to_owned(),
            Undefined => "undefined".to_owned(),
            Text(t) => t.to_string(),
            Bool(b) => b.to_string(),
            Number(n) => number_text(*n),
        };
        self.charge(units(&s) + 1)?;
        Ok(s)
    }
    pub fn join(&mut self, items: &[Value], sep: &str) -> Result<String> {
        self.charge(
            items
                .len()
                .saturating_add(units(sep).saturating_mul(items.len().saturating_sub(1))),
        )?;
        let mut s = String::new();
        for (i, v) in items.iter().enumerate() {
            if i > 0 {
                s.push_str(sep)
            }
            if !v.nullish() {
                s.push_str(&self.print(v)?)
            }
        }
        Ok(s)
    }

    pub fn eval(&mut self, n: Expr<'_>, env: &mut Scope) -> Result<Value> {
        self.enter()?;
        let result = self.eval_inner(n, env);
        self.depth -= 1;
        result
    }
    fn eval_inner(&mut self, n: Expr<'_>, env: &mut Scope) -> Result<Value> {
        use Op::*;
        use Value::*;
        Ok(match n.op() {
            Missing => Undefined,
            Literal => n.literal(),
            Identifier if n.word() == "undefined" => Undefined,
            Identifier => env.get(n.word()).cloned().unwrap_or(Unknown),
            ArrayExpression => {
                let mut list = Vec::new();
                let mut complete = true;
                for el in n.children() {
                    if el.op() == SpreadElement {
                        if let Array(items) = self.eval(el.child(0), env)? {
                            self.charge(items.len())?;
                            list.extend_from_slice(&items);
                        } else {
                            complete = false
                        }
                    } else {
                        list.push(self.eval(el, env)?)
                    }
                }
                if complete {
                    Array(list.into())
                } else {
                    Unknown
                }
            }
            ObjectExpression => self.object(n, env)?,
            TaggedTemplateExpression | TemplateLiteral => self.template(n, env)?,
            BinaryExpression => {
                let left = self.eval(n.child(0), env)?;
                let right = self.eval(n.child(1), env)?;
                if left.unknown() || right.unknown() {
                    return Ok(Unknown);
                }
                match n.word() {
                    "+" => {
                        let a = self.print(&left)?;
                        let b = self.print(&right)?;
                        if matches!(left, Text(_)) || matches!(right, Text(_)) {
                            Value::text(a + &b)
                        } else {
                            Number(to_number(&a) + to_number(&b))
                        }
                    }
                    "===" => Bool(left.strict_eq(&right)),
                    "!==" => Bool(!left.strict_eq(&right)),
                    "==" | "!=" if matches!(left, Array(_)) || matches!(right, Array(_)) => Unknown,
                    "==" => Bool(left.loose_eq(&right)),
                    "!=" => Bool(!left.loose_eq(&right)),
                    _ => Unknown,
                }
            }
            LogicalExpression => {
                let left = self.eval(n.child(0), env)?;
                if left.unknown() {
                    return Ok(Unknown);
                }
                let next = match n.word() {
                    "&&" => left.truthy(),
                    "||" => !left.truthy(),
                    "??" => left.nullish(),
                    _ => return Ok(Unknown),
                };
                if next {
                    self.eval(n.child(1), env)?
                } else {
                    left
                }
            }
            UnaryExpression => {
                let v = self.eval(n.child(0), env)?;
                if v.unknown() {
                    return Ok(Unknown);
                }
                match n.word() {
                    "!" => Bool(!v.truthy()),
                    "+" | "-" => {
                        let number = if matches!(v, Array(_)) {
                            to_number(&self.print(&v)?)
                        } else {
                            v.scalar_number()
                        };
                        Number(if n.word() == "-" { -number } else { number })
                    }
                    "typeof" => Value::text(v.type_name()),
                    "void" => Undefined,
                    _ => Unknown,
                }
            }
            ConditionalExpression => {
                let test = self.eval(n.child(0), env)?;
                if test.unknown() {
                    Unknown
                } else {
                    self.eval(n.child(if test.truthy() { 1 } else { 2 }), env)?
                }
            }
            MemberExpression => self.member(n, env)?,
            ArrowFunctionExpression | FunctionExpression => self.function(n, env)?,
            CallExpression => self.call(n, env)?,
            AwaitExpression | ChainExpression | ParenthesizedExpression => {
                self.eval(n.child(0), env)?
            }
            SequenceExpression => {
                let mut last = Undefined;
                for item in n.children() {
                    last = self.eval(item, env)?
                }
                last
            }
            AssignmentExpression => {
                let v = self.eval(n.child(1), env)?;
                if n.word() == "=" {
                    self.assign(n.child(0), v.clone(), env)?
                }
                v
            }
            _ => Unknown,
        })
    }

    fn object(&mut self, n: Expr<'_>, env: &mut Scope) -> Result<Value> {
        let mut fields = Fields::new();
        for p in n.children() {
            if p.op() == Op::SpreadElement {
                if let Value::Object(spread) = self.eval(p.child(0), env)? {
                    self.charge(spread.len())?;
                    for (k, v) in spread.iter() {
                        if !blocked(k) {
                            fields.insert(k.clone(), v.clone());
                        }
                    }
                }
                continue;
            }
            if p.op() != Op::Property || !matches!(p.word(), "init" | "computed") {
                continue;
            }
            let key = if p.word() == "computed" {
                self.eval(p.child(0), env)?
            } else {
                let key = p.child(0);
                if key.op() == Op::Identifier {
                    Value::text(key.word())
                } else if key.word().contains('\0') {
                    return Ok(Value::Unknown);
                } else {
                    key.literal()
                }
            };
            let key = match key {
                Value::Text(k) => k,
                Value::Number(n) => Rc::from(number_text(n)),
                _ => continue,
            };
            if !blocked(&key) {
                fields.insert(key, self.eval(p.child(1), env)?);
            }
        }
        Ok(Value::object(fields))
    }

    fn template(&mut self, n: Expr<'_>, env: &mut Scope) -> Result<Value> {
        let tagged = n.op() == Op::TaggedTemplateExpression;
        let t = if tagged {
            let tag = n.child(0);
            if !tag.child(0).named("String")
                || tag.member() != Some("raw")
                || env.contains_key("String")
            {
                return Ok(Value::Unknown);
            }
            n.child(1)
        } else {
            n
        };
        let mut s = String::new();
        for (i, node) in t.children().enumerate() {
            if i % 2 == 0 {
                let Some(text) = node.template(tagged) else {
                    return Ok(Value::Unknown);
                };
                self.charge(units(text))?;
                s.push_str(text)
            } else {
                match self.eval(node, env)? {
                    Value::Pattern(p) => {
                        self.charge(units(&p))?;
                        s.push_str(&p)
                    }
                    Value::Unknown => s.push('\0'),
                    v => s.push_str(&self.print(&v)?),
                }
            }
        }
        Ok(Value::composite(s))
    }
    fn member(&mut self, n: Expr<'_>, env: &mut Scope) -> Result<Value> {
        let owner = self.eval(n.child(0), env)?;
        let key = if n.flag() {
            match self.eval(n.child(1), env)? {
                Value::Text(s) => s,
                Value::Number(v) => Rc::from(number_text(v)),
                _ => return Ok(Value::Unknown),
            }
        } else if let Some(name) = n.member() {
            Rc::from(name)
        } else {
            return Ok(Value::Unknown);
        };
        if blocked(&key) {
            return Ok(Value::Unknown);
        }
        let len = match &owner {
            Value::Array(a) => a.len(),
            Value::Text(s) => units(s),
            _ => return Ok(owner.own(&key)),
        };
        if key.as_ref() == "length" {
            return Ok(Value::Number(len as f64));
        }
        let index = to_number(&key);
        if index.fract() != 0. {
            return Ok(Value::Unknown);
        }
        if index < 0. || index >= len as f64 {
            return Ok(Value::Undefined);
        }
        let i = index as usize;
        Ok(match owner {
            Value::Array(a) => a[i].clone(),
            Value::Text(s) => string_slice(&s, i, i + 1),
            _ => Value::Unknown,
        })
    }
}

// JS objects omit unknown properties during stringify. Arrays retain their
// index with null. The API uses a separate side table for unknown input
// values so a caller can distinguish null, undefined and unobserved data.
impl Evaluation<'_> {
    pub fn json(&mut self, v: &Value, out: &mut String, depth: usize) -> Result<()> {
        if depth > MAX_DEPTH {
            return Err(Stop::Limit);
        }
        self.charge(1)?;
        if v.hidden() {
            out.push_str("null");
            return Ok(());
        }
        match v {
            Value::Array(a) => {
                out.push('[');
                for (i, v) in a.iter().enumerate() {
                    if i > 0 {
                        out.push(',')
                    }
                    self.json(v, out, depth + 1)?;
                }
                out.push(']');
            }
            Value::Object(m) => {
                out.push('{');
                let mut first = true;
                for (k, v) in m.iter() {
                    if v.hidden() {
                        continue;
                    }
                    if !first {
                        out.push(',')
                    }
                    first = false;
                    self.charge(units(k))?;
                    out.push_str(&serde_json::to_string(k).unwrap());
                    out.push(':');
                    self.json(v, out, depth + 1)?;
                }
                out.push('}');
            }
            Value::Number(n) if n.is_finite() => out.push_str(&number_text(*n)),
            Value::Bool(true) => out.push_str("true"),
            Value::Bool(false) => out.push_str("false"),
            Value::Text(t) => {
                self.charge(units(t))?;
                out.push_str(&serde_json::to_string(t).unwrap());
            }
            _ => out.push_str("null"),
        }
        Ok(())
    }
    pub fn special(
        &mut self,
        v: &Value,
        path: &mut Vec<Json>,
        out: &mut Vec<Special>,
    ) -> Result<()> {
        if path.len() > MAX_DEPTH {
            return Err(Stop::Limit);
        }
        self.charge(1)?;
        let marker = if v.hidden() {
            Some(0)
        } else if let Value::Number(n) = v
            && !n.is_finite()
        {
            Some(if n.is_nan() {
                2
            } else if *n > 0. {
                1
            } else {
                -1
            })
        } else {
            None
        };
        if let Some(m) = marker {
            self.charge(
                path.iter()
                    .map(|key| 1 + key.as_str().map_or(0, str::len))
                    .sum(),
            )?;
            out.push((path.clone(), m));
        } else {
            match v {
                Value::Text(t) => self.charge(units(t))?,
                Value::Array(a) => {
                    for (i, c) in a.iter().enumerate() {
                        path.push(Json::from(i));
                        self.special(c, path, out)?;
                        path.pop();
                    }
                }
                Value::Object(m) => {
                    for (k, c) in m.iter() {
                        self.charge(units(k))?;
                        path.push(Json::from(k.as_ref()));
                        self.special(c, path, out)?;
                        path.pop();
                    }
                }
                _ => {}
            }
        }
        Ok(())
    }
}
