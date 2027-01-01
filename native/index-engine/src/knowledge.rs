// 知识库 BM25 索引（M2）：与 knowledgeService.ts 的 getIndex / search 严格等价。
// 索引常驻 Rust 内存（chunks / tf / df / totalLen），查询全程不跨语言搬运块正文。
// 浮点累加顺序、稳定排序、截断与置信度阈值必须与 TS 实现一致（见差分测试）。

use std::collections::{HashMap, HashSet};
use napi_derive::napi;
use regex::Regex;
use crate::chunker::derive_chunk_title;
use crate::tokenizer::tokenize;

const BM25_K1: f64 = 1.2;
const BM25_B: f64 = 0.75;
const QUERY_TERM_KEEP: usize = 12;
const ADJACENCY_PAIR_MAX: usize = 8;
const ADJACENCY_CANDIDATES: usize = 64;
const PHRASE_BOOST_MAX: f64 = 3.0;
const RELATIVE_NOISE_RATIO: f64 = 0.15;
const MIN_HIT_SCORE: f64 = 1.0;
const LOW_CONFIDENCE_SCORE: f64 = 3.0;
const LOW_CONFIDENCE_COVERAGE: f64 = 0.4;
const LOW_IDF_AVG: f64 = 0.5;
const FUSION_SCALE: f64 = 6.0;
const DOMINANT_MARGIN: f64 = 2.0;
const DOMINANT_MIN_SCORE: f64 = 1.0;
const MATCHED_TERM_KEEP: usize = 8;
const SUGGEST_TERM_KEEP: usize = 4;

#[napi(object)]
pub struct KbChunkInput {
    pub doc_id: String,
    pub doc_name: String,
    pub ordinal: u32,
    pub text: String,
    pub title: String,
}

#[napi(object)]
pub struct KbHitNative {
    pub doc_name: String,
    pub ordinal: u32,
    pub text: String,
    pub title: String,
    pub score: f64,
    pub matched: Vec<String>,
    pub adjacent: Option<f64>,
    pub fusion_weight: f64,
}

#[napi(object)]
pub struct KbQueryResult {
    pub hits: Vec<KbHitNative>,
    pub low_confidence: bool,
    pub suggested_query: String,
}

struct ChunkData {
    doc_id: String,
    doc_name: String,
    ordinal: u32,
    text: String,
    title: String,
    tf: HashMap<String, u32>,
    len: usize,
}

struct Scored {
    i: usize,
    score: f64,
    coverage: f64,
    adjacent: f64,
}

fn js_round(x: f64) -> f64 {
    if !x.is_finite() { x } else { (x + 0.5).floor() }
}

fn empty_result() -> KbQueryResult {
    KbQueryResult { hits: Vec::new(), low_confidence: true, suggested_query: String::new() }
}
fn is_js_ws(ch: char) -> bool {
    matches!(ch, '\u{0009}'..='\u{000D}' | ' ' | '\u{00A0}' | '\u{1680}'
        | '\u{2000}'..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}'
        | '\u{205F}' | '\u{3000}' | '\u{FEFF}')
}

fn escape_re(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        if matches!(ch, '.' | '*' | '+' | '?' | '^' | '$' | '{' | '}' | '(' | ')' | '|' | '[' | ']' | '\\') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// 与 knowledgeService.ts 的 buildPhraseMatchers 等价
fn build_phrase_matchers(query: &str) -> Vec<Regex> {
    let trimmed = query.trim_matches(is_js_ws);
    let words: Vec<&str> = trimmed.split(is_js_ws).filter(|s| !s.is_empty()).take(ADJACENCY_PAIR_MAX + 1).collect();
    if words.is_empty() { return Vec::new(); }
    let mut out = Vec::new();
    if words.len() == 1 {
        let w = words[0];
        if w.encode_utf16().count() >= 4 {
            if let Ok(re) = Regex::new(&format!("(?i){}", escape_re(w))) { out.push(re); }
        }
        return out;
    }
    for pair in words.windows(2).take(ADJACENCY_PAIR_MAX) {
        let pat = format!("(?i){}[^A-Za-z0-9]{{0,{}}}{}", escape_re(pair[0]), 4, escape_re(pair[1]));
        if let Ok(re) = Regex::new(&pat) { out.push(re); }
    }
    out
}

#[napi]
pub struct KbIndex {
    chunks: Vec<ChunkData>,
    df: HashMap<String, usize>,
    total_len: usize,
    doc_ids: HashSet<String>,
}

#[napi]
impl KbIndex {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self { chunks: Vec::new(), df: HashMap::new(), total_len: 0, doc_ids: HashSet::new() }
    }

    #[napi]
    pub fn build(&mut self, chunks: Vec<KbChunkInput>) -> u32 {
        self.chunks.clear();
        self.df.clear();
        self.total_len = 0;
        self.doc_ids.clear();
        for c in chunks {
            self.doc_ids.insert(c.doc_id.clone());
            // 检索只认块内容 + 标题，不含文档名（与 TS getIndex 一致）
            let mut tokens = tokenize(&c.text);
            tokens.extend(tokenize(&c.title));
            let len = tokens.len();
            let mut tf: HashMap<String, u32> = HashMap::new();
            for t in tokens {
                *tf.entry(t).or_insert(0) += 1;
            }
            for term in tf.keys() {
                *self.df.entry(term.clone()).or_insert(0) += 1;
            }
            self.total_len += len;
            self.chunks.push(ChunkData {
                doc_id: c.doc_id, doc_name: c.doc_name, ordinal: c.ordinal,
                text: c.text, title: c.title, tf, len,
            });
        }
        self.chunks.len() as u32
    }

    #[napi]
    pub fn has_doc(&self, doc_id: String) -> bool {
        self.doc_ids.contains(&doc_id)
    }

    #[napi]
    pub fn chunk_count(&self) -> u32 {
        self.chunks.len() as u32
    }

    #[napi]
    pub fn clear(&mut self) {
        self.chunks.clear();
        self.df.clear();
        self.total_len = 0;
        self.doc_ids.clear();
    }

    #[napi]
    pub fn search(&self, query: String, limit: u32, doc_id: Option<String>) -> KbQueryResult {
        let q_tokens = tokenize(&query);
        if q_tokens.is_empty() { return empty_result(); }
        let n = self.chunks.len();
        if n == 0 { return empty_result(); }
        let avgdl = self.total_len as f64 / n as f64;
        let avgdl = if avgdl == 0.0 { 1.0 } else { avgdl };
        let phrase_matchers = build_phrase_matchers(&query);

        // 查询词集：按 df 过滤并算 idf（保留插入序，供稳定排序与覆盖率口径）
        let mut q_idf: Vec<(String, f64)> = Vec::new();
        let mut q_idf_map: HashMap<String, f64> = HashMap::new();
        let mut q_terms: HashSet<String> = HashSet::new();
        for term in &q_tokens {
            if !q_terms.insert(term.clone()) { continue; }
            let df = match self.df.get(term) {
                Some(&d) if d > 0 => d,
                _ => continue,
            };
            let idf = (1.0 + (n as f64 - df as f64 + 0.5) / (df as f64 + 0.5)).ln();
            q_idf.push((term.clone(), idf));
            q_idf_map.insert(term.clone(), idf);
        }
        if q_idf.is_empty() { return empty_result(); }

        // 有效查询词：超过 QUERY_TERM_KEEP 时按 idf 降序稳定截断
        let mut effective = q_idf.clone();
        if effective.len() > QUERY_TERM_KEEP {
            effective.sort_by(|a, b| b.1.total_cmp(&a.1));
            effective.truncate(QUERY_TERM_KEEP);
        }
        let q_idf_total: f64 = effective.iter().map(|(_, v)| *v).sum();

        let mut scored: Vec<Scored> = Vec::new();
        for (i, c) in self.chunks.iter().enumerate() {
            if let Some(ref d) = doc_id {
                if &c.doc_id != d { continue; }
            }
            let mut score = 0.0f64;
            let mut matched_idf = 0.0f64;
            for (term, idf) in &effective {
                let tf = match c.tf.get(term) {
                    Some(&v) => v as f64,
                    None => continue,
                };
                matched_idf += idf;
                score += idf * (tf * (BM25_K1 + 1.0))
                    / (tf + BM25_K1 * (1.0 - BM25_B + BM25_B * c.len as f64 / avgdl));
            }
            if score <= 0.0 { continue; }
            let coverage = if q_idf_total > 0.0 { matched_idf / q_idf_total } else { 0.0 };
            scored.push(Scored { i, score, coverage, adjacent: 0.0 });
        }
        scored.sort_by(|a, b| b.score.total_cmp(&a.score));
        // 词序加权：仅对前 64 个高分候选做正则扫描
        if !phrase_matchers.is_empty() {
            let mut boosted = false;
            for k in 0..scored.len().min(ADJACENCY_CANDIDATES) {
                let c = &self.chunks[scored[k].i];
                let hit_pairs = phrase_matchers.iter().filter(|re| re.is_match(&c.text)).count();
                if hit_pairs == 0 { continue; }
                let adjacent = hit_pairs as f64 / phrase_matchers.len() as f64;
                scored[k].score *= 1.0 + PHRASE_BOOST_MAX * adjacent;
                scored[k].adjacent = adjacent;
                boosted = true;
            }
            if boosted { scored.sort_by(|a, b| b.score.total_cmp(&a.score)); }
        }

        let best_score = scored.first().map(|s| s.score).unwrap_or(0.0);
        let avg_idf = if !effective.is_empty() { q_idf_total / effective.len() as f64 } else { 0.0 };
        let no_discrimination = avg_idf < LOW_IDF_AVG && best_score < MIN_HIT_SCORE;
        let cutoff = if no_discrimination {
            best_score * RELATIVE_NOISE_RATIO
        } else {
            (best_score * RELATIVE_NOISE_RATIO).max(MIN_HIT_SCORE)
        };
        let missing_idf = (1.0 + (n as f64 + 0.5) / 0.5).ln();
        let q_idf_full = q_idf_total + (q_terms.len() - q_idf.len()) as f64 * missing_idf;
        let lib_quality = (best_score / FUSION_SCALE).min(1.0);
        let cap = limit.max(1) as usize;

        let mut hits: Vec<KbHitNative> = Vec::new();
        for s in &scored {
            if hits.len() >= cap { break; }
            if s.score < cutoff { break; }
            let c = &self.chunks[s.i];
            let mut matched: Vec<(String, f64)> = effective.iter()
                .filter(|(t, _)| c.tf.contains_key(t))
                .cloned()
                .collect();
            matched.sort_by(|a, b| b.1.total_cmp(&a.1));
            matched.truncate(MATCHED_TERM_KEEP);
            let matched_idf_full: f64 = effective.iter()
                .filter(|(t, _)| c.tf.contains_key(t))
                .map(|(_, v)| *v)
                .sum();
            let fusion_weight = if q_idf_full > 0.0 {
                js_round((matched_idf_full / q_idf_full) * lib_quality * 1000.0) / 1000.0
            } else {
                0.0
            };
            hits.push(KbHitNative {
                doc_name: c.doc_name.clone(),
                ordinal: c.ordinal,
                text: c.text.clone(),
                title: if c.title.is_empty() { derive_chunk_title(&c.text) } else { c.title.clone() },
                score: js_round(s.score * 100.0) / 100.0,
                matched: matched.into_iter().map(|(t, _)| t).collect(),
                adjacent: if s.adjacent > 0.0 { Some(js_round(s.adjacent * 100.0) / 100.0) } else { None },
                fusion_weight,
            });
        }

        let runner_up = scored.get(1).map(|s| s.score).unwrap_or(0.0);
        let dominant = runner_up > 0.0
            && best_score >= DOMINANT_MIN_SCORE
            && best_score / runner_up >= DOMINANT_MARGIN;
        let weak_absolute = best_score < LOW_CONFIDENCE_SCORE
            || scored.first().map(|s| s.coverage).unwrap_or(0.0) < LOW_CONFIDENCE_COVERAGE;
        let low_confidence = hits.is_empty() || (weak_absolute && !dominant);
        let suggested_query = if no_discrimination {
            String::new()
        } else {
            let mut terms = effective.clone();
            terms.sort_by(|a, b| b.1.total_cmp(&a.1));
            terms.into_iter().take(SUGGEST_TERM_KEEP).map(|(t, _)| t).collect::<Vec<_>>().join(" ")
        };
        KbQueryResult { hits, low_confidence, suggested_query }
    }
}

