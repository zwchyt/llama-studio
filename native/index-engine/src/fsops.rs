// 文件扫描与指标解析原语（Rust）：
//  - glob_search：Glob 工具的同步遍历/匹配（替代主进程 JS 同步递归 walk）
//  - list_dir：目录列举（含子目录文件数/文件大小统计，替代主进程同步 readdir/stat）
//  - list_flat_files：@ 文件补全的递归扁平列举（带深度/数量上限）
//  - parse_prometheus_metrics：Prometheus 文本指标解析
// 均通过 napi AsyncTask（除纯文本解析外）在 libuv 线程池执行，不阻塞主进程事件循环；
// 语义与 ipc.ts 原 JS 实现保持一致，失败时返回 fallback 让调用方回退。
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use napi::Task;
use napi_derive::napi;
use regex::Regex;
use crate::grep::{glob_to_regex_pattern, load_gitignore, is_gitignored, is_sensitive_name, rel_path, GiPattern};

const GLOB_IGNORE_DIRS: [&str; 2] = [".git", "node_modules"];
const LISTDIR_IGNORE: [&str; 11] = [".git", "node_modules", "__pycache__", "dist", "build", ".next", ".idea", ".vscode", "target", "bin", "obj"];
const FLAT_SKIP: [&str; 8] = [".git", "node_modules", ".hg", ".svn", "dist", "build", "out", ".cache"];

fn utf16_key(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}

/// 近似 ICU 默认 localeCompare（ASCII 文件名常用场景）：先大小写不敏感比较，再小写优先于大写
fn name_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let ua: Vec<u16> = a.encode_utf16().collect();
    let ub: Vec<u16> = b.encode_utf16().collect();
    let n = ua.len().min(ub.len());
    for i in 0..n {
        let ca = ua[i];
        let cb = ub[i];
        let la = if (65..=90).contains(&ca) { ca + 32 } else { ca };
        let lb = if (65..=90).contains(&cb) { cb + 32 } else { cb };
        if la != lb {
            return la.cmp(&lb);
        }
        if ca != cb {
            // 同字母：小写排前（ICU 根排序 a < A）
            let ua_up = (65..=90).contains(&ca);
            let ub_up = (65..=90).contains(&cb);
            return ua_up.cmp(&ub_up);
        }
    }
    ua.len().cmp(&ub.len())
}

// ── Glob ────────────────────────────────────────────────────────────────────

#[napi(object)]
pub struct GlobOptions {
    pub root: String,
    pub pattern: String,
    pub limit: u32,
    pub timeout_ms: u32,
    pub cancel_id: Option<u32>,
}

#[napi(object)]
pub struct GlobResult {
    pub success: bool,
    pub filenames: Option<Vec<String>>,
    pub num_files: Option<u32>,
    pub truncated: Option<bool>,
    pub timed_out: Option<bool>,
    pub error: Option<String>,
    pub fallback: Option<bool>,
    pub cancelled: Option<bool>,
    pub error_code: Option<String>,
}

fn fallback_glob() -> GlobResult {
    GlobResult { success: false, filenames: None, num_files: None, truncated: None, timed_out: None, error: None, fallback: Some(true), cancelled: None, error_code: None }
}

fn glob_error(code: &str, msg: &str, cancelled: bool) -> GlobResult {
    GlobResult {
        success: false, filenames: None, num_files: None, truncated: None, timed_out: Some(false),
        error: Some(msg.to_string()), fallback: None, cancelled: Some(cancelled), error_code: Some(code.to_string()),
    }
}

fn run_glob(opts: &GlobOptions, cancel: Option<Arc<std::sync::atomic::AtomicBool>>, progress: &Option<crate::ops::ProgressFn>) -> GlobResult {
    if crate::ops::root_permission_denied(&opts.root) {
        return glob_error("E_PERMISSION_DENIED", "访问被拒绝：路径非法或不支持 UNC 路径", false);
    }
    let is_cancelled = || cancel.as_ref().map(|f| f.load(std::sync::atomic::Ordering::SeqCst)).unwrap_or(false);
    run_glob_inner(opts, is_cancelled, progress)
}

fn run_glob_inner(opts: &GlobOptions, is_cancelled: impl Fn() -> bool + Sync, progress: &Option<crate::ops::ProgressFn>) -> GlobResult {
    let root = PathBuf::from(&opts.root);
    let re = match Regex::new(&glob_to_regex_pattern(&opts.pattern)) {
        Ok(r) => r,
        Err(_) => return fallback_glob(),
    };
    let gi = match load_gitignore(&root) {
        Some(p) => p,
        None => return fallback_glob(),
    };
    let deadline = Instant::now() + Duration::from_millis(opts.timeout_ms as u64);
    let limit = opts.limit as usize;
    let mut found: Vec<String> = Vec::new();
    let mut timed_out = false;
    let mut cancelled = false;

    fn walk(root: &Path, dir: &Path, re: &Regex, gi: &[GiPattern], found: &mut Vec<String>, limit: usize, deadline: Instant, timed_out: &mut bool, is_cancelled: &dyn Fn() -> bool, cancelled: &mut bool, progress: &Option<crate::ops::ProgressFn>) {
        if *timed_out || *cancelled || found.len() >= limit { return; }
        let entries = match fs::read_dir(dir) { Ok(e) => e, Err(_) => return };
        let mut children: Vec<_> = entries.filter_map(|e| e.ok()).collect();
        children.sort_by_key(|e| utf16_key(&e.file_name().to_string_lossy()));
        for e in children {
            if *timed_out || found.len() >= limit { return; }
            if found.len() % 128 == 0 { crate::ops::emit_progress(progress, "walk", found.len() as u32, None); }
            if is_cancelled() { *cancelled = true; return; }
            if Instant::now() > deadline { *timed_out = true; return; }
            let name = e.file_name().to_string_lossy().into_owned();
            let full = e.path();
            let rel = rel_path(root, &full);
            if is_gitignored(&rel, gi) { continue; }
            let ft = match e.file_type() { Ok(t) => t, Err(_) => continue };
            if ft.is_dir() {
                if GLOB_IGNORE_DIRS.contains(&name.as_str()) { continue; }
                walk(root, &full, re, gi, found, limit, deadline, timed_out, is_cancelled, cancelled, progress);
            } else if ft.is_file() {
                if re.is_match(&rel) && !is_sensitive_name(&name) {
                    found.push(full.to_string_lossy().into_owned());
                }
            }
        }
    }

    match fs::metadata(&root) {
        Ok(meta) if meta.is_file() => {
            let name = root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            if re.is_match(&name) && !is_sensitive_name(&name) {
                found.push(root.to_string_lossy().into_owned());
            }
        }
        Ok(_) => walk(&root, &root, &re, &gi, &mut found, limit, deadline, &mut timed_out, &is_cancelled, &mut cancelled, progress),
        Err(_) => {}
    }
    if cancelled || is_cancelled() {
        return glob_error("E_CANCELLED", "操作已取消", true);
    }
    // 与 JS 默认 sort() 对齐：按 UTF-16 码元序
    found.sort_by_key(|s| utf16_key(s));
    let truncated = found.len() >= limit;
    GlobResult {
        success: true,
        num_files: Some(found.len() as u32),
        filenames: Some(found),
        truncated: Some(truncated),
        timed_out: Some(timed_out),
        error: None,
        fallback: None,
        cancelled: Some(false),
        error_code: None,
    }
}

pub struct GlobTask { opts: GlobOptions, cancel: Option<Arc<std::sync::atomic::AtomicBool>>, progress: Option<crate::ops::ProgressFn> }
impl Task for GlobTask {
    type Output = GlobResult;
    type JsValue = GlobResult;
    fn compute(&mut self) -> napi::Result<Self::Output> {
        let out = run_glob(&self.opts, self.cancel.clone(), &self.progress);
        crate::ops::unregister_cancel(self.opts.cancel_id);
        Ok(out)
    }
    fn resolve(&mut self, _env: napi::Env, output: Self::Output) -> napi::Result<Self::JsValue> { Ok(output) }
}

#[napi]
pub fn glob_search(
    opts: GlobOptions,
    on_progress: Option<crate::ops::ProgressFn>,
) -> napi::bindgen_prelude::AsyncTask<GlobTask> {
    let cancel = crate::ops::register_cancel(opts.cancel_id);
    napi::bindgen_prelude::AsyncTask::new(GlobTask { opts, cancel, progress: on_progress })
}

// ── 目录列举（list-dir）────────────────────────────────────────────────────

#[napi(object)]
pub struct ListDirEntry {
    pub name: String,
    pub is_dir: bool,
    pub file_count: u32,
    pub size: Option<f64>,
}

#[napi(object)]
pub struct ListDirResult {
    pub success: bool,
    pub entries: Option<Vec<ListDirEntry>>,
    pub error: Option<String>,
    pub fallback: Option<bool>,
    pub error_code: Option<String>,
    pub cancelled: Option<bool>,
}

fn run_list_dir(root: &str, cancel: Option<Arc<std::sync::atomic::AtomicBool>>, progress: &Option<crate::ops::ProgressFn>) -> ListDirResult {
    if crate::ops::root_permission_denied(root) {
        return ListDirResult { success: false, entries: None, error: Some("访问被拒绝：路径非法或不支持 UNC 路径".into()), fallback: None, error_code: Some("E_PERMISSION_DENIED".into()), cancelled: Some(false) };
    }
    let is_cancelled = || cancel.as_ref().map(|f| f.load(std::sync::atomic::Ordering::SeqCst)).unwrap_or(false);
    let p = Path::new(root);
    let gi = match load_gitignore(p) {
        Some(v) => v,
        None => return ListDirResult { success: false, entries: None, error: None, fallback: Some(true), error_code: None, cancelled: None },
    };
    let rd = match fs::read_dir(p) {
        Ok(r) => r,
        Err(_) => return ListDirResult { success: false, entries: None, error: None, fallback: Some(true), error_code: None, cancelled: None },
    };
    let mut entries: Vec<ListDirEntry> = Vec::new();
    let mut seen = 0u32;
    for e in rd.filter_map(|e| e.ok()) {
        if is_cancelled() {
            return ListDirResult { success: false, entries: None, error: Some("操作已取消".into()), fallback: None, error_code: Some("E_CANCELLED".into()), cancelled: Some(true) };
        }
        seen += 1;
        if seen % 64 == 0 { crate::ops::emit_progress(progress, "list", seen, None); }
        let name = e.file_name().to_string_lossy().into_owned();
        let ft = match e.file_type() { Ok(t) => t, Err(_) => continue };
        if !(ft.is_dir() || ft.is_file()) { continue; }
        if LISTDIR_IGNORE.contains(&name.as_str()) { continue; }
        if name.starts_with('.') { continue; }
        if !gi.is_empty() && is_gitignored(&name, &gi) { continue; }
        if ft.is_dir() {
            let count = fs::read_dir(e.path()).map(|r| r.count() as u32).unwrap_or(0);
            entries.push(ListDirEntry { name, is_dir: true, file_count: count, size: None });
        } else {
            let size = fs::metadata(e.path()).ok().map(|m| m.len() as f64);
            entries.push(ListDirEntry { name, is_dir: false, file_count: 0, size });
        }
    }
    crate::ops::emit_progress(progress, "list", seen, Some(seen));
    ListDirResult { success: true, entries: Some(entries), error: None, fallback: None, error_code: None, cancelled: Some(false) }
}

pub struct ListDirTask { root: String, cancel_id: Option<u32>, cancel: Option<Arc<std::sync::atomic::AtomicBool>>, progress: Option<crate::ops::ProgressFn> }
impl Task for ListDirTask {
    type Output = ListDirResult;
    type JsValue = ListDirResult;
    fn compute(&mut self) -> napi::Result<Self::Output> {
        let out = run_list_dir(&self.root, self.cancel.clone(), &self.progress);
        crate::ops::unregister_cancel(self.cancel_id);
        Ok(out)
    }
    fn resolve(&mut self, _env: napi::Env, output: Self::Output) -> napi::Result<Self::JsValue> { Ok(output) }
}

#[napi]
pub fn list_dir(
    root: String,
    cancel_id: Option<u32>,
    on_progress: Option<crate::ops::ProgressFn>,
) -> napi::bindgen_prelude::AsyncTask<ListDirTask> {
    let cancel = crate::ops::register_cancel(cancel_id);
    napi::bindgen_prelude::AsyncTask::new(ListDirTask { root, cancel_id, cancel, progress: on_progress })
}

// ── 扁平文件列举（list-flat-files）──────────────────────────────────────────

#[napi(object)]
pub struct FlatFileEntry {
    pub name: String,
    pub path: String,
    pub rel_path: String,
}

#[napi(object)]
pub struct FlatFilesResult {
    pub success: bool,
    pub files: Option<Vec<FlatFileEntry>>,
    pub truncated: Option<bool>,
    pub total: Option<u32>,
    pub error: Option<String>,
    pub fallback: Option<bool>,
    pub timed_out: Option<bool>,
    pub cancelled: Option<bool>,
    pub error_code: Option<String>,
}

fn run_flat_files(opts: &FlatFilesOptions, cancel: Option<Arc<std::sync::atomic::AtomicBool>>, progress: &Option<crate::ops::ProgressFn>) -> FlatFilesResult {
    let root = opts.root.as_str();
    if crate::ops::root_permission_denied(root) {
        return FlatFilesResult {
            success: false, files: None, truncated: None, total: None,
            error: Some("访问被拒绝：路径非法或不支持 UNC 路径".into()), fallback: None,
            timed_out: Some(false), cancelled: Some(false), error_code: Some("E_PERMISSION_DENIED".into()),
        };
    }
    let is_cancelled = || cancel.as_ref().map(|f| f.load(std::sync::atomic::Ordering::SeqCst)).unwrap_or(false);
    let deadline = Instant::now() + Duration::from_millis(opts.timeout_ms.unwrap_or(10_000) as u64);
    let root_path = PathBuf::from(root);
    let max_depth = opts.max_depth.max(1);
    let max_files = opts.max_files.max(1) as usize;
    let mut files: Vec<FlatFileEntry> = Vec::new();
    let mut truncated = false;
    let mut timed_out = false;
    let mut cancelled = false;

    #[allow(clippy::too_many_arguments)]
    fn walk(root: &Path, cur: &Path, depth: u32, max_depth: u32, max_files: usize, files: &mut Vec<FlatFileEntry>, truncated: &mut bool, timed_out: &mut bool, cancelled: &mut bool, deadline: Instant, is_cancelled: &dyn Fn() -> bool, progress: &Option<crate::ops::ProgressFn>) {
        if *truncated || *timed_out || *cancelled || depth > max_depth { return; }
        let rd = match fs::read_dir(cur) { Ok(r) => r, Err(_) => return };
        let mut entries: Vec<_> = rd.filter_map(|e| e.ok()).collect();
        entries.sort_by(|a, b| name_cmp(&a.file_name().to_string_lossy(), &b.file_name().to_string_lossy()));
        for e in entries {
            if *truncated || *timed_out || *cancelled { return; }
            if files.len() % 64 == 0 { crate::ops::emit_progress(progress, "walk", files.len() as u32, None); }
            if is_cancelled() { *cancelled = true; return; }
            if Instant::now() > deadline { *timed_out = true; return; }
            let name = e.file_name().to_string_lossy().into_owned();
            let full = e.path();
            let ft = match e.file_type() { Ok(t) => t, Err(_) => continue };
            if ft.is_dir() {
                if FLAT_SKIP.contains(&name.as_str()) { continue; }
                walk(root, &full, depth + 1, max_depth, max_files, files, truncated, timed_out, cancelled, deadline, is_cancelled, progress);
            } else if ft.is_file() {
                if files.len() >= max_files { *truncated = true; return; }
                let rel = rel_path(root, &full);
                files.push(FlatFileEntry {
                    name,
                    path: full.to_string_lossy().into_owned(),
                    rel_path: rel,
                });
            }
        }
    }
    walk(&root_path, &root_path, 1, max_depth, max_files, &mut files, &mut truncated, &mut timed_out, &mut cancelled, deadline, &is_cancelled, progress);
    if cancelled || is_cancelled() {
        return FlatFilesResult {
            success: false, files: None, truncated: None, total: None,
            error: Some("操作已取消".into()), fallback: None,
            timed_out: Some(false), cancelled: Some(true), error_code: Some("E_CANCELLED".into()),
        };
    }
    let total = files.len() as u32;
    FlatFilesResult {
        success: true,
        files: Some(files),
        truncated: Some(truncated),
        total: Some(total),
        error: None,
        fallback: None,
        timed_out: Some(timed_out),
        cancelled: Some(false),
        error_code: None,
    }
}

#[napi(object)]
pub struct FlatFilesOptions {
    pub root: String,
    pub max_depth: u32,
    pub max_files: u32,
    pub timeout_ms: Option<u32>,
    pub cancel_id: Option<u32>,
}

pub struct FlatFilesTask { opts: FlatFilesOptions, cancel: Option<Arc<std::sync::atomic::AtomicBool>>, progress: Option<crate::ops::ProgressFn> }
impl Task for FlatFilesTask {
    type Output = FlatFilesResult;
    type JsValue = FlatFilesResult;
    fn compute(&mut self) -> napi::Result<Self::Output> {
        let out = run_flat_files(&self.opts, self.cancel.clone(), &self.progress);
        crate::ops::unregister_cancel(self.opts.cancel_id);
        Ok(out)
    }
    fn resolve(&mut self, _env: napi::Env, output: Self::Output) -> napi::Result<Self::JsValue> { Ok(output) }
}

#[napi]
pub fn list_flat_files(
    opts: FlatFilesOptions,
    on_progress: Option<crate::ops::ProgressFn>,
) -> napi::bindgen_prelude::AsyncTask<FlatFilesTask> {
    let cancel = crate::ops::register_cancel(opts.cancel_id);
    napi::bindgen_prelude::AsyncTask::new(FlatFilesTask { opts, cancel, progress: on_progress })
}

// ── Prometheus 指标解析 ─────────────────────────────────────────────────────

#[napi(object)]
pub struct PromMetric {
    pub name: String,
    pub value: f64,
}

/// 近似 JS parseFloat：取字符串前缀中的最长合法数字
fn parse_float_prefix(s: &str) -> Option<f64> {
    if let Ok(v) = s.parse::<f64>() { return Some(v); }
    let b = s.as_bytes();
    let mut i = 0usize;
    if i < b.len() && (b[i] == b'+' || b[i] == b'-') { i += 1; }
    let start_digits = i;
    while i < b.len() && b[i].is_ascii_digit() { i += 1; }
    if i < b.len() && b[i] == b'.' {
        i += 1;
        while i < b.len() && b[i].is_ascii_digit() { i += 1; }
    }
    if i == start_digits { return None; }
    if i < b.len() && (b[i] == b'e' || b[i] == b'E') {
        let mut j = i + 1;
        if j < b.len() && (b[j] == b'+' || b[j] == b'-') { j += 1; }
        let exp_start = j;
        while j < b.len() && b[j].is_ascii_digit() { j += 1; }
        if j > exp_start { i = j; }
    }
    s[..i].parse::<f64>().ok()
}

#[napi]
pub fn parse_prometheus_metrics(text: String) -> Vec<PromMetric> {
    let mut out: Vec<PromMetric> = Vec::new();
    let mut index: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for line in text.split('\n') {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') { continue; }
        let parts: Vec<&str> = trimmed.split_whitespace().collect();
        if parts.len() < 2 { continue; }
        let val = match parse_float_prefix(parts[parts.len() - 1]) { Some(v) => v, None => continue };
        let name = parts[0].split('{').next().unwrap_or(parts[0]).to_string();
        if let Some(&i) = index.get(&name) {
            out[i].value = val;
        } else {
            index.insert(name.clone(), out.len());
            out.push(PromMetric { name, value: val });
        }
    }
    out
}
