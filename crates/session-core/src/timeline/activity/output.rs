//! Read evidence from bounded, validated result fields. A process handle is
//! meaningful only in a recognized header or a proven static projection.
use super::{Event, projection::Host};
use crate::{
    audit::{handles::Id, results::explicit_status, tools::Status},
    reader::FieldValue,
};
use memchr::memchr2_iter;

use crate::text::space;
fn strip<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    s.get(..prefix.len())?
        .eq_ignore_ascii_case(prefix)
        .then(|| &s[prefix.len()..])
}
fn after_space(s: &str) -> Option<&str> {
    let rest = s.trim_start_matches(space);
    (rest.len() != s.len()).then_some(rest)
}
fn wall(s: &str) -> Option<f64> {
    let rest = strip(s, "Wall time")?;
    let rest = if let Some(t) = rest.trim_start_matches(space).strip_prefix(':') {
        after_space(t)?
    } else {
        after_space(rest)?
    };
    let digits = |t: &str| t.bytes().take_while(u8::is_ascii_digit).count();
    let mut n = digits(rest);
    if n == 0 {
        return None;
    }
    if let Some(decimal) = rest[n..].strip_prefix('.') {
        let m = digits(decimal);
        if m == 0 {
            return None;
        }
        n += m + 1;
    }
    let tail = strip(after_space(&rest[n..])?, "second")?;
    let tail = strip(tail, "s").unwrap_or(tail);
    if tail
        .as_bytes()
        .first()
        .is_some_and(|c| c.is_ascii_alphanumeric() || *c == b'_')
    {
        return None;
    }
    rest[..n].parse().ok()
}

pub(crate) fn header(line: &str, cell: bool) -> Option<&str> {
    let prefix = if cell {
        "Script running with "
    } else {
        "Process running with "
    };
    let s = strip(line, prefix)
        .or_else(|| {
            if !cell {
                return None;
            }
            line.strip_prefix('{')?
                .trim_start_matches([' ', '\t'])
                .strip_prefix('"')
        })
        .unwrap_or(line);
    let key = strip(s, if cell { "cell" } else { "session" })?;
    let tail = strip(key.strip_prefix(['_', ' '])?, "id")?;
    let value = tail.trim_start_matches(['"', '\'', '=', ':', ' ', '\t']);
    if tail.len() == value.len() {
        return None;
    }
    let token = |c: u8| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b'-');
    let mut n = 0;
    for (i, c) in value.bytes().enumerate() {
        if !token(c)
            && !(c == b':' && i > 0 && value.as_bytes().get(i + 1).is_some_and(|b| token(*b)))
        {
            break;
        }
        n += 1;
    }
    (n > 0).then(|| &value[..n])
}
fn valid(value: &&str) -> bool {
    value.len() <= 256 && !matches!(*value, "null" | "undefined")
}

// Free-form text after the output delimiter cannot supply runner headers.
// Script result objects and proven aliases are checked separately.
pub(crate) fn envelope(text: &str) -> &str {
    let script = crate::audit::results::script_wrapper(text);
    let mut offset = 0;
    for line in text.split_inclusive('\n') {
        let label = line.trim();
        // Older script wrappers may omit the delimiter. Keep their
        // initial timing line, but never parse printed text as a header.
        if label.eq_ignore_ascii_case("Output:")
            || label.eq_ignore_ascii_case("Final output:")
            || (script && offset > 0 && strip(label, "Wall time").is_none())
        {
            return &text[..offset];
        }
        offset += line.len();
    }
    text
}

pub(crate) fn exit_text(s: &str) -> Option<&str> {
    s.lines().find_map(|line| {
        let line = line
            .split_once(r"\n")
            .map_or(line, |(header, _)| header)
            .trim();
        let rest = strip(strip(line, "Process ").unwrap_or(line), "exit")?;
        let rest = strip(rest, "_code")
            .or_else(|| strip(rest, " code"))
            .or_else(|| strip(rest, "ed with code"))?;
        let code = rest.trim_start_matches(|c| space(c) || matches!(c, '"' | '\'' | '=' | ':'));
        if code.len() == rest.len() {
            return None;
        }
        let digits = code.strip_prefix('-').unwrap_or(code);
        let n = digits.bytes().take_while(u8::is_ascii_digit).count();
        (n != 0 && n == digits.len()).then_some(code)
    })
}
fn exited(s: &str) -> bool {
    exit_text(s).is_some()
}
pub(crate) fn running(s: &str) -> bool {
    memchr2_iter(b'r', b'R', s.as_bytes()).any(|i| {
        i >= 7
            && strip(&s[i..], "running").is_some()
            && (s[..i]
                .get(i - 7..)
                .is_some_and(|p| p.eq_ignore_ascii_case("script "))
                || (i >= 8
                    && s[..i]
                        .get(i - 8..)
                        .is_some_and(|p| p.eq_ignore_ascii_case("process "))))
    })
}

fn id(data: &FieldValue, key: &str, alternative: &str) -> Option<String> {
    let value = |k: &str| match data.get(k) {
        None => Id::Missing,
        Some(FieldValue::Scalar(v)) => Id::json(Some(v)),
        _ => Id::Invalid,
    };
    value(key).aliases(value(alternative)).known()
}

pub(super) fn observe(e: &mut Event, host: &mut Host, p: &FieldValue) {
    let out = if p["output"].is_null() {
        &p["result"]
    } else {
        &p["output"]
    };
    let text = out
        .as_str()
        .or_else(|| out["text"].as_str())
        .or_else(|| out["output"].as_str())
        .unwrap_or_default();
    let headers = envelope(text);
    let (sessions, printed, printed_exit) = crate::audit::results::Sessions::scan(text, headers);
    let text = headers;
    let mut seconds = [p, out, &out["data"], &out["result"], &out["output"]]
        .into_iter()
        .find_map(|o| {
            let v = if o["wall_time_seconds"].is_null() {
                &o["wallTimeSeconds"]
            } else {
                &o["wall_time_seconds"]
            };
            super::projection::positive(v)
        });
    let mut cell = None;
    let mut session = None;
    // Apply the same bounded envelope rules as the detail reader. Keep
    // ordered IDs in the native event, not copies of potentially huge lines.
    let mut offset = 0;
    for line in text.split('\n') {
        if seconds.is_none() && matches!(line.as_bytes().first(), Some(b'w' | b'W')) {
            // Whitespace between the label, number and unit may include
            // a newline. Only the label must begin on a physical text line.
            seconds = wall(&text[offset..])
        }
        offset += line.len() + 1;
        let trimmed = line.trim_start_matches([' ', '\t']);
        match trimmed.as_bytes().first() {
            Some(b'c' | b'C' | b'{' | b's' | b'S') if cell.is_none() => {
                cell = header(trimmed, true)
            }
            _ => {}
        }
        if matches!(trimmed.as_bytes().first(), Some(b'p' | b'P' | b's' | b'S'))
            && session.is_none()
        {
            session = header(trimmed, false)
        }
    }
    // Wait for the physical call before using JSON printed by a script.
    let wrapper = crate::audit::results::script_status(headers);
    e.binding.wrapper = wrapper.is_some();
    e.binding.terminal_cell = wrapper.is_some_and(|s| s != Status::Running);
    e.duration = seconds
        .map(|s| s * 1000.)
        .filter(|n| (0.0..=crate::MAX_SAFE as f64).contains(n));
    e.handle = id(p, "session_id", "sessionId")
        .or_else(|| id(out, "session_id", "sessionId"))
        .map(|s| format!("session:{s}"));
    e.cell = id(p, "cell_id", "cellId")
        .or_else(|| id(out, "cell_id", "cellId"))
        .or_else(|| cell.filter(valid).map(str::to_owned))
        .map(|s| format!("cell:{s}"));
    if e.handle.is_none()
        && let Some(s) = session.filter(valid)
    {
        e.handle = Some(format!("session:{s}"))
    }
    e.sessions = sessions
        .into_iter()
        .map(|s| format!("session:{s}"))
        .collect();
    if e.handle.is_none()
        && let Some(last) = printed.trim_end_matches(space).rsplit('\n').next()
    {
        let last = last.trim_matches(space);
        if (last.len() <= 15 && !last.is_empty() && last.bytes().all(|c| c.is_ascii_digit()))
            || (last.starts_with('{')
                && last.ends_with('}')
                && (last.contains("\"id\"") || last.contains("\"sid\"")))
        {
            host.tail = Some(last.to_owned());
            host.numeric = out.get("_numericTail").is_some() && out.get("_truncated").is_none();
        }
    }
    let items = [p, out];
    let status = explicit_status(
        items.iter().find_map(|item| {
            item["is_error"]
                .as_bool()
                .or_else(|| item["isError"].as_bool())
        }),
        items.iter().find_map(|item| item["success"].as_bool()),
        items.iter().find_map(|item| {
            item["exit_code"]
                .as_number()
                .or_else(|| item["exitCode"].as_number())
        }),
        items
            .iter()
            .find_map(|item| item["status"].as_str().filter(|s| !s.is_empty())),
    );
    let eligible = matches!(status, None | Some(Status::Running));
    e.binding.terminal_process = !eligible || (status.is_none() && exited(text));
    // A yielded script proves the cell can be waited on, not that its
    // command has a live stdin session.
    e.running = eligible
        && (e.handle.is_some()
            || status == Some(Status::Running)
            || (!e.binding.wrapper && (e.cell.is_some() || running(text))));
    // The host may supply an alias or a detail-only process ID after the
    // projection. Explicit exits still override any such evidence.
    let may_link = host.source.is_some() || host.tail.is_some() || !e.sessions.is_empty();
    e.binding.printed_exit = printed_exit.is_some() && status.is_none();
    host.can_run = !e.binding.terminal_process && (e.running || may_link);
    e.running &= host.can_run;
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn distinguish_headers_from_arbitrary_output() {
        assert_eq!(
            header("Process running with session ID 31:abc", false),
            Some("31:abc")
        );
        assert_eq!(
            header("Script running with cell_id 123:", true),
            Some("123")
        );
        assert_eq!(header("test session id 22", false), None);
        assert_eq!(header("cell id 31", false), None);
        assert!(running("日志 SCRIPT RUNNING"));
        assert!(exited("exited WITH code: -1"));
        assert!(!exited("exit code unavailable"));
    }
    #[test]
    fn measured_wall_time_requires_unit_and_decimal() {
        assert_eq!(wall("Wall time: 0.012 seconds"), Some(0.012));
        assert_eq!(wall("Wall time 1 second."), Some(1.));
        assert_eq!(wall("Wall time:\n0.012\nseconds"), Some(12e-3));
        assert_eq!(wall("Wall time 1 secondhand"), None);
        assert_eq!(wall("Wall time 1e2 seconds"), None);
    }
}
