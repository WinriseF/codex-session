//! Encode a single input chunk as a legacy JSON or V2 binary index batch.
use codex_session_core::{Error, MAX_SAFE, Reader, Record};

// V2 index: three exact JS numbers, terminator width, then a type tag.
// Known kinds have no string payload. Other tags below 0x8000 are UTF-8
// lengths (the projected field limit is 16 KiB). See decodeIndex in src/wasm.ts.
fn encode_index(row: Record, output: &mut Vec<u8>) {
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

pub(super) fn batch(
    mut reader: Box<Reader>,
    bytes: &[u8],
    last: bool,
    v2: bool,
    output: &mut Vec<u8>,
) -> Result<Option<Box<Reader>>, Error> {
    if reader.bytes_read() + bytes.len() as u64 > MAX_SAFE {
        return Err(Error::Overflow);
    }
    let mut emit = |row: Record| {
        if v2 {
            return encode_index(row, output);
        }
        output.push(if output.is_empty() { b'[' } else { b',' });
        serde_json::to_writer(&mut *output, &row).expect("serializable index");
    };
    reader.push(bytes, &mut emit);
    let next = if last {
        reader.finish(emit);
        None
    } else {
        Some(reader)
    };
    if !v2 && !output.is_empty() {
        output.push(b']');
    }
    Ok(next)
}

// Descriptive index for detail readers. Only the selected rows need JSON.parse.
pub(super) fn headers(
    mut reader: Box<Reader>,
    bytes: &[u8],
    last: bool,
    out: &mut Vec<u8>,
) -> Result<Option<Box<Reader>>, Error> {
    #[derive(serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Header<'a> {
        #[serde(flatten)]
        row: &'a Record,
        timestamp: Option<&'a str>,
        payload_type: Option<&'a str>,
        role: Option<&'a str>,
    }
    if reader.bytes_read() + bytes.len() as u64 > MAX_SAFE {
        return Err(Error::Overflow);
    }
    let mut emit = |row: Record| {
        out.push(if out.is_empty() { b'[' } else { b',' });
        let payload = row.payload();
        serde_json::to_writer(
            &mut *out,
            &Header {
                row: &row,
                timestamp: row.timestamp(),
                payload_type: payload["type"].as_str(),
                role: payload["role"].as_str(),
            },
        )
        .unwrap();
    };
    reader.push(bytes, &mut emit);
    let next = if last {
        reader.finish(emit);
        None
    } else {
        Some(reader)
    };
    if !out.is_empty() {
        out.push(b']')
    }
    Ok(next)
}
