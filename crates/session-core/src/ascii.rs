//! Find the unescaped ASCII prefix of a JSON string without consuming the delimiter.

// Test eight bytes at a time. A set high bit rejects non-ASCII, subtraction
// detects controls, and XOR turns a quote or backslash into a zero byte.
// Borrow across lanes can only reject a block that already needs inspection.
#[inline]
fn special_bytes(word: u64) -> u64 {
    const ONES: u64 = 0x0101_0101_0101_0101;
    let flags = word
        | word.wrapping_sub(0x20 * ONES)
        | (word ^ (b'"' as u64 * ONES)).wrapping_sub(ONES)
        | (word ^ (b'\\' as u64 * ONES)).wrapping_sub(ONES);
    flags & (0x80 * ONES)
}

// Group the checks into one branch for long runs. The scalar parser
// resumes at the first unverified byte, even on an unaligned block.
#[inline]
pub(crate) fn ascii_prefix(bytes: &[u8]) -> usize {
    let (words, _) = bytes.as_chunks::<8>();
    let mut i = 0;
    let flags = |word| special_bytes(u64::from_le_bytes(word));
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        use core::arch::wasm32::*;
        // Signed comparison catches both control bytes and all non-ASCII.
        let special = |a, b| {
            let v = u64x2(u64::from_le_bytes(a), u64::from_le_bytes(b));
            v128_or(
                i8x16_lt(v, i8x16_splat(32)),
                v128_or(
                    i8x16_eq(v, i8x16_splat(b'"' as i8)),
                    i8x16_eq(v, i8x16_splat(b'\\' as i8)),
                ),
            )
        };
        while let Some([a, b, c, d, e, f, g, h]) = words[i..].first_chunk::<8>() {
            if v128_any_true(v128_or(
                v128_or(special(*a, *b), special(*c, *d)),
                v128_or(special(*e, *f), special(*g, *h)),
            )) {
                break;
            }
            i += 8;
        }
    }
    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    while let Some([a, b, c, d]) = words[i..].first_chunk::<4>() {
        if flags(*a) | flags(*b) | flags(*c) | flags(*d) != 0 {
            break;
        }
        i += 4;
    }
    // Subtraction can set extra flags only *after* the first special byte
    // when lanes use little-endian order.
    while i < words.len() {
        let mask = flags(words[i]);
        if mask != 0 {
            return i * 8 + mask.trailing_zeros() as usize / 8;
        }
        i += 1;
    }
    let mut end = i * 8;
    while end < bytes.len() && matches!(bytes[end], 32..=127) && !matches!(bytes[end], b'"' | b'\\')
    {
        end += 1;
    }
    end
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn prefix_stops_at_first_special_byte_including_partial_words() {
        for len in [1, 7, 8, 31, 32, 33, 63, 64, 65, 127, 128, 129] {
            let mut input = vec![b'A'; len];
            assert_eq!(ascii_prefix(&input), len);
            for index in 0..len {
                for byte in [0, 10, 31, b'"', b'\\', 128, 255] {
                    input[index] = byte;
                    assert_eq!(ascii_prefix(&input), index);
                }
                input[index] = b'A';
            }
        }
    }

    #[test]
    fn ascii_blocks_check_all_bytes_in_every_lane() {
        for lane in 0..8 {
            for byte in 0..=u8::MAX {
                let mut bytes = *b"A0?~xy !";
                bytes[lane] = byte;
                assert_eq!(
                    special_bytes(u64::from_ne_bytes(bytes)) == 0,
                    (32..128).contains(&byte) && !matches!(byte, b'"' | b'\\'),
                    "byte {byte} in lane {lane}"
                );
            }
        }
    }
}
