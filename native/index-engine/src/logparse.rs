// 日志增量行解析（Rust）：解决 run-model 对累积 stderrBuf 全量 split + 正则重扫的 O(n²) 热点。
// 跨 chunk 维护未完成行缓冲，只对「新完成的整行」做 ANSI 剥离与模式匹配（TTFT / prefill progress / ready）。
use std::sync::OnceLock;
use napi_derive::napi;
use regex::Regex;

#[napi(object)]
pub struct LogMatch {
    pub kind: String,
    pub ttft_ms: Option<f64>,
    pub progress: Option<f64>,
    pub url: Option<String>,
    /// 整行是 JSON 对象时原样带回（stdout 的 JSON 指标行），由调用方 JSON.parse 后广播
    pub json: Option<String>,
}

struct Patterns {
    ansi: Regex,
    ttft: Regex,
    progress: Regex,
    ready: Regex,
}

fn patterns() -> &'static Patterns {
    static P: OnceLock<Patterns> = OnceLock::new();
    P.get_or_init(|| Patterns {
        ansi: Regex::new("\u{1b}\\[[0-9;]*[A-Za-z]").unwrap(),
        ttft: Regex::new(r"prompt eval time\s*=\s*([\d.]+)\s*ms\s*/\s*\d+\s*tokens").unwrap(),
        progress: Regex::new(r"progress\s*=\s*([\d.]+)").unwrap(),
        ready: Regex::new(r"(?i)listening on:?\s+(https?://\S+)").unwrap(),
    })
}

const MAX_LINE_BYTES: usize = 64 * 1024;

fn scan_line(raw: &str, out: &mut Vec<LogMatch>) {
    let p = patterns();
    let stripped = if raw.contains('\u{1b}') {
        p.ansi.replace_all(raw, "").into_owned()
    } else {
        raw.to_string()
    };
    let line = stripped.trim();
    if line.is_empty() {
        return;
    }
    if let Some(c) = p.ttft.captures(line) {
        if let Ok(ms) = c[1].parse::<f64>() {
            let ms = ms.round();
            if ms > 0.0 {
                out.push(LogMatch { kind: "ttft".into(), ttft_ms: Some(ms), progress: None, url: None, json: None });
                return;
            }
        }
    }
    if let Some(c) = p.progress.captures(line) {
        if let Ok(v) = c[1].parse::<f64>() {
            if v >= 0.0 && v <= 1.0 {
                out.push(LogMatch { kind: "progress".into(), ttft_ms: None, progress: Some(v), url: None, json: None });
                return;
            }
        }
    }
    if let Some(c) = p.ready.captures(line) {
        out.push(LogMatch { kind: "ready".into(), ttft_ms: None, progress: None, url: Some(c[1].to_string()), json: None });
        return;
    }
    if line.starts_with('{') && line.ends_with('}') {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
            if v.is_object() {
                out.push(LogMatch { kind: "json".into(), ttft_ms: None, progress: None, url: None, json: Some(line.to_string()) });
            }
        }
    }
}

#[napi]
pub struct LogLineParser {
    buf: String,
    max_line: usize,
}

#[napi]
impl LogLineParser {
    #[napi(constructor)]
    pub fn new(max_line_bytes: Option<u32>) -> Self {
        Self { buf: String::new(), max_line: max_line_bytes.map(|v| v as usize).unwrap_or(MAX_LINE_BYTES) }
    }

    /// 喂入一个数据块，返回本次新完成的整行中匹配到的事件（按行序）
    #[napi]
    pub fn push(&mut self, chunk: String) -> Vec<LogMatch> {
        let mut out = Vec::new();
        let mut start = 0usize;
        let bytes = chunk.as_bytes();
        for (i, &b) in bytes.iter().enumerate() {
            if b == b'\n' {
                let seg = &chunk[start..i];
                if self.buf.is_empty() {
                    scan_line(seg, &mut out);
                } else {
                    self.buf.push_str(seg);
                    let line = std::mem::take(&mut self.buf);
                    scan_line(&line, &mut out);
                }
                start = i + 1;
            }
        }
        if start < chunk.len() {
            if self.buf.len() < self.max_line {
                self.buf.push_str(&chunk[start..]);
                if self.buf.len() > self.max_line {
                    // 超长行（无换行）直接截断丢弃，避免缓冲无界增长
                    let mut cut = self.max_line;
                    while cut > 0 && !self.buf.is_char_boundary(cut) { cut -= 1; }
                    self.buf.truncate(cut);
                }
            }
        }
        out
    }

    /// 清空未完成行缓冲（换进程/重新启动时调用）
    #[napi]
    pub fn reset(&mut self) {
        self.buf.clear();
    }
}
