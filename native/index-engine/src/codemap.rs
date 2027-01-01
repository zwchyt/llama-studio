// 代码地图内核（M3）：与 codeMapService.ts 的遍历 / 正则启发式解析 / 符号索引等价。
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use napi_derive::napi;
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use crate::chunker::{from_units, to_units, trim_u16};

pub(crate) const MAX_FILES: usize = 6000;
pub(crate) const FILE_SIZE_CAP: u64 = 512 * 1024;
const MAX_SYMBOLS_PER_FILE: usize = 200;
const MAX_IMPORTS_PER_FILE: usize = 100;
const SIGNATURE_CAP: usize = 160;
pub(crate) const SNAPSHOT_VERSION: u32 = 2;

pub(crate) const SKIP_DIRS: &[&str] = &[
    ".git", "node_modules", ".hg", ".svn", "dist", "build", "out", ".cache",
    "__pycache__", ".venv", "venv", "target", ".next", ".nuxt", "coverage",
    "Agent session", "models", "backend", "chats",
];
pub(crate) const CODE_EXTS: &[&str] = &[
    ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte",
    ".py", ".go", ".rs", ".java", ".cs", ".c", ".h", ".cpp", ".hpp", ".cc",
    ".rb", ".php", ".swift", ".kt", ".lua",
    ".css", ".scss", ".less", ".json", ".md", ".yml", ".yaml", ".toml",
];
const NO_SYMBOL_EXTS: &[&str] = &[".css", ".scss", ".less", ".json", ".yml", ".yaml", ".toml"];
const JS_EXTS: &[&str] = &[".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte"];
pub(crate) const RESOLVE_SUFFIXES: &[&str] = &[
    "", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte", ".py",
    "/index.ts", "/index.tsx", "/index.js", "/index.jsx",
];

#[napi(object)]
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeSymbol {
    pub name: String,
    pub kind: String,
    pub line: u32,
    pub exported: bool,
    pub signature: Option<String>,
}

#[napi(object)]
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSkeleton {
    pub rel_path: String,
    pub lang: String,
    pub size: f64,
    pub mtime_ms: f64,
    pub hash: String,
    #[serde(default)]
    pub symbols: Vec<CodeSymbol>,
    #[serde(default)]
    pub imports: Vec<String>,
}

#[napi(object)]
#[derive(Clone)]
pub struct SymbolHit {
    pub name: String,
    pub kind: String,
    pub rel_path: String,
    pub line: u32,
    pub signature: Option<String>,
}

#[napi(object)]
pub struct Neighbors {
    pub rel_path: String,
    pub depends_on: Vec<String>,
    pub depended_by: Vec<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub version: u32,
    pub dir: String,
    pub built_at: f64,
    #[serde(default)]
    pub files: Vec<FileSkeleton>,
}

pub(crate) fn sha1_hex(s: &str) -> String {
    let mut h = Sha1::new();
    h.update(s.as_bytes());
    h.finalize().iter().map(|b| format!("{:02x}", b)).collect()
}

pub(crate) fn to_rel(root: &Path, abs: &Path) -> String {
    abs.strip_prefix(root)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default()
}

pub(crate) fn is_safe_inside(base: &str, target: &str) -> bool {
    let b = Path::new(base);
    let t = Path::new(target);
    let (rb, rt) = (b.to_string_lossy().to_lowercase(), t.to_string_lossy().to_lowercase());
    rb == rt || rt.starts_with(&format!("{}{}", rb, std::path::MAIN_SEPARATOR))
        || rt.starts_with(&format!("{}/", rb))
}

pub(crate) fn is_eligible(rel: &str) -> bool {
    if rel.is_empty() { return false; }
    let parts: Vec<&str> = rel.split('/').collect();
    for &p in &parts[..parts.len() - 1] {
        if SKIP_DIRS.contains(&p) || p.starts_with('.') { return false; }
    }
    let name = parts[parts.len() - 1];
    if name.starts_with('.') { return false; }
    let ext = name.rsplit_once('.').map(|(_, e)| format!(".{}", e.to_ascii_lowercase())).unwrap_or_default();
    CODE_EXTS.contains(&ext.as_str())
}

pub(crate) fn ext_of(rel: &str) -> String {
    let name = rel.rsplit('/').next().unwrap_or(rel);
    name.rsplit_once('.').map(|(_, e)| format!(".{}", e.to_ascii_lowercase())).unwrap_or_default()
}

const JS_WS: &str = "[\\t\\n\\x0B\\x0C\\r \\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF]";
const W: &str = "A-Za-z0-9_";

pub(crate) fn pat(s: &str) -> String {
    s.replace("@S", JS_WS).replace("@W+", "[A-Za-z0-9_]+").replace("@W", W)
}

struct Rule {
    re: Regex,
    kind: &'static str,
    name_group: usize,
    export_group: Option<usize>,
}

fn rules(ext: &str) -> &'static [Rule] {
    static JS: OnceLock<Vec<Rule>> = OnceLock::new();
    static PY: OnceLock<Vec<Rule>> = OnceLock::new();
    static GENERIC: OnceLock<Vec<Rule>> = OnceLock::new();
    let target = if JS_EXTS.contains(&ext) { &JS } else if ext == ".py" { &PY } else { &GENERIC };
    target.get_or_init(|| {
        let defs: Vec<(&str, &str, usize, Option<usize>)> = if JS_EXTS.contains(&ext) {
            vec![
                (r"^@S*(export@S+)?(?:default@S+)?(?:async@S+)?function@S*\*?@S*([A-Za-z_$][@W$]*)", "function", 2, Some(1)),
                (r"^@S*(export@S+)?(?:default@S+)?(?:abstract@S+)?class@S+([A-Za-z_$][@W$]*)", "class", 2, Some(1)),
                (r"^@S*(export@S+)?interface@S+([A-Za-z_$][@W$]*)", "interface", 2, Some(1)),
                (r"^@S*(export@S+)?type@S+([A-Za-z_$][@W$]*)@S*(?:<[^=]*)?=", "type", 2, Some(1)),
                (r"^@S*(export@S+)?(?:const@S+)?enum@S+([A-Za-z_$][@W$]*)", "enum", 2, Some(1)),
                (r"^@S*(export@S+)?const@S+([A-Za-z_$][@W$]*)@S*(?::[^=]+)?=@S*(?:async@S*)?(?:function\b|\([^)]*\)@S*(?::[^=>{]{0,80})?=>|[A-Za-z_$][@W$]*@S*=>)", "function", 2, Some(1)),
                (r"^@S*(export)@S+(?:const|let|var)@S+([A-Za-z_$][@W$]*)", "const", 2, Some(1)),
            ]
        } else if ext == ".py" {
            vec![
                (r"^(?:async@S+)?def@S+(@W+)", "function", 1, None),
                (r"^class@S+(@W+)", "class", 1, None),
                (r"^@S{4}(?:async@S+)?def@S+(@W+)", "function", 1, None),
            ]
        } else {
            vec![
                (r"^@S*(pub@S+)?(?:async@S+)?fn@S+(@W+)", "function", 2, Some(1)),
                (r"^func@S+(?:\([^)]*\)@S*)?(@W+)", "function", 1, None),
                (r"^type@S+(@W+)@S+(?:struct|interface)", "class", 1, None),
                (r"^@S*(pub@S+)?(?:struct|enum|trait)@S+(@W+)", "class", 2, Some(1)),
                (r"^@S*(?:public|internal|protected)?@S*(?:abstract@S+|sealed@S+|static@S+|final@S+)*(?:class|interface|enum|record)@S+(@W+)", "class", 1, None),
            ]
        };
        defs.into_iter().map(|(p, kind, name_group, export_group)| Rule {
            re: Regex::new(&pat(p)).expect("invalid symbol rule"),
            kind, name_group, export_group,
        }).collect()
    }).as_slice()
}

pub(crate) fn utf16_trim_slice(s: &str, cap: usize) -> String {
    let units = to_units(s);
    let trimmed = trim_u16(&units);
    from_units(&trimmed[..trimmed.len().min(cap)])
}

fn extract_symbols(ext: &str, lines: &[&str]) -> Vec<CodeSymbol> {
    let mut out = Vec::new();
    if NO_SYMBOL_EXTS.contains(&ext) { return out; }
    if ext == ".md" {
        static MD: OnceLock<Regex> = OnceLock::new();
        let re = MD.get_or_init(|| Regex::new(&pat(r"^(#{1,4})@S+(.+)")).unwrap());
        for (i, &line) in lines.iter().enumerate() {
            if out.len() >= MAX_SYMBOLS_PER_FILE { break; }
            if let Some(c) = re.captures(line) {
                out.push(CodeSymbol {
                    name: utf16_trim_slice(c.get(2).map(|m| m.as_str()).unwrap_or(""), 80),
                    kind: "section".into(),
                    line: (i + 1) as u32,
                    exported: true,
                    signature: None,
                });
            }
        }
        return out;
    }
    let rs = rules(ext);
    let mut seen: HashSet<String> = HashSet::new();
    for (i, &line) in lines.iter().enumerate() {
        if out.len() >= MAX_SYMBOLS_PER_FILE { break; }
        if line.is_empty() || line.encode_utf16().count() > 500 { continue; }
        for r in rs {
            let caps = match r.re.captures(line) { Some(c) => c, None => continue };
            let name = match caps.get(r.name_group) { Some(m) => m.as_str(), None => continue };
            let key = format!("{}:{}:{}", name, r.kind, i);
            if !seen.insert(key) { continue; }
            let exported = match r.export_group {
                Some(g) => caps.get(g).is_some(),
                None => true,
            };
            out.push(CodeSymbol {
                name: name.to_string(),
                kind: r.kind.into(),
                line: (i + 1) as u32,
                exported,
                signature: Some(utf16_trim_slice(line, SIGNATURE_CAP)),
            });
            break;
        }
    }
    out
}
fn import_regexes(ext: &str) -> &'static [Regex] {
    static JS: OnceLock<Vec<Regex>> = OnceLock::new();
    static PY: OnceLock<Vec<Regex>> = OnceLock::new();
    static NONE: OnceLock<Vec<Regex>> = OnceLock::new();
    let target = if JS_EXTS.contains(&ext) { &JS } else if ext == ".py" { &PY } else { &NONE };
    target.get_or_init(|| {
        let pats: Vec<&str> = if JS_EXTS.contains(&ext) {
            vec![
                r#"^@S*import@S+[^'"]*['"]([^'"]+)['"]"#,
                r#"^@S*import@S*['"]([^'"]+)['"]"#,
                r#"^@S*export@S+[^'"]*\bfrom@S*['"]([^'"]+)['"]"#,
                r#"require\(@S*['"]([^'"]+)['"]@S*\)"#,
            ]
        } else if ext == ".py" {
            vec![r#"^import@S+([@W.]+)"#, r#"^from@S+([@W.]+)@S+import"#]
        } else {
            vec![]
        };        pats.iter().map(|p| Regex::new(&pat(p)).unwrap()).collect()
    }).as_slice()
}

fn extract_imports(ext: &str, lines: &[&str]) -> Vec<String> {
    let res = import_regexes(ext);
    let mut specs: Vec<String> = Vec::new();
    for &line in lines {
        if specs.len() >= MAX_IMPORTS_PER_FILE { break; }
        for re in res {
            if let Some(c) = re.captures(line) {
                if let Some(m) = c.get(1) {
                    let s = m.as_str().to_string();
                    if !specs.contains(&s) { specs.push(s); }
                }
                break;
            }
        }
    }
    specs
}

pub(crate) fn parse_file_content(_root: &Path, rel: &str, size: u64, mtime_ms: f64, content: &str) -> FileSkeleton {
    let ext = ext_of(rel);
    let mut skel = FileSkeleton {
        rel_path: rel.to_string(), lang: ext.clone(), size: size as f64, mtime_ms,
        hash: format!("oversize:{}:{}", size, mtime_ms.floor() as i64),
        symbols: Vec::new(), imports: Vec::new(),
    };
    if size > FILE_SIZE_CAP { return skel; }
    skel.hash = sha1_hex(content);
    let lines: Vec<&str> = content.split('\n').collect();
    skel.symbols = extract_symbols(&ext, &lines);
    skel.imports = extract_imports(&ext, &lines);
    skel
}

pub(crate) fn read_parse_file(root: &Path, rel: &str) -> Option<FileSkeleton> {
    let abs = root.join(rel);
    let meta = std::fs::metadata(&abs).ok()?;
    if !meta.is_file() { return None; }
    let size = meta.len();
    let mtime_ms = meta.modified().ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0);
    if size > FILE_SIZE_CAP {
        return Some(parse_file_content(root, rel, size, mtime_ms, ""));
    }
    let content = std::fs::read(&abs).ok()?;
    let text = String::from_utf8_lossy(&content);
    Some(parse_file_content(root, rel, size, mtime_ms, &text))
}

/// 目录遍历：与 collectFiles 一致（按名称 localeCompare 排序 → 此处按 UTF-8 字节序，见兼容性说明）
pub(crate) fn collect_files(root: &Path) -> Vec<String> {
    let mut rels: Vec<String> = Vec::new();
    fn walk(root: &Path, dir: &Path, out: &mut Vec<String>) {
        let entries = match std::fs::read_dir(dir) { Ok(e) => e, Err(_) => return };
        let mut children: Vec<_> = entries.filter_map(|e| e.ok()).collect();
        children.sort_by(|a, b| a.file_name().cmp(&b.file_name()));
        for e in children {
            if out.len() >= MAX_FILES { return; }
            let name = e.file_name().to_string_lossy().into_owned();
            let full = e.path();
            if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                if SKIP_DIRS.contains(&name.as_str()) || name.starts_with('.') { continue; }
                walk(root, &full, out);
            } else if e.file_type().map(|t| t.is_file()).unwrap_or(false) {
                if name.starts_with('.') { continue; }
                let rel = to_rel(root, &full);
                if is_eligible(&rel) { out.push(rel); }
            }
        }
    }
    walk(root, root, &mut rels);
    rels
}
/// 相对路径规范化（模拟 path.resolve(baseDir, spec) 后的相对工作区路径；越界返回 None）
fn normalize_rel(base: &str, rel: &str) -> Option<String> {
    let mut stack: Vec<&str> = Vec::new();
    for part in base.split('/').filter(|s| !s.is_empty() && *s != ".") {
        stack.push(part);
    }
    let fixed = rel.replace('\\', "/");
    for part in fixed.split('/').filter(|s| !s.is_empty() && *s != ".") {
        if part == ".." { stack.pop()?; } else { stack.push(part); }
    }
    Some(stack.join("/"))
}

pub(crate) struct SymbolIndex {
    pub map: HashMap<String, Vec<SymbolHit>>,
    pub keys: Vec<String>,
    pub trigrams: HashMap<String, Vec<usize>>,
}

pub(crate) fn resolve_imports(files: &mut [FileSkeleton]) {
    let by_path: HashSet<String> = files.iter().map(|f| f.rel_path.clone()).collect();
    for f in files.iter_mut() {
        let base = f.rel_path.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
        let mut out: Vec<String> = Vec::with_capacity(f.imports.len());
        for spec in &f.imports {
            let mut resolved = spec.clone();
            if spec.starts_with("./") || spec.starts_with("../") {
                for suf in RESOLVE_SUFFIXES {
                    if let Some(cand) = normalize_rel(base, &format!("{}{}", spec, suf)) {
                        if by_path.contains(&cand) { resolved = cand; break; }
                    }
                }
            }
            out.push(resolved);
        }
        f.imports = out;
    }
}

pub(crate) fn rebuild_symbol_index(files: &[FileSkeleton]) -> SymbolIndex {
    let mut map: HashMap<String, Vec<SymbolHit>> = HashMap::new();
    let mut keys: Vec<String> = Vec::new();
    for f in files {
        for s in &f.symbols {
            let key = s.name.to_lowercase();
            if !map.contains_key(&key) { keys.push(key.clone()); }
            map.entry(key).or_default().push(SymbolHit {
                name: s.name.clone(), kind: s.kind.clone(),
                rel_path: f.rel_path.clone(), line: s.line, signature: s.signature.clone(),
            });
        }
    }
    let mut trigrams: HashMap<String, Vec<usize>> = HashMap::new();
    for (i, key) in keys.iter().enumerate() {
        let u = to_units(key);
        if u.len() < 3 { continue; }
        for k in 0..=u.len() - 3 {
            let g = from_units(&u[k..k + 3]);
            let arr = trigrams.entry(g).or_default();
            if arr.last() != Some(&i) { arr.push(i); }
        }
    }
    SymbolIndex { map, keys, trigrams }
}

pub(crate) fn prefix_keys(sym: &SymbolIndex, q: &str) -> Option<Vec<String>> {
    let qu = to_units(q);
    if qu.len() < 3 { return None; }
    let mut best: Option<&Vec<usize>> = None;
    for k in 0..=qu.len() - 3 {
        let g = from_units(&qu[k..k + 3]);
        let arr = match sym.trigrams.get(&g) { Some(a) => a, None => return Some(Vec::new()) };
        if best.map(|b| arr.len() < b.len()).unwrap_or(true) { best = Some(arr); }
    }
    let out = best.unwrap().iter()
        .map(|&i| sym.keys[i].clone())
        .filter(|key| key.starts_with(q))
        .collect();
    Some(out)
}

pub(crate) fn snapshot_path(snapshot_dir: &Path, dir: &str) -> PathBuf {
    snapshot_dir.join(format!("{}.json", sha1_hex(&dir.to_lowercase())))
}

pub(crate) fn save_snapshot(snapshot_dir: &Path, dir: &str, built_at: f64, files: &[FileSkeleton]) {
    let _ = std::fs::create_dir_all(snapshot_dir);
    let snap = Snapshot {
        version: SNAPSHOT_VERSION,
        dir: dir.to_string(),
        built_at,
        files: files.to_vec(),
    };
    if let Ok(json) = serde_json::to_string(&snap) {
        let _ = std::fs::write(snapshot_path(snapshot_dir, dir), json);
    }
}

pub(crate) fn load_snapshot(snapshot_dir: &Path, dir: &str) -> Option<(f64, Vec<FileSkeleton>)> {
    let p = snapshot_path(snapshot_dir, dir);
    let text = std::fs::read_to_string(p).ok()?;
    let snap: Snapshot = serde_json::from_str(&text).ok()?;
    if snap.version != SNAPSHOT_VERSION || Path::new(&snap.dir).to_string_lossy() != Path::new(dir).to_string_lossy() {
        return None;
    }
    Some((snap.built_at, snap.files))
}



