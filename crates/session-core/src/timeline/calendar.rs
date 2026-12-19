//! Strict calendar fast path. The host handles timezone-free dates, unusual
//! formats and normalization of noncanonical dates, including the local zone.
//! A recorded offset must never be replaced by the machine's current offset.
const STARTS: [i64; 12] = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
pub(super) const DAY: i64 = 86_400_000;

fn digits(bytes: &[u8]) -> Option<i64> {
    bytes.iter().try_fold(0i64, |n, &ch| {
        ch.is_ascii_digit().then(|| n * 10 + i64::from(ch - b'0'))
    })
}
fn leap(y: i64) -> bool {
    y % 4 == 0 && (y % 100 != 0 || y % 400 == 0)
}
fn before(y: i64) -> i64 {
    let n = y - 1;
    365 * n + n.div_euclid(4) - n.div_euclid(100) + n.div_euclid(400) - 719_162
}

fn day_number(bytes: &[u8]) -> Option<i64> {
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    let y = digits(&bytes[..4])?;
    let m = digits(&bytes[5..7])?;
    let d = digits(&bytes[8..])?;
    let length = match m {
        2 => {
            if leap(y) {
                29
            } else {
                28
            }
        }
        4 | 6 | 9 | 11 => 30,
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        _ => return None,
    };
    if d == 0 || d > length {
        return None;
    }
    Some(before(y) + STARTS[m as usize - 1] + i64::from(m > 2 && leap(y)) + d - 1)
}

pub fn validate_range(from: Option<&str>, to: Option<&str>) -> Result<(), crate::Error> {
    if [from, to]
        .into_iter()
        .flatten()
        .any(|day| day_number(day.as_bytes()).is_none())
        || matches!((from,to), (Some(lo), Some(hi)) if lo > hi)
    {
        return Err(crate::Error::Limit);
    }
    Ok(())
}

pub fn instant(timestamp: &str) -> Option<i64> {
    let s = timestamp.as_bytes();
    if s.len() < 20 || s[10] != b'T' || s[13] != b':' || s[16] != b':' {
        return None;
    }
    let day = day_number(&s[..10])?;
    let hour = digits(&s[11..13])?;
    let min = digits(&s[14..16])?;
    let second = digits(&s[17..19])?;
    if hour > 23 || min > 59 || second > 59 {
        return None;
    }
    let mut pos = 19;
    let mut fraction = 0;
    if s[pos] == b'.' {
        pos += 1;
        let start = pos;
        while let Some(&c) = s.get(pos).filter(|c| c.is_ascii_digit()) {
            if pos - start < 3 {
                fraction += i64::from(c - b'0') * [100, 10, 1][pos - start]
            }
            pos += 1
        }
        if pos == start {
            return None;
        }
    }
    let zone = match &s[pos..] {
        [b'Z'] => 0,
        [sign @ (b'+' | b'-'), a, b, b':', c, d] => {
            let h = digits(&[*a, *b])?;
            let m = digits(&[*c, *d])?;
            if h > 23 || m > 59 {
                return None;
            }
            (h * 60 + m) * if *sign == b'-' { -1 } else { 1 }
        }
        _ => return None,
    };
    Some(day * DAY + ((hour * 60 + min - zone) * 60 + second) * 1000 + fraction)
}

/// Date's UTC display format, including the extended year form. Use a
/// Gregorian 400-year cycle so negative epoch milliseconds round down to
/// the correct day. Source timestamps themselves are never reformatted.
pub(crate) fn utc(ms: i64) -> String {
    let day = ms.div_euclid(DAY);
    let clock = ms.rem_euclid(DAY);
    let since_one = day + 719_162;
    let cycle = since_one.div_euclid(146_097);
    let mut y = 1 + cycle * 400 + since_one.rem_euclid(146_097) / 365;
    while before(y) > day {
        y -= 1;
    }
    let index = day - before(y);
    let start = |month: usize| STARTS[month] + i64::from(month >= 2 && leap(y));
    let month = (0..12).rev().find(|&i| start(i) <= index).unwrap_or(0);
    let d = index - start(month) + 1;
    let year = if (0..=9999).contains(&y) {
        format!("{y:04}")
    } else {
        format!("{y:+07}")
    };
    format!(
        "{year}-{:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z",
        month + 1,
        clock / 3_600_000,
        clock / 60_000 % 60,
        clock / 1000 % 60,
        clock % 1000
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn utc_round_trips_centuries_and_out_of_range_years() {
        for ms in [
            -62_167_219_200_000,
            -2203891200000,
            -1,
            0,
            951_782_400_123,
            253402300799999,
        ] {
            assert_eq!(instant(&utc(ms)), Some(ms));
        }
        assert_eq!(utc(-8_640_000_000_000_000), "-271821-04-20T00:00:00.000Z");
        assert_eq!(utc(8_640_000_000_000_000), "+275760-09-13T00:00:00.000Z");
    }
    #[test]
    fn offset_and_fraction_are_exact() {
        for value in [
            "1970-01-01T00:00:00Z",
            "1969-12-31T19:00:00-05:00",
            "1970-01-01T08:00:00.0009+08:00",
        ] {
            assert_eq!(instant(value), Some(0), "{value}");
        }
        assert_eq!(instant("1969-12-31T23:59:59.999Z"), Some(-1));
        assert_eq!(instant("2000-02-29T00:00:00.01Z"), Some(951782400010));
        assert_eq!(instant("0000-01-01T00:00:00.1Z"), Some(-62167219199900));
        for value in [
            "2001-02-29T00:00:00Z",
            "1970-01-01T00:00:00",
            "2000-01-01T10:00:00.Z",
            "2026-01-01T00:00:00+24:00",
            "2040-01-01T24:00:00Z",
        ] {
            assert_eq!(instant(value), None);
        }
    }
}
