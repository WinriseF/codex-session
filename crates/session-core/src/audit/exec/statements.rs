use super::{
    ast::{Expr, Op},
    eval::{Evaluation, MAX_EXPANSION, Result, Stop},
    values::{Function, Scope, Value},
};
use std::rc::Rc;

impl Evaluation<'_> {
    // Destructured declarations also shadow globals before initialization.
    // Do not evaluate default expressions while collecting binding names.
    pub(super) fn declare(&mut self, pat: Expr<'_>, env: &mut Scope) -> Result<()> {
        self.enter()?;
        match pat.op() {
            Op::Identifier => {
                env.insert(Rc::from(pat.word()), self.slots.len());
                self.slots.push(Value::Unknown);
            }
            Op::AssignmentPattern | Op::RestElement => self.declare(pat.child(0), env)?,
            Op::Property => self.declare(pat.child(1), env)?,
            Op::ArrayPattern | Op::ObjectPattern => {
                for child in pat.children() {
                    self.declare(child, env)?;
                }
            }
            _ => {}
        }
        self.depth -= 1;
        Ok(())
    }

    pub fn assign(&mut self, n: Expr<'_>, value: Value, env: &mut Scope) -> Result<()> {
        self.enter()?;
        match n.op() {
            Op::MemberExpression => self.forget_owner(n, env)?,
            Op::RestElement => self.assign(n.child(0), value, env)?,
            Op::AssignmentPattern => {
                let v = if matches!(value, Value::Undefined) {
                    self.eval(n.child(1), env)?
                } else {
                    value
                };
                self.assign(n.child(0), v, env)?;
            }
            Op::Identifier => {
                if let Some(&slot) = env.get(n.word()) {
                    self.slots[slot] = value;
                } else {
                    env.insert(Rc::from(n.word()), self.slots.len());
                    self.slots.push(value);
                }
            }
            Op::ArrayPattern => {
                for (i, p) in n.children().enumerate() {
                    if p.op() != Op::Missing {
                        let item = match &value {
                            Value::Array(a) if p.op() == Op::RestElement => {
                                let tail = a.get(i..).unwrap_or_default();
                                self.charge(tail.len())?;
                                Value::Array(Rc::from(tail))
                            }
                            Value::Array(a) => a.get(i).cloned().unwrap_or(Value::Undefined),
                            _ => Value::Unknown,
                        };
                        self.assign(p, item, env)?;
                    }
                }
            }
            Op::ObjectPattern => {
                for p in n.children() {
                    if p.op() == Op::Property {
                        let key = p.child(0);
                        let item = if p.word() == "computed" && key.op() != Op::Literal {
                            Value::Unknown
                        } else {
                            key.key().map_or(Value::Unknown, |key| value.own(key))
                        };
                        self.assign(p.child(1), item, env)?;
                    } else if p.op() == Op::RestElement {
                        self.assign(p, Value::Unknown, env)?;
                    }
                }
            }
            _ => {}
        }
        self.depth -= 1;
        Ok(())
    }

    pub fn invoke(&mut self, f: &Function, args: &[Value], site: Expr<'_>) -> Result<Value> {
        self.expansions += 1;
        if self.expansions > MAX_EXPANSION {
            return Err(Stop::Limit);
        }
        let mut local = self.capture(&f.env)?;
        let prior = self.invocation;
        if !Rc::ptr_eq(&f.program, self.main) {
            self.invocation.get_or_insert(site.span());
            self.result.partial |= f.program.source.contains('\0');
        }
        let n = f.program.at(f.node);
        let body = n.child(1);
        if body.op() == Op::BlockStatement {
            self.hoist_vars(body, &mut local)?;
        }
        for param in n.children().skip(2) {
            self.declare(param, &mut local)?;
        }
        for (i, param) in n.children().skip(2).enumerate() {
            let value = if param.op() == Op::RestElement {
                Value::Array(Rc::from(args.get(i..).unwrap_or_default()))
            } else {
                args.get(i).cloned().unwrap_or(Value::Undefined)
            };
            self.assign(param, value, &mut local)?;
        }
        let result = if body.op() == Op::BlockStatement {
            self.statements(body, &mut local)
                .map(|v| v.unwrap_or(Value::Undefined))
        } else {
            self.eval(body, &mut local)
        };
        self.invocation = prior;
        result
    }

    // Return values travel through blocks and loops to the nearest call.
    // An ordinary expression in a block has no return value.
    fn statement(&mut self, n: Expr<'_>, env: &mut Scope) -> Result<Option<Value>> {
        use Op::*;
        self.enter()?;
        let v = match n.op() {
            VariableDeclaration => {
                for declaration in n.children() {
                    if n.text().starts_with("var") && declaration.child(1).op() == Missing {
                        continue;
                    }
                    let v = self.eval(declaration.child(1), env)?;
                    self.assign(declaration.child(0), v, env)?;
                }
                None
            }
            ExpressionStatement => {
                self.eval(n.child(0), env)?;
                None
            }
            ReturnStatement => Some(self.eval(n.child(0), env)?),
            BlockStatement => {
                let mut local = self.capture(env)?;
                self.statements(n, &mut local)?
            }
            IfStatement => {
                let test = self.eval(n.child(0), env)?;
                if test.unknown() {
                    self.uncertain_writes(n.child(1), env)?;
                    self.uncertain_writes(n.child(2), env)?;
                    // A conditional print of a known result can establish an
                    // alias, but cannot prove that the branch ran.
                    if n.child(1).op() == ExpressionStatement {
                        self.observe_print(n.child(1).child(0), env);
                        if self.result.session_alias == Some("outputThenId")
                            && (n.child(2).op() != Missing
                                || n.child(0).member() != Some("session_id"))
                        {
                            self.result.session_alias = None;
                        }
                    }
                    None
                } else {
                    self.skipped(n.child(if test.truthy() { 2 } else { 1 }))?;
                    let branch = n.child(if test.truthy() { 1 } else { 2 });
                    if branch.op() == Missing {
                        None
                    } else {
                        self.statement(branch, env)?
                    }
                }
            }
            ForOfStatement => {
                if let Value::Array(values) = self.eval(n.child(1), env)? {
                    let mut returned = None;
                    if values.is_empty() {
                        self.skipped(n.child(2))?
                    }
                    for v in values.iter().take(MAX_EXPANSION) {
                        self.expansions += 1;
                        if self.expansions > MAX_EXPANSION {
                            break;
                        }
                        let mut local = self.capture(env)?;
                        let left = n.child(0);
                        let pat = if left.op() == VariableDeclaration {
                            left.child(0).child(0)
                        } else {
                            left
                        };
                        if left.op() == VariableDeclaration && !left.text().starts_with("var") {
                            self.declare(pat, &mut local)?;
                        }
                        self.assign(pat, v.clone(), &mut local)?;
                        returned = self.statement(n.child(2), &mut local)?;
                        if returned.is_some() {
                            break;
                        }
                    }
                    returned
                } else {
                    self.uncertain_writes(n, env)?;
                    None
                }
            }
            FunctionDeclaration => {
                let f = self.function(n, env)?;
                self.assign(n.child(0), f, env)?;
                None
            }
            Unsupported => {
                self.uncertain_writes(n, env)?;
                None
            }
            _ => None,
        };
        self.depth -= 1;
        Ok(v)
    }

    // var belongs to the containing function. Never collect declarations
    // from a nested function or evaluate initializers while hoisting.
    pub(super) fn hoist_vars(&mut self, block: Expr<'_>, env: &mut Scope) -> Result<()> {
        if !block.text().contains("var") {
            return Ok(());
        }
        let mut pending = vec![block];
        while let Some(n) = pending.pop() {
            self.charge(1)?;
            match n.op() {
                Op::FunctionDeclaration | Op::FunctionExpression | Op::ArrowFunctionExpression => {
                    continue;
                }
                Op::VariableDeclaration if n.text().starts_with("var") => {
                    let start = self.slots.len();
                    for d in n.children() {
                        self.declare(d.child(0), env)?
                    }
                    self.slots[start..].fill(Value::Undefined);
                }
                _ => pending.extend(n.children()),
            }
        }
        Ok(())
    }

    pub(super) fn declare_block(&mut self, block: Expr<'_>, env: &mut Scope) -> Result<()> {
        // Lexical declarations shadow built-ins throughout the containing
        // block, even before the statement initializing the binding.
        for n in block.children() {
            match n.op() {
                Op::VariableDeclaration if !n.text().starts_with("var") => {
                    for d in n.children() {
                        self.declare(d.child(0), env)?;
                    }
                }
                Op::FunctionDeclaration => self.declare(n.child(0), env)?,
                _ => {}
            }
        }
        Ok(())
    }
    pub fn statements(&mut self, block: Expr<'_>, env: &mut Scope) -> Result<Option<Value>> {
        self.declare_block(block, env)?;
        let mut statements = block.children();
        while let Some(n) = statements.next() {
            if let Some(value) = self.statement(n, env)? {
                for remaining in statements {
                    self.skipped(remaining)?
                }
                return Ok(Some(value));
            }
        }
        Ok(None)
    }
}
