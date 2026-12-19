//! Each host exchange returns a bounded run of completed analyses followed
//! by at most one grammar request. Top-level scripts already exist in JS.
use crate::{detail::Task, write_json};
use codex_session_core::{
    Error,
    audit::command::shell::{Batch, Input, Step, Syntax},
};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Control {
    Add(Vec<Input>),
    Next,
    Parsed(Syntax),
}
pub fn handle(
    batch: &mut Batch,
    mut detail: Option<&mut Task>,
    request: Control,
    out: &mut Vec<u8>,
) -> Result<(), Error> {
    let mut syntax = match request {
        Control::Add(rows) => {
            if detail.is_some() {
                return Err(Error::Limit);
            }
            for row in rows {
                batch.push(row)?
            }
            return Ok(());
        }
        Control::Next => None,
        Control::Parsed(tree) => Some(tree),
    };
    out.extend_from_slice(br#"{"items":["#);
    let paths_only = detail.as_ref().is_some_and(|task| task.paths_only);
    let mut count = 0;
    loop {
        let step = if let Some(task) = detail.as_mut() {
            task.shell_step(syntax.take())?
        } else {
            batch.step(syntax.take())?
        };
        match step {
            Step::Parse {
                source,
                dialect,
                nested,
            } => {
                out.extend_from_slice(br#"],"parse":"#);
                write_json(out, &(dialect, (nested || paths_only).then_some(source)));
                out.push(b'}');
                return Ok(());
            }
            Step::Ready(analysis) => {
                if !paths_only {
                    if count > 0 {
                        out.push(b',')
                    }
                    write_json(out, &analysis);
                }
                count += 1;
                if count == 128 || out.len() >= 512 * 1024 {
                    out.extend_from_slice(b"]}");
                    return Ok(());
                }
            }
            Step::End => {
                out.extend_from_slice(br#"],"done":true}"#);
                return Ok(());
            }
        }
    }
}
