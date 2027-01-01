// Token 记账聚合内核（Rust）：分片 JSONL 解析/校验、旧记录 promptDelta 推导、封存折算与轮转、
// 尾部恢复读取、清理。写入顺序与崩溃恢复语义：
//   - 封存时先把新 _rollup.json 写临时文件再 rename 覆盖（原子替换），成功后才删除已封存分片；
//   - sealedMonths 幂等：已封存月份不重复累加；上次崩溃残留的已封存分片会被顺手清掉；
//   - 损坏行逐行跳过，不中断整次读取。
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use napi_derive::napi;
use serde_json::{json, Value};

const TAIL_BYTES: u64 = 1024 * 1024;
const ROLLUP_FILE: &str = "_rollup.json";

#[napi(object)]
#[derive(Clone)]
pub struct LedgerEntry {
    pub ts: f64,
    pub port: Option<f64>,
    pub template_id: Option<String>,
    pub model_path: Option<String>,
    pub prompt_tokens: Option<f64>,
    pub prompt_delta: Option<f64>,
    pub completion_tokens: Option<f64>,
}

#[napi(object)]
#[derive(Clone)]
pub struct LedgerRollupRow {
    pub date: String,
    pub hour: u32,
    pub port: f64,
    pub template_id: Option<String>,
    pub model_path: Option<String>,
    pub requests: f64,
    pub prompt_tokens: f64,
    pub completion_tokens: f64,
}

#[napi(object)]
pub struct LedgerSealResult {
    pub changed: bool,
    pub sealed: Vec<String>,
    pub rows: u32,
    pub cleaned_shards: u32,
}

#[napi(object)]
pub struct LedgerReadResult {
    pub entries: Vec<LedgerEntry>,
    pub rollup: Vec<LedgerRollupRow>,
}

#[napi(object)]
pub struct LedgerRestoreItem {
    pub port: f64,
    pub model_path: Option<String>,
    pub prompt_tokens: f64,
}

#[napi(object)]
pub struct MonthOffset {
    pub month: String,
    pub offset_min: f64,
}

// ── 本地时间（按传入的时区偏移分钟，等价 JS Date 本地 getFullYear/getMonth/getDate/getHours）──

fn civil_from_days(z: i64) -> (i32, u32, u32) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = if m <= 2 { y + 1 } else { y };
    (y as i32, m, d)
}

fn local_parts(ts_ms: f64, offset_min: f64) -> (i32, u32, u32, u32) {
    let local = ts_ms + offset_min * 60_000.0;
    let days = (local / 86_400_000.0).floor() as i64;
    let rem = local - (days as f64) * 86_400_000.0;
    let hour = (rem / 3_600_000.0).floor().clamp(0.0, 23.0) as u32;
    let (y, m, d) = civil_from_days(days);
    (y, m, d, hour)
}

fn day_key(ts: f64, offset_min: f64) -> String {
    let (y, m, d, _) = local_parts(ts, offset_min);
    format!("{:04}-{:02}-{:02}", y, m, d)
}

fn js_num(v: f64) -> String {
    if v.fract() == 0.0 && v.abs() < 1e21 {
        format!("{}", v as i64)
    } else {
        format!("{}", v)
    }
}

fn jnum(v: f64) -> Value {
    if v.fract() == 0.0 && v.abs() < 9e15 {
        json!(v as i64)
    } else {
        json!(v)
    }
}

fn rollup_key(date: &str, hour: u32, model_path: Option<&str>, template_id: Option<&str>, port: f64) -> String {
    format!("{}|{}|{}|{}|{}", date, hour, model_path.unwrap_or(""), template_id.unwrap_or(""), js_num(port))
}

fn str_field(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(|x| x.as_str()).map(|s| s.to_string())
}

fn parse_entry_line(line: &str, require_port: bool) -> Option<LedgerEntry> {
    let t = line.trim();
    if t.is_empty() { return None; }
    let v: Value = serde_json::from_str(t).ok()?;
    let ts = v.get("ts").and_then(|x| x.as_f64())?;
    let port = v.get("port").and_then(|x| x.as_f64());
    if require_port && port.is_none() { return None; }
    Some(LedgerEntry {
        ts,
        port,
        template_id: str_field(&v, "templateId"),
        model_path: str_field(&v, "modelPath"),
        prompt_tokens: v.get("promptTokens").and_then(|x| x.as_f64()),
        prompt_delta: v.get("promptDelta").and_then(|x| x.as_f64()),
        completion_tokens: v.get("completionTokens").and_then(|x| x.as_f64()),
    })
}

fn list_shard_months(dir: &Path) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Ok(rd) = fs::read_dir(dir) {
        for e in rd.filter_map(|e| e.ok()) {
            let name = e.file_name().to_string_lossy().into_owned();
            let b = name.as_bytes();
            // YYYY-MM.jsonl
            if b.len() == 13 && b[4] == b'-' && &name[7..] == ".jsonl"
                && b[0..4].iter().all(|c| c.is_ascii_digit())
                && b[5..7].iter().all(|c| c.is_ascii_digit())
            {
                out.push(name[..7].to_string());
            }
        }
    }
    out.sort();
    out
}

fn read_rollup(dir: &Path) -> (Vec<String>, Vec<LedgerRollupRow>) {
    let path = dir.join(ROLLUP_FILE);
    let text = match fs::read_to_string(&path) { Ok(t) => t, Err(_) => return (Vec::new(), Vec::new()) };
    let raw: Value = match serde_json::from_str(&text) { Ok(v) => v, Err(_) => return (Vec::new(), Vec::new()) };
    let (sealed_val, rows_val) = if raw.is_object() {
        (raw.get("sealedMonths"), raw.get("rows"))
    } else {
        (None, Some(&raw))
    };
    let sealed: Vec<String> = sealed_val.and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_default();
    let mut rows: Vec<LedgerRollupRow> = Vec::new();
    if let Some(arr) = rows_val.and_then(|v| v.as_array()) {
        for r in arr {
            let date = match r.get("date").and_then(|x| x.as_str()) { Some(d) => d.to_string(), None => continue };
            let hour = match r.get("hour").and_then(|x| x.as_f64()) { Some(h) => h as u32, None => continue };
            let requests = match r.get("requests").and_then(|x| x.as_f64()) { Some(v) => v, None => continue };
            rows.push(LedgerRollupRow {
                date,
                hour,
                port: r.get("port").and_then(|x| x.as_f64()).unwrap_or(0.0),
                template_id: str_field(r, "templateId"),
                model_path: str_field(r, "modelPath"),
                requests,
                prompt_tokens: r.get("promptTokens").and_then(|x| x.as_f64()).unwrap_or(0.0),
                completion_tokens: r.get("completionTokens").and_then(|x| x.as_f64()).unwrap_or(0.0),
            });
        }
    }
    (sealed, rows)
}

fn row_to_json(r: &LedgerRollupRow) -> Value {
    let mut obj = serde_json::Map::new();
    obj.insert("date".into(), json!(r.date));
    obj.insert("hour".into(), json!(r.hour));
    obj.insert("port".into(), jnum(r.port));
    if let Some(t) = &r.template_id { obj.insert("templateId".into(), json!(t)); }
    obj.insert("modelPath".into(), match &r.model_path { Some(m) => json!(m), None => Value::Null });
    obj.insert("requests".into(), jnum(r.requests));
    obj.insert("promptTokens".into(), jnum(r.prompt_tokens));
    obj.insert("completionTokens".into(), jnum(r.completion_tokens));
    Value::Object(obj)
}

/// 封存超出保留窗口的分片：折算进 _rollup.json（原子写）后删除分片；幂等且清理崩溃残留。
#[napi]
pub fn ledger_seal(dir: String, keep_months: Vec<String>, month_offsets: Vec<MonthOffset>) -> LedgerSealResult {
    let root = Path::new(&dir);
    let keep: std::collections::HashSet<String> = keep_months.into_iter().collect();
    let offsets: HashMap<String, f64> = month_offsets.into_iter().map(|m| (m.month, m.offset_min)).collect();
    let stale: Vec<String> = list_shard_months(root).into_iter().filter(|m| !keep.contains(m)).collect();
    if stale.is_empty() {
        let (_, rows) = read_rollup(root);
        return LedgerSealResult { changed: false, sealed: Vec::new(), rows: rows.len() as u32, cleaned_shards: 0 };
    }
    let (mut sealed_months, existing_rows) = read_rollup(root);
    let mut index: HashMap<String, usize> = HashMap::new();
    let mut rows: Vec<LedgerRollupRow> = Vec::new();
    for r in existing_rows {
        let k = rollup_key(&r.date, r.hour, r.model_path.as_deref(), r.template_id.as_deref(), r.port);
        index.insert(k, rows.len());
        rows.push(r);
    }
    let mut changed = false;
    let mut sealed_now: Vec<String> = Vec::new();
    for mk in &stale {
        if sealed_months.contains(mk) { continue; }
        let text = match fs::read_to_string(root.join(format!("{}.jsonl", mk))) { Ok(t) => t, Err(_) => continue };
        let mut entries: Vec<LedgerEntry> = text.split('\n').filter_map(|l| parse_entry_line(l, true)).collect();
        // 稳定排序（等价 JS Array.prototype.sort 稳定性）：按 ts 升序
        entries.sort_by(|a, b| a.ts.total_cmp(&b.ts));
        let offset = *offsets.get(mk).unwrap_or(&0.0);
        let mut last_by_group: HashMap<String, f64> = HashMap::new();
        for mut e in entries {
            let port = e.port.unwrap_or(0.0);
            let prompt_tokens = e.prompt_tokens.unwrap_or(0.0);
            let completion_tokens = e.completion_tokens.unwrap_or(0.0);
            let prompt_delta = match e.prompt_delta {
                Some(d) => d,
                None => {
                    let gk = format!("{}:{}", js_num(port), e.model_path.as_deref().unwrap_or(""));
                    let prev = last_by_group.get(&gk).copied();
                    let delta = match prev { None => prompt_tokens, Some(p) => prompt_tokens - p };
                    let d = if delta > 0.0 { delta } else { prompt_tokens };
                    last_by_group.insert(gk, prompt_tokens);
                    d
                }
            };
            e.prompt_delta = Some(prompt_delta);
            let (_, _, _, hour) = local_parts(e.ts, offset);
            let date = day_key(e.ts, offset);
            let k = rollup_key(&date, hour, e.model_path.as_deref(), e.template_id.as_deref(), port);
            let in_tokens = if prompt_delta > 0.0 { prompt_delta } else { prompt_tokens };
            match index.get(&k).copied() {
                Some(i) => {
                    let row = &mut rows[i];
                    row.requests += 1.0;
                    row.prompt_tokens += in_tokens;
                    row.completion_tokens += completion_tokens;
                }
                None => {
                    index.insert(k, rows.len());
                    rows.push(LedgerRollupRow {
                        date, hour, port,
                        template_id: e.template_id.clone(),
                        model_path: e.model_path.clone(),
                        requests: 1.0,
                        prompt_tokens: in_tokens,
                        completion_tokens,
                    });
                }
            }
        }
        sealed_months.push(mk.clone());
        sealed_now.push(mk.clone());
        changed = true;
    }
    let mut cleaned = 0u32;
    if changed {
        sealed_months.sort();
        let payload = json!({
            "sealedMonths": sealed_months,
            "rows": rows.iter().map(row_to_json).collect::<Vec<_>>(),
        });
        // 崩溃安全：先写临时文件再原子 rename 覆盖；写失败则保留分片不删
        let tmp = root.join(format!("{}.tmp", ROLLUP_FILE));
        let ok = fs::File::create(&tmp)
            .and_then(|mut f| { f.write_all(payload.to_string().as_bytes())?; f.sync_all() })
            .and_then(|_| fs::rename(&tmp, root.join(ROLLUP_FILE)))
            .is_ok();
        if !ok {
            let _ = fs::remove_file(&tmp);
            return LedgerSealResult { changed: false, sealed: Vec::new(), rows: rows.len() as u32, cleaned_shards: 0 };
        }
    }
    // 聚合已落盘（或本就已封存）：清理所有 stale 分片（含上次崩溃残留）
    for mk in &stale {
        if fs::remove_file(root.join(format!("{}.jsonl", mk))).is_ok() { cleaned += 1; }
    }
    LedgerSealResult { changed, sealed: sealed_now, rows: rows.len() as u32, cleaned_shards: cleaned }
}

/// 读取近两个月明细 + 聚合行；旧记录按「端口 + 模型」分组按时间序推导 promptDelta
#[napi]
pub fn ledger_read(dir: String, keep_months: Vec<String>) -> LedgerReadResult {
    let root = Path::new(&dir);
    let keep: std::collections::HashSet<String> = keep_months.into_iter().collect();
    let mut entries: Vec<LedgerEntry> = Vec::new();
    for mk in list_shard_months(root) {
        if !keep.contains(&mk) { continue; }
        if let Ok(text) = fs::read_to_string(root.join(format!("{}.jsonl", mk))) {
            for line in text.split('\n') {
                if let Some(e) = parse_entry_line(line, false) { entries.push(e); }
            }
        }
    }
    if entries.iter().any(|e| e.prompt_delta.is_none()) {
        entries.sort_by(|a, b| a.ts.total_cmp(&b.ts));
        let mut last_by_group: HashMap<String, f64> = HashMap::new();
        for e in entries.iter_mut() {
            if e.prompt_delta.is_some() { continue; }
            let port = e.port.unwrap_or(0.0);
            let prompt_tokens = e.prompt_tokens.unwrap_or(0.0);
            let gk = format!("{}:{}", js_num(port), e.model_path.as_deref().unwrap_or(""));
            let prev = last_by_group.get(&gk).copied();
            let delta = match prev { None => prompt_tokens, Some(p) => prompt_tokens - p };
            e.prompt_delta = Some(if delta > 0.0 { delta } else { prompt_tokens });
            last_by_group.insert(gk, prompt_tokens);
        }
    }
    entries.sort_by(|a, b| a.ts.total_cmp(&b.ts));
    let (_, rollup) = read_rollup(root);
    LedgerReadResult { entries, rollup }
}

/// 启动恢复：只读最新分片尾部 TAIL_BYTES，返回各「端口 + 模型」最后一次完整输入 token
#[napi]
pub fn ledger_restore(dir: String) -> Vec<LedgerRestoreItem> {
    let root = Path::new(&dir);
    let months = list_shard_months(root);
    if months.is_empty() { return Vec::new(); }
    let newest = root.join(format!("{}.jsonl", months[months.len() - 1]));
    let mut file = match fs::File::open(&newest) { Ok(f) => f, Err(_) => return Vec::new() };
    let size = file.metadata().map(|m| m.len()).unwrap_or(0);
    let start = size.saturating_sub(TAIL_BYTES);
    if start > 0 {
        if file.seek(SeekFrom::Start(start)).is_err() { return Vec::new(); }
    }
    let mut buf = Vec::with_capacity((size - start) as usize);
    if file.read_to_end(&mut buf).is_err() { return Vec::new(); }
    let text = String::from_utf8_lossy(&buf).into_owned();
    let mut lines: Vec<&str> = text.split('\n').collect();
    if start > 0 && !lines.is_empty() { lines.remove(0); }
    let mut order: Vec<String> = Vec::new();
    let mut map: HashMap<String, LedgerRestoreItem> = HashMap::new();
    for line in lines {
        let t = line.trim();
        if t.is_empty() { continue; }
        let v: Value = match serde_json::from_str(t) { Ok(v) => v, Err(_) => continue };
        let port = match v.get("port").and_then(|x| x.as_f64()) { Some(p) => p, None => continue };
        let prompt_tokens = match v.get("promptTokens").and_then(|x| x.as_f64()) { Some(p) => p, None => continue };
        let model_path = str_field(&v, "modelPath");
        let key = format!("{}|{}", js_num(port), model_path.as_deref().unwrap_or(""));
        if !map.contains_key(&key) { order.push(key.clone()); }
        map.insert(key, LedgerRestoreItem { port, model_path, prompt_tokens });
    }
    order.into_iter().filter_map(|k| map.remove(&k)).collect()
}

/// 清空记账目录下全部文件（含残留分片/聚合）
#[napi]
pub fn ledger_clear(dir: String) -> bool {
    let root = Path::new(&dir);
    let rd = match fs::read_dir(root) { Ok(r) => r, Err(_) => return true };
    let mut ok = true;
    for e in rd.filter_map(|e| e.ok()) {
        let p = e.path();
        let res = if p.is_dir() { fs::remove_dir_all(&p) } else { fs::remove_file(&p) };
        if res.is_err() { ok = false; }
    }
    ok
}
