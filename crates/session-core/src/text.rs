//! UTF-16 offsets in a JavaScript string are separate from byte offsets in
//! the JSONL input. Index non-ASCII strings sparsely; even a multi-MiB
//! command should never need a second copy as a vector of code units.
pub(crate) fn units(text: &str) -> usize {
    if text.is_ascii() {
        text.len()
    } else {
        text.encode_utf16().count()
    }
}

pub(crate) fn space(c: char) -> bool {
    c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace())
}

pub(crate) struct Offsets {
    blocks: Vec<(u32, u32)>,
    pub len: usize,
}

impl Offsets {
    const STRIDE: usize = 64;
    pub fn new(text: &str) -> Self {
        let mut blocks = Vec::new();
        if text.is_ascii() {
            return Self {
                blocks,
                len: text.len(),
            };
        }
        let mut len = 0;
        for (byte, c) in text.char_indices() {
            if len + c.len_utf16() > blocks.len() * Self::STRIDE {
                blocks.push((len as u32, byte as u32))
            }
            len += c.len_utf16();
        }
        Self { blocks, len }
    }
    pub fn position(&self, text: &str, offset: usize) -> Option<usize> {
        if offset > self.len {
            return None;
        }
        if self.blocks.is_empty() {
            return Some(offset);
        }
        if offset == self.len {
            return Some(text.len());
        }
        let &(unit, byte) = self.blocks.get(offset / Self::STRIDE)?;
        let mut left = offset.checked_sub(unit as usize)?;
        let mut pos = byte as usize;
        for c in text.get(pos..)?.chars() {
            if left == 0 {
                break;
            }
            left = left.checked_sub(c.len_utf16())?;
            pos += c.len_utf8();
        }
        (left == 0).then_some(pos)
    }
    pub fn slice<'a>(&self, text: &'a str, start: usize, end: usize) -> Option<&'a str> {
        text.get(self.position(text, start)?..self.position(text, end)?)
    }
}

pub(crate) fn prefix(s: &str, limit: usize) -> &str {
    if s.len() <= limit {
        return s;
    }
    let mut n = 0;
    for (i, ch) in s.char_indices() {
        n += ch.len_utf16();
        if n > limit {
            return &s[..i];
        }
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn crossing_blocks_and_surrogate_pairs() {
        let text = ("界".repeat(63) + "🌲").repeat(5);
        let map = Offsets::new(&text);
        for i in 0..=map.len {
            let units: Vec<_> = text.encode_utf16().take(i).collect();
            let expected = String::from_utf16(&units).ok().map(|s| s.len());
            assert_eq!(expected, map.position(&text, i));
        }
        assert_eq!(map.slice(&text, 63, 65), Some("🌲"));
    }
}
