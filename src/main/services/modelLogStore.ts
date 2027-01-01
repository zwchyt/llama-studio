// 模型日志有界存储与广播合帧封装：优先原生 Rust ModelLogStore（总字节/条数上限 + 待广播按流合并），
// 原生不可用时回退同语义 JS 实现。
import { getNativeIndexEngine } from '../native/indexEngine'
import { recordNativeFallback } from './nativeContract'

export interface ModelLogEntry { stream: string; text: string }

export interface ModelLogStoreHandle {
  push(id: string, stream: string, text: string): void
  takePending(id: string): ModelLogEntry[]
  get(id: string): ModelLogEntry[]
  delete(id: string): void
  pendingBytes(id: string): number
  droppedCount(id: string): number
}

const MAX_TOTAL_BYTES = 512 * 1024
const MAX_ENTRIES = 4000
const MAX_PENDING_BYTES = 256 * 1024

function createJsStore(): ModelLogStoreHandle {
  const map = new Map<string, { entries: ModelLogEntry[]; bytes: number; pending: ModelLogEntry[]; pendingBytes: number; dropped: number }>()
  const ensure = (id: string) => {
    let m = map.get(id)
    if (!m) { m = { entries: [], bytes: 0, pending: [], pendingBytes: 0, dropped: 0 }; map.set(id, m) }
    return m
  }
  return {
    push(id, stream, text) {
      const m = ensure(id)
      m.bytes += text.length
      m.entries.push({ stream, text })
      while (m.bytes > MAX_TOTAL_BYTES || m.entries.length > MAX_ENTRIES) {
        const old = m.entries.shift()
        if (!old) break
        m.bytes -= old.text.length
        m.dropped++
      }
      m.pendingBytes += text.length
      m.pending.push({ stream, text })
      while (m.pendingBytes > MAX_PENDING_BYTES && m.pending.length > 1) {
        const old = m.pending.shift()
        if (!old) break
        m.pendingBytes -= old.text.length
        m.dropped++
      }
    },
    takePending(id) {
      const m = map.get(id)
      if (!m) return []
      m.pendingBytes = 0
      const out: ModelLogEntry[] = []
      for (const e of m.pending) {
        const last = out[out.length - 1]
        if (last && last.stream === e.stream) last.text += e.text
        else out.push({ stream: e.stream, text: e.text })
      }
      m.pending = []
      return out
    },
    get(id) {
      const m = map.get(id)
      return m ? m.entries.map(e => ({ stream: e.stream, text: e.text })) : []
    },
    delete(id) { map.delete(id) },
    pendingBytes(id) { return map.get(id)?.pendingBytes ?? 0 },
    droppedCount(id) { return map.get(id)?.dropped ?? 0 }
  }
}

export function createModelLogStore(): ModelLogStoreHandle {
  const native = getNativeIndexEngine()
  if (native?.ModelLogStore) {
    try {
      const store = new native.ModelLogStore()
      let degraded: ModelLogStoreHandle | null = null
      let warned = false
      const degrade = (err: unknown): ModelLogStoreHandle => {
        if (!warned) { warned = true; console.warn('[modelLogStore] 原生存储异常，降级 JS 实现：', err) }
        recordNativeFallback('modelLogStore', 'NATIVE_ERROR')
        if (!degraded) degraded = createJsStore()
        return degraded
      }
      return {
        push(id, stream, text) {
          if (degraded) { degraded.push(id, stream, text); return }
          try { store.push(id, stream, text) } catch (err) { degrade(err).push(id, stream, text) }
        },
        takePending(id) {
          if (degraded) return degraded.takePending(id)
          try { return store.takePending(id).map(e => ({ stream: e.stream, text: e.text })) } catch (err) { return degrade(err).takePending(id) }
        },
        get(id) {
          if (degraded) return degraded.get(id)
          try { return store.get(id).map(e => ({ stream: e.stream, text: e.text })) } catch (err) { return degrade(err).get(id) }
        },
        delete(id) {
          if (degraded) { degraded.delete(id); return }
          try { store.delete(id) } catch (err) { degrade(err).delete(id) }
        },
        pendingBytes(id) {
          if (degraded) return degraded.pendingBytes(id)
          try { return store.pendingBytes(id) } catch (err) { return degrade(err).pendingBytes(id) }
        },
        droppedCount(id) {
          if (degraded) return degraded.droppedCount(id)
          try { return store.droppedCount ? store.droppedCount(id) : 0 } catch (err) { return degrade(err).droppedCount(id) }
        }
      }
    } catch { /* 回退 JS */ }
  }
  return createJsStore()
}
