// 日志增量行解析封装：优先原生 Rust LogLineParser（跨 chunk 行缓冲 + ANSI 剥离 + 模式匹配），
// 原生不可用/异常时回退 JS 增量实现（同样只解析新完成行，不再全量重扫）。
import { getNativeIndexEngine } from '../native/indexEngine'
import { recordNativeFallback } from './nativeContract'

export interface LogMatch {
  kind: 'ttft' | 'progress' | 'ready' | 'json'
  ttftMs?: number
  progress?: number
  url?: string
  json?: string
}

export interface LogParser {
  push(chunk: string): LogMatch[]
  reset(): void
}

const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g
const TTFT_RE = /prompt eval time\s*=\s*([\d.]+)\s*ms\s*\/\s*\d+\s*tokens/
const PROGRESS_RE = /progress\s*=\s*([\d.]+)/
const READY_RE = /listening on:?\s+(https?:\/\/\S+)/i
const MAX_LINE = 64 * 1024

function scanLine(raw: string, out: LogMatch[]): void {
  const line = raw.replace(ANSI_RE, '').trim()
  if (!line) return
  const ttft = TTFT_RE.exec(line)
  if (ttft) {
    const ms = Math.round(parseFloat(ttft[1]))
    if (!isNaN(ms) && ms > 0) { out.push({ kind: 'ttft', ttftMs: ms }); return }
  }
  const prog = PROGRESS_RE.exec(line)
  if (prog) {
    const v = parseFloat(prog[1])
    if (!isNaN(v) && v >= 0 && v <= 1) { out.push({ kind: 'progress', progress: v }); return }
  }
  const ready = READY_RE.exec(line)
  if (ready) { out.push({ kind: 'ready', url: ready[1] }); return }
  if (line.startsWith('{') && line.endsWith('}')) {
    try {
      const v = JSON.parse(line)
      if (v && typeof v === 'object' && !Array.isArray(v)) out.push({ kind: 'json', json: line })
    } catch { /* 非 JSON 行忽略 */ }
  }
}

function createJsLogParser(): LogParser {
  let buf = ''
  return {
    push(chunk: string): LogMatch[] {
      const out: LogMatch[] = []
      let start = 0
      for (let i = 0; i < chunk.length; i++) {
        if (chunk.charCodeAt(i) === 10) {
          const seg = chunk.slice(start, i)
          if (buf) { buf += seg; scanLine(buf, out); buf = '' } else scanLine(seg, out)
          start = i + 1
        }
      }
      if (start < chunk.length && buf.length < MAX_LINE) {
        buf += chunk.slice(start)
        if (buf.length > MAX_LINE) buf = buf.slice(0, MAX_LINE)
      }
      return out
    },
    reset(): void { buf = '' }
  }
}

export function createLogParser(): LogParser {
  const native = getNativeIndexEngine()
  if (native?.LogLineParser) {
    try {
      const p = new native.LogLineParser()
      let degraded: LogParser | null = null
      let warned = false
      return {
        push(chunk: string): LogMatch[] {
          if (degraded) return degraded.push(chunk)
          try {
            const raw = p.push(chunk)
            const out: LogMatch[] = []
            for (const m of raw) {
              if (m.kind === 'ttft' && m.ttftMs != null) out.push({ kind: 'ttft', ttftMs: m.ttftMs })
              else if (m.kind === 'progress' && m.progress != null) out.push({ kind: 'progress', progress: m.progress })
              else if (m.kind === 'ready' && m.url) out.push({ kind: 'ready', url: m.url })
              else if (m.kind === 'json' && m.json) out.push({ kind: 'json', json: m.json })
            }
            return out
          } catch (err) {
            // 禁止静默降级：记录回退并切换 JS 解析器继续处理后续块
            if (!warned) { warned = true; console.warn('[logParser] 原生解析异常，降级 JS 实现：', err) }
            recordNativeFallback('logParser.push', 'NATIVE_ERROR')
            degraded = createJsLogParser()
            return degraded.push(chunk)
          }
        },
        reset(): void {
          if (degraded) { degraded.reset(); return }
          try { p.reset() } catch { /* ignore */ }
        }
      }
    } catch { /* 回退 JS */ }
  }
  return createJsLogParser()
}
