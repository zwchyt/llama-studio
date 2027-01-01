// 流式事件合帧缓冲封装：优先原生 Rust EventCoalescer（固定顺序 drain + 丢弃计数 + pendingBytes 背压），
// 原生不可用/异常时回退同语义 JS 实现。文本/思考内容绝不丢弃；toolArgs/toolStat 为 latest-wins 快照（覆盖计数）。
import { getNativeIndexEngine } from '../native/indexEngine'
import { recordNativeFallback } from './nativeContract'

export interface CoalescedFrame { kind: 'text' | 'thinking' | 'tool_args' | 'tool_stat'; text: string }
export interface CoalesceStats { droppedToolArgs: number; droppedToolStats: number; flushes: number }

export interface EventCoalescerHandle {
  pushText(delta: string): void
  pushThinking(delta: string): void
  setToolArgs(payload: string): void
  setToolStat(payload: string): void
  drain(): CoalescedFrame[]
  pendingBytes(): number
  stats(): CoalesceStats
  reset(): void
}

function createJsCoalescer(): EventCoalescerHandle {
  let text = ''
  let thinking = ''
  let toolArgs: string | null = null
  let toolStat: string | null = null
  let droppedToolArgs = 0
  let droppedToolStats = 0
  let flushes = 0
  return {
    pushText(delta) { text += delta },
    pushThinking(delta) { thinking += delta },
    setToolArgs(payload) { if (toolArgs !== null) droppedToolArgs++; toolArgs = payload },
    setToolStat(payload) { if (toolStat !== null) droppedToolStats++; toolStat = payload },
    drain() {
      const out: CoalescedFrame[] = []
      if (text) { out.push({ kind: 'text', text }); text = '' }
      if (thinking) { out.push({ kind: 'thinking', text: thinking }); thinking = '' }
      if (toolArgs !== null) { out.push({ kind: 'tool_args', text: toolArgs }); toolArgs = null }
      if (toolStat !== null) { out.push({ kind: 'tool_stat', text: toolStat }); toolStat = null }
      if (out.length > 0) flushes++
      return out
    },
    pendingBytes() { return text.length + thinking.length + (toolArgs ? toolArgs.length : 0) },
    stats() { return { droppedToolArgs, droppedToolStats, flushes } },
    reset() { text = ''; thinking = ''; toolArgs = null; toolStat = null }
  }
}

export function createEventCoalescer(): EventCoalescerHandle {
  const native = getNativeIndexEngine()
  if (native?.EventCoalescer) {
    try {
      const c = new native.EventCoalescer()
      let degraded: EventCoalescerHandle | null = null
      let warned = false
      const degrade = (err: unknown): EventCoalescerHandle => {
        if (!warned) { warned = true; console.warn('[streamEvents] 原生合帧器异常，降级 JS 实现：', err) }
        recordNativeFallback('streamEvents.coalescer', 'NATIVE_ERROR')
        if (!degraded) degraded = createJsCoalescer()
        return degraded
      }
      return {
        pushText(d) { if (degraded) { degraded.pushText(d); return } try { c.pushText(d) } catch (e) { degrade(e).pushText(d) } },
        pushThinking(d) { if (degraded) { degraded.pushThinking(d); return } try { c.pushThinking(d) } catch (e) { degrade(e).pushThinking(d) } },
        setToolArgs(p) { if (degraded) { degraded.setToolArgs(p); return } try { c.setToolArgs(p) } catch (e) { degrade(e).setToolArgs(p) } },
        setToolStat(p) { if (degraded) { degraded.setToolStat(p); return } try { c.setToolStat(p) } catch (e) { degrade(e).setToolStat(p) } },
        drain() {
          if (degraded) return degraded.drain()
          try { return c.drain().map(f => ({ kind: f.kind as CoalescedFrame['kind'], text: f.text })) } catch (e) { return degrade(e).drain() }
        },
        pendingBytes() {
          if (degraded) return degraded.pendingBytes()
          try { return c.pendingBytes() } catch (e) { return degrade(e).pendingBytes() }
        },
        stats() {
          if (degraded) return degraded.stats()
          try { const s = c.stats(); return { droppedToolArgs: s.droppedToolArgs, droppedToolStats: s.droppedToolStats, flushes: s.flushes } } catch (e) { return degrade(e).stats() }
        },
        reset() { if (degraded) { degraded.reset(); return } try { c.reset() } catch (e) { degrade(e).reset() } }
      }
    } catch (err) {
      console.warn('[streamEvents] 原生合帧器构造失败，回退 JS 实现：', err)
      recordNativeFallback('streamEvents.coalescer', 'NATIVE_ERROR')
      return createJsCoalescer()
    }
  }
  recordNativeFallback('streamEvents.coalescer', 'ENGINE_UNAVAILABLE')
  return createJsCoalescer()
}
