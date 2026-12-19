//! Process evidence from structured fields and narrowly scoped output
//! headers. A command's own output is never traversed as a batch of tools.
use super::{document::Value, handles::Id, tools::Status};
use crate::{
    MAX_SAFE,
    text::{space, units},
    timeline::activity::output::{exit_text, header, running},
};
use indexmap::IndexSet;
use std::borrow::Cow;

fn valid(id: &str) -> bool {
    !id.is_empty() && !matches!(id, "null" | "undefined") && units(id) <= 256
}

#[derive(Default)]
pub(crate) struct Sessions {
    ids: IndexSet<String>,
    seen: usize,
}

impl Sessions {
    fn collect(&mut self, item: &Value<'_>, depth: usize) {
        self.seen += 1;
        let process = item["chunk_id"].text().is_some()
            && (!item["output"].missing() || !item["wall_time_seconds"].missing());
        let id = &item["session_id"];
        if (depth == 0 || process)
            && (id.text().is_some_and(valid)
                || id
                    .finite()
                    .is_some_and(|n| n.fract() == 0. && n.abs() <= MAX_SAFE as f64))
            && let Some(id) = id.identifier()
        {
            self.ids.insert(id);
        }
        if process || depth == 3 {
            return;
        }
        if let Some(map) = item.object() {
            for (key, child) in map {
                if self.seen >= 512 {
                    break;
                }
                if !matches!(key.as_ref(), "output" | "metadata") {
                    self.collect(child, depth + 1)
                }
            }
        } else if let Some(items) = item.array() {
            for child in items {
                if self.seen >= 512 {
                    break;
                }
                self.collect(child, depth + 1)
            }
        }
    }
    pub fn line(&mut self, line: &str) {
        if self.seen >= 512 || units(line) > 256 * 1024 {
            return;
        }
        if let Some(value) = Value::parse(line) {
            let items = value.array().unwrap_or(std::slice::from_ref(&value));
            for item in items {
                self.collect(item, 0);
                if self.ids.len() > 128 || self.seen >= 512 {
                    self.seen = 512;
                    self.ids.clear();
                    return;
                }
            }
        }
    }
    pub fn finish(self) -> Vec<String> {
        self.ids.into_iter().collect()
    }
}

fn digits(text: &str, max: usize) -> bool {
    !text.is_empty() && text.len() <= max && text.bytes().all(|b| b.is_ascii_digit())
}

pub(crate) fn printed_alias(text: &str, alias: &str, numeric: bool) -> Option<String> {
    let last = text
        .trim_end_matches(space)
        .rsplit('\n')
        .next()?
        .trim_matches(space);
    match alias {
        "number" | "outputThenId" if alias == "number" || numeric => {
            digits(last, 15).then(|| last.into())
        }
        "id" | "sid" => {
            let quoted = last
                .strip_prefix('{')?
                .strip_suffix('}')?
                .trim_matches(space);
            let id = quoted
                .strip_prefix(if alias == "id" { "\"id\"" } else { "\"sid\"" })?
                .trim_start_matches(space)
                .strip_prefix(':')?
                .trim_matches(space);
            (digits(id, 16) && id.parse::<u64>().ok()? <= MAX_SAFE).then(|| id.into())
        }
        _ => None,
    }
}

#[derive(Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Identifiers {
    pub session_id: Option<String>,
    pub cell_id: Option<String>,
    pub sessions: Vec<String>,
}
impl Identifiers {
    pub fn structured(p: &Value<'_>) -> Self {
        Self {
            session_id: Id::document(&p["session_id"])
                .aliases(Id::document(&p["sessionId"]))
                .known(),
            cell_id: Id::document(&p["cell_id"])
                .aliases(Id::document(&p["cellId"]))
                .known(),
            sessions: Vec::new(),
        }
    }
    pub fn printed(body: &str, alias: Option<&str>, numeric: bool) -> Self {
        let (mut session, mut cell) = (None, None);
        let mut batch = Sessions::default();
        for (i, line) in body.split('\n').enumerate() {
            let start = line.trim_start_matches([' ', '\t']);
            if session.is_none() && start.starts_with(['s', 'S', 'p', 'P']) {
                session = header(start, false)
            }
            if cell.is_none() && start.starts_with(['s', 'S', 'c', 'C', '{']) {
                cell = header(start, true)
            }
            if i < 256
                && line.trim_start_matches(space).starts_with(['[', '{'])
                && line.contains("\"session_id\"")
            {
                batch.line(line);
            }
        }
        let sessions = batch.finish();
        let session_id = session
            .or_else(|| (sessions.len() == 1).then(|| sessions[0].as_str()))
            .filter(|s| valid(s))
            .map(str::to_owned)
            .or_else(|| alias.and_then(|name| printed_alias(body, name, numeric)));
        Self {
            session_id,
            cell_id: cell.filter(|s| valid(s)).map(str::to_owned),
            sessions,
        }
    }
}

fn ansi_end(s: &str) -> Option<usize> {
    if let Some(rest) = s.strip_prefix("\x1b]") {
        let end = memchr::memchr2(7, 27, rest.as_bytes())?;
        return if rest.as_bytes()[end] == 7 {
            Some(end + 3)
        } else if rest[end..].starts_with("\x1b\\") {
            Some(end + 4)
        } else {
            None
        };
    }
    let rest = s
        .strip_prefix("\x1b[")
        .or_else(|| s.strip_prefix('\u{9b}'))?;
    let code = rest
        .trim_start_matches(|c| ('0'..='?').contains(&c))
        .trim_start_matches(|c| (' '..='/').contains(&c));
    code.starts_with(|c| ('@'..='~').contains(&c))
        .then_some(s.len() - code.len() + 1)
}
fn strip_ansi(value: Cow<'_, str>) -> Cow<'_, str> {
    let mut last = 0;
    let mut out = String::new();
    for i in memchr::memchr2_iter(27, 0xc2, value.as_bytes()) {
        if i < last {
            continue;
        }
        if let Some(n) = ansi_end(&value[i..]) {
            out.push_str(&value[last..i]);
            last = i + n;
        }
    }
    if last == 0 {
        return value;
    }
    out.push_str(&value[last..]);
    Cow::Owned(out)
}

fn word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}
fn starts_with_word(body: &str, token: &str) -> bool {
    body.get(..token.len())
        .is_some_and(|v| v.eq_ignore_ascii_case(token))
        && !body.as_bytes().get(token.len()).is_some_and(|&b| word(b))
}

fn text_status(body: &str) -> Status {
    if starts_with_word(body, "error")
        || starts_with_word(body, "failed")
        || body.split('\n').skip(1).any(|line| {
            line.get(..6)
                .is_some_and(|s| s.eq_ignore_ascii_case("error:"))
                || line
                    .get(..7)
                    .is_some_and(|s| s.eq_ignore_ascii_case("failed:"))
        })
    {
        return Status::Failed;
    }
    if body.match_indices(['c', 'C', 's', 'S']).any(|(i, _)| {
        (i == 0 || !word(body.as_bytes()[i - 1]))
            && (starts_with_word(&body[i..], "script completed")
                || starts_with_word(&body[i..], "completed successfully"))
    }) {
        Status::Completed
    } else {
        Status::Unknown
    }
}

const LIMIT: usize = 300_000;
const NOTE: &str = "\n... 批次输出过长，已截断";
fn prefix(text: &str) -> Option<usize> {
    if text.len() <= LIMIT {
        return None;
    }
    let mut n = 0;
    for (i, c) in text.char_indices() {
        n += c.len_utf16();
        if n > LIMIT {
            return Some(i);
        }
    }
    None
}
pub(crate) fn append(output: &mut String, next: &str) {
    if next.is_empty() {
        return;
    }
    if !output.is_empty() {
        output.push('\n')
    }
    output.push_str(next);
    if let Some(length) = prefix(output) {
        output.truncate(length);
        output.push_str(NOTE);
    }
}

pub(crate) struct ResultData {
    pub output: String,
    pub status: Status,
    pub exit_code: Option<f64>,
    pub ids: Identifiers,
}

// Structured failures and exits take precedence over retained handles
// and phrases copied from a previous command in the output.
pub(crate) fn explicit_status(
    error: Option<bool>,
    success: Option<bool>,
    exit_code: Option<f64>,
    status: Option<&str>,
) -> Option<Status> {
    if error == Some(true) || success == Some(false) {
        return Some(Status::Failed);
    }
    if let Some(code) = exit_code {
        return Some(if code == 0. {
            Status::Completed
        } else {
            Status::Failed
        });
    }
    match status?.to_ascii_lowercase().as_str() {
        "failed" | "error" => Some(Status::Failed),
        "interrupted" | "cancelled" | "canceled" => Some(Status::Interrupted),
        "running" | "pending" => Some(Status::Running),
        "completed" | "success" => Some(Status::Completed),
        _ => None,
    }
}

pub(crate) fn parse(payload: &Value<'_>, alias: Option<&str>, keep: bool) -> ResultData {
    let value = if payload["output"].missing() {
        payload["result"].or(payload)
    } else {
        payload
    };
    let text = strip_ansi(value.extract());
    let items = [
        payload,
        value,
        &value["output"],
        &value["result"],
        &value["data"],
    ];
    let error = items
        .iter()
        .find_map(|item| item["is_error"].bool().or_else(|| item["isError"].bool()));
    let success = items.iter().find_map(|item| item["success"].bool());
    let exit_code = items
        .iter()
        .find_map(|item| {
            item["exit_code"]
                .finite()
                .or_else(|| item["exitCode"].finite())
        })
        .or_else(|| {
            exit_text(&text)?
                .parse::<f64>()
                .ok()
                .filter(|n| n.is_finite())
        });
    let numeric = alias == Some("outputThenId")
        && value["output"].or(value).array().is_some_and(|blocks| {
            blocks.len() == 3
                && blocks[0].extract().starts_with("Script completed")
                && digits(blocks[2].extract().trim_matches(space), 15)
        });
    let mut ids = Identifiers::printed(&text, alias, numeric);
    let mut explicit = None;
    let mut session = None;
    let mut cell = None;
    for item in items {
        if explicit.is_none() {
            explicit = item["status"].text().filter(|s| !s.is_empty())
        }
        let found = Identifiers::structured(item);
        session = session.or(found.session_id.filter(|s| !s.is_empty()));
        cell = cell.or(found.cell_id.filter(|s| !s.is_empty()));
    }
    ids.session_id = session.or(ids.session_id);
    ids.cell_id = cell.or(ids.cell_id);
    let status = explicit_status(error, success, exit_code, explicit).unwrap_or_else(|| {
        if ids.session_id.is_some() || ids.cell_id.is_some() || running(&text) {
            Status::Running
        } else if success == Some(true) {
            Status::Completed
        } else {
            text_status(&text)
        }
    });
    let output = if !keep {
        String::new()
    } else if let Some(end) = prefix(&text) {
        format!("{}{NOTE}", &text[..end])
    } else {
        text.into_owned()
    };
    ResultData {
        output,
        status,
        exit_code,
        ids,
    }
}

pub(crate) fn event_status(payload: &Value<'_>) -> Status {
    let success = payload["exit_code"]
        .finite()
        .or_else(|| payload["exitCode"].finite())
        .map(|code| code == 0.)
        .or_else(|| payload["success"].bool());
    match success {
        Some(true) => Status::Completed,
        Some(false) => Status::Failed,
        None => parse(payload, None, false).status,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ids_use_a_bounded_process_envelope() {
        let s = r#"[{"result":{"chunk_id":"a","session_id":17,"output":{"session_id":123}}},{"metadata":{"session_id":55},"session_id":"pty:02"},{"session_id":9007199254740992}]"#;
        let ids = Identifiers::printed(s, None, false);
        assert_eq!(ids.sessions, ["17", "pty:02"]);
        assert_eq!(ids.session_id, None);
        let a = Identifiers::printed("session id null\n123", Some("outputThenId"), false);
        assert_eq!(a.session_id, None);
        let b = Identifiers::printed("text\n { \"sid\": 0003 } ", Some("sid"), false);
        assert_eq!(b.session_id.as_deref(), Some("0003"));
        let deep = format!("[{},{{\"session_id\":7}}]", vec!["0"; 512].join(","));
        let large = Identifiers::printed(&deep, None, false);
        assert!(large.sessions.is_empty());
    }
    #[test]
    fn structured_outcomes_and_ansi() {
        let p=Value::parse(r#"{"success":true,"output":"\u001b[1mProcess running with session ID 42\u001b[m\nexited with code:-3"}"#).unwrap();
        let result = parse(&p, None, true);
        assert_eq!(result.status, Status::Failed);
        assert_eq!(result.ids.session_id.as_deref(), Some("42"));
        assert_eq!(result.exit_code, Some(-3.));
        assert_eq!(
            result.output,
            "Process running with session ID 42\nexited with code:-3"
        );
        assert_eq!(event_status(&p), Status::Completed);
    }
}
