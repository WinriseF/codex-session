//! Encode a single input chunk as a legacy JSON or V2 binary index batch.
use super::write_json;
use codex_session_core::{Error, MAX_SAFE, Reader, Record};

// V2 index: three exact JS numbers, terminator width, then a type tag.
// Known kinds have no string payload. Other tags below 0x8000 are UTF-8
// lengths (the projected field limit is 16 KiB). See decodeIndex in src/wasm.ts.
fn encode_index(row: &Record, output: &mut Vec<u8>) {
    let loc = row.location;
    let mut tail = "";
    let tag: u16 = match row.kind.as_deref() {
        Some("session_meta") => 0x8000,
        Some("turn_context") => 0x8001,
        Some("event_msg") => 0x8002,
        Some("response_item") => 0x8003,
        Some("token_usage_record") => 0x8004,
        Some("compacted") => 0x8005,
        Some("world_state") => 0x8006,
        Some("rollback") => 0x8007,
        Some(text) => {
            tail = text;
            text.len() as u16
        }
        None => match row.diagnostic {
            Some("JSON_DEPTH_LIMIT") => 0xff01,
            Some("JSON_FIELD_LIMIT") => 0xff02,
            _ => 0xff00,
        },
    };
    output.reserve(28 + tail.len());
    for n in [loc.line, loc.byte_start, loc.byte_end] {
        output.extend_from_slice(&(n as f64).to_le_bytes());
    }
    output.extend_from_slice(&((loc.line_end - loc.byte_end) as u16).to_le_bytes());
    output.extend_from_slice(&tag.to_le_bytes());
    output.extend_from_slice(tail.as_bytes());
}

fn read_rows(
    mut reader: Box<Reader>,
    bytes: &[u8],
    last: bool,
    mut emit: impl FnMut(Record),
) -> Result<Option<Box<Reader>>, Error> {
    if reader.bytes_read() + bytes.len() as u64 > MAX_SAFE {
        return Err(Error::Overflow);
    }
    reader.push(bytes, &mut emit);
    if last {
        reader.finish(emit);
        Ok(None)
    } else {
        Ok(Some(reader))
    }
}

pub(super) fn batch(
    reader: Box<Reader>,
    bytes: &[u8],
    last: bool,
    v2: bool,
    output: &mut Vec<u8>,
) -> Result<Option<Box<Reader>>, Error> {
    if v2 {
        return read_rows(reader, bytes, last, |row| encode_index(&row, output));
    }
    let next = read_rows(reader, bytes, last, |row| {
        output.push(if output.is_empty() { b'[' } else { b',' });
        write_json(output, &row);
    })?;
    if !output.is_empty() {
        output.push(b']');
    }
    Ok(next)
}

// Descriptive index for detail readers. Only the selected rows need JSON.parse.
pub(super) fn headers(
    reader: Box<Reader>,
    bytes: &[u8],
    last: bool,
    out: &mut Vec<u8>,
) -> Result<Option<Box<Reader>>, Error> {
    // Append three optional, length-prefixed strings to the usual binary
    // index. Projected values are capped at 16 KiB. Keep empty distinct from null.
    read_rows(reader, bytes, last, |row| {
        encode_index(&row, out);
        for value in [row.timestamp(), row.payload_type(), row.role()] {
            let len = value.map_or(u16::MAX, |s| s.len() as u16);
            out.extend_from_slice(&len.to_le_bytes());
            if let Some(s) = value {
                out.extend_from_slice(s.as_bytes());
            }
        }
        let flags = u8::from(row.history.is_some()) | (u8::from(!row.media_ranges.is_empty()) << 1);
        out.push(flags);
        if let Some((start, end)) = row.history {
            out.extend_from_slice(&(start as f64).to_le_bytes());
            out.extend_from_slice(&(end as f64).to_le_bytes());
        }
        if !row.media_ranges.is_empty() {
            out.extend_from_slice(&(row.media_ranges.len() as u32).to_le_bytes());
            for (start, stop) in row.media_ranges {
                out.extend_from_slice(&(start as f64).to_le_bytes());
                out.extend_from_slice(&(stop as f64).to_le_bytes());
            }
        }
    })
}
