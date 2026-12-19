//! Small postorder representation of the static subset of ESTree.
//! The parser supplies UTF-16 offsets. Keep the original source once and
//! translate offsets to byte ranges before taking any slices.
#[cfg(all(feature = "native-js", not(target_arch = "wasm32")))]
mod native;
use super::{state::Request, values::Value};
use std::rc::Rc;

pub type Layout = &'static [(&'static str, &'static [&'static str])];

// The optional JS grammar adapter asks the engine for this layout once.
// Children of a list field are flattened in declaration order.
macro_rules! nodes {
    ($($kind:ident($($field:literal),*)),* $(,)?) => {
        #[derive(PartialEq, Eq, Clone, Copy, Debug)]
        pub(super) enum Op { $($kind),* }
        impl Op {
            const OPS: &'static [Self] = &[$(Self::$kind),*];
            pub const LAYOUT: Layout = &[$((stringify!($kind), &[$($field),*])),*];
        }
    };
}
nodes! {
    Missing(),
    Unsupported(),
    OtherLiteral(),
    Program("body"),
    BlockStatement("body"),
    ExpressionStatement("expression"),
    VariableDeclaration("declarations"),
    VariableDeclarator("id", "init"),
    ReturnStatement("argument"),
    IfStatement("test", "consequent", "alternate"),
    ForOfStatement("left", "right", "body"),
    FunctionDeclaration("id", "body", "params"),
    FunctionExpression("id", "body", "params"),
    ArrowFunctionExpression("id", "body", "params"),
    CallExpression("callee", "arguments"),
    ArrayExpression("elements"),
    ArrayPattern("elements"),
    ObjectExpression("properties"),
    ObjectPattern("properties"),
    Property("key", "value"),
    SpreadElement("argument"),
    RestElement("argument"),
    TaggedTemplateExpression("tag", "quasi"),
    BinaryExpression("left", "right"),
    LogicalExpression("left", "right"),
    AssignmentExpression("left", "right"),
    AssignmentPattern("left", "right"),
    UnaryExpression("argument"),
    ConditionalExpression("test", "consequent", "alternate"),
    MemberExpression("object", "property"),
    AwaitExpression("argument"),
    ChainExpression("expression"),
    ParenthesizedExpression("expression"),
    SequenceExpression("expressions"),
    EmptyStatement(),
    Identifier(),
    Literal(),
    TemplateLiteral(),
    TemplateElement(),
    UpdateExpression("argument"),
}

enum Label {
    Empty,
    Flag(bool),
    Number(f64),
    Text(Rc<str>),
    Template { raw: String, cooked: Option<String> },
}

// Slot 0 denotes a missing child, distinct from a literal null.
struct Node {
    op: Op,
    start: u32,
    end: u32,
    label: Label,
    children: Vec<u32>,
}

pub struct Tree(Vec<Node>);

// Little-endian postorder frames. Each child is consumed by exactly one
// parent, so the adapter never sends references, cycles or shared branches.
struct Frames<'a>(&'a [u8]);
impl<'a> Frames<'a> {
    fn bytes(&mut self, len: usize) -> Option<&'a [u8]> {
        let (bytes, rest) = self.0.split_at_checked(len)?;
        self.0 = rest;
        Some(bytes)
    }
    fn word(&mut self) -> Option<u32> {
        Some(u32::from_le_bytes(self.bytes(4)?.try_into().ok()?))
    }
    fn text(&mut self) -> Option<&'a str> {
        let len = self.word()? as usize;
        std::str::from_utf8(self.bytes(len)?).ok()
    }
    fn tree(&mut self) -> Option<Tree> {
        let mut nodes = Vec::with_capacity((self.0.len() / 16).clamp(1, 2048));
        nodes.push(Node {
            op: Op::Missing,
            start: 0,
            end: 0,
            label: Label::Empty,
            children: vec![],
        });
        let mut stack = Vec::new();
        while !self.0.is_empty() {
            if nodes.len() > 262_144 || stack.len() > 262_144 {
                return None;
            }
            let frame = self.word()?;
            if frame == 0 {
                stack.push(0);
                continue;
            }
            let op = *Op::OPS.get((frame & 255) as usize)?;
            let count = (frame >> 11) as usize;
            let base = stack.len().checked_sub(count)?;
            let start = self.word()?;
            let end = self.word()?;
            let label = match frame >> 8 & 7 {
                0 => Label::Empty,
                1 => Label::Flag(true),
                2 => Label::Flag(false),
                3 => Label::Number(f64::from_le_bytes(self.bytes(8)?.try_into().ok()?)),
                // Tag 5 is a template with identical raw and cooked spelling.
                4 | 5 => Label::Text(self.text()?.into()),
                6 | 7 => Label::Template {
                    raw: self.text()?.to_owned(),
                    cooked: if frame >> 8 & 7 == 6 {
                        Some(self.text()?.to_owned())
                    } else {
                        None
                    },
                },
                _ => return None,
            };
            let children = stack[base..].to_vec();
            stack.truncate(base);
            stack.push(nodes.len() as u32);
            nodes.push(Node {
                op,
                start,
                end,
                label,
                children,
            });
        }
        if stack.len() != 1 || nodes.last()?.op != Op::Program || stack[0] == 0 {
            return None;
        }
        Some(Tree(nodes))
    }
}

impl Request {
    pub fn decode(data: &[u8]) -> Option<Self> {
        let mut input = Frames(data);
        let flags = input.word()?;
        match flags {
            0..=3 => {
                let source = input.text()?;
                if source.len() > 3 * 262_144 {
                    return None;
                }
                Some(Self::Begin(
                    source.to_owned(),
                    input.tree()?,
                    flags & 1 != 0,
                    flags & 2 != 0,
                ))
            }
            4 => Some(Self::Helper(Some(input.tree()?))),
            8 if input.0.is_empty() => Some(Self::Helper(None)),
            16 if input.0.is_empty() => Some(Self::Invalidate),
            32 if input.0.is_empty() => Some(Self::Schema),
            64 if input.0.is_empty() => Some(Self::Failure("EXEC_SYNTAX")),
            128 if input.0.is_empty() => Some(Self::Failure("EXEC_LIMIT")),
            _ => None,
        }
    }
}

pub(super) struct Program {
    pub source: Rc<str>,
    nodes: Vec<Node>,
    offsets: Vec<u32>,
}

impl Tree {
    pub(super) fn program(self, source: Rc<str>) -> Option<Rc<Program>> {
        let nodes = self.0;
        let mut offsets = Vec::new();
        if !source.is_ascii() {
            offsets.reserve(source.len() + 1);
            for (i, c) in source.char_indices() {
                offsets.push(i as u32);
                if c.len_utf16() == 2 {
                    offsets.push(u32::MAX);
                }
            }
            offsets.push(source.len() as u32);
        }
        let units = if offsets.is_empty() {
            source.len()
        } else {
            offsets.len() - 1
        };
        if units > 262_144 {
            return None;
        }
        for n in &nodes {
            if n.start > n.end
                || n.end as usize > units
                || (!offsets.is_empty()
                    && (offsets[n.start as usize] == u32::MAX
                        || offsets[n.end as usize] == u32::MAX))
            {
                return None;
            }
        }
        Some(Rc::new(Program {
            source,
            nodes,
            offsets,
        }))
    }
}

#[derive(Clone, Copy)]
pub(super) struct Expr<'a> {
    pub program: &'a Rc<Program>,
    pub index: usize,
}

impl Program {
    pub fn at(self: &Rc<Self>, index: usize) -> Expr<'_> {
        Expr {
            program: self,
            index,
        }
    }
    pub fn root(self: &Rc<Self>) -> Expr<'_> {
        self.at(self.nodes.len() - 1)
    }
    pub fn all(self: &Rc<Self>) -> impl Iterator<Item = Expr<'_>> {
        (1..self.nodes.len()).map(|i| self.at(i))
    }
    pub fn slice(&self, (a, b): (u32, u32)) -> &str {
        if self.offsets.is_empty() {
            return &self.source[a as usize..b as usize];
        }
        &self.source[self.offsets[a as usize] as usize..self.offsets[b as usize] as usize]
    }
    pub fn helper(self: &Rc<Self>) -> Option<Expr<'_>> {
        let root = self.root();
        let stmt = root.child(0);
        let f = stmt.child(0);
        (root.len() == 1
            && stmt.op() == Op::ExpressionStatement
            && matches!(f.op(), Op::ArrowFunctionExpression | Op::FunctionExpression)
            && !f.flag())
        .then_some(f)
    }
}

impl<'a> Expr<'a> {
    fn node(self) -> &'a Node {
        &self.program.nodes[self.index]
    }
    pub fn op(self) -> Op {
        self.node().op
    }
    pub fn len(self) -> usize {
        self.node().children.len()
    }
    pub fn literal(self) -> Value {
        match &self.node().label {
            Label::Text(s) if !s.contains('\0') => Value::Text(s.clone()),
            Label::Flag(v) => Value::Bool(*v),
            Label::Number(n) => Value::Number(*n),
            Label::Empty if self.op() == Op::Literal => Value::Null,
            _ => Value::Unknown,
        }
    }
    pub fn template(self, tagged: bool) -> Option<&'a str> {
        match &self.node().label {
            Label::Text(s) => Some(s),
            Label::Template { raw, .. } if tagged => Some(raw),
            Label::Template { cooked, .. } => cooked.as_deref(),
            _ => None,
        }
    }
    pub fn word(self) -> &'a str {
        if let Label::Text(s) = &self.node().label {
            s
        } else {
            ""
        }
    }
    pub fn named(self, name: &str) -> bool {
        self.op() == Op::Identifier && self.word() == name
    }
    pub fn flag(self) -> bool {
        matches!(self.node().label, Label::Flag(true))
    }
    pub fn span(self) -> (u32, u32) {
        (self.node().start, self.node().end)
    }
    pub fn text(self) -> &'a str {
        self.program.slice(self.span())
    }
    pub fn child(self, i: usize) -> Self {
        self.program
            .at(self.node().children.get(i).copied().unwrap_or(0) as usize)
    }
    pub fn children(self) -> impl ExactSizeIterator<Item = Self> + 'a {
        self.node()
            .children
            .iter()
            .map(move |&i| self.program.at(i as usize))
    }
    pub fn key(self) -> Option<&'a str> {
        let v = match self.op() {
            Op::Identifier => self.word(),
            Op::Literal if matches!(self.node().label, Label::Text(_)) => self.word(),
            _ => return None,
        };
        (!v.contains('\0')).then_some(v)
    }
    pub fn member(self) -> Option<&'a str> {
        if self.op() != Op::MemberExpression {
            return None;
        }
        let property = self.child(1);
        if self.flag() && property.op() != Op::Literal {
            return None;
        }
        property.key()
    }
    pub fn is_tool(self) -> bool {
        let callee = self.child(0);
        self.op() == Op::CallExpression
            && callee.op() == Op::MemberExpression
            && callee.child(0).named("tools")
    }
}

// Used only when no tool was resolved. Unknown callees, callbacks using
// external bindings and control flow cannot be classified as data-only.
pub(super) fn data_only(n: Expr<'_>, names: &[&str], depth: usize) -> bool {
    use Op::*;
    if depth > 160 {
        return false;
    }
    let check = |node| data_only(node, names, depth + 1);
    match n.op() {
        EmptyStatement | Literal | OtherLiteral => true,
        ExpressionStatement | ChainExpression => check(n.child(0)),
        Identifier => n.word() == "ALL_TOOLS" || names.contains(&n.word()),
        UnaryExpression => n.word() != "delete" && check(n.child(0)),
        MemberExpression => check(n.child(0)) && (!n.flag() || check(n.child(1))),
        VariableDeclaration => n
            .children()
            .all(|d| d.child(1).op() == Missing || check(d.child(1))),
        LogicalExpression | BinaryExpression => n.children().all(check),
        TemplateLiteral => n.children().skip(1).step_by(2).all(check),
        ArrayExpression => n.children().all(|e| e.op() == Missing || check(e)),
        ObjectExpression => n
            .children()
            .all(|p| p.op() == Property && p.word() == "init" && check(p.child(1))),
        CallExpression => {
            let callee = n.child(0);
            if matches!(
                callee.member(),
                Some(
                    "filter"
                        | "find"
                        | "map"
                        | "join"
                        | "split"
                        | "indexOf"
                        | "slice"
                        | "substring"
                        | "trim"
                        | "includes"
                        | "test"
                        | "startsWith"
                        | "endsWith"
                        | "toLowerCase"
                        | "toUpperCase"
                )
            ) && check(callee.child(0))
            {
                return n.children().skip(1).all(|arg| {
                    if arg.op() == ArrowFunctionExpression
                        && arg.children().skip(2).all(|p| p.op() == Identifier)
                    {
                        let params: Vec<_> = arg.children().skip(2).map(|p| p.word()).collect();
                        data_only(arg.child(1), &params, depth + 1)
                    } else {
                        check(arg)
                    }
                });
            }
            if callee.member() == Some("toString") && n.len() == 1 {
                return matches!(
                    callee.child(0).op(),
                    ArrowFunctionExpression | FunctionExpression
                );
            }
            callee.op() == Identifier
                && matches!(callee.word(), "store" | "load" | "text")
                && n.children().skip(1).all(check)
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn begin(text: &str, nodes: &[u32]) -> Vec<u8> {
        let mut bytes = 0u32.to_le_bytes().to_vec();
        bytes.extend((text.len() as u32).to_le_bytes());
        bytes.extend(text.as_bytes());
        bytes.extend(nodes.iter().flat_map(|n| n.to_le_bytes()));
        bytes
    }

    #[test]
    fn frames_reject_incomplete_or_impossible_subtrees() {
        let root = Op::Program as u32;
        for frames in [
            &[root | 1 << 11, 0, 0][..],
            &[root, 0],
            &[root, 0, 0, root, 0, 0],
            &[255, 0, 0],
            &[root | 4 << 8, 0, 0, u32::MAX],
        ] {
            assert!(Request::decode(&begin("", frames)).is_none());
        }
        for (end, valid) in [(1, false), (2, true), (3, false)] {
            let Some(Request::Begin(source, tree, ..)) =
                Request::decode(&begin("🦀", &[root, 0, end]))
            else {
                panic!()
            };
            assert_eq!(tree.program(source.into()).is_some(), valid);
        }
    }
}
