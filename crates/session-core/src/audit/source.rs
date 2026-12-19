//! Plan a single forward read of a compressed source. A tool execution can
//! reference the same record several times, or have nested byte ranges.
//! Read the union once and reconstruct the requested occurrences from Blob
//! slices, independent of how the decompressor splits those bytes.
use crate::{Error, MAX_SAFE};
use serde::Serialize;
use serde_json::Value;

type Span = (u64, u64);

#[cfg_attr(
    feature = "bindings",
    derive(ts_rs::TS),
    ts(rename = "SourceSelection")
)]
#[derive(Serialize, Debug)]
pub struct Selection {
    pub spans: Vec<Span>,
    pub refs: Vec<Span>,
    pub parts: Option<Vec<Span>>,
    pub size: u64,
}

pub fn select(refs: Vec<[Value; 2]>) -> Result<Option<Selection>, Error> {
    let mut rows = Vec::with_capacity(refs.len());
    let mut total = 0;
    for (index, [start, end]) in refs.into_iter().enumerate() {
        let (Some(start), Some(end)) = (start.as_u64(), end.as_u64()) else {
            return Ok(None);
        };
        if start >= end || end > MAX_SAFE {
            return Ok(None);
        }
        // Charge repeated slices separately, even though they share storage.
        total += end - start;
        if total > 512 << 20 {
            return Err(Error::Limit);
        }
        rows.push((start, end, index));
    }
    rows.sort_by_key(|r| r.0);
    let mut spans: Vec<Span> = Vec::new();
    let mut refs = vec![(0, 0); rows.len()];
    let mut parts = Vec::with_capacity(rows.len());
    let mut size = 0;
    let mut written = 0;
    for (start, end, index) in rows {
        let len = end - start;
        let pos = if let Some((_, high)) = spans.last_mut()
            && start <= *high
        {
            let pos = size - (*high - start);
            size += end.saturating_sub(*high);
            *high = end.max(*high);
            pos
        } else {
            let pos = size;
            spans.push((start, end));
            size += len;
            pos
        };
        parts.push((pos, pos + len));
        refs[index] = (written, written + len);
        written += len;
    }
    Ok(Some(Selection {
        spans,
        size,
        refs,
        parts: (size != written).then_some(parts),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn overlaps_keep_occurrence_order_and_do_not_double_read() {
        let plan = select(serde_json::from_str("[[10,13],[2,8],[6,11],[2,5],[20,21]]").unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(plan.size, 12);
        assert_eq!(plan.spans, [(2, 13), (20, 21)]);
        assert_eq!(plan.refs, [(14, 17), (0, 6), (9, 14), (6, 9), (17, 18)]);
        assert_eq!(
            plan.parts.unwrap(),
            [(0, 6), (0, 3), (4, 9), (8, 11), (11, 12)]
        );
    }
}
