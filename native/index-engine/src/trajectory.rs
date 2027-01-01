// 轨迹台账异步写入（Rust）：替代主进程逐事件同步 writeFileSync/existsSync/statSync。
// 独立写线程持有每会话文件句柄（O_APPEND 直接 write，无用户态缓冲），按累计字节判断轮转（.1），
// 调用方（Node 主线程）只做一次内存入队，不阻塞事件循环。
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::mpsc::{self, Sender};
use std::sync::Mutex;
use napi_derive::napi;

enum Cmd {
    Append { root: String, session_id: String, line: String, max_bytes: u64 },
}

struct Writer {
    files: HashMap<String, (File, u64)>,
}

impl Writer {
    fn new() -> Self { Self { files: HashMap::new() } }

    fn append(&mut self, root: &str, id: &str, line: &str, max_bytes: u64) {
        let key = format!("{}\u{0}{}", root, id);
        if !self.files.contains_key(&key) {
            let dir = PathBuf::from(root).join("trajectory");
            let _ = fs::create_dir_all(&dir);
            let path = dir.join(format!("{}.jsonl", id));
            let meta_len = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
            match OpenOptions::new().create(true).append(true).open(&path) {
                Ok(f) => { self.files.insert(key.clone(), (f, meta_len)); }
                Err(_) => return,
            }
        }
        let need_rotate = match self.files.get(&key) {
            Some((_, len)) => *len > max_bytes,
            None => return,
        };
        if need_rotate {
            self.files.remove(&key);
            let dir = PathBuf::from(root).join("trajectory");
            let path = dir.join(format!("{}.jsonl", id));
            let _ = fs::rename(&path, dir.join(format!("{}.jsonl.1", id)));
            match OpenOptions::new().create(true).append(true).open(&path) {
                Ok(f) => { self.files.insert(key.clone(), (f, 0)); }
                Err(_) => return,
            }
        }
        if let Some((f, len)) = self.files.get_mut(&key) {
            if f.write_all(line.as_bytes()).is_ok() {
                *len += line.len() as u64;
            }
        }
    }
}

static SENDER: Mutex<Option<Sender<Cmd>>> = Mutex::new(None);

fn sender() -> Option<Sender<Cmd>> {
    let mut guard = SENDER.lock().unwrap_or_else(|e| e.into_inner());
    if guard.is_none() {
        let (tx, rx) = mpsc::channel::<Cmd>();
        std::thread::Builder::new().name("trajectory-writer".into()).spawn(move || {
            let mut writer = Writer::new();
            while let Ok(Cmd::Append { root, session_id, line, max_bytes }) = rx.recv() {
                writer.append(&root, &session_id, &line, max_bytes);
            }
        }).ok();
        *guard = Some(tx);
    }
    guard.clone()
}

/// 异步追加一行 JSONL（不阻塞调用线程）；文件超过 max_bytes 时轮转为 .1
#[napi]
pub fn traj_append(root: String, session_id: String, line: String, max_bytes: u32) {
    if let Some(tx) = sender() {
        let _ = tx.send(Cmd::Append { root, session_id, line, max_bytes: max_bytes as u64 });
    }
}
