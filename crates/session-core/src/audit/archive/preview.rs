//! Bounded, display-only archive labels. Duplicate detection uses the full
//! canonical payload, never these summaries.
use super::{
    media::mask_media,
    transform::{HISTORY, Options},
};
use crate::{
    audit::document::{Value, number},
    text::space,
};
use std::borrow::Cow;

pub(super) fn kind(root: &str, p: &Value<'_>) -> &'static str {
    let sub = p["type"].text().unwrap_or_default();
    match (root, sub) {
        ("response_item", "message") => match p["role"].text() {
            Some("system") => "system",
            Some("developer") => "developer",
            Some("user") => "user",
            Some("assistant") => "assistant",
            _ => "unknown",
        },
        ("response_item", "reasoning") | ("event_msg", "agent_reasoning") => "reasoning",
        (
            "response_item",
            "function_call_output"
            | "custom_tool_call_output"
            | "local_shell_call_output"
            | "tool_search_output",
        )
        | (
            "event_msg",
            "exec_command_end"
            | "mcp_tool_call_end"
            | "web_search_end"
            | "patch_apply_end"
            | "image_generation_end",
        ) => "tool-result",
        (
            "response_item",
            "function_call" | "custom_tool_call" | "local_shell_call" | "tool_search_call"
            | "web_search_call",
        ) => "tool-call",
        ("event_msg", "user_message") => "user",
        ("event_msg", "agent_message") => "assistant",
        ("event_msg", "item_completed")
            if p.completion() == Some(crate::reader::Completion::AsyncMessage) =>
        {
            "assistant"
        }
        ("token_usage_record", _) | ("event_msg", "token_count") => "token",
        ("turn_context" | "world_state", _) | (_, "thread_settings_applied") => "context",
        ("session_meta", _) => "metadata",
        ("compacted", _) => "compaction",
        ("event_msg", _) => "event",
        _ => "unknown",
    }
}

pub(super) fn label(kind: &str, root: &str, p: &Value<'_>) -> String {
    let sub = p["type"].text();
    let name = p["name"].text();
    let s = match kind {
        "system" => "系统提示",
        "developer" => "开发者指令",
        "user" => "用户消息",
        "assistant" => "助手回复",
        "reasoning" => "AI 思考",
        "context" => "运行上下文",
        "token" => "Token 统计",
        "metadata" => "Session 元数据",
        "compaction" => "上下文压缩",
        "invalid" => "无法解析",
        "tool-call" => {
            if let Some(n) = name.filter(|s| !s.is_empty()) {
                return format!("工具调用 · {n}");
            } else {
                "工具调用"
            }
        }
        "tool-result" => return format!("工具结果 · {}", name.or(sub).unwrap_or(root)),
        "event" => return format!("事件 · {}", sub.unwrap_or(root)),
        _ => {
            if let Some(t) = sub.filter(|s| !s.is_empty()) {
                return format!("{root} · {t}");
            } else {
                root
            }
        }
    };
    s.into()
}

use crate::text::prefix;
fn short(s: &str) -> String {
    let cut = prefix(s, 1280);
    let text = mask_media(cut, true);
    let normalized = text
        .split(space)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let head = prefix(&normalized, 320);
    if head.len() < normalized.len() {
        format!("{head}…")
    } else {
        normalized
    }
}

fn value_preview(v: &Value<'_>, settings: &Options, depth: u8) -> String {
    if depth > 2 {
        return String::new();
    }
    match v {
        Value::Missing | Value::Null => String::new(),
        Value::Text(s) => settings
            .image(s)
            .map_or_else(|| short(s), |(mime, _)| format!("[内嵌媒体 {mime}]")),
        Value::Number(s) => s.to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Array(a) => short(
            &a.iter()
                .take(4)
                .map(|c| value_preview(c, settings, depth + 1))
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" · "),
        ),
        Value::Object(fields) => {
            for key in [
                "text", "message", "content", "output", "cmd", "command", "query", "path",
            ] {
                if let Some(child) = fields.get(key) {
                    let text = value_preview(child, settings, depth + 1);
                    if !text.is_empty() {
                        return text;
                    }
                }
            }
            let values = fields
                .iter()
                .take(5)
                .map(|(key, child)| {
                    let text = value_preview(child, settings, depth + 1);
                    format!("{key}: {}", if text.is_empty() { "…" } else { &text })
                })
                .collect::<Vec<_>>();
            short(&values.join(" · "))
        }
    }
}

fn size(bytes: usize) -> String {
    if bytes < 1024 {
        return format!("{bytes} B");
    }
    let (scale, suffix) = if bytes < 1024 * 1024 {
        (1024., "KiB")
    } else {
        (1048576., "MiB")
    };
    let tenths = (bytes as f64 * 10. / scale).round() / 10.;
    format!("{tenths:.1} {suffix}")
}

// The editor represents a noncanonical numeric token as a raw value to
// keep its spelling. It cannot be treated as a normal numeric counter.
fn count(v: &Value<'_>) -> String {
    let Value::Number(raw) = v else {
        return "—".into();
    };
    let Some(n) = v.finite() else {
        return "—".into();
    };
    if number(n) != *raw {
        return "—".into();
    }
    let digits = if n.fract() == 0. {
        format!("{:.0}", n.abs())
    } else {
        let s = format!("{:.3}", (n.abs() * 1000.).round() / 1000.);
        s.trim_end_matches('0').trim_end_matches('.').to_owned()
    };
    let (whole, frac) = digits.split_once('.').unwrap_or((&digits, ""));
    let mut out = String::new();
    if n < 0. {
        out.push('-');
    }
    for (i, ch) in whole.chars().enumerate() {
        if i > 0 && (whole.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(ch);
    }
    if !frac.is_empty() {
        out.push('.');
        out.push_str(frac);
    }
    out
}
fn display<'a>(v: &'a Value<'_>) -> Cow<'a, str> {
    if let Value::Number(raw) = v
        && !v.finite().is_some_and(|n| number(n) == *raw)
    {
        Cow::Borrowed("")
    } else {
        v.extract()
    }
}

fn fallback(s: String, other: &str) -> String {
    if s.is_empty() { other.into() } else { s }
}

pub(super) fn detail(kind: &str, p: &Value<'_>, settings: &Options) -> String {
    match kind {
        "user" | "assistant" | "system" | "developer" => {
            if let Some(text) = p.async_text() {
                return short(&text);
            }
            fallback(short(&display(p["content"].or(&p["message"]))), "空消息")
        }
        "reasoning" => {
            let text = short(&display(p["summary"].or(&p["content"]).or(&p["text"])));
            if !text.is_empty() {
                return text;
            }
            let encrypted = &p["encrypted_content"];
            if encrypted.nullish()
                || encrypted.bool() == Some(false)
                || encrypted.text() == Some("")
                || encrypted.finite() == Some(0.)
            {
                "思考记录".into()
            } else {
                format!("加密思考内容 · {}", size(encrypted.exact_len()))
            }
        }
        "tool-call" => fallback(
            value_preview(p["arguments"].or(&p["input"]).or(&p["params"]), settings, 0),
            p["name"]
                .text()
                .filter(|s| !s.is_empty())
                .unwrap_or("无参数"),
        ),
        "tool-result" => fallback(
            value_preview(p["output"].or(&p["result"]), settings, 0),
            ["call_id", "id"]
                .into_iter()
                .find_map(|k| p[k].text().filter(|s| !s.is_empty()))
                .unwrap_or("无结果正文"),
        ),
        "token" => {
            let u = p["usage"].or(&p["info"]["total_token_usage"]);
            if u.object().is_none() {
                return "Token 状态记录".into();
            }
            format!(
                "总计 {} · Output {} · Reasoning {}",
                count(&u["total_tokens"]),
                count(&u["output_tokens"]),
                count(&u["reasoning_output_tokens"])
            )
        }
        "metadata" | "context" => {
            let summary = ["cwd", "model", "turn_id", "id"]
                .into_iter()
                .filter_map(|k| p[k].text().filter(|s| !s.is_empty()))
                .collect::<Vec<_>>()
                .join(" · ");
            if !summary.is_empty() {
                summary
            } else {
                value_preview(p, settings, 0)
            }
        }
        "compaction" => {
            let text = short(&display(p["message"].or(&p["summary"])));
            if !text.is_empty() {
                text
            } else {
                format!(
                    "replacement_history {} 项",
                    p[HISTORY].array().map_or(0, |a| a.len())
                )
            }
        }
        _ => fallback(value_preview(p, settings, 0), "无可预览正文"),
    }
}
