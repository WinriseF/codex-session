use super::{Bridge, Mode, respond};
use codex_session_core::{Error, database::Filter};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Command {
    Commit {
        source_id: String,
        size_bytes: Option<u64>,
    },
    Discard,
    Remove(String),
    Query(Filter),
    Ranking {
        filter: Filter,
        offset: usize,
        limit: usize,
    },
    Detail {
        source_id: String,
        offset: usize,
        limit: usize,
    },
}

#[unsafe(no_mangle)]
pub extern "C" fn database_v1(len: usize) -> i32 {
    respond(|bridge| bridge.command(len))
}

impl Bridge {
    fn command(&mut self, len: usize) -> Result<(), Error> {
        let bytes = self.input.get(..len).ok_or(Error::Limit)?;
        let command: Command = serde_json::from_slice(bytes).map_err(|_| Error::Limit)?;
        self.output.clear();
        let db = &mut self.database;
        let out = &mut self.output;
        match command {
            Command::Commit {
                source_id,
                size_bytes,
            } => {
                let Some(Mode::Summary(analyzer)) = self.task.take() else {
                    return Err(Error::Limit);
                };
                // Move the parsed vectors directly into the store. No JSON on import.
                db.insert(source_id, size_bytes, analyzer.finish()?)?;
            }
            Command::Discard => self.task = None,
            Command::Remove(id) => serde_json::to_writer(out, &db.remove(&id)).unwrap(),
            Command::Query(filter) => serde_json::to_writer(out, &db.query(&filter)?).unwrap(),
            Command::Ranking {
                filter,
                offset,
                limit,
            } => {
                if limit > 1000 {
                    return Err(Error::Limit);
                }
                serde_json::to_writer(out, &db.ranking(&filter, offset, limit)).unwrap();
            }
            Command::Detail {
                source_id,
                offset,
                limit,
            } => {
                if limit > 1000 {
                    return Err(Error::Limit);
                }
                serde_json::to_writer(out, &db.detail(&source_id, offset, limit)).unwrap();
            }
        }
        Ok(())
    }
}
