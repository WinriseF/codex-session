//! Recognize only embedded media. Preserve literal bytes and never follow
//! a URL or interpret a transcript field as an external file.
use super::media_text;
use crate::audit::document::Value;
use memchr::memchr2_iter;
use std::borrow::Cow;

fn starts(s: &str, prefix: &str) -> bool {
    s.get(..prefix.len())
        .is_some_and(|v| v.eq_ignore_ascii_case(prefix))
}

pub(super) fn is_image(mime: &str) -> bool {
    [
        "image/png",
        "image/jpeg",
        "image/gif",
        "image/webp",
        "image/avif",
    ]
    .iter()
    .any(|s| mime.eq_ignore_ascii_case(s))
}

fn word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

#[derive(Default)]
pub(super) struct Parent {
    generated: bool,
    mime: Option<String>,
}

impl Parent {
    pub fn new(p: &Value<'_>) -> Self {
        let mime = p["mimeType"]
            .or(&p["mime_type"])
            .or(&p["media_type"])
            .text();
        Self {
            generated: matches!(
                p["type"].text(),
                Some("image_generation_call" | "image_generation_end")
            ),
            mime: mime.filter(|s| s.starts_with("image/")).map(str::to_owned),
        }
    }
    pub fn raw_image(&self, key: &str, body: &str) -> Option<&str> {
        let generated = self.generated && key == "result";
        if !generated
            && !matches!(
                key,
                "data" | "b64_json" | "image_base64" | "base64" | "images" | "image_url" | "image"
            )
        {
            return None;
        }
        let known = if body.starts_with("iVBORw0KGgo") {
            Some("image/png")
        } else if body.starts_with("/9j/") {
            Some("image/jpeg")
        } else if body.starts_with("UklGR") && body.get(11..16) == Some("XRUJQ") {
            Some("image/webp")
        } else if body.starts_with("R0lGOD") {
            Some("image/gif")
        } else {
            None
        };
        let declared = known.or(self.mime.as_deref());
        if declared.is_none() && !generated && !matches!(key, "b64_json" | "image_base64") {
            return None;
        }
        let digits = body.trim_end_matches('=');
        if digits.is_empty() || !media_text(digits.as_bytes()) || digits.contains('=') {
            return None;
        }
        Some(declared.unwrap_or("image/unknown"))
    }
}

pub(super) struct Uri<'a> {
    pub start: usize,
    pub end: usize,
    pub mime: &'a str,
}

fn parse_uri(s: &str, loose: bool) -> Option<(&str, usize)> {
    if !starts(s, "data:") {
        return None;
    }
    let p = &s[5..];
    let prefix = ["image/", "audio/", "video/"]
        .iter()
        .find(|v| starts(p, v))?;
    let mut i = prefix.len();
    let bytes = p.as_bytes();
    while let Some(&b) = bytes.get(i) {
        if if loose {
            b == b';' || b == b','
        } else {
            !word(b) && !b".+-".contains(&b)
        } {
            break;
        }
        i += 1;
    }
    if i == prefix.len() {
        return None;
    }
    let mime = &p[..i];
    if loose {
        let comma = p[i..].find(',')? + i;
        if comma < i + 7 || !p.get(comma - 7..comma)?.eq_ignore_ascii_case(";base64") {
            return None;
        }
        i = comma + 1;
    } else {
        loop {
            if starts(&p[i..], ";base64,") {
                i += 8;
                break;
            }
            if bytes.get(i) != Some(&b';') {
                return None;
            }
            i += 1;
            let first = i;
            while bytes
                .get(i)
                .is_some_and(|&b| word(b) || b"=.-".contains(&b))
            {
                i += 1;
            }
            if i == first {
                return None;
            }
        }
    }
    let from = i;
    while bytes
        .get(i)
        .is_some_and(|&b| b.is_ascii_alphanumeric() || b"+/=".contains(&b))
    {
        i += 1;
    }
    (i > from).then_some((mime, i + 5))
}

// Nonoverlapping matches, in source order. Use the relaxed media header
// only for bounded human-readable previews, never for rewrite decisions.
pub(super) fn uris(s: &str, loose: bool) -> impl Iterator<Item = Uri<'_>> {
    let mut at = 0;
    std::iter::from_fn(move || {
        while at < s.len() {
            at += memchr::memchr2(b'd', b'D', &s.as_bytes()[at..])?;
            let start = at;
            if let Some((mime, size)) = parse_uri(&s[at..], loose) {
                at += size;
                return Some(Uri {
                    start,
                    end: at,
                    mime,
                });
            }
            at += 1;
        }
        None
    })
}

pub(super) fn mask_media(s: &str, loose: bool) -> Cow<'_, str> {
    let mut offset = 0;
    let mut out = String::new();
    for uri in uris(s, loose) {
        out.push_str(&s[offset..uri.start]);
        out.push_str("[内嵌媒体 ");
        out.push_str(uri.mime);
        out.push(']');
        offset = uri.end;
    }
    if offset == 0 {
        return Cow::Borrowed(s);
    }
    out.push_str(&s[offset..]);
    Cow::Owned(out)
}

pub fn without_inline(s: &str) -> Cow<'_, str> {
    mask_media(s, false)
}

pub(super) fn sensitive(key: &str) -> bool {
    [
        "apikey",
        "api_key",
        "api-key",
        "accesstoken",
        "access_token",
        "access-token",
        "password",
        "secret",
        "authorization",
    ]
    .iter()
    .any(|field| key.eq_ignore_ascii_case(field))
}

// Match supported token families at ASCII word boundaries only. This is
// best-effort masking, not a guarantee that every secret was removed.
fn token(s: &str) -> Option<usize> {
    if starts(s, "Bearer") {
        let after = s[6..].trim_start_matches(crate::text::space);
        if after.len() == s.len() - 6 {
            return None;
        }
        let n = after
            .bytes()
            .take_while(|&b| word(b) || b".~-".contains(&b))
            .count();
        return (n >= 16).then_some(s.len() - after.len() + n);
    }
    let (prefix, min, max, hyphen, alnum) = if starts(s, "sk-") {
        (3, 20, usize::MAX, true, false)
    } else if starts(s, "github_pat_") {
        (11, 20, usize::MAX, false, false)
    } else if starts(s, "gh")
        && s.as_bytes()
            .get(2)
            .is_some_and(|b| b"pousr".contains(&b.to_ascii_lowercase()))
        && s.as_bytes().get(3) == Some(&b'_')
    {
        (4, 20, usize::MAX, false, false)
    } else if starts(s, "AKIA") {
        (4, 16, 16, false, true)
    } else {
        return None;
    };
    let tail = &s.as_bytes()[prefix..];
    let mut n = tail
        .iter()
        .take(max)
        .take_while(|&&b| b.is_ascii_alphanumeric() || !alnum && b == b'_' || hyphen && b == b'-')
        .count();
    if tail.get(n).is_some_and(|&b| word(b)) {
        return None;
    }
    while n > 0 && tail[n - 1] == b'-' {
        n -= 1;
    }
    (n >= min).then_some(prefix + n)
}

fn potential(s: &str) -> bool {
    s.len() >= 20
        && (s.contains('_')
            || s.contains('-')
            || memchr2_iter(b'a', b'A', s.as_bytes()).any(|i| starts(&s[i..], "akia"))
            || memchr2_iter(b'b', b'B', s.as_bytes()).any(|i| starts(&s[i..], "bearer")))
}
const MASK: &str = "[已隐藏]";
pub(super) fn redact(text: &str, keyed: bool, apply: bool, changed: &mut bool) -> Option<String> {
    if text.is_empty() || !apply && *changed {
        return None;
    }
    if keyed {
        if text == MASK {
            return None;
        }
        *changed = true;
        return apply.then(|| MASK.to_owned());
    }
    if !potential(text) {
        return None;
    }
    let bytes = text.as_bytes();
    let mut out = String::new();
    let mut offset = 0;
    let mut i = 0;
    while i < bytes.len() {
        if matches!(bytes[i].to_ascii_lowercase(), b's' | b'g' | b'a' | b'b')
            && (i == 0 || !word(bytes[i - 1]))
            && let Some(len) = token(&text[i..])
        {
            *changed = true;
            if !apply {
                return None;
            }
            out.push_str(&text[offset..i]);
            out.push_str(MASK);
            i += len;
            offset = i;
        } else {
            i += 1
        }
    }
    if offset == 0 {
        return None;
    }
    out.push_str(&text[offset..]);
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn literal_media_and_surrounding_text() {
        assert_eq!(
            without_inline("左 DATA:Image/PNG;x=1;base64,AAAA== 右"),
            "左 [内嵌媒体 Image/PNG] 右"
        );
        assert_eq!(
            without_inline("data:image/png;base64, "),
            "data:image/png;base64, "
        );
        assert_eq!(
            without_inline("data:other/png;base64,AAAA"),
            "data:other/png;base64,AAAA"
        );
    }
    #[test]
    fn removal_is_separate_from_detection() {
        let input = format!("before sk-{}- after", "A".repeat(20));
        let mut found = false;
        assert_eq!(redact(&input, false, false, &mut found), None);
        assert!(found);
        assert_eq!(
            redact(&input, false, true, &mut found).as_deref(),
            Some("before [已隐藏]- after")
        );
        assert_eq!(
            redact("unknown", true, true, &mut found).as_deref(),
            Some("[已隐藏]")
        );
    }
}
