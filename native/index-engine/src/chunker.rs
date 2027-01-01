// 文本核心：知识库分块（chunkText）与块标题提取（deriveChunkTitle）。
// 与 src/main/services/textCore.ts 的 TS 实现严格等价。
//
// 兼容性要点：JS 的 String.length / slice / 正则均按 UTF-16 码元工作，本模块内部一律用
// Vec<u16> 表示文本（空格、换行、CJK、标点全部是 BMP，可直接按码元比较）；仅在最终返回时
// 用 String::from_utf16_lossy 还原为 UTF-8（仅在硬切恰好劈开代理对时与 JS 的孤立代理项有差）。
//
// JS 空白集合 \s 与 Rust char::is_whitespace 不同（JS 含 U+FEFF、不含 U+0085），统一走 js_ws。

use serde_json::Value;

const CHUNK_TARGET: usize = 1000;
const CHUNK_MAX_COUNT: usize = 2000;
const DOC_TEXT_CAP: usize = 4 * 1024 * 1024;

type U16 = u16;

// ── 基础工具 ────────────────────────────────────────────────────────────────

pub(crate) fn to_units(s: &str) -> Vec<U16> {
    let b = s.as_bytes();
    if s.is_ascii() {
        let mut v: Vec<U16> = Vec::with_capacity(b.len());
        for &x in b { v.push(x as U16); }
        return v;
    }
    let mut v: Vec<U16> = Vec::with_capacity(b.len());
    let mut i = 0usize;
    while i < b.len() {
        let x = b[i];
        if x < 0x80 {
            v.push(x as U16);
            i += 1;
        } else if x < 0xE0 {
            let u = (((x & 0x1F) as U16) << 6) | ((b[i + 1] & 0x3F) as U16);
            v.push(u);
            i += 2;
        } else if x < 0xF0 {
            let u = (((x & 0x0F) as U16) << 12)
                | (((b[i + 1] & 0x3F) as U16) << 6)
                | ((b[i + 2] & 0x3F) as U16);
            v.push(u);
            i += 3;
        } else {
            let cp = (((x & 0x07) as u32) << 18)
                | (((b[i + 1] & 0x3F) as u32) << 12)
                | (((b[i + 2] & 0x3F) as u32) << 6)
                | ((b[i + 3] & 0x3F) as u32);
            let cp = cp - 0x10000;
            v.push((0xD800 + (cp >> 10)) as U16);
            v.push((0xDC00 + (cp & 0x3FF)) as U16);
            i += 4;
        }
    }
    v
}

/// UTF-16 码元 → UTF-8；孤立代理项折成 U+FFFD（与 String::from_utf16_lossy 语义一致）
pub(crate) fn from_units(u: &[U16]) -> String {
    if u.iter().all(|&c| c < 0x80) {
        let mut out: Vec<u8> = Vec::with_capacity(u.len());
        for &c in u { out.push(c as u8); }
        // 全 ASCII 必为合法 UTF-8
        return unsafe { String::from_utf8_unchecked(out) };
    }
    let mut out: Vec<u8> = Vec::with_capacity(u.len() * 3);
    let mut i = 0usize;
    let n = u.len();
    while i < n {
        let c = u[i];
        if c < 0x80 {
            out.push(c as u8);
            i += 1;
        } else if c < 0x800 {
            out.push(0xC0 | (c >> 6) as u8);
            out.push(0x80 | (c & 0x3F) as u8);
            i += 1;
        } else if (0xD800..0xDC00).contains(&c) {
            if i + 1 < n && (0xDC00..0xE000).contains(&u[i + 1]) {
                let cp = 0x10000 + (((c - 0xD800) as u32) << 10) + (u[i + 1] - 0xDC00) as u32;
                out.push(0xF0 | (cp >> 18) as u8);
                out.push(0x80 | ((cp >> 12) & 0x3F) as u8);
                out.push(0x80 | ((cp >> 6) & 0x3F) as u8);
                out.push(0x80 | (cp & 0x3F) as u8);
                i += 2;
            } else {
                out.extend_from_slice("\u{FFFD}".as_bytes());
                i += 1;
            }
        } else if (0xDC00..0xE000).contains(&c) {
            out.extend_from_slice("\u{FFFD}".as_bytes());
            i += 1;
        } else {
            out.push(0xE0 | (c >> 12) as u8);
            out.push(0x80 | ((c >> 6) & 0x3F) as u8);
            out.push(0x80 | (c & 0x3F) as u8);
            i += 1;
        }
    }
    // 所有写入分支均产出合法 UTF-8
    unsafe { String::from_utf8_unchecked(out) }
}

/// JS 正则 \s / String.trim 的空白集合
pub(crate) fn js_ws(c: U16) -> bool {
    matches!(
        c,
        0x09 | 0x0A
            | 0x0B
            | 0x0C
            | 0x0D
            | 0x20
            | 0xA0
            | 0x1680
            | 0x2000..=0x200A
            | 0x2028
            | 0x2029
            | 0x202F
            | 0x205F
            | 0x3000
            | 0xFEFF
    )
}

fn is_line_term(c: U16) -> bool {
    matches!(c, 0x0A | 0x0D | 0x2028 | 0x2029)
}

pub(crate) fn trim_start_u16(mut s: &[U16]) -> &[U16] {
    while let Some((&first, rest)) = s.split_first() {
        if js_ws(first) {
            s = rest;
        } else {
            break;
        }
    }
    s
}

pub(crate) fn trim_end_u16(mut s: &[U16]) -> &[U16] {
    while let Some((&last, rest)) = s.split_last() {
        if js_ws(last) {
            s = rest;
        } else {
            break;
        }
    }
    s
}

pub(crate) fn trim_u16(s: &[U16]) -> &[U16] {
    trim_end_u16(trim_start_u16(s))
}

pub(crate) fn is_blank(s: &[U16]) -> bool {
    trim_u16(s).is_empty()
}

pub(crate) fn split_units<'a>(s: &'a [U16], sep: U16) -> Vec<&'a [U16]> {
    let mut out: Vec<&'a [U16]> = Vec::new();
    let mut start = 0usize;
    for (i, &c) in s.iter().enumerate() {
        if c == sep {
            out.push(&s[start..i]);
            start = i + 1;
        }
    }
    out.push(&s[start..]);
    out
}

pub(crate) fn join_slices(parts: &[&[U16]], sep: U16) -> Vec<U16> {
    let mut total = 0usize;
    for (i, p) in parts.iter().enumerate() {
        if i > 0 {
            total += 1;
        }
        total += p.len();
    }
    let mut out: Vec<U16> = Vec::with_capacity(total);
    for (i, p) in parts.iter().enumerate() {
        if i > 0 {
            out.push(sep);
        }
        out.extend_from_slice(p);
    }
    out
}

/// JS String.prototype.slice(a, b) 语义（非负下标、按码元、越界钳制）
fn slice_units(u: &[U16], start: usize, end: usize) -> &[U16] {
    let len = u.len();
    let a = start.min(len);
    let b = end.min(len);
    if b <= a {
        &u[a..a]
    } else {
        &u[a..b]
    }
}

/// JS Math.round：正数四舍五入；负数向 +∞ 取整（-1.5 → -1）
fn js_round(x: f64) -> f64 {
    if !x.is_finite() {
        x
    } else {
        (x + 0.5).floor()
    }
}

// ── 选项解析（JSON 字符串入参，宽松解析，永不因畸形入参抛错）────────────────

struct ChunkOptions {
    mode: String,
    size: Option<f64>,
    delimiter: String,
    ranges: Vec<Value>,
    lang: String,
}

fn parse_js_number_str(s: &str) -> f64 {
    let units = to_units(s);
    let trimmed = from_units(trim_u16(&units));
    if trimmed.is_empty() {
        return 0.0;
    }
    match trimmed.as_str() {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    trimmed.parse::<f64>().unwrap_or(f64::NAN)
}

/// 近似 JS Number(v) 语义（覆盖 number / string / bool / null / 数组）
fn js_number(v: &Value) -> f64 {
    match v {
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) => parse_js_number_str(s),
        Value::Bool(b) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        Value::Null => 0.0,
        Value::Array(a) => {
            if a.is_empty() {
                0.0
            } else if a.len() == 1 {
                js_number(&a[0])
            } else {
                f64::NAN
            }
        }
        _ => f64::NAN,
    }
}

/// 近似 JS String(v)（仅用于 delimiter 这种极端入参）
fn js_to_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                i.to_string()
            } else if let Some(u) = n.as_u64() {
                u.to_string()
            } else {
                let f = n.as_f64().unwrap_or(0.0);
                if f.fract() == 0.0 && f.abs() < 1e21 {
                    format!("{:.0}", f)
                } else {
                    f.to_string()
                }
            }
        }
        Value::Bool(b) => b.to_string(),
        Value::Null => "null".to_string(),
        _ => String::new(),
    }
}

fn parse_opts(opts_json: Option<&str>) -> ChunkOptions {
    let parsed: Value = opts_json
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .unwrap_or(Value::Null);
    let obj = parsed.as_object();

    let mode = match obj.and_then(|o| o.get("mode")) {
        None | Some(Value::Null) => "auto".to_string(),
        Some(Value::String(s)) => s.clone(),
        // 非字符串（极罕见）：与任何分支字面量都不相等，落回 auto 分支
        Some(_) => String::new(),
    };

    let size = obj.and_then(|o| o.get("size")).map(js_number);

    // const d = String(opts.delimiter ?? '') || '\n---\n'
    let delimiter = match obj.and_then(|o| o.get("delimiter")) {
        None | Some(Value::Null) => "\n---\n".to_string(),
        Some(v) => {
            let s = js_to_string(v);
            if s.is_empty() {
                "\n---\n".to_string()
            } else {
                s
            }
        }
    };

    let ranges = match obj.and_then(|o| o.get("ranges")) {
        Some(Value::Array(a)) => a.clone(),
        _ => Vec::new(),
    };

    // (lang || '').toLowerCase()：TS 只传字符串；非字符串按空处理
    let lang = match obj.and_then(|o| o.get("lang")) {
        Some(Value::String(s)) => s.to_ascii_lowercase(),
        _ => String::new(),
    };

    ChunkOptions {
        mode,
        size,
        delimiter,
        ranges,
        lang,
    }
}

/// clampChunkTarget：Math.round(Number(n) || 0) → (200..4000) 或默认 1000
fn clamp_target(size: Option<f64>) -> usize {
    let raw = size.unwrap_or(f64::NAN);
    let n = if raw.is_nan() || raw == 0.0 { 0.0 } else { raw };
    let v = js_round(n);
    if v > 0.0 {
        let clamped = if v > 4000.0 {
            4000.0
        } else if v < 200.0 {
            200.0
        } else {
            v
        };
        clamped as usize
    } else {
        CHUNK_TARGET
    }
}

/// text.replace(/\r\n/g, '\n').slice(0, DOC_TEXT_CAP)（码元版本，保留截断语义）
fn compact_units(raw: &[U16]) -> Vec<U16> {
    let n = raw.len();
    let mut out: Vec<U16> = Vec::with_capacity(n.min(DOC_TEXT_CAP));
    let mut i = 0usize;
    while i < n {
        if raw[i] == 0x0D && i + 1 < n && raw[i + 1] == 0x0A {
            i += 1;
            continue;
        }
        out.push(raw[i]);
        i += 1;
    }
    out.truncate(DOC_TEXT_CAP);
    out
}

// ── 分块基础操作 ────────────────────────────────────────────────────────────

fn is_sentence_end(c: U16) -> bool {
    // [。！？!?；;]
    matches!(
        c,
        0x3002 | 0xFF01 | 0xFF1F | 0x21 | 0x3F | 0xFF1B | 0x3B
    )
}

/// para.split(/(?<=[。！？!?；;])/).map(trim).filter(Boolean)，超长句按 target 码元硬切
fn split_long_paragraph(para: &[U16], target: usize) -> Vec<Vec<U16>> {
    let mut sentences: Vec<&[U16]> = Vec::new();
    let mut seg_start = 0usize;
    for i in 0..para.len() {
        if is_sentence_end(para[i]) {
            sentences.push(&para[seg_start..=i]);
            seg_start = i + 1;
        }
    }
    if seg_start < para.len() {
        sentences.push(&para[seg_start..]);
    }
    let mut out: Vec<Vec<U16>> = Vec::new();
    for s in sentences {
        let t = trim_u16(s);
        if t.is_empty() {
            continue;
        }
        if t.len() <= target {
            out.push(t.to_vec());
        } else {
            let mut i = 0usize;
            while i < t.len() {
                let end = (i + target).min(t.len());
                out.push(t[i..end].to_vec());
                i += target;
            }
        }
    }
    out
}

/// 超长代码段的行级硬切（逐行累积到目标长度，永不切断单条语句）
fn hard_split_lines(text: &[U16], target: usize) -> Vec<Vec<U16>> {
    let lines = split_units(text, 0x0A);
    let mut out: Vec<Vec<U16>> = Vec::new();
    let mut buf: Vec<&[U16]> = Vec::new();
    let mut len = 0usize;
    for line in lines {
        if len > 0 && len + line.len() + 1 > target {
            out.push(join_slices(&buf, 0x0A));
            buf.clear();
            len = 0;
        }
        buf.push(line);
        len += line.len() + 1;
    }
    if buf.iter().any(|l| !is_blank(l)) {
        out.push(join_slices(&buf, 0x0A));
    }
    out
}

/// clean.split(/\n{2,}/)
fn split_on_blank_line_runs(s: &[U16]) -> Vec<&[U16]> {
    let mut out: Vec<&[U16]> = Vec::new();
    let mut start = 0usize;
    let mut i = 0usize;
    let n = s.len();
    while i < n {
        if s[i] == 0x0A {
            let mut j = i;
            while j < n && s[j] == 0x0A {
                j += 1;
            }
            if j - i >= 2 {
                out.push(&s[start..i]);
                start = j;
            }
            i = j;
        } else {
            i += 1;
        }
    }
    out.push(&s[start..]);
    out
}

/// 按子串（码元序列）切分，等价 JS clean.split(delimiter)
fn split_by_substring<'a>(s: &'a [U16], delim: &[U16]) -> Vec<&'a [U16]> {
    let mut out: Vec<&'a [U16]> = Vec::new();
    if delim.is_empty() {
        out.push(s);
        return out;
    }
    let mut start = 0usize;
    let mut i = 0usize;
    let n = s.len();
    let m = delim.len();
    while i + m <= n {
        if &s[i..i + m] == delim {
            out.push(&s[start..i]);
            i += m;
            start = i;
        } else {
            i += 1;
        }
    }
    out.push(&s[start..]);
    out
}

// ── 顶层定义行识别（code 模式）──────────────────────────────────────────────

pub(crate) fn is_word_unit(c: U16) -> bool {
    c < 128 && ((c as u8).is_ascii_alphanumeric() || c == b'_' as U16)
}

pub(crate) fn starts_word_at(u: &[U16], i: usize, word: &str) -> bool {
    let wb = word.as_bytes();
    u.len() >= i + wb.len() && wb.iter().enumerate().all(|(k, &c)| u[i + k] == c as U16)
}

/// 关键字后是否满足 JS \b（关键字末位是单词字符，故下一码元非 \w 或已到行尾）
pub(crate) fn boundary_after(u: &[U16], end: usize) -> bool {
    end >= u.len() || !is_word_unit(u[end])
}

pub(crate) fn skip_ws(u: &[U16], mut i: usize) -> usize {
    while i < u.len() && js_ws(u[i]) {
        i += 1;
    }
    i
}

/// 匹配 `kw\s+`，返回空白之后的起始下标
pub(crate) fn match_kw_ws(u: &[U16], i: usize, kw: &str) -> Option<usize> {
    if !starts_word_at(u, i, kw) {
        return None;
    }
    let j = i + kw.len();
    if j < u.len() && js_ws(u[j]) {
        Some(skip_ws(u, j))
    } else {
        None
    }
}

pub(crate) fn after_optional_kw_ws(u: &[U16], i: usize, kw: &str) -> usize {
    match match_kw_ws(u, i, kw) {
        Some(j) => j,
        None => i,
    }
}

fn is_py_def_line(line: &[U16]) -> bool {
    if line.first() == Some(&(b'@' as U16)) {
        return true;
    }
    if starts_word_at(line, 0, "def") && boundary_after(line, 3) {
        return true;
    }
    if starts_word_at(line, 0, "class") && boundary_after(line, 5) {
        return true;
    }
    if let Some(j) = match_kw_ws(line, 0, "async") {
        if starts_word_at(line, j, "def") && boundary_after(line, j + 3) {
            return true;
        }
    }
    false
}

fn is_js_def_line(line: &[U16]) -> bool {
    // 1) ^(export\s+)?(default\s+)?(async\s+)?function\b
    let i = after_optional_kw_ws(line, 0, "export");
    let i = after_optional_kw_ws(line, i, "default");
    let i = after_optional_kw_ws(line, i, "async");
    if starts_word_at(line, i, "function") && boundary_after(line, i + 8) {
        return true;
    }
    // 2) ^(export\s+)?(abstract\s+)?class\b
    let i = after_optional_kw_ws(line, 0, "export");
    let i = after_optional_kw_ws(line, i, "abstract");
    if starts_word_at(line, i, "class") && boundary_after(line, i + 5) {
        return true;
    }
    // 3) ^(export\s+)?(const|let|var)\s+[\w$]+\s*=
    let i = after_optional_kw_ws(line, 0, "export");
    for kw in ["const", "let", "var"] {
        if let Some(j) = match_kw_ws(line, i, kw) {
            let mut k = j;
            while k < line.len() && (is_word_unit(line[k]) || line[k] == b'$' as U16) {
                k += 1;
            }
            if k > j {
                let k2 = skip_ws(line, k);
                if k2 < line.len() && line[k2] == b'=' as U16 {
                    return true;
                }
            }
        }
    }
    // 4) ^(export\s+)?(interface|type|enum)\b
    let i = after_optional_kw_ws(line, 0, "export");
    for kw in ["interface", "type", "enum"] {
        if starts_word_at(line, i, kw) && boundary_after(line, i + kw.len()) {
            return true;
        }
    }
    false
}

fn is_code_def_line(lang: &str, line: &[U16]) -> bool {
    match lang {
        "py" => is_py_def_line(line),
        "js" | "ts" | "jsx" | "tsx" | "mjs" | "cjs" => is_js_def_line(line),
        _ => false,
    }
}

// ── 各分块模式 ──────────────────────────────────────────────────────────────

fn chunk_single(clean: &[U16]) -> Vec<Vec<U16>> {
    let t = trim_u16(clean);
    if t.is_empty() {
        Vec::new()
    } else {
        vec![t.to_vec()]
    }
}

fn chunk_manual(clean: &[U16], ranges: &[Value]) -> Vec<Vec<U16>> {
    let lines = split_units(clean, 0x0A);
    let line_count = lines.len();
    let mut covered = vec![false; line_count];
    let mut chunks: Vec<Vec<U16>> = Vec::new();
    for r in ranges {
        let arr = match r {
            Value::Array(a) if a.len() == 2 => a,
            _ => continue,
        };
        let n0 = js_number(&arr[0]);
        let n0 = if n0.is_nan() || n0 == 0.0 { 1.0 } else { n0 };
        let s_f = js_round(n0).max(1.0);
        let n1 = js_number(&arr[1]);
        let n1 = if n1.is_nan() || n1 == 0.0 { s_f } else { n1 };
        let e_f = js_round(n1).min(line_count as f64);
        if e_f < s_f {
            continue;
        }
        let s = s_f as usize;
        let e = e_f as usize;
        for i in s..=e {
            covered[i - 1] = true;
        }
        let seg = join_slices(&lines[s - 1..e], 0x0A);
        let seg_t = trim_u16(&seg);
        if !seg_t.is_empty() {
            chunks.push(seg_t.to_vec());
        }
    }
    let rest: Vec<&[U16]> = lines
        .iter()
        .enumerate()
        .filter(|(i, _)| !covered[*i])
        .map(|(_, l)| *l)
        .collect();
    let rest_joined = join_slices(&rest, 0x0A);
    let rest_t = trim_u16(&rest_joined);
    if !rest_t.is_empty() {
        chunks.push(rest_t.to_vec());
    }
    chunks
}

/// /^#{1,6}\s+/（入参已是 trim 后的行）
fn is_heading_line(line: &[U16]) -> bool {
    let mut h = 0usize;
    while h < line.len() && line[h] == b'#' as U16 {
        h += 1;
    }
    h >= 1 && h <= 6 && h < line.len() && js_ws(line[h])
}

fn chunk_heading(clean: &[U16]) -> Vec<Vec<U16>> {
    let mut sections: Vec<Vec<U16>> = Vec::new();
    let mut cur: Vec<U16> = Vec::new();
    let mut cur_lines = 0usize;
    let push_line = |cur: &mut Vec<U16>, n: &mut usize, s: &[U16]| {
        if *n > 0 { cur.push(0x0A); }
        cur.extend_from_slice(s);
        *n += 1;
    };
    let mut fence: Option<(U16, usize)> = None;
    for raw in split_units(clean, 0x0A) {
        let line = trim_end_u16(raw);
        if let Some((fc, flen)) = fence {
            let mut idx = 0usize;
            while idx < line.len() && js_ws(line[idx]) {
                idx += 1;
            }
            let mut run = 0usize;
            while idx + run < line.len() && line[idx + run] == fc {
                run += 1;
            }
            if run >= flen {
                fence = None;
            }
            push_line(&mut cur, &mut cur_lines, line);
            continue;
        }
        // /^\s*(`{3,}|~{3,})/
        let mut idx = 0usize;
        while idx < line.len() && js_ws(line[idx]) {
            idx += 1;
        }
        if idx < line.len() && (line[idx] == b'`' as U16 || line[idx] == b'~' as U16) {
            let fc = line[idx];
            let mut run = 0usize;
            while idx + run < line.len() && line[idx + run] == fc {
                run += 1;
            }
            if run >= 3 {
                fence = Some((fc, run));
                push_line(&mut cur, &mut cur_lines, trim_start_u16(line));
                continue;
            }
        }
        let trimmed = trim_u16(line);
        if trimmed.is_empty() {
            continue;
        }
        if is_heading_line(trimmed) && cur_lines > 0 {
            sections.push(std::mem::take(&mut cur));
            cur_lines = 0;
        }
        push_line(&mut cur, &mut cur_lines, trimmed);
    }
    if cur_lines > 0 {
        sections.push(cur);
    }
    sections
}

fn chunk_delim(clean: &[U16], delimiter: &str) -> Vec<Vec<U16>> {
    let delim_units = to_units(delimiter);
    let mut sections: Vec<Vec<U16>> = Vec::new();
    for part in split_by_substring(clean, &delim_units) {
        let t = trim_u16(part);
        if !t.is_empty() {
            sections.push(t.to_vec());
        }
    }
    sections
}

fn chunk_code(clean: &[U16], lang: &str, target: usize) -> Vec<Vec<U16>> {
    let known = matches!(
        lang,
        "py" | "js" | "ts" | "jsx" | "tsx" | "mjs" | "cjs"
    );
    if !known {
        // 无顶层定义语法可识别：按空行分段 + 行级累积
        let mut out: Vec<Vec<U16>> = Vec::new();
        let mut buf: Vec<U16> = Vec::new();
        for para in split_on_blank_line_runs(clean) {
            let t = trim_u16(para);
            if t.is_empty() {
                continue;
            }
            let pieces: Vec<Vec<U16>> = if t.len() > target * 2 {
                hard_split_lines(t, target)
            } else {
                vec![t.to_vec()]
            };
            for piece in pieces {
                if buf.is_empty() {
                    buf = piece;
                    continue;
                }
                if buf.len() + piece.len() + 2 <= target {
                    buf.push(0x0A);
                    buf.push(0x0A);
                    buf.extend_from_slice(&piece);
                } else {
                    out.push(std::mem::take(&mut buf));
                    buf = piece;
                }
            }
        }
        if !buf.is_empty() {
            out.push(buf);
        }
        return out;
    }

    // 段用 arena + 区间表示，避免逐行切片数组与 join 拷贝
    let mut arena: Vec<U16> = Vec::with_capacity(clean.len());
    let mut segs: Vec<(usize, usize)> = Vec::new();
    let mut seg_start: Option<usize> = None;
    let mut seg_nonblank = false;
    let n = clean.len();
    let mut pos = 0usize;
    while pos <= n {
        let mut end = pos;
        while end < n && clean[end] != 0x0A { end += 1; }
        let line = &clean[pos..end];
        if is_code_def_line(lang, line) && seg_nonblank {
            segs.push((seg_start.unwrap(), arena.len()));
            seg_start = None;
            seg_nonblank = false;
        }
        match seg_start {
            None => {
                seg_start = Some(arena.len());
                arena.extend_from_slice(line);
            }
            Some(_) => {
                arena.push(0x0A);
                arena.extend_from_slice(line);
            }
        }
        if !seg_nonblank && !line.is_empty() && !is_blank(line) {
            seg_nonblank = true;
        }
        if end >= n { break; }
        pos = end + 1;
    }
    if seg_nonblank {
        segs.push((seg_start.unwrap(), arena.len()));
    }
    let mut chunks: Vec<Vec<U16>> = Vec::new();
    let mut buf: Vec<U16> = Vec::new();
    for (s, e) in segs {
        let t = trim_u16(&arena[s..e]);
        if t.is_empty() {
            continue;
        }
        if t.len() > target * 2 {
            if !buf.is_empty() {
                chunks.push(std::mem::take(&mut buf));
            }
            chunks.extend(hard_split_lines(t, target));
            continue;
        }
        if buf.is_empty() {
            buf.extend_from_slice(t);
            continue;
        }
        if buf.len() + t.len() + 2 <= target * 2 {
            buf.push(0x0A);
            buf.push(0x0A);
            buf.extend_from_slice(t);
        } else {
            chunks.push(std::mem::take(&mut buf));
            buf.extend_from_slice(t);
        }
    }
    if !buf.is_empty() {
        chunks.push(buf);
    }
    chunks
}

fn chunk_auto(clean: &[U16], target: usize) -> Vec<Vec<U16>> {
    // arena + 区间表示条目，避免逐行 Vec 分配（3MB 文档可达数十万行）；按码元直接扫描，不建行切片数组
    let mut arena: Vec<U16> = Vec::with_capacity(clean.len());
    let mut entries: Vec<(usize, usize)> = Vec::with_capacity(clean.len() / 16 + 1);
    let n = clean.len();
    let mut pos = 0usize;
    while pos <= n {
        let mut end = pos;
        while end < n && clean[end] != 0x0A { end += 1; }
        let raw = &clean[pos..end];
        let mut t_end = raw.len();
        while t_end > 0 && js_ws(raw[t_end - 1]) { t_end -= 1; }
        let mut t_start = 0usize;
        while t_start < t_end && js_ws(raw[t_start]) { t_start += 1; }
        if t_start < t_end {
            if !raw.is_empty() && js_ws(raw[0]) && !entries.is_empty() {
                let last = entries.len() - 1;
                let (s, _) = entries[last];
                arena.push(0x0A);
                arena.extend_from_slice(&raw[t_start..t_end]);
                let new_end = arena.len();
                entries[last] = (s, new_end);
                if new_end - s > target * 2 {
                    let last2: Vec<U16> = arena[s..new_end].to_vec();
                    entries.pop();
                    for p in split_long_paragraph(&last2, target) {
                        let ns = arena.len();
                        arena.extend_from_slice(&p);
                        entries.push((ns, arena.len()));
                    }
                }
            } else {
                let s = arena.len();
                arena.extend_from_slice(&raw[t_start..t_end]);
                entries.push((s, arena.len()));
            }
        }
        if end >= n { break; }
        pos = end + 1;
    }
    let mut units: Vec<(usize, usize)> = Vec::with_capacity(entries.len());
    for (s, e) in entries {
        if e - s <= target {
            units.push((s, e));
        } else {
            let p: Vec<U16> = arena[s..e].to_vec();
            for piece in split_long_paragraph(&p, target) {
                let ns = arena.len();
                arena.extend_from_slice(&piece);
                units.push((ns, arena.len()));
            }
        }
    }
    let mut chunks: Vec<Vec<U16>> = Vec::new();
    let mut buf: Vec<U16> = Vec::new();
    for (s, e) in units {
        let u = &arena[s..e];
        if !buf.is_empty() && buf.len() + 1 + u.len() > target {
            chunks.push(std::mem::take(&mut buf));
        }
        if !buf.is_empty() {
            buf.push(0x0A);
        }
        buf.extend_from_slice(u);
    }
    if !is_blank(&buf) {
        chunks.push(buf);
    }
    chunks
}

// ── 对外入口 ────────────────────────────────────────────────────────────────

/// 码元版本入口：直接处理 UTF-16 码元（napi 侧可零转码传入/取出）
pub fn chunk_text_units(raw: &[U16], opts_json: Option<&str>) -> Vec<Vec<U16>> {
    let opts = parse_opts(opts_json);
    let target = clamp_target(opts.size);
    let cleaned: Vec<U16>;
    let clean: &[U16] = if raw.len() > DOC_TEXT_CAP || raw.contains(&0x0D) {
        cleaned = compact_units(raw);
        &cleaned
    } else {
        raw
    };
    let double_target = target * 2;

    let mut chunks: Vec<Vec<U16>> = match opts.mode.as_str() {
        "single" => chunk_single(clean),
        "manual" => chunk_manual(clean, &opts.ranges),
        "heading" | "delim" => {
            let sections = if opts.mode == "heading" {
                chunk_heading(clean)
            } else {
                chunk_delim(clean, &opts.delimiter)
            };
            let mut out: Vec<Vec<U16>> = Vec::new();
            for s in sections {
                if s.len() <= double_target {
                    out.push(s);
                } else {
                    out.extend(split_long_paragraph(&s, target));
                }
            }
            out
        }
        "code" => chunk_code(clean, &opts.lang, target),
        _ => chunk_auto(clean, target),
    };

    if chunks.len() > CHUNK_MAX_COUNT {
        chunks.truncate(CHUNK_MAX_COUNT);
    }
    chunks
}

pub fn chunk_text(text: &str, opts_json: Option<&str>) -> Vec<String> {
    let units = to_units(text);
    chunk_text_units(&units, opts_json).iter().map(|c| from_units(c)).collect()
}

// ── 块标题提取 ──────────────────────────────────────────────────────────────

/// /^#{1,6}\s+(.{2,60})/ 的等价实现（入参为单行）；返回 md[1].trim().slice(0, 30)
fn match_md_heading(line: &[U16]) -> Option<Vec<U16>> {
    let mut h = 0usize;
    while h < line.len() && line[h] == b'#' as U16 {
        h += 1;
    }
    if h < 1 || h > 6 || h >= line.len() || !js_ws(line[h]) {
        return None;
    }
    let rem = &line[h..];
    let big_r = rem.len();
    if big_r < 3 {
        return None;
    }
    let mut w = 0usize;
    while w < big_r && js_ws(rem[w]) {
        w += 1;
    }
    if w == 0 {
        return None;
    }
    // \s+ 贪婪：先吃满前导空白；若剩余不足 2 字符再回退空白消费量
    let ws_consumed = w.min(big_r - 2);
    let cap_start = ws_consumed;
    // `.` 不匹配行终止符
    let mut avail = 0usize;
    while cap_start + avail < big_r && avail < 60 && !is_line_term(rem[cap_start + avail]) {
        avail += 1;
    }
    if avail < 2 {
        return None;
    }
    let cap = &rem[cap_start..cap_start + avail];
    let trimmed = trim_u16(cap);
    Some(slice_units(trimmed, 0, 30).to_vec())
}

/// 把「已匹配前缀结尾位置」转成 num[1]：\s*(\S.{1,50}) 的捕获，返回 trim 后 slice(0,30)
fn capture_num_title(line: &[U16], after_prefix: usize) -> Option<Vec<U16>> {
    let start = skip_ws(line, after_prefix);
    if start >= line.len() || js_ws(line[start]) {
        return None;
    }
    // 首字符 \S 之后 .{1,50}（不含行终止符，至少 1 个、至多 50 个）
    let mut extra = 0usize;
    while start + 1 + extra < line.len() && extra < 50 && !is_line_term(line[start + 1 + extra]) {
        extra += 1;
    }
    if extra < 1 {
        return None;
    }
    let cap = &line[start..start + 1 + extra];
    let trimmed = trim_u16(cap);
    Some(slice_units(trimmed, 0, 30).to_vec())
}

fn match_num_heading(line: &[U16]) -> Option<Vec<U16>> {
    let n = line.len();
    let is_digit = |c: U16| (b'0' as U16..=b'9' as U16).contains(&c);
    let is_cn_digit = |c: U16| {
        matches!(
            c,
            0x4E00 // 一
                | 0x4E8C // 二
                | 0x4E09 // 三
                | 0x56DB // 四
                | 0x4E94 // 五
                | 0x516D // 六
                | 0x4E03 // 七
                | 0x516B // 八
                | 0x4E5D // 九
                | 0x5341 // 十
        )
    };
    let is_cn_hundred = |c: U16| c == 0x767E; // 百

    // A) 第[一二三四五六七八九十百\d]+[章节部分讲课]
    if n > 0 && line[0] == 0x7B2C {
        let mut i = 1usize;
        let mut cnt = 0usize;
        while i < n && (is_cn_digit(line[i]) || is_cn_hundred(line[i]) || is_digit(line[i])) {
            i += 1;
            cnt += 1;
        }
        if cnt >= 1 && i < n {
            let end_char = line[i];
            if matches!(
                end_char,
                0x7AE0 // 章
                    | 0x8282 // 节
                    | 0x90E8 // 部
                    | 0x5206 // 分
                    | 0x8BB2 // 讲
                    | 0x8BFE // 课
            ) {
                return capture_num_title(line, i + 1);
            }
        }
    }

    // B) [（(]?\d{1,3}[）).、]
    {
        let mut i = 0usize;
        if i < n && (line[i] == 0xFF08 || line[i] == b'(' as U16) {
            i += 1;
        }
        let digits_start = i;
        while i < n && is_digit(line[i]) {
            i += 1;
        }
        let dcnt = i - digits_start;
        if dcnt >= 1 && dcnt <= 3 && i < n {
            let close = line[i];
            if matches!(close, 0xFF09 | 0x29 | 0x2E | 0x3001) {
                return capture_num_title(line, i + 1);
            }
        }
    }

    // C) [一二三四五六七八九十]{1,3}[、.]
    {
        let mut i = 0usize;
        while i < n && i < 4 && is_cn_digit(line[i]) {
            i += 1;
        }
        if i >= 1 && i <= 3 && i < n {
            let close = line[i];
            if close == 0x3001 || close == b'.' as U16 {
                return capture_num_title(line, i + 1);
            }
        }
    }

    None
}

pub fn derive_chunk_title_units(units: &[U16]) -> Vec<U16> {
    let raw_lines = split_units(units, 0x0A);
    let lines: Vec<&[U16]> = raw_lines
        .into_iter()
        .map(trim_u16)
        .filter(|l| !l.is_empty())
        .collect();

    for l in lines.iter().take(3) {
        if let Some(cap) = match_md_heading(l) {
            return cap;
        }
        if let Some(cap) = match_num_heading(l) {
            return cap;
        }
    }

    let joined = join_slices(&lines, b' ' as U16);
    let mut flat: Vec<U16> = Vec::new();
    let mut in_ws = false;
    for &c in &joined {
        if js_ws(c) {
            if !in_ws {
                flat.push(0x20);
                in_ws = true;
            }
        } else {
            flat.push(c);
            in_ws = false;
        }
    }
    let flat_t = trim_u16(&flat);
    let sliced = slice_units(flat_t, 0, 24);
    if sliced.is_empty() {
        to_units("（无标题）")
    } else {
        sliced.to_vec()
    }
}

pub fn derive_chunk_title(text: &str) -> String {
    let units = to_units(text);
    from_units(&derive_chunk_title_units(&units))
}
