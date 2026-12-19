//! Optional native syntax frontend. Convert Oxc nodes directly to the
//! interpreter's postorder tree. No JSON, source evaluation or external
//! processes participate in the conversion.
use super::{Label, Node, Op, Tree};
use crate::{
    Error,
    audit::exec::{Decoder, Execution, Reply, Request},
    text::units,
};
use oxc_allocator::Allocator;
use oxc_ast::{
    AstKind,
    ast::{FunctionType, ObjectMethodKind},
};
use oxc_ast_visit::Visit;
use oxc_parser::{ParseOptions, Parser};
use oxc_span::{GetSpan, SourceType};

struct Builder<'s> {
    source: &'s str,
    positions: Vec<u32>,
    nodes: Vec<Node>,
    stack: Vec<u32>,
    frames: Vec<usize>,
    holes: usize,
}

fn label(s: &str) -> Label {
    Label::Text(s.into())
}
fn property(computed: bool) -> Label {
    label(if computed { "computed" } else { "init" })
}

impl<'s> Builder<'s> {
    fn new(source: &'s str) -> Self {
        let mut positions = Vec::new();
        if !source.is_ascii() {
            positions.resize(source.len() + 1, 0);
            let mut offset = 0;
            for (i, c) in source.char_indices() {
                positions[i] = offset;
                offset += c.len_utf16() as u32;
            }
            positions[source.len()] = offset;
        }
        Self {
            source,
            positions,
            nodes: vec![Node {
                op: Op::Missing,
                start: 0,
                end: 0,
                label: Label::Empty,
                children: Vec::new(),
            }],
            stack: Vec::new(),
            frames: Vec::new(),
            holes: 0,
        }
    }
    fn position(&self, index: u32) -> u32 {
        if self.positions.is_empty() {
            index
        } else {
            self.positions[index as usize]
        }
    }

    // Oxc visits function parameters before the body, while the shared
    // interpreter addresses the ID and body by fixed positions.
    fn function(children: &mut Vec<u32>, named: bool) {
        let body = children.pop().unwrap_or(0);
        if !named {
            children.insert(0, 0)
        }
        children.insert(1, body);
    }
}

impl<'a> Visit<'a> for Builder<'_> {
    fn enter_node(&mut self, _: AstKind<'a>) {
        self.frames.push(self.stack.len());
    }
    fn leave_node(&mut self, kind: AstKind<'a>) {
        use AstKind::*;
        let start = self.frames.pop().expect("paired AST traversal");
        match kind {
            FormalParameters(_) | FormalParameterRest(_) | Hashbang(_) => return,
            FormalParameter(n) if n.initializer.is_none() => return,
            Elision(_) => {
                self.stack.push(0);
                return;
            }
            _ => {}
        }
        let span = kind.span();
        let mut children = self.stack.split_off(start);
        let empty = Label::Empty;
        let (op, value) = match kind {
            Program(_) => (Op::Program, empty),
            IdentifierReference(n) => (Op::Identifier, label(n.name.as_str())),
            BindingIdentifier(n) => (Op::Identifier, label(n.name.as_str())),
            IdentifierName(n) => (Op::Identifier, label(n.name.as_str())),
            BooleanLiteral(n) => (Op::Literal, Label::Flag(n.value)),
            NullLiteral(_) => (Op::Literal, empty),
            NumericLiteral(n) => (Op::Literal, Label::Number(n.value)),
            BigIntLiteral(_) | RegExpLiteral(_) => (Op::OtherLiteral, empty),
            StringLiteral(n) => {
                if self.holes > 0 {
                    let raw = &self.source[span.start as usize..span.end as usize];
                    self.holes = self
                        .holes
                        .saturating_sub(raw.bytes().filter(|b| *b == 0).count());
                }
                match n.value.as_str() {
                    Some(text) => (Op::Literal, label(text)),
                    None => (Op::OtherLiteral, empty),
                }
            }
            Directive(_) | ExpressionStatement(_) => (Op::ExpressionStatement, empty),
            FunctionBody(_) | BlockStatement(_) => (Op::BlockStatement, empty),
            EmptyStatement(_) => (Op::EmptyStatement, empty),
            VariableDeclaration(_) => (Op::VariableDeclaration, empty),
            VariableDeclarator(_) => (Op::VariableDeclarator, empty),
            ReturnStatement(_) => (Op::ReturnStatement, empty),
            IfStatement(_) => (Op::IfStatement, empty),
            ForOfStatement(_) => (Op::ForOfStatement, empty),
            Function(n) => {
                Self::function(&mut children, n.id.is_some());
                let op = if n.r#type == FunctionType::FunctionDeclaration {
                    Op::FunctionDeclaration
                } else {
                    Op::FunctionExpression
                };
                (op, Label::Flag(n.generator))
            }
            ArrowFunctionExpression(_) => {
                Self::function(&mut children, false);
                (Op::ArrowFunctionExpression, empty)
            }
            CallExpression(_) => (Op::CallExpression, empty),
            ArrayExpression(_) => (Op::ArrayExpression, empty),
            ArrayPattern(_) | ArrayAssignmentTarget(_) => (Op::ArrayPattern, empty),
            ObjectExpression(_) => (Op::ObjectExpression, empty),
            ObjectPattern(_) | ObjectAssignmentTarget(_) => (Op::ObjectPattern, empty),
            ObjectProperty(n) => (Op::Property, property(n.key.is_computed())),
            BindingProperty(n) => (Op::Property, property(n.key.is_computed())),
            ObjectMethodProperty(n) => (
                Op::Property,
                match n.kind {
                    ObjectMethodKind::Method => property(n.key.is_computed()),
                    ObjectMethodKind::Get => label("get"),
                    ObjectMethodKind::Set => label("set"),
                },
            ),
            AssignmentTargetPropertyProperty(n) => (Op::Property, property(n.name.is_computed())),
            AssignmentTargetPropertyIdentifier(n) => {
                if n.init.is_some() {
                    let key = children[0];
                    let assignment = Node {
                        op: Op::AssignmentPattern,
                        start: self.position(span.start),
                        end: self.position(span.end),
                        label: Label::Empty,
                        children,
                    };
                    children = vec![key, self.nodes.len() as u32];
                    self.nodes.push(assignment);
                } else {
                    children.push(children[0])
                }
                (Op::Property, property(false))
            }
            SpreadElement(_) => (Op::SpreadElement, empty),
            BindingRestElement(_) | AssignmentTargetRest(_) => (Op::RestElement, empty),
            TaggedTemplateExpression(_) => (Op::TaggedTemplateExpression, empty),
            BinaryExpression(n) => (Op::BinaryExpression, label(n.operator.as_str())),
            LogicalExpression(n) => (Op::LogicalExpression, label(n.operator.as_str())),
            AssignmentExpression(n) => (Op::AssignmentExpression, label(n.operator.as_str())),
            AssignmentPattern(_) | FormalParameter(_) | AssignmentTargetWithDefault(_) => {
                (Op::AssignmentPattern, empty)
            }
            UpdateExpression(n) => (Op::UpdateExpression, label(n.operator.as_str())),
            UnaryExpression(n) => (Op::UnaryExpression, label(n.operator.as_str())),
            ConditionalExpression(_) => (Op::ConditionalExpression, empty),
            StaticMemberExpression(_) => (Op::MemberExpression, Label::Flag(false)),
            ComputedMemberExpression(_) => (Op::MemberExpression, Label::Flag(true)),
            AwaitExpression(_) => (Op::AwaitExpression, empty),
            ChainExpression(_) => (Op::ChainExpression, empty),
            SequenceExpression(_) => (Op::SequenceExpression, empty),
            TemplateElement(n) => {
                let raw = n.value.raw.as_str();
                let cooked = n.value.cooked.and_then(|v| v.as_str());
                let data = if cooked == Some(raw) {
                    label(raw)
                } else {
                    Label::Template {
                        raw: raw.into(),
                        cooked: cooked.map(str::to_owned),
                    }
                };
                (Op::TemplateElement, data)
            }
            TemplateLiteral(n) => {
                // The visitor groups quasis first. Restore physical order
                // before evaluating substitutions and String.raw tags.
                if !n.expressions.is_empty() {
                    let terms = children.split_off(n.quasis.len());
                    let mut ordered = Vec::with_capacity(children.len() + terms.len());
                    for (i, quasi) in children.into_iter().enumerate() {
                        ordered.push(quasi);
                        if let Some(expr) = terms.get(i) {
                            ordered.push(*expr)
                        }
                    }
                    children = ordered;
                }
                (Op::TemplateLiteral, empty)
            }
            // Keep inner sites of unsupported nodes for diagnostics. Never
            // traverse them as executable statements in the interpreter.
            _ => (Op::Unsupported, empty),
        };
        let node = Node {
            op,
            start: self.position(span.start),
            end: self.position(span.end),
            label: value,
            children,
        };
        self.stack.push(self.nodes.len() as u32);
        self.nodes.push(node);
    }
}

// Charge all punctuation, even inside strings, before entering the
// recursive grammar. Include prefix words that can stack without symbols.
fn pressure(source: &str) -> Option<usize> {
    if units(source) > 262_144 {
        return None;
    }
    let punctuation = source.bytes().filter(u8::is_ascii_punctuation).count();
    let words = source
        .split(|c: char| !c.is_ascii_alphabetic())
        .filter(|s| {
            matches!(
                *s,
                "new"
                    | "typeof"
                    | "void"
                    | "delete"
                    | "await"
                    | "yield"
                    | "return"
                    | "do"
                    | "else"
                    | "in"
                    | "instanceof"
            )
        })
        .count();
    let level = punctuation + words;
    (level <= 8192).then_some(level)
}

fn syntax(source: &str, helper: bool) -> Result<Tree, &'static str> {
    let level = pressure(source).ok_or("EXEC_LIMIT")?;
    let reserve = (512 << 10) + level * (8 << 10);
    stacker::maybe_grow(reserve, reserve.max(2 << 20), || {
        let allocator = Allocator::default();
        let parsed = Parser::new(&allocator, source, SourceType::mjs())
            .with_options(ParseOptions {
                preserve_parens: false,
                ..ParseOptions::default()
            })
            .parse();
        if parsed.fatal_error || !parsed.diagnostics.is_empty() {
            return Err("EXEC_SYNTAX");
        }
        let mut writer = Builder::new(source);
        if helper {
            writer.holes = source.bytes().filter(|b| *b == 0).count()
        }
        writer.visit_program(&parsed.program);
        if writer.holes != 0 || writer.stack.len() != 1 {
            return Err("EXEC_SYNTAX");
        }
        if writer.nodes.len() > 262_145 {
            return Err("EXEC_LIMIT");
        }
        Ok(Tree(writer.nodes))
    })
}

impl Decoder {
    /// Use the native module parser for both the recorded source and helper
    /// expressions requested by the interpreter. No program is evaluated.
    pub fn native(
        &mut self,
        source: &str,
        diagnostics: bool,
        provisional: bool,
    ) -> Result<Execution, Error> {
        self.native_at(source, diagnostics, provisional, 0)
    }

    pub fn native_at(
        &mut self,
        source: &str,
        diagnostics: bool,
        provisional: bool,
        sequence: u32,
    ) -> Result<Execution, Error> {
        let mut request = match syntax(source, false) {
            Ok(tree) => Request::Begin(source.to_owned(), tree, diagnostics, provisional),
            Err(code) => {
                if code == "EXEC_LIMIT" && !provisional && source.contains("store") {
                    self.request(Request::Invalidate)?;
                }
                Request::Failure(code)
            }
        };
        loop {
            match self.request_at(request, sequence)? {
                Reply::Done(exec) => return Ok(exec),
                Reply::Parse { parse } => {
                    request = Request::Helper(syntax(&format!("({parse}\n)"), true).ok())
                }
                _ => return Err(Error::Limit),
            }
        }
    }
}
