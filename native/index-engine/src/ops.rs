// 原生操作取消注册表：TS 传入 cancelId，长任务在检查点查询取消标志；
// cancelNativeOp(id) 由 TS 侧调用以请求取消，返回是否命中在册操作。
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use napi_derive::napi;

static CANCEL: Mutex<Option<HashMap<u32, Arc<AtomicBool>>>> = Mutex::new(None);

pub(crate) fn register_cancel(id: Option<u32>) -> Option<Arc<AtomicBool>> {
    let id = id?;
    let flag = Arc::new(AtomicBool::new(false));
    let mut guard = CANCEL.lock().unwrap_or_else(|e| e.into_inner());
    let map = guard.get_or_insert_with(HashMap::new);
    map.insert(id, flag.clone());
    Some(flag)
}

pub(crate) fn unregister_cancel(id: Option<u32>) {
    if let Some(id) = id {
        let mut guard = CANCEL.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(map) = guard.as_mut() { map.remove(&id); }
    }
}

#[napi]
pub fn cancel_native_op(id: u32) -> bool {
    let guard = CANCEL.lock().unwrap_or_else(|e| e.into_inner());
    match guard.as_ref().and_then(|m| m.get(&id)) {
        Some(flag) => { flag.store(true, Ordering::SeqCst); true }
        None => false,
    }
}

/// 二次权限校验：拒绝空路径与 UNC/网络路径（TS 前置校验之外的 Rust 侧兜底）
pub(crate) fn root_permission_denied(root: &str) -> bool {
    if root.trim().is_empty() { return true; }
    root.starts_with("\\\\") || root.starts_with("//")
}

/// 长任务进度事件（经 ThreadsafeFunction 非阻塞投递到 JS 主线程）
#[napi(object)]
#[derive(Clone)]
pub struct ProgressEvent {
    pub phase: String,
    pub processed: u32,
    pub total: Option<u32>,
}

pub(crate) type ProgressFn = napi::threadsafe_function::ThreadsafeFunction<
    ProgressEvent,
    napi::Unknown<'static>,
    ProgressEvent,
    napi::Status,
    false,
>;

pub(crate) fn emit_progress(p: &Option<ProgressFn>, phase: &str, processed: u32, total: Option<u32>) {
    if let Some(f) = p {
        let _ = f.call(
            ProgressEvent { phase: phase.to_string(), processed, total },
            napi::threadsafe_function::ThreadsafeFunctionCallMode::NonBlocking,
        );
    }
}
