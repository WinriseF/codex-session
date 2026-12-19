use super::{
    ast::{Expr, Op},
    eval::{Evaluation, MAX_EXPANSION, Result, Stop},
    values::{Function, Scope, Value},
};
use std::rc::Rc;

impl Evaluation<'_> {
    // Destructured declarations also shadow globals before initialization.
    // Do not evaluate default expressions while collecting binding names.
    fn declare(&mut self, pat: Expr<'_>, env: &mut Scope) -> Result<()> {
        self.enter()?;
        match pat.op() {
            Op::Identifier => {
                env.insert(Rc::from(pat.word()), Value::Unknown);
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
                env.insert(Rc::from(n.word()), value);
            }
            Op::ArrayPattern => {
                if let Value::Array(a) = value {
                    for (i, p) in n.children().enumerate() {
                        if p.op() != Op::Missing {
                            self.assign(p, a.get(i).cloned().unwrap_or(Value::Undefined), env)?;
                        }
                    }
                }
            }
            Op::ObjectPattern => {
                if matches!(value, Value::Object(..) | Value::Tool(..)) {
                    for p in n.children() {
                        if p.op() == Op::Property
                            && let Some(key) = p.child(0).key()
                        {
                            self.assign(p.child(1), value.own(key), env)?;
                        }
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
        let body = n.child(1);
        let result = if body.op() == Op::BlockStatement {
            self.statements(body, &mut local)
        } else {
            self.eval(body, &mut local)
        };
        self.invocation = prior;
        result
    }

    fn statement(&mut self, n: Expr<'_>, env: &mut Scope) -> Result<Value> {
        use Op::*;
        self.enter()?;
        let v = match n.op() {
            VariableDeclaration => {
                for declaration in n.children() {
                    let v = self.eval(declaration.child(1), env)?;
                    self.assign(declaration.child(0), v, env)?;
                }
                Value::Undefined
            }
            ExpressionStatement | ReturnStatement => self.eval(n.child(0), env)?,
            BlockStatement => self.statements(n, env)?,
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
                    Value::Unknown
                } else {
                    let branch = n.child(if test.truthy() { 1 } else { 2 });
                    if branch.op() == Missing {
                        Value::Undefined
                    } else {
                        self.statement(branch, env)?
                    }
                }
            }
            ForOfStatement => {
                if let Value::Array(values) = self.eval(n.child(1), env)? {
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
                        self.declare(pat, &mut local)?;
                        self.assign(pat, v.clone(), &mut local)?;
                        self.statement(n.child(2), &mut local)?;
                    }
                    Value::Undefined
                } else {
                    Value::Unknown
                }
            }
            FunctionDeclaration => {
                if let Some(name) = n.child(0).key() {
                    env.insert(name.into(), self.function(n, env)?);
                }
                Value::Undefined
            }
            _ => Value::Unknown,
        };
        self.depth -= 1;
        Ok(v)
    }

    pub fn statements(&mut self, block: Expr<'_>, env: &mut Scope) -> Result<Value> {
        // Lexical declarations shadow built-ins throughout the containing
        // block, even before the statement initializing the binding.
        for n in block.children() {
            match n.op() {
                Op::VariableDeclaration => {
                    for d in n.children() {
                        self.declare(d.child(0), env)?;
                    }
                }
                Op::FunctionDeclaration => {
                    if let Some(k) = n.child(0).key() {
                        env.insert(Rc::from(k), Value::Unknown);
                    }
                }
                _ => {}
            }
        }
        let mut last = Value::Undefined;
        for n in block.children() {
            last = self.statement(n, env)?;
            if n.op() == Op::ReturnStatement {
                break;
            }
        }
        Ok(last)
    }
}
