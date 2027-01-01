// 模型日志有界存储 + 广播合帧缓冲（Rust）：
// 1) 每模型历史日志按总字节上限保留（超限丢最旧），替代无字节上限的 JS 数组；
// 2) 待广播日志在 Rust 侧按流合并（连续同 stream 拼成一条），配合 TS 定时 drain 降低 IPC 洪水与内存峰值。
use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use napi_derive::napi;

const MAX_TOTAL_BYTES: usize = 512 * 1024;
const MAX_ENTRIES: usize = 4000;
const MAX_PENDING_BYTES: usize = 256 * 1024;

#[napi(object)]
#[derive(Clone)]
pub struct LogEntry {
    pub stream: String,
    pub text: String,
}

struct ModelLogs {
    entries: VecDeque<LogEntry>,
    bytes: usize,
    pending: VecDeque<LogEntry>,
    pending_bytes: usize,
    dropped: u32,
}

impl ModelLogs {
    fn new() -> Self {
        Self { entries: VecDeque::new(), bytes: 0, pending: VecDeque::new(), pending_bytes: 0, dropped: 0 }
    }
}

#[napi]
pub struct ModelLogStore {
    inner: Mutex<HashMap<String, ModelLogs>>,
}

#[napi]
impl ModelLogStore {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self { inner: Mutex::new(HashMap::new()) }
    }

    #[napi]
    pub fn push(&self, id: String, stream: String, text: String) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let m = guard.entry(id).or_insert_with(ModelLogs::new);
        let text_len = text.len();
        m.bytes += text_len;
        m.entries.push_back(LogEntry { stream: stream.clone(), text: text.clone() });
        while m.bytes > MAX_TOTAL_BYTES || m.entries.len() > MAX_ENTRIES {
            match m.entries.pop_front() {
                Some(old) => { m.bytes = m.bytes.saturating_sub(old.text.len()); m.dropped += 1; }
                None => break,
            }
        }
        m.pending_bytes += text_len;
        m.pending.push_back(LogEntry { stream, text });
        while m.pending_bytes > MAX_PENDING_BYTES && m.pending.len() > 1 {
            match m.pending.pop_front() {
                Some(old) => { m.pending_bytes = m.pending_bytes.saturating_sub(old.text.len()); m.dropped += 1; }
                None => break,
            }
        }
    }

    /// 取出并清空待广播日志：连续同 stream 合并为一条（保留顺序）
    #[napi]
    pub fn take_pending(&self, id: String) -> Vec<LogEntry> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let m = match guard.get_mut(&id) { Some(m) => m, None => return Vec::new() };
        m.pending_bytes = 0;
        let mut out: Vec<LogEntry> = Vec::new();
        while let Some(e) = m.pending.pop_front() {
            if let Some(last) = out.last_mut() {
                if last.stream == e.stream {
                    last.text.push_str(&e.text);
                    continue;
                }
            }
            out.push(e);
        }
        out
    }

    /// 历史日志快照（供界面刷新拉取）
    #[napi]
    pub fn get(&self, id: String) -> Vec<LogEntry> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        match guard.get(&id) {
            Some(m) => m.entries.iter().cloned().collect(),
            None => Vec::new(),
        }
    }

    #[napi]
    pub fn delete(&self, id: String) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(&id);
    }

    /// 因超限被丢弃的日志块计数（背压丢弃统计）
    #[napi]
    pub fn dropped_count(&self, id: String) -> u32 {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.get(&id).map(|m| m.dropped).unwrap_or(0)
    }

    #[napi]
    pub fn pending_bytes(&self, id: String) -> u32 {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.get(&id).map(|m| m.pending_bytes as u32).unwrap_or(0)
    }
}
