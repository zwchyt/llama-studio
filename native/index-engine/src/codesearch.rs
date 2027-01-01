// 代码搜索内核（M4）：与 retrievalService.ts 的 chunkFile / indexFile / resyncIndex / search 等价。
use std::collections::{HashMap, HashSet};
use std::path::Path;
use napi_derive::napi;
use crate::codemap::{utf16_trim_slice, FileSkeleton};
use crate::tokenizer::tokenize;

const CHUNK_MAX_LINES: usize = 120;
const CHUNK_MIN_LINES: usize = 5;
const CHUNK_WINDOW_NO_SYMBOL: usize = 60;
const SNIPPET_CAP: usize = 240;
const BM25_K1: f64 = 1.2;
const BM25_B: f64 = 0.75;
const PER_FILE_CAP: usize = 2;
const LOW_CONFIDENCE_SCORE: f64 = 5.0;
const LOW_CONFIDENCE_COVERAGE: f64 = 0.45;
const SYMBOL_EXACT_BOOST: f64 = 1.6;
const BODY_EXACT_BOOST: f64 = 1.25;
const FRESH_BOOST: f64 = 1.1;
pub(crate) const RESYNC_FILES_PER_QUERY: usize = 50;

#[napi(object)]
pub struct CodeSearchHitNative {
    pub rel_path: String,
    pub start_line: u32,
    pub end_line: u32,
    pub symbol: String,
    pub kind: String,
    pub score: f64,
    pub snippet: String,
}

#[derive(Clone)]
pub(crate) struct CodeChunk {
    pub rel_path: String,
    pub start_line: u32,
    pub end_line: u32,
    pub symbol: String,
    pub kind: String,
    pub snippet: String,
    pub tf: HashMap<String, u32>,
    pub len: usize,
    pub mtime_ms: f64,
}

pub(crate) struct SearchIndex {
    pub chunks: HashMap<usize, CodeChunk>,
    pub by_file: HashMap<String, Vec<usize>>,
    pub df: HashMap<String, usize>,
    pub postings: HashMap<String, Vec<usize>>,
    pub total_len: usize,
    pub file_hashes: HashMap<String, String>,
    pub next_id: usize,
    pub built: bool,
    pub building: bool,
}

impl SearchIndex {
    pub fn new() -> Self {
        Self {
            chunks: HashMap::new(), by_file: HashMap::new(), df: HashMap::new(),
            postings: HashMap::new(), total_len: 0, file_hashes: HashMap::new(),
            next_id: 1, built: false, building: false,
        }
    }
}

pub(crate) fn js_trim_line(s: &str) -> String {
    let u = crate::chunker::to_units(s);
    crate::chunker::from_units(crate::chunker::trim_u16(&u))
}

fn extend_up_for_comments(lines: &[&str], sym_line1: usize) -> usize {
    let mut i = sym_line1 as isize - 2;
    while i >= 0 {
        let l = js_trim_line(lines[i as usize]);
        if l.starts_with("//") || l.starts_with("/*") || l.starts_with('*')
            || l.starts_with('#') || l.starts_with("--") || l.starts_with("<!--") {
            i -= 1;
        } else { break; }
    }
    (i + 2) as usize
}

pub(crate) fn chunk_file(rel_path: &str, content: &str, skel: &FileSkeleton) -> Vec<CodeChunk> {
    let lines: Vec<&str> = content.split('\n').collect();
    let total = lines.len();
    let mut out: Vec<CodeChunk> = Vec::new();
    let push = |out: &mut Vec<CodeChunk>, start: usize, end: usize, symbol: String, kind: String| {
        if end < start { return; }
        let body = lines[start - 1..end].join("\n");
        if js_trim_line(&body).is_empty() { return; }
        let tokens = tokenize(&body);
        if tokens.is_empty() { return; }
        let mut tf: HashMap<String, u32> = HashMap::new();
        for t in &tokens { *tf.entry(t.clone()).or_insert(0) += 1; }
        let len = tokens.len();
        out.push(CodeChunk {
            rel_path: rel_path.to_string(), start_line: start as u32, end_line: end as u32,
            symbol, kind, snippet: utf16_trim_slice(&body, SNIPPET_CAP),
            tf, len, mtime_ms: skel.mtime_ms,
        });
    };

    let mut bounds: Vec<(usize, &str, &str)> = skel.symbols.iter()
        .filter(|s| s.line >= 1 && (s.line as usize) <= total)
        .map(|s| (s.line as usize, s.name.as_str(), s.kind.as_str()))
        .collect();
    bounds.sort_by_key(|b| b.0);
    if bounds.is_empty() {
        let mut s = 1usize;
        while s <= total {
            push(&mut out, s, (s + CHUNK_WINDOW_NO_SYMBOL - 1).min(total), "(段落)".into(), "block".into());
            s += CHUNK_WINDOW_NO_SYMBOL;
        }
        return out;
    }
    let starts: Vec<usize> = bounds.iter().map(|b| extend_up_for_comments(&lines, b.0)).collect();
    if starts[0] > 1 { push(&mut out, 1, starts[0] - 1, "(模块头)".into(), "module".into()); }
    for i in 0..bounds.len() {
        let start = starts[i];
        let end = if i + 1 < bounds.len() { starts[i + 1].saturating_sub(1).max(start) } else { total };
        let (_, sym, kind) = bounds[i];
        let span = end - start + 1;
        if span <= CHUNK_MAX_LINES {
            let merge = span < CHUNK_MIN_LINES
                && out.last().map(|p| p.end_line as usize == start - 1).unwrap_or(false)
                && ((out.last().unwrap().end_line - out.last().unwrap().start_line + 1) as usize + span) <= CHUNK_MAX_LINES;
            if merge {
                let prev = out.last_mut().unwrap();
                let merged = lines[(prev.start_line as usize) - 1..end].join("\n");
                let tokens = tokenize(&merged);
                let mut tf: HashMap<String, u32> = HashMap::new();
                for t in &tokens { *tf.entry(t.clone()).or_insert(0) += 1; }
                prev.end_line = end as u32;
                prev.symbol = format!("{}+{}", prev.symbol, sym);
                prev.tf = tf;
                prev.len = tokens.len();
                prev.snippet = utf16_trim_slice(&merged, SNIPPET_CAP);
            } else {
                push(&mut out, start, end, sym.to_string(), kind.to_string());
            }
        } else {
            let mut part = 1usize;
            let mut s = start;
            while s <= end {
                let e = (s + CHUNK_MAX_LINES - 1).min(end);
                let name = if part == 1 { sym.to_string() } else { format!("{}（续{}）", sym, part) };
                push(&mut out, s, e, name, kind.to_string());
                s += CHUNK_MAX_LINES;
                part += 1;
            }
        }
    }
    out
}
pub(crate) fn remove_file_chunks(idx: &mut SearchIndex, rel: &str) {
    let ids = match idx.by_file.remove(rel) { Some(v) => v, None => return };
    let removing: HashSet<usize> = ids.iter().copied().collect();
    let mut terms: HashSet<String> = HashSet::new();
    for id in &ids {
        if let Some(c) = idx.chunks.get(id) {
            for term in c.tf.keys() {
                terms.insert(term.clone());
                let d = idx.df.get(term).copied().unwrap_or(1) - 1;
                if d <= 0 { idx.df.remove(term); } else { idx.df.insert(term.clone(), d); }
            }
            idx.total_len -= c.len;
            idx.chunks.remove(id);
        }
    }
    for term in terms {
        if let Some(arr) = idx.postings.get_mut(&term) {
            arr.retain(|x| !removing.contains(x));
            if arr.is_empty() { idx.postings.remove(&term); }
        }
    }
    idx.file_hashes.remove(rel);
}

pub(crate) fn index_file(idx: &mut SearchIndex, root: &Path, rel: &str, skel: &FileSkeleton) {
    remove_file_chunks(idx, rel);
    if skel.size > crate::codemap::FILE_SIZE_CAP as f64 {
        idx.file_hashes.insert(rel.to_string(), skel.hash.clone());
        return;
    }
    let content = match std::fs::read(root.join(rel)) {
        Ok(b) => String::from_utf8_lossy(&b).into_owned(),
        Err(_) => return,
    };
    let chunks = chunk_file(rel, &content, skel);
    let mut ids: Vec<usize> = Vec::with_capacity(chunks.len());
    for c in chunks {
        let id = idx.next_id;
        idx.next_id += 1;
        idx.total_len += c.len;
        for term in c.tf.keys() {
            *idx.df.entry(term.clone()).or_insert(0) += 1;
            idx.postings.entry(term.clone()).or_default().push(id);
        }
        idx.chunks.insert(id, c);
        ids.push(id);
    }
    idx.by_file.insert(rel.to_string(), ids);
    idx.file_hashes.insert(rel.to_string(), skel.hash.clone());
}

pub(crate) fn build_search_index(
    root: &Path,
    files: &[FileSkeleton],
    progress: &Option<crate::ops::ProgressFn>,
    cancel: Option<&std::sync::Arc<std::sync::atomic::AtomicBool>>,
) -> SearchIndex {
    let mut idx = SearchIndex::new();
    let total = files.len();
    for (i, skel) in files.iter().enumerate() {
        if let Some(c) = cancel {
            if c.load(std::sync::atomic::Ordering::SeqCst) {
                // 取消：丢弃半成品索引，保持未构建状态
                return SearchIndex::new();
            }
        }
        if i % 32 == 0 || i + 1 == total {
            crate::ops::emit_progress(progress, "search", i as u32, Some(total as u32));
        }
        index_file(&mut idx, root, &skel.rel_path, skel);
    }
    idx.built = true;
    idx
}

/// 返回索引内容是否变化（调用方据此失效结果缓存）
pub(crate) fn resync_search_index(idx: &mut SearchIndex, root: &Path, files: &[FileSkeleton]) -> bool {
    let by_path: HashSet<&str> = files.iter().map(|f| f.rel_path.as_str()).collect();
    let removed: Vec<String> = idx.file_hashes.keys()
        .filter(|rel| !by_path.contains(rel.as_str()))
        .cloned()
        .collect();
    let mut changed = !removed.is_empty();
    for rel in removed { remove_file_chunks(idx, &rel); }
    let mut done = 0usize;
    for skel in files {
        if done >= RESYNC_FILES_PER_QUERY { break; }
        if idx.file_hashes.get(&skel.rel_path) != Some(&skel.hash) {
            index_file(idx, root, &skel.rel_path, skel);
            done += 1;
            changed = true;
        }
    }
    changed
}
fn js_round(x: f64) -> f64 {
    if !x.is_finite() { x } else { (x + 0.5).floor() }
}

fn exact_identifiers(query: &str) -> Vec<String> {
    let b = query.as_bytes();
    let mut out: Vec<String> = Vec::new();
    let mut i = 0usize;
    while i < b.len() {
        let c = b[i];
        if c.is_ascii_alphabetic() || c == b'_' || c == b'$' {
            let start = i;
            let mut k = i;
            while k < b.len() && (b[k].is_ascii_alphanumeric() || b[k] == b'_' || b[k] == b'$') { k += 1; }
            if k - start >= 4 {
                let ident = query[start..k].to_ascii_lowercase();
                if !out.contains(&ident) { out.push(ident); }
            }
            i = k;
        } else { i += 1; }
    }
    out
}

fn file_role_weight(rel_path: &str) -> f64 {
    let p = rel_path.to_ascii_lowercase();
    let parts: Vec<&str> = p.split('/').collect();
    if parts.len() >= 2 && parts[..parts.len() - 1].iter()
        .any(|s| matches!(*s, "test" | "tests" | "__tests__" | "spec")) {
        return 0.8;
    }
    // /\.(test|spec)\.\w+$/：取最后一个 marker，其尾部必须全为 ASCII 单词字符（\w 不含 '.'）
    let last = [".test.", ".spec."].iter()
        .filter_map(|m| p.rfind(m).map(|i| (i, m.len())))
        .max_by_key(|x| x.0);
    if let Some((idx, len)) = last {
        let tail = &p[idx + len..];
        if !tail.is_empty() && tail.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_') {
            return 0.8;
        }
    }
    if p.ends_with(".md") { return 0.9; }
    if p.ends_with(".json") || p.ends_with(".yaml") || p.ends_with(".yml") || p.ends_with(".toml") { return 0.7; }
    1.0
}

struct Scored {
    id: usize,
    score: f64,
    coverage: f64,
}

pub(crate) fn search_code_index(idx: &SearchIndex, query: &str, limit: usize) -> (Vec<CodeSearchHitNative>, bool) {
    let empty = (Vec::new(), true);
    let q_tokens = tokenize(query);
    if q_tokens.is_empty() { return empty; }
    let mut q_set: Vec<String> = Vec::new();
    let mut q_seen: HashSet<String> = HashSet::new();
    for t in q_tokens { if q_seen.insert(t.clone()) { q_set.push(t); } }
    let exact_idents = exact_identifiers(query);
    let n = idx.chunks.len();
    if n == 0 { return empty; }
    let avgdl = idx.total_len as f64 / n as f64;
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0);

    let mut q_idf: Vec<f64> = Vec::with_capacity(q_set.len());
    let mut q_idf_total = 0.0f64;
    for term in &q_set {
        let df = idx.df.get(term).copied().unwrap_or(0);
        let v = (1.0 + (n as f64 - df as f64 + 0.5) / (df as f64 + 0.5)).ln();
        q_idf.push(v);
        q_idf_total += v;
    }
    let mut candidate_ids: Vec<usize> = Vec::new();
    let mut cand_seen: HashSet<usize> = HashSet::new();
    for term in &q_set {
        if let Some(arr) = idx.postings.get(term) {
            for &id in arr { if cand_seen.insert(id) { candidate_ids.push(id); } }
        }
    }
    let mut scored: Vec<Scored> = Vec::new();
    for id in candidate_ids {
        let c = match idx.chunks.get(&id) { Some(c) => c, None => continue };
        let mut score = 0.0f64;
        let mut matched_idf = 0.0f64;
        for (term, idf) in q_set.iter().zip(q_idf.iter()) {
            let tf = match c.tf.get(term) { Some(&v) => v as f64, None => continue };
            matched_idf += idf;
            score += idf * (tf * (BM25_K1 + 1.0))
                / (tf + BM25_K1 * (1.0 - BM25_B + BM25_B * c.len as f64 / avgdl));
        }
        if score <= 0.0 { continue; }
        let coverage = if q_idf_total > 0.0 { matched_idf / q_idf_total } else { 0.0 };
        let sym_lower = c.symbol.to_lowercase();
        for ident in &exact_idents {
            if sym_lower.contains(ident) { score *= SYMBOL_EXACT_BOOST; break; }
            if c.tf.contains_key(ident) { score *= BODY_EXACT_BOOST; break; }
        }
        score *= file_role_weight(&c.rel_path);
        if now_ms - c.mtime_ms < 24.0 * 3600.0 * 1000.0 { score *= FRESH_BOOST; }
        scored.push(Scored { id, score, coverage });
    }
    scored.sort_by(|a, b| b.score.total_cmp(&a.score));
    let mut hits: Vec<CodeSearchHitNative> = Vec::new();
    let mut per_file: HashMap<String, usize> = HashMap::new();
    for s in &scored {
        if hits.len() >= limit { break; }
        let c = &idx.chunks[&s.id];
        let used = per_file.entry(c.rel_path.clone()).or_insert(0);
        if *used >= PER_FILE_CAP { continue; }
        *used += 1;
        hits.push(CodeSearchHitNative {
            rel_path: c.rel_path.clone(), start_line: c.start_line, end_line: c.end_line,
            symbol: c.symbol.clone(), kind: c.kind.clone(),
            score: js_round(s.score * 100.0) / 100.0,
            snippet: c.snippet.clone(),
        });
    }
    let low_confidence = hits.is_empty()
        || scored.first().map(|s| s.score).unwrap_or(0.0) < LOW_CONFIDENCE_SCORE
        || scored.first().map(|s| s.coverage).unwrap_or(0.0) < LOW_CONFIDENCE_COVERAGE;
    (hits, low_confidence)
}


