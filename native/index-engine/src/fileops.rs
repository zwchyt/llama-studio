// Agent 文件工具原语（Rust）：编码/二进制嗅探、文本读取（UTF-8/UTF-16LE + CRLF 归一）、
// 原子写入（同目录临时文件 + rename，失败回退直接写并保留原编码）、删除（文件/目录/递归）。
// 语义与 ipc.ts 的 readFileContent/readFileHead/write-file/delete-path 对齐；
// 对 Node 能保留而 Rust String 无法表示的情况（非法 UTF-8 序列、孤立代理项）返回 fallback=true，
// 由 TS 走原 JS 解码路径，保证逐字符一致。
use std::fs;
use std::io::Read;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};
use napi_derive::napi;

#[napi(object)]
pub struct FileAnalyze {
    pub binary: bool,
    pub encoding: String,
}

#[napi(object)]
pub struct ReadContentResult {
    pub content: String,
    pub encoding: String,
    pub file_exists: bool,
    pub binary: bool,
    pub fallback: bool,
    pub error: Option<String>,
}

#[napi(object)]
pub struct ReadHeadResult {
    pub encoding: String,
    pub file_exists: bool,
    pub binary: bool,
    pub fallback: bool,
    pub error: Option<String>,
}

#[napi(object)]
pub struct WriteFileResult {
    pub success: bool,
    pub error: Option<String>,
    pub error_code: Option<String>,
}

#[napi(object)]
pub struct DeleteResult {
    pub success: bool,
    pub message: Option<String>,
    pub error: Option<String>,
    pub error_code: Option<String>,
}

fn analyze_bytes(buf: &[u8]) -> (bool, &'static str) {
    let sample_len = buf.len().min(256 * 1024);
    let sample = &buf[..sample_len];
    if sample.len() >= 2 && sample[0] == 0xff && sample[1] == 0xfe {
        return (false, "utf16le");
    }
    if sample.len() >= 4 && sample[1] == 0x00 && sample[3] == 0x00 && sample[0] != 0x00 {
        let probe = sample.len().min(512);
        let mut utf16ish = 0usize;
        let mut total = 0usize;
        let mut i = 0usize;
        while i + 1 < probe {
            total += 1;
            if sample[i + 1] == 0x00 { utf16ish += 1; }
            i += 2;
        }
        if total > 0 && (utf16ish as f64) / (total as f64) > 0.8 {
            return (false, "utf16le");
        }
    }
    for &b in sample {
        if b == 0x00 { return (true, "utf8"); }
    }
    (false, "utf8")
}

/// UTF-16LE 解码：尾随奇数字节丢弃（与 Node Buffer.toString('utf16le') 一致）；
/// 存在孤立代理项时返回 None（Node 会保留孤立代理项，Rust String 无法表示 → 回退 JS）
fn decode_utf16le(buf: &[u8]) -> Option<String> {
    let mut units: Vec<u16> = Vec::with_capacity(buf.len() / 2);
    let mut i = 0usize;
    while i + 1 < buf.len() {
        units.push(u16::from_le_bytes([buf[i], buf[i + 1]]));
        i += 2;
    }
    let mut k = 0usize;
    while k < units.len() {
        let u = units[k];
        if (0xD800..0xDC00).contains(&u) {
            if k + 1 < units.len() && (0xDC00..0xE000).contains(&units[k + 1]) {
                k += 2;
                continue;
            }
            return None;
        }
        if (0xDC00..0xE000).contains(&u) {
            return None;
        }
        k += 1;
    }
    String::from_utf16(&units).ok()
}

fn normalize_crlf(s: String) -> String {
    if s.contains("\r\n") { s.replace("\r\n", "\n") } else { s }
}

#[napi]
pub fn analyze_buffer(buf: napi::bindgen_prelude::Buffer) -> FileAnalyze {
    let bytes: &[u8] = buf.as_ref();
    let (binary, encoding) = analyze_bytes(bytes);
    FileAnalyze { binary, encoding: encoding.to_string() }
}

/// 读取整个文件：编码嗅探 + 二进制拒绝 + UTF-8/UTF-16LE 解码 + CRLF 归一
#[napi]
pub fn read_file_content(path: String) -> ReadContentResult {
    let data = match fs::read(&path) {
        Ok(b) => b,
        Err(e) => {
            if e.kind() == std::io::ErrorKind::NotFound {
                return ReadContentResult {
                    content: String::new(), encoding: "utf8".into(), file_exists: false,
                    binary: false, fallback: false, error: None,
                };
            }
            return ReadContentResult {
                content: String::new(), encoding: "utf8".into(), file_exists: false,
                binary: false, fallback: false, error: Some(e.to_string()),
            };
        }
    };
    let (binary, enc) = analyze_bytes(&data);
    if binary {
        return ReadContentResult {
            content: String::new(), encoding: "utf8".into(), file_exists: true,
            binary: true, fallback: false, error: None,
        };
    }
    let decoded: Option<String> = if enc == "utf16le" {
        decode_utf16le(&data)
    } else {
        String::from_utf8(data).ok()
    };
    match decoded {
        Some(s) => ReadContentResult {
            content: normalize_crlf(s), encoding: enc.to_string(), file_exists: true,
            binary: false, fallback: false, error: None,
        },
        None => ReadContentResult {
            content: String::new(), encoding: enc.to_string(), file_exists: true,
            binary: false, fallback: true, error: None,
        },
    }
}

/// 大文件头部嗅探：只读前 bytes 字节做二进制/编码判定
#[napi]
pub fn read_file_head(path: String, bytes: u32) -> ReadHeadResult {
    let mut f = match fs::File::open(&path) {
        Ok(f) => f,
        Err(e) => {
            if e.kind() == std::io::ErrorKind::NotFound {
                return ReadHeadResult { encoding: "utf8".into(), file_exists: false, binary: false, fallback: false, error: None };
            }
            return ReadHeadResult { encoding: "utf8".into(), file_exists: false, binary: false, fallback: false, error: Some(e.to_string()) };
        }
    };
    let mut buf = vec![0u8; bytes as usize];
    let n = match f.read(&mut buf) {
        Ok(n) => n,
        Err(e) => return ReadHeadResult { encoding: "utf8".into(), file_exists: false, binary: false, fallback: false, error: Some(e.to_string()) },
    };
    let (binary, enc) = analyze_bytes(&buf[..n]);
    ReadHeadResult { encoding: enc.to_string(), file_exists: true, binary, fallback: false, error: None }
}

fn write_fail(msg: String) -> WriteFileResult {
    WriteFileResult { success: false, error: Some(msg), error_code: None }
}

/// 原子写入：保留原文件编码（UTF-8 / UTF-16LE，含无 BOM UTF-16LE 嗅探）；
/// 同目录临时文件写入并 sync 后 rename 覆盖，失败重试 3 次后回退直接写（保持原行为不因占用失败）
#[napi]
pub fn write_file_atomic(path: String, content: String) -> WriteFileResult {
    if path.trim().is_empty() || path.starts_with("\\\\") || path.starts_with("//") {
        return WriteFileResult { success: false, error: Some("不支持 UNC 路径".into()), error_code: Some("E_PERMISSION_DENIED".into()) };
    }
    let p = Path::new(&path);
    // 编码检测：与读侧同一套 analyze_buffer 规则（BOM/无 BOM UTF-16LE 均保留）
    let mut encoding = "utf8";
    let mut has_bom = false;
    if let Ok(existing) = fs::read(p) {
        let (_, enc) = analyze_bytes(&existing);
        encoding = enc;
        // 原文件带 UTF-16LE BOM 时保留 BOM（原 JS writeFile 会丢掉 BOM 导致后续读取误判二进制）
        has_bom = enc == "utf16le" && existing.len() >= 2 && existing[0] == 0xff && existing[1] == 0xfe;
    }
    if let Some(parent) = p.parent() {
        if !parent.as_os_str().is_empty() {
            if let Err(e) = fs::create_dir_all(parent) { return write_fail(e.to_string()); }
        }
    }
    let bytes: Vec<u8> = if encoding == "utf16le" {
        let mut out: Vec<u8> = Vec::with_capacity(content.len() * 2 + 2);
        if has_bom { out.extend_from_slice(&[0xff, 0xfe]); }
        for u in content.encode_utf16() {
            out.extend_from_slice(&u.to_le_bytes());
        }
        out
    } else {
        content.into_bytes()
    };
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let fname = p.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "file".into());
    let tmp = p.with_file_name(format!(".{}.{}.{}.tmp", fname, std::process::id(), nanos));
    {
        use std::io::Write;
        let mut f = match fs::File::create(&tmp) {
            Ok(f) => f,
            Err(e) => return write_fail(e.to_string()),
        };
        if let Err(e) = f.write_all(&bytes).and_then(|_| f.sync_all()) {
            let _ = fs::remove_file(&tmp);
            return write_fail(e.to_string());
        }
    }
    let mut renamed = false;
    for _ in 0..3 {
        if fs::rename(&tmp, p).is_ok() {
            renamed = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    if !renamed {
        // 回退：直接覆盖写（原行为），避免杀软/句柄短暂占用导致写入失败
        let res = fs::write(p, &bytes);
        let _ = fs::remove_file(&tmp);
        if let Err(e) = res { return write_fail(e.to_string()); }
    }
    WriteFileResult { success: true, error: None, error_code: None }
}

fn delete_fail(msg: String, code: &str) -> DeleteResult {
    DeleteResult { success: false, message: None, error: Some(msg), error_code: Some(code.to_string()) }
}

/// 删除文件或目录（权限/范围校验由 TS 前置完成；此处做 UNC 二次兜底）
#[napi]
pub fn delete_path(path: String, recursive: bool) -> DeleteResult {
    if path.trim().is_empty() || path.starts_with("\\\\") || path.starts_with("//") {
        return delete_fail("访问被拒绝：路径不在安全范围内".into(), "E_PERMISSION_DENIED");
    }
    let p = Path::new(&path);
    let meta = match fs::metadata(p) {
        Ok(m) => m,
        Err(e) => {
            if e.kind() == std::io::ErrorKind::NotFound {
                return delete_fail("路径不存在".into(), "E_NOT_FOUND");
            }
            return delete_fail(e.to_string(), "E_INTERNAL");
        }
    };
    if !meta.is_dir() {
        return match fs::remove_file(p) {
            Ok(_) => DeleteResult { success: true, message: Some(format!("✅ 已删除文件：{}", path)), error: None, error_code: None },
            Err(e) => delete_fail(e.to_string(), "E_INTERNAL"),
        };
    }
    if !recursive {
        let non_empty = fs::read_dir(p).map(|mut rd| rd.next().is_some()).unwrap_or(false);
        if non_empty {
            return delete_fail("目录非空：如需删除非空目录请设置 recursive: true".into(), "E_INVALID_ARG");
        }
        return match fs::remove_dir(p) {
            Ok(_) => DeleteResult { success: true, message: Some(format!("✅ 已删除目录：{}", path)), error: None, error_code: None },
            Err(e) => delete_fail(e.to_string(), "E_INTERNAL"),
        };
    }
    match fs::remove_dir_all(p) {
        Ok(_) => DeleteResult {
            success: true,
            message: Some(format!("✅ 已删除目录：{}（含所有子内容）", path)),
            error: None, error_code: None,
        },
        Err(e) => delete_fail(e.to_string(), "E_INTERNAL"),
    }
}
