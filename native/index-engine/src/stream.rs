// 流式事件管道（Rust）：
//  1) EventCoalescer：Agent 增量事件（文本/思考/toolArgs/toolStat）的合帧缓冲，按固定顺序 drain，
//     提供 pendingBytes 供 TS 做背压（超阈值立即 flush），并统计被覆盖/丢弃的快照数；
//  2) ChatSseParser：普通聊天 SSE 流解析（事件分帧、JSON 解析、reasoning <think> 包裹、
//     tool_calls 累积与进度签名、usage/timings/finish_reason 提取），替代主进程逐 token JS 解析。
// 语义与 ipc.ts / workerClient.ts 原 JS 实现对齐（差分测试覆盖）。
use std::sync::Mutex;
use napi_derive::napi;
use serde_json::Value;

#[napi(object)]
#[derive(Clone)]
pub struct CoalescedFrame {
    /// text | thinking | tool_args | tool_stat
    pub kind: String,
    pub text: String,
}

#[napi(object)]
#[derive(Clone)]
pub struct CoalesceStats {
    pub dropped_tool_args: u32,
    pub dropped_tool_stats: u32,
    pub flushes: u32,
}

struct CoalesceInner {
    text: String,
    thinking: String,
    tool_args: Option<String>,
    tool_stat: Option<String>,
    dropped_tool_args: u32,
    dropped_tool_stats: u32,
    flushes: u32,
}

impl CoalesceInner {
    fn new() -> Self {
        Self { text: String::new(), thinking: String::new(), tool_args: None, tool_stat: None, dropped_tool_args: 0, dropped_tool_stats: 0, flushes: 0 }
    }
    fn pending_bytes(&self) -> usize {
        self.text.len() + self.thinking.len() + self.tool_args.as_ref().map(|s| s.len()).unwrap_or(0)
    }
}

#[napi]
pub struct EventCoalescer {
    inner: Mutex<CoalesceInner>,
}

#[napi]
impl EventCoalescer {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self { inner: Mutex::new(CoalesceInner::new()) }
    }

    #[napi]
    pub fn push_text(&self, delta: String) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.text.push_str(&delta);
    }

    #[napi]
    pub fn push_thinking(&self, delta: String) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.thinking.push_str(&delta);
    }

    /// toolArgs 快照 latest-wins：覆盖旧快照计一次丢弃
    #[napi]
    pub fn set_tool_args(&self, args: String) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if g.tool_args.is_some() {
            g.dropped_tool_args += 1;
        }
        g.tool_args = Some(args);
    }

    /// toolStat 快照 latest-wins（JSON 载荷）：覆盖旧快照计一次丢弃
    #[napi]
    pub fn set_tool_stat(&self, payload: String) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if g.tool_stat.is_some() {
            g.dropped_tool_stats += 1;
        }
        g.tool_stat = Some(payload);
    }

    /// 按固定顺序取出并清空：text → thinking → toolArgs → toolStat
    #[napi]
    pub fn drain(&self) -> Vec<CoalescedFrame> {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mut out: Vec<CoalescedFrame> = Vec::new();
        if !g.text.is_empty() {
            out.push(CoalescedFrame { kind: "text".into(), text: std::mem::take(&mut g.text) });
        }
        if !g.thinking.is_empty() {
            out.push(CoalescedFrame { kind: "thinking".into(), text: std::mem::take(&mut g.thinking) });
        }
        if let Some(a) = g.tool_args.take() {
            out.push(CoalescedFrame { kind: "tool_args".into(), text: a });
        }
        if let Some(s) = g.tool_stat.take() {
            out.push(CoalescedFrame { kind: "tool_stat".into(), text: s });
        }
        if !out.is_empty() {
            g.flushes += 1;
        }
        out
    }

    /// 当前待 flush 的字节数（TS 背压阈值：超过即立即 flush）
    #[napi]
    pub fn pending_bytes(&self) -> u32 {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.pending_bytes() as u32
    }

    #[napi]
    pub fn stats(&self) -> CoalesceStats {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        CoalesceStats { dropped_tool_args: g.dropped_tool_args, dropped_tool_stats: g.dropped_tool_stats, flushes: g.flushes }
    }

    #[napi]
    pub fn reset(&self) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let dropped_tool_args = g.dropped_tool_args;
        let dropped_tool_stats = g.dropped_tool_stats;
        let flushes = g.flushes;
        *g = CoalesceInner::new();
        g.dropped_tool_args = dropped_tool_args;
        g.dropped_tool_stats = dropped_tool_stats;
        g.flushes = flushes;
    }
}

// ── 聊天 SSE 解析 ───────────────────────────────────────────────────────────

#[napi(object)]
#[derive(Clone)]
pub struct SseEvent {
    /// delta | tool_progress | usage | timings | finish_reason
    pub kind: String,
    pub text: Option<String>,
    pub names: Option<Vec<String>>,
    pub prompt_tokens: Option<u32>,
    pub completion_tokens: Option<u32>,
    pub decode_tps: Option<f64>,
    pub finish_reason: Option<String>,
}

#[napi(object)]
#[derive(Clone)]
pub struct SseToolCall {
    pub id: String,
    pub name: String,
    pub arguments: String,
}

#[napi(object)]
pub struct SseFinish {
    pub events: Vec<SseEvent>,
    pub tool_calls: Vec<SseToolCall>,
}

struct ToolAcc {
    id: String,
    name: String,
    arguments: String,
}

struct SseState {
    buf: String,
    in_reasoning: bool,
    tool_calls: Vec<ToolAcc>,
    progress_sig: String,
    done: bool,
    pending_delta: String,
    last_activity_ms: f64,
    start_ms: f64,
    idle_timeout_ms: u32,
    total_timeout_ms: u32,
    aborted: bool,
}

fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

impl SseState {
    fn new(idle_timeout_ms: u32, total_timeout_ms: u32) -> Self {
        let now = now_ms();
        Self {
            buf: String::new(), in_reasoning: false, tool_calls: Vec::new(), progress_sig: String::new(),
            done: false, pending_delta: String::new(), last_activity_ms: now, start_ms: now,
            idle_timeout_ms, total_timeout_ms, aborted: false,
        }
    }

    fn poll_status(&self, now: f64) -> &'static str {
        if self.aborted { return "aborted"; }
        if self.total_timeout_ms > 0 && now - self.start_ms > self.total_timeout_ms as f64 { return "total"; }
        if self.idle_timeout_ms > 0 && now - self.last_activity_ms > self.idle_timeout_ms as f64 { return "idle"; }
        ""
    }

    fn split_events(raw: Vec<SseEvent>, pending: &mut String, out: &mut Vec<SseEvent>) {
        for ev in raw {
            if ev.kind == "delta" {
                if let Some(t) = &ev.text {
                    pending.push_str(t);
                }
            } else {
                out.push(ev);
            }
        }
    }

    fn process_payload(&mut self, payload: &str, out: &mut Vec<SseEvent>) {
        if payload == "[DONE]" {
            self.done = true;
            return;
        }
        let parsed: Value = match serde_json::from_str(payload) {
            Ok(v) => v,
            Err(_) => return,
        };
        if let Some(tps) = parsed.get("timings").and_then(|t| t.get("predicted_per_second")).and_then(|v| v.as_f64()) {
            if tps.is_finite() && tps > 0.0 {
                out.push(SseEvent { kind: "timings".into(), text: None, names: None, prompt_tokens: None, completion_tokens: None, decode_tps: Some(tps), finish_reason: None });
            }
        }
        if let Some(usage) = parsed.get("usage").filter(|u| u.is_object()) {
            let pt = usage.get("prompt_tokens").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
            let ct = usage.get("completion_tokens").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
            out.push(SseEvent { kind: "usage".into(), text: None, names: None, prompt_tokens: Some(pt), completion_tokens: Some(ct), decode_tps: None, finish_reason: None });
        }
        let choice = parsed.get("choices").and_then(|c| c.get(0));
        let choice = match choice { Some(c) => c, None => return };
        let delta = choice.get("delta");
        let content = delta.and_then(|d| d.get("content")).and_then(|v| v.as_str()).filter(|s| !s.is_empty());
        let reasoning = delta.and_then(|d| d.get("reasoning_content")).and_then(|v| v.as_str()).filter(|s| !s.is_empty());
        if let Some(r) = reasoning {
            let text = if self.in_reasoning { r.to_string() } else { format!("<think>{}", r) };
            self.in_reasoning = true;
            out.push(SseEvent { kind: "delta".into(), text: Some(text), names: None, prompt_tokens: None, completion_tokens: None, decode_tps: None, finish_reason: None });
        }
        if let Some(c) = content {
            let prefix = if self.in_reasoning { self.in_reasoning = false; "</think>\n" } else { "" };
            out.push(SseEvent { kind: "delta".into(), text: Some(format!("{}{}", prefix, c)), names: None, prompt_tokens: None, completion_tokens: None, decode_tps: None, finish_reason: None });
        }
        if let Some(arr) = delta.and_then(|d| d.get("tool_calls")).and_then(|v| v.as_array()) {
            for tc in arr {
                let idx = tc.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                while self.tool_calls.len() <= idx {
                    self.tool_calls.push(ToolAcc { id: String::new(), name: String::new(), arguments: String::new() });
                }
                let acc = &mut self.tool_calls[idx];
                if let Some(id) = tc.get("id").and_then(|v| v.as_str()) { if !id.is_empty() { acc.id = id.to_string(); } }
                if let Some(name) = tc.get("function").and_then(|f| f.get("name")).and_then(|v| v.as_str()) {
                    acc.name.push_str(name);
                }
                if let Some(args) = tc.get("function").and_then(|f| f.get("arguments")).and_then(|v| v.as_str()) {
                    acc.arguments.push_str(args);
                }
            }
            let names: Vec<String> = self.tool_calls.iter().map(|a| a.name.clone()).filter(|n| !n.is_empty()).collect();
            let sig = names.join("|");
            if !sig.is_empty() && sig != self.progress_sig {
                self.progress_sig = sig;
                out.push(SseEvent { kind: "tool_progress".into(), text: None, names: Some(names), prompt_tokens: None, completion_tokens: None, decode_tps: None, finish_reason: None });
            }
        }
        if let Some(fr) = choice.get("finish_reason").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
            out.push(SseEvent { kind: "finish_reason".into(), text: None, names: None, prompt_tokens: None, completion_tokens: None, decode_tps: None, finish_reason: Some(fr.to_string()) });
        }
    }

    fn process_buf(&mut self, out: &mut Vec<SseEvent>) {
        loop {
            if self.done { return; }
            let idx = match self.buf.find("\n\n") {
                Some(i) => i,
                None => return,
            };
            let raw = self.buf[..idx].to_string();
            self.buf.drain(..idx + 2);
            let line = raw.split('\n').find(|l| l.starts_with("data: "));
            let line = match line { Some(l) => l, None => continue };
            let payload = line[6..].trim().to_string();
            self.process_payload(&payload, out);
        }
    }
}

#[napi]
pub struct ChatSseParser {
    inner: Mutex<SseState>,
}

#[napi]
impl ChatSseParser {
    #[napi(constructor)]
    pub fn new(idle_timeout_ms: Option<u32>, total_timeout_ms: Option<u32>) -> Self {
        Self {
            inner: Mutex::new(SseState::new(
                idle_timeout_ms.unwrap_or(120_000),
                total_timeout_ms.unwrap_or(300_000),
            )),
        }
    }

    /// 喂入原始 SSE 文本块，返回本次解析出的事件（按到达顺序）
    #[napi]
    pub fn push(&mut self, chunk: String) -> Vec<SseEvent> {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mut out = Vec::new();
        if g.done { return out; }
        g.buf.push_str(&chunk);
        g.process_buf(&mut out);
        out
    }

    /// 流结束：处理缓冲区残留事件、补全未闭合的 </think>，返回残留事件与累积的 tool_calls
    #[napi]
    pub fn finish(&mut self) -> SseFinish {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mut out = Vec::new();
        if !g.done && !g.buf.trim().is_empty() {
            g.buf.push_str("\n\n");
            g.process_buf(&mut out);
        }
        if g.in_reasoning {
            g.in_reasoning = false;
            out.push(SseEvent { kind: "delta".into(), text: Some("</think>".into()), names: None, prompt_tokens: None, completion_tokens: None, decode_tps: None, finish_reason: None });
        }
        let tool_calls = g.tool_calls.iter().map(|a| SseToolCall { id: a.id.clone(), name: a.name.clone(), arguments: a.arguments.clone() }).collect();
        SseFinish { events: out, tool_calls }
    }

    // ── 会话模式（聊天流式代理使用）：delta 累积在 Rust 待发缓冲（配合 TS 节流定时器 take），
    //    看门狗/取消状态由 Rust 维护，取消传播直接 abort()。──

    /// 会话模式喂入：更新活跃时间；若已取消/已超时返回空；delta 合并进待发缓冲，只返回非 delta 事件
    #[napi]
    pub fn push_session(&mut self, chunk: String, now: f64) -> Vec<SseEvent> {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if g.aborted || !g.poll_status(now).is_empty() || g.done {
            return Vec::new();
        }
        g.last_activity_ms = now;
        let mut raw = Vec::new();
        g.buf.push_str(&chunk);
        g.process_buf(&mut raw);
        let mut out = Vec::new();
        SseState::split_events(raw, &mut g.pending_delta, &mut out);
        out
    }

    /// 取出并清空待发送 delta 文本（TS 节流定时器到点调用）
    #[napi]
    pub fn take_pending_delta(&mut self) -> Option<String> {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if g.pending_delta.is_empty() { None } else { Some(std::mem::take(&mut g.pending_delta)) }
    }

    #[napi]
    pub fn pending_len(&self) -> u32 {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.pending_delta.len() as u32
    }

    /// 看门狗查询：返回 "" | "idle" | "total" | "aborted"
    #[napi]
    pub fn poll(&self, now: f64) -> String {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.poll_status(now).to_string()
    }

    /// 取消传播：标记已取消并丢弃待发 delta（后续 push_session 不再产出）
    #[napi]
    pub fn abort(&mut self) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.aborted = true;
        g.pending_delta.clear();
    }

    #[napi]
    pub fn is_aborted(&self) -> bool {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.aborted
    }

    /// 会话结束：处理残留事件、补全 </think> 并入待发缓冲，返回非 delta 事件与完整 tool_calls
    #[napi]
    pub fn finish_session(&mut self, _now: f64) -> SseFinish {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if g.aborted {
            return SseFinish { events: Vec::new(), tool_calls: Vec::new() };
        }
        let mut raw = Vec::new();
        if !g.done && !g.buf.trim().is_empty() {
            g.buf.push_str("\n\n");
            g.process_buf(&mut raw);
        }
        if g.in_reasoning {
            g.in_reasoning = false;
            raw.push(SseEvent { kind: "delta".into(), text: Some("</think>".into()), names: None, prompt_tokens: None, completion_tokens: None, decode_tps: None, finish_reason: None });
        }
        let mut out = Vec::new();
        SseState::split_events(raw, &mut g.pending_delta, &mut out);
        let tool_calls = g.tool_calls.iter().map(|a| SseToolCall { id: a.id.clone(), name: a.name.clone(), arguments: a.arguments.clone() }).collect();
        SseFinish { events: out, tool_calls }
    }
}
