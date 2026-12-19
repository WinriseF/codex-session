//! Compare synthetic grammar fixtures only. Reads JSON on stdin, never
//! executes, evaluates or resolves a supplied command or file name.
use codex_session_native::shell::{Input, analyze};
use std::{error::Error, io};
use tree_sitter::Parser;

fn main() -> Result<(), Box<dyn Error>> {
    let examples: Vec<(String, String)> = serde_json::from_reader(io::stdin().lock())?;
    let mut trees = Vec::new();
    let mut scripts = Vec::new();
    let mut parser = Parser::new();
    for (i, (grammar, source)) in examples.into_iter().enumerate() {
        let (language, hint) = match grammar.as_str() {
            "bash" => (tree_sitter_bash::LANGUAGE, "bash"),
            "batch" => (tree_sitter_batch::LANGUAGE, "cmd"),
            "pwsh" => (tree_sitter_pwsh::LANGUAGE, "powershell"),
            _ => return Err("Unsupported grammar".into()),
        };
        parser.set_language(&language.into())?;
        let tree = parser
            .parse_utf16_le(source.encode_utf16().collect::<Vec<_>>(), None)
            .ok_or("No tree")?;
        let mut pending = vec![tree.root_node()];
        let mut rows = vec![];
        while let Some(node) = pending.pop() {
            rows.push((
                node.kind(),
                node.start_byte() / 2,
                node.end_byte() / 2,
                node.child_count(),
                node.is_missing(),
                node.has_error(),
            ));
            pending.extend(node.children(&mut node.walk()));
        }
        trees.push(rows);
        scripts.push(Input {
            id: i.to_string(),
            source: source.into(),
            hint: Some(hint.into()),
            argv: None,
            direct: false,
        });
    }
    let commands = analyze(scripts)?;
    serde_json::to_writer(io::stdout().lock(), &(trees, commands))?;
    Ok(())
}
