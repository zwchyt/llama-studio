// Agent Grep 原生内核：与 ipc.ts 旧 JS 实现语义等价的并行文件搜索。
// 通过 napi AsyncTask 在 libuv 线程池执行（不阻塞主进程事件循环），文件匹配用 rayon 并行。
// 正则/glob 含 Rust regex 不支持的语法（lookaround、反向引用、\b 等）时返回 fallback=true，
// 由 TS 侧回退到原 JS 实现，保证行为不退化。
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use napi::Task;
use napi_derive::napi;
use rayon::prelude::*;
use regex::{Regex, RegexBuilder};
use crate::chunker::{from_units, to_units};

const MAX_FILES: usize = 20000;
const DEFAULT_MAX_CHARS_PER_LINE: usize = 1000;
const IGNORE_DIRS: [&str; 2] = [".git", "node_modules"];
const SENSITIVE_EXACT: [&str; 16] = [
    ".env", ".env.local", ".env.development", ".env.production", ".env.example",
    "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "known_hosts",
    "credentials.json", "credentials.yml", "credentials.yaml",
    ".npmrc", ".pypirc", ".netrc",
];
const SENSITIVE_WILD: [&str; 6] = ["*.key", "*.pem", "*.p12", "*.pfx", "*.keystore", "*.jks"];

const JS_WS_INNER: &str =
    r"\t\n\x0B\x0C\r \u{00A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}";

#[napi(object)]
pub struct GrepOptions {
    pub root: String,
    pub pattern: String,
    pub glob: Option<String>,
    pub output_mode: Option<String>,
    pub head_limit: Option<u32>,
    pub ignore_case: Option<bool>,
    pub context: Option<u32>,
    pub show_line_numbers: Option<bool>,
    pub max_bytes: Option<u32>,
    pub timeout_ms: Option<u32>,
    pub cancel_id: Option<u32>,
}

#[napi(object)]
pub struct GrepResult {
    pub success: bool,
    pub content: Option<String>,
    pub num_files: Option<u32>,
    pub truncated: Option<bool>,
    pub timed_out: Option<bool>,
    pub error: Option<String>,
    pub fallback: Option<bool>,
    pub cancelled: Option<bool>,
    pub error_code: Option<String>,
}

fn fallback_result() -> GrepResult {
    GrepResult {
        success: false, content: None, num_files: None, truncated: None,
        timed_out: None, error: None, fallback: Some(true),
        cancelled: None, error_code: None,
    }
}

fn error_result(code: &str, msg: &str, cancelled: bool) -> GrepResult {
    GrepResult {
        success: false, content: None, num_files: None, truncated: None,
        timed_out: Some(false), error: Some(msg.to_string()), fallback: None,
        cancelled: Some(cancelled), error_code: Some(code.to_string()),
    }
}

/// JS 正则 → Rust regex 等价翻译；遇到不支持/难保证等价的语法返回 None（回退 JS）
fn translate_pattern(pat: &str) -> Option<String> {
    let chars: Vec<char> = pat.chars().collect();
    let mut out = String::with_capacity(pat.len() + 16);
    let mut i = 0usize;
    let mut in_class = false;
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' {
            let next = *chars.get(i + 1)?;
            match next {
                'w' => out.push_str(if in_class { "A-Za-z0-9_" } else { "[A-Za-z0-9_]" }),
                'W' => { if in_class { return None; } out.push_str("[^A-Za-z0-9_]"); }
                'd' => out.push_str(if in_class { "0-9" } else { "[0-9]" }),
                'D' => { if in_class { return None; } out.push_str("[^0-9]"); }
                's' => {
                    if in_class { out.push_str(JS_WS_INNER); }
                    else { out.push('['); out.push_str(JS_WS_INNER); out.push(']'); }
                }
                'S' => {
                    if in_class { return None; }
                    out.push_str("[^"); out.push_str(JS_WS_INNER); out.push(']');
                }
                'b' | 'B' | 'k' => return None,
                '1'..='9' => return None,
                'u' => {
                    if i + 5 < chars.len() && chars[i + 2..i + 6].iter().all(|c| c.is_ascii_hexdigit()) {
                        out.push_str("\\u{");
                        for k in 2..6 { out.push(chars[i + k]); }
                        out.push('}');
                        i += 6;
                        continue;
                    }
                    return None;
                }
                'x' => {
                    if i + 3 < chars.len() && chars[i + 2].is_ascii_hexdigit() && chars[i + 3].is_ascii_hexdigit() {
                        out.push('\\'); out.push('x'); out.push(chars[i + 2]); out.push(chars[i + 3]);
                        i += 4;
                        continue;
                    }
                    return None;
                }
                'n' | 'r' | 't' | 'f' | 'v' | '0' => { out.push('\\'); out.push(next); }
                _ if !next.is_ascii_alphanumeric() => { out.push('\\'); out.push(next); }
                _ => return None,
            }
            i += 2;
            continue;
        }
        match c {
            '[' if !in_class => {
                if chars.get(i + 1) == Some(&']') { return None; }
                if chars.get(i + 1) == Some(&'^') && chars.get(i + 2) == Some(&']') { return None; }
                in_class = true;
                out.push('[');
            }
            '[' => out.push_str("\\["),
            ']' => { in_class = false; out.push(']'); }
            '.' if !in_class => out.push_str("[^\\n\\r\\u{2028}\\u{2029}]"),
            '(' if !in_class => {
                if chars.get(i + 1) == Some(&'?') {
                    match chars.get(i + 2) {
                        Some('=') | Some('!') => return None,
                        Some('<') => {
                            if matches!(chars.get(i + 3), Some('=') | Some('!')) { return None; }
                        }
                        _ => {}
                    }
                }
                out.push('(');
            }
            _ => out.push(c),
        }
        i += 1;
    }
    if in_class { return None; }
    Some(out)
}

pub(crate) struct GiPattern { negated: bool, re: Regex }

/// Ok(None) = 空行/注释等无规则行；Err(()) = 生成的正则无法编译（回退 JS，JS 会抛错）
pub(crate) fn parse_gitignore_line(line: &str) -> Result<Option<GiPattern>, ()> {
    let mut s = line.trim();
    if s.is_empty() || s.starts_with('#') { return Ok(None); }
    let mut negated = false;
    if let Some(rest) = s.strip_prefix('!') { negated = true; s = rest.trim(); }
    let s = s.trim_start_matches('/');
    if s.is_empty() { return Ok(None); }
    let mut re = String::new();
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];
        if c == '*' {
            if chars.get(i + 1) == Some(&'*') {
                re.push_str(".*");
                i += 1;
                if chars.get(i + 1) == Some(&'/') { i += 1; }
            } else {
                re.push_str("[^/]*");
            }
        } else if c == '?' {
            re.push_str("[^/]");
        } else if "+^${}()|[]\\.".contains(c) {
            re.push('\\');
            re.push(c);
        } else {
            re.push(c);
        }
        i += 1;
    }
    let full = format!("^(?:.*/)?{}(?:/.*)?$", re);
    Regex::new(&full).map(|re| Some(GiPattern { negated, re })).map_err(|_| ())
}

/// 返回 None 表示 .gitignore 存在但某行无法编译为等价正则 → 整体回退 JS
pub(crate) fn load_gitignore(root: &Path) -> Option<Vec<GiPattern>> {
    let p = root.join(".gitignore");
    let text = match fs::read_to_string(&p) { Ok(t) => t, Err(_) => return Some(Vec::new()) };
    let mut out = Vec::new();
    for line in text.split('\n') {
        match parse_gitignore_line(line) {
            Ok(Some(pat)) => out.push(pat),
            Ok(None) => {}
            Err(()) => return None,
        }
    }
    Some(out)
}

pub(crate) fn is_gitignored(rel: &str, pats: &[GiPattern]) -> bool {
    let mut ignored = false;
    for p in pats {
        if p.re.is_match(rel) { ignored = !p.negated; }
    }
    ignored
}

fn escape_re(s: &str) -> String {
    let mut out = String::new();
    for c in s.chars() {
        if ".+^${}()|[]\\".contains(c) { out.push('\\'); }
        out.push(c);
    }
    out
}

/// 把 glob 模式转换为正则源码（与 JS globToRegExp 等价）
pub(crate) fn glob_to_regex_pattern(pattern: &str) -> String {
    let chars: Vec<char> = pattern.chars().collect();
    let mut re = String::from("^");
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];
        if c == '*' {
            if chars.get(i + 1) == Some(&'*') {
                re.push_str(".*");
                i += 1;
                if chars.get(i + 1) == Some(&'/') { i += 1; }
            } else {
                re.push_str("[^/]*");
            }
        } else if c == '?' {
            re.push_str("[^/]");
        } else if c == '{' {
            if let Some(off) = chars[i + 1..].iter().position(|&x| x == '}') {
                let end = i + 1 + off;
                let inner: String = chars[i + 1..end].iter().collect();
                re.push('(');
                re.push_str(&inner.split(',').map(escape_re).collect::<Vec<_>>().join("|"));
                re.push(')');
                i = end;
            } else {
                re.push_str(&escape_re(&c.to_string()));
            }
        } else if c == '[' {
            if let Some(off) = chars[i + 1..].iter().position(|&x| x == ']') {
                let end = i + 1 + off;
                let mut cls: String = chars[i + 1..end].iter().collect();
                if cls.starts_with('!') { cls = format!("^{}", &cls[1..]); }
                re.push('[');
                re.push_str(&cls);
                re.push(']');
                i = end;
            } else {
                re.push_str(&escape_re(&c.to_string()));
            }
        } else {
            re.push_str(&escape_re(&c.to_string()));
        }
        i += 1;
    }
    re.push('$');
    re
}

fn match_simple(name: &str, pat: &str) -> bool {
    match pat.find('*') {
        None => name == pat,
        Some(idx) => {
            let prefix = &pat[..idx];
            let suffix = &pat[idx + 1..];
            name.starts_with(prefix) && (suffix.is_empty() || name.ends_with(suffix))
        }
    }
}

pub(crate) fn is_sensitive_name(name: &str) -> bool {
    if SENSITIVE_EXACT.contains(&name) { return true; }
    SENSITIVE_WILD.iter().any(|p| match_simple(name, p))
}

pub(crate) fn rel_path(root: &Path, full: &Path) -> String {
    full.strip_prefix(root)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default()
}

fn read_text_safe(path: &Path, max_bytes: u64) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    if meta.len() > max_bytes { return None; }
    let bytes = fs::read(path).ok()?;
    if bytes.contains(&0) { return None; }
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

fn trim_line(line: &str, max_chars: usize) -> String {
    let units = to_units(line);
    if units.len() <= max_chars { return line.to_string(); }
    let head = from_units(&units[..max_chars]);
    format!("{} [... truncated {} chars]", head, units.len() - max_chars)
}

fn walk(root: &Path, dir: &Path, glob_re: Option<&Regex>, gi: &[GiPattern], out: &mut Vec<PathBuf>, deadline: Instant, timed_out: &mut bool, is_cancelled: &dyn Fn() -> bool, cancelled: &mut bool, progress: &Option<crate::ops::ProgressFn>) {
    if *timed_out || out.len() >= MAX_FILES { return; }
    let entries = match fs::read_dir(dir) { Ok(e) => e, Err(_) => return };
    let mut children: Vec<_> = entries.filter_map(|e| e.ok()).collect();
    children.sort_by(|a, b| a.file_name().cmp(&b.file_name()));
    for e in children {
        if out.len() >= MAX_FILES { return; }
        if out.len() % 128 == 0 { crate::ops::emit_progress(progress, "walk", out.len() as u32, None); }
        if is_cancelled() { *cancelled = true; return; }
        if Instant::now() > deadline { *timed_out = true; return; }
        let name = e.file_name().to_string_lossy().into_owned();
        let full = e.path();
        let rel = rel_path(root, &full);
        if is_gitignored(&rel, gi) { continue; }
        let ft = match e.file_type() { Ok(t) => t, Err(_) => continue };
        if ft.is_dir() {
            if IGNORE_DIRS.contains(&name.as_str()) { continue; }
            walk(root, &full, glob_re, gi, out, deadline, timed_out, is_cancelled, cancelled, progress);
        } else if ft.is_file() {
            if let Some(re) = glob_re { if !re.is_match(&rel) { continue; } }
            if is_sensitive_name(&name) { continue; }
            out.push(full);
        }
    }
}

enum FileOutcome {
    Skip,
    Timeout,
    Cancelled,
    Files(bool),
    Count(usize),
    Lines(Vec<String>),
}

fn run_grep(opts: &GrepOptions, cancel: Option<Arc<std::sync::atomic::AtomicBool>>, progress: &Option<crate::ops::ProgressFn>) -> GrepResult {
    if crate::ops::root_permission_denied(&opts.root) {
        return error_result("E_PERMISSION_DENIED", "访问被拒绝：路径非法或不支持 UNC 路径", false);
    }
    let is_cancelled = || cancel.as_ref().map(|f| f.load(std::sync::atomic::Ordering::SeqCst)).unwrap_or(false);
    run_grep_inner(opts, is_cancelled, progress)
}

fn run_grep_inner(opts: &GrepOptions, is_cancelled: impl Fn() -> bool + Sync, progress: &Option<crate::ops::ProgressFn>) -> GrepResult {
    let root = PathBuf::from(&opts.root);
    let translated = match translate_pattern(&opts.pattern) {
        Some(p) => p,
        None => return fallback_result(),
    };
    let ignore_case = opts.ignore_case.unwrap_or(false);
    let re = match RegexBuilder::new(&translated).case_insensitive(ignore_case).size_limit(16 * 1024 * 1024).build() {
        Ok(r) => r,
        Err(_) => return fallback_result(),
    };
    let glob_re = match opts.glob.as_deref() {
        Some(g) if !g.is_empty() => {
            match Regex::new(&glob_to_regex_pattern(g)) {
                Ok(r) => Some(r),
                Err(_) => return fallback_result(),
            }
        }
        _ => None,
    };
    let gi = match load_gitignore(&root) {
        Some(p) => p,
        None => return fallback_result(),
    };
    let deadline = Instant::now() + Duration::from_millis(opts.timeout_ms.unwrap_or(20000) as u64);
    let max_bytes = opts.max_bytes.map(|v| v as u64).unwrap_or(5 * 1024 * 1024);
    let mode = opts.output_mode.as_deref().unwrap_or("files_with_matches");
    let head_limit = opts.head_limit.unwrap_or(250);
    let ctx = opts.context.unwrap_or(0) as usize;
    let show_line_numbers = opts.show_line_numbers.unwrap_or(true);

    let mut files: Vec<PathBuf> = Vec::new();
    let mut walk_timed_out = false;
    let mut walk_cancelled = false;
    match fs::metadata(&root) {
        Ok(meta) if meta.is_file() => {
            let name = root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            let glob_ok = match &glob_re { Some(g) => g.is_match(&name), None => true };
            if glob_ok && !is_sensitive_name(&name) {
                files.push(root.clone());
            }
        }
        Ok(_) => walk(&root, &root, glob_re.as_ref(), &gi, &mut files, deadline, &mut walk_timed_out, &is_cancelled, &mut walk_cancelled, progress),
        Err(_) => {}
    }
    if walk_cancelled || is_cancelled() {
        return error_result("E_CANCELLED", "操作已取消", true);
    }
    if walk_timed_out {
        return GrepResult {
            success: true,
            content: Some("搜索超时，返回部分结果。请缩小搜索范围或使用更具体的参数。".to_string()),
            num_files: Some(0),
            truncated: Some(true),
            timed_out: Some(true),
            error: None,
            fallback: None,
            cancelled: Some(false),
            error_code: None,
        };
    }

    let process_limit: usize = if head_limit == 0 { usize::MAX } else { head_limit as usize + 1 };
    let mut timed_out = false;
    let mut cancelled = false;
    let result = if mode == "files_with_matches" {
        let done = std::sync::atomic::AtomicU32::new(0);
        let total = files.len() as u32;
        let outcomes: Vec<FileOutcome> = files.par_iter().map(|f| {
            if is_cancelled() { return FileOutcome::Cancelled; }
            if Instant::now() > deadline { return FileOutcome::Timeout; }
            let n = done.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
            if n % 64 == 0 || n == total { crate::ops::emit_progress(progress, "scan", n, Some(total)); }
            match read_text_safe(f, max_bytes) {
                None => FileOutcome::Skip,
                Some(text) => FileOutcome::Files(text.split('\n').any(|l| re.is_match(l))),
            }
        }).collect();
        let mut matched: Vec<String> = Vec::new();
        for (i, o) in outcomes.into_iter().enumerate() {
            if let FileOutcome::Cancelled = o { cancelled = true; break; }
            if let FileOutcome::Timeout = o { timed_out = true; break; }
            if head_limit != 0 && matched.len() >= process_limit { break; }
            if let FileOutcome::Files(true) = o {
                matched.push(files[i].to_string_lossy().into_owned());
            }
        }
        let truncated = head_limit != 0 && matched.len() > head_limit as usize;
        let items: Vec<String> = if head_limit == 0 { matched } else { matched.into_iter().take(head_limit as usize).collect() };
        let content = if items.is_empty() {
            "No files found.".to_string()
        } else {
            format!("Found {} file(s):\n{}{}", items.len(), items.join("\n"), if truncated { "\n(结果已截断)" } else { "" })
        };
        GrepResult {
            success: true, content: Some(content), num_files: Some(items.len() as u32),
            truncated: Some(truncated), timed_out: None, error: None, fallback: None,
            cancelled: Some(false), error_code: None,
        }
    } else if mode == "count" {
        let done = std::sync::atomic::AtomicU32::new(0);
        let total = files.len() as u32;
        let outcomes: Vec<FileOutcome> = files.par_iter().map(|f| {
            if is_cancelled() { return FileOutcome::Cancelled; }
            if Instant::now() > deadline { return FileOutcome::Timeout; }
            let n = done.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
            if n % 64 == 0 || n == total { crate::ops::emit_progress(progress, "scan", n, Some(total)); }
            match read_text_safe(f, max_bytes) {
                None => FileOutcome::Skip,
                Some(text) => FileOutcome::Count(text.split('\n').filter(|l| re.is_match(l)).count()),
            }
        }).collect();
        let mut lines: Vec<String> = Vec::new();
        let mut total = 0usize;
        for (i, o) in outcomes.into_iter().enumerate() {
            if let FileOutcome::Cancelled = o { cancelled = true; break; }
            if let FileOutcome::Timeout = o { timed_out = true; break; }
            if head_limit != 0 && lines.len() >= process_limit { break; }
            if let FileOutcome::Count(c) = o {
                if c > 0 {
                    lines.push(format!("{}:{}", files[i].to_string_lossy(), c));
                    total += c;
                }
            }
        }
        let truncated = head_limit != 0 && lines.len() > head_limit as usize;
        let items: Vec<String> = if head_limit == 0 { lines } else { lines.into_iter().take(head_limit as usize).collect() };
        let content = format!(
            "Found {} matches across {} file(s):\n{}{}",
            total, items.len(), items.join("\n"), if truncated { "\n(结果已截断)" } else { "" }
        );
        GrepResult {
            success: true, content: Some(content), num_files: Some(items.len() as u32),
            truncated: Some(truncated), timed_out: None, error: None, fallback: None,
            cancelled: Some(false), error_code: None,
        }
    } else {
        let done = std::sync::atomic::AtomicU32::new(0);
        let total = files.len() as u32;
        let outcomes: Vec<FileOutcome> = files.par_iter().map(|f| {
            if is_cancelled() { return FileOutcome::Cancelled; }
            if Instant::now() > deadline { return FileOutcome::Timeout; }
            let n = done.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
            if n % 64 == 0 || n == total { crate::ops::emit_progress(progress, "scan", n, Some(total)); }
            let text = match read_text_safe(f, max_bytes) { Some(t) => t, None => return FileOutcome::Skip };
            let file_lines: Vec<&str> = text.split('\n').collect();
            let mut wanted: BTreeSet<usize> = BTreeSet::new();
            for (i, line) in file_lines.iter().enumerate() {
                if re.is_match(line) {
                    let lo = i.saturating_sub(ctx);
                    let hi = (i + ctx).min(file_lines.len() - 1);
                    for j in lo..=hi { wanted.insert(j); }
                }
            }
            if wanted.is_empty() { return FileOutcome::Skip; }
            let full = f.to_string_lossy().into_owned();
            let mut out: Vec<String> = Vec::with_capacity(wanted.len());
            for idx in wanted {
                let line = trim_line(file_lines[idx], DEFAULT_MAX_CHARS_PER_LINE);
                if show_line_numbers { out.push(format!("{}:{}:{}", full, idx + 1, line)); }
                else { out.push(format!("{}:{}", full, line)); }
            }
            FileOutcome::Lines(out)
        }).collect();
        let mut out_lines: Vec<String> = Vec::new();
        let mut file_count = 0usize;
        for o in outcomes.into_iter() {
            if let FileOutcome::Cancelled = o { cancelled = true; break; }
            if let FileOutcome::Timeout = o { timed_out = true; break; }
            if head_limit != 0 && out_lines.len() >= process_limit { break; }
            if let FileOutcome::Lines(ls) = o {
                file_count += 1;
                out_lines.extend(ls);
                if head_limit != 0 && out_lines.len() >= process_limit { break; }
            }
        }
        let truncated = head_limit != 0 && out_lines.len() > head_limit as usize;
        let items: Vec<String> = if head_limit == 0 { out_lines } else { out_lines.into_iter().take(head_limit as usize).collect() };
        let content = if items.is_empty() {
            "No matches found.".to_string()
        } else {
            format!("{}{}", items.join("\n"), if truncated { "\n(结果已截断)" } else { "" })
        };
        GrepResult {
            success: true, content: Some(content), num_files: Some(file_count as u32),
            truncated: Some(truncated), timed_out: None, error: None, fallback: None,
            cancelled: Some(false), error_code: None,
        }
    };
    if cancelled || is_cancelled() {
        return error_result("E_CANCELLED", "操作已取消", true);
    }
    GrepResult { timed_out: Some(timed_out), ..result }
}

pub struct GrepTask { opts: GrepOptions, cancel: Option<Arc<std::sync::atomic::AtomicBool>>, progress: Option<crate::ops::ProgressFn> }

impl Task for GrepTask {
    type Output = GrepResult;
    type JsValue = GrepResult;
    fn compute(&mut self) -> napi::Result<Self::Output> {
        let out = run_grep(&self.opts, self.cancel.clone(), &self.progress);
        crate::ops::unregister_cancel(self.opts.cancel_id);
        Ok(out)
    }
    fn resolve(&mut self, _env: napi::Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

pub fn grep_search_task(opts: GrepOptions, progress: Option<crate::ops::ProgressFn>) -> napi::bindgen_prelude::AsyncTask<GrepTask> {
    let cancel = crate::ops::register_cancel(opts.cancel_id);
    napi::bindgen_prelude::AsyncTask::new(GrepTask { opts, cancel, progress })
}
