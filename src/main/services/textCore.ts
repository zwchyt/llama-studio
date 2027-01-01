// 文本核心（textCore）：分词 tokenize / 知识库分块 chunkText / 块标题 deriveChunkTitle。
// 三者默认走原生 Rust 内核（napi-rs；chunkText 与 deriveChunkTitle 用 UTF-16 码元直传避免转码）。
// 原生模块不可用时自动回退 TS 实现（*Ts 后缀），TS 实现同时是差分测试黄金参照：
// 修改任一侧都必须保证两侧输出（除孤立代理项折算为 U+FFFD 外）逐字节一致。
// 设 LLAMA_STUDIO_NATIVE_TEXT=ts 可强制全部走 TS（差分测试/排障用）。
import { getNativeIndexEngine } from '../native/indexEngine'
import { recordNativeFallback } from './nativeContract'

// ── 分块参数 ──
const CHUNK_TARGET = 1000       // 单块目标字符数
const CHUNK_MAX_COUNT = 2000    // 单文档块数上限
const DOC_TEXT_CAP = 4 * 1024 * 1024 // 单文档文本上限（4MB）

// ── 用户可控分块选项：mode=切分依据；size=单块目标字符（200-4000）；delimiter 供 delim 模式 ──
export interface KnowledgeChunkOptions {
  mode?: 'auto' | 'heading' | 'delim' | 'single' | 'manual' | 'code'
  size?: number
  delimiter?: string
  /** manual 模式：行号区间（1 起始、含端点），按给出顺序成块 */
  ranges?: number[][]
  /** code 模式：语言（取文件扩展名），决定顶层定义行的识别规则 */
  lang?: string
}

// ── 分词（TS 黄金实现）：ASCII 标识符（整词 + 驼峰/下划线子词）+ 命令行 flag + CJK 二元组 ──
// flag（-m / --amend）保留前导短横线，同时补去前缀裸词；前导 (?<![\w-]) 避免把连字符词里的 -xxx 当 flag。
const TOKEN_RE = /(?<![\w-])(--?[A-Za-z][A-Za-z0-9-]*)|([A-Za-z0-9_$]+)|([\u4e00-\u9fff]+)/g

export function tokenizeTs(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(TOKEN_RE)) {
    const flag = m[1]
    if (flag !== undefined) {
      out.push(flag.toLowerCase())
      const bare = flag.replace(/^-+/, '').toLowerCase()
      if (bare.length >= 2) out.push(bare)
      continue
    }
    const tok = m[2] ?? m[3] ?? ''
    if (/[\u4e00-\u9fff]/.test(tok)) {
      if (tok.length === 1) { out.push(tok); continue }
      for (let i = 0; i + 1 < tok.length; i++) out.push(tok.slice(i, i + 2))
    } else {
      const lower = tok.toLowerCase()
      if (lower.length >= 2) out.push(lower)
      const parts = tok.split(/_+/).flatMap(p => p.split(/(?<=[a-z0-9])(?=[A-Z])/))
      if (parts.length > 1) {
        for (const p of parts) {
          const pl = p.toLowerCase()
          if (pl.length >= 2 && pl !== lower) out.push(pl)
        }
      }
    }
  }
  return out
}

// ── 分块辅助（TS 黄金实现）──
const clampChunkTarget = (n: unknown): number => {
  const v = Math.round(Number(n) || 0)
  return v > 0 ? Math.max(200, Math.min(4000, v)) : CHUNK_TARGET
}

const splitLongParagraph = (para: string, target = CHUNK_TARGET): string[] => {
  const sentences = para.split(/(?<=[。！？!?；;])/).map(s => s.trim()).filter(Boolean)
  const out: string[] = []
  for (const s of sentences) {
    if (s.length <= target) { out.push(s); continue }
    for (let i = 0; i < s.length; i += target) out.push(s.slice(i, i + target))
  }
  return out
}

/** 顶层定义行识别（代码结构分块用）：命中即开启新块；Python 装饰器行也算新起点 */
const codeDefRegex = (lang?: string): RegExp | null => {
  switch ((lang || '').toLowerCase()) {
    case 'py':
      return /^(async\s+def\b|def\b|class\b|@)/
    case 'js': case 'ts': case 'jsx': case 'tsx': case 'mjs': case 'cjs':
      return /^(export\s+)?(default\s+)?(async\s+)?function\b|^(export\s+)?(abstract\s+)?class\b|^(export\s+)?(const|let|var)\s+[\w$]+\s*=|^(export\s+)?(interface|type|enum)\b/
    default:
      return null
  }
}

/** 超长代码段的行级硬切：逐行累积到目标长度才断，永不切断单条语句 */
const hardSplitLines = (text: string, target: number): string[] => {
  const lines = text.split('\n')
  const out: string[] = []
  let buf: string[] = []
  let len = 0
  for (const line of lines) {
    if (len > 0 && len + line.length + 1 > target) { out.push(buf.join('\n')); buf = []; len = 0 }
    buf.push(line)
    len += line.length + 1
  }
  if (buf.some(l => l.trim())) out.push(buf.join('\n'))
  return out
}

// ── 分块：段落感知贪心合并（TS 黄金实现）──
export function chunkTextTs(text: string, opts: KnowledgeChunkOptions = {}): string[] {
  const clean = text.replace(/\r\n/g, '\n').slice(0, DOC_TEXT_CAP)
  const target = clampChunkTarget(opts.size)
  const mode = opts.mode ?? 'auto'
  if (mode === 'single') return clean.trim() ? [clean.trim()] : []

  // manual：按用户给定行号区间成块；未覆盖行并入最后一块（不丢内容）
  if (mode === 'manual') {
    const lines = clean.split('\n')
    const chunks: string[] = []
    const covered = new Set<number>()
    for (const r of Array.isArray(opts.ranges) ? opts.ranges : []) {
      if (!Array.isArray(r) || r.length !== 2) continue
      const s = Math.max(1, Math.round(Number(r[0]) || 1))
      const e = Math.min(lines.length, Math.round(Number(r[1]) || s))
      if (e < s) continue
      for (let i = s; i <= e; i++) covered.add(i)
      const seg = lines.slice(s - 1, e).join('\n').trim()
      if (seg) chunks.push(seg)
    }
    const rest: string[] = []
    for (let i = 1; i <= lines.length; i++) if (!covered.has(i)) rest.push(lines[i - 1])
    const restText = rest.join('\n').trim()
    if (restText) chunks.push(restText)
    return chunks.slice(0, CHUNK_MAX_COUNT)
  }
  // heading / delim：一块一个区段；超过 2×target 时按句末标点二次拆分
  if (mode === 'heading' || mode === 'delim') {
    let sections: string[]
    if (mode === 'heading') {
      sections = []
      let cur: string[] = []
      // 围栏（``` / ~~~）内的行原样保留行首缩进：示例代码的缩进是格式的一部分
      let fence: string | null = null
      for (const raw of clean.split('\n')) {
        const line = raw.replace(/\s+$/, '')
        if (fence) {
          if (new RegExp(`^\\s*${fence[0]}{${fence.length},}`).test(line)) fence = null
          cur.push(line)
          continue
        }
        const open = /^\s*(`{3,}|~{3,})/.exec(line)
        if (open) {
          fence = open[1]
          cur.push(line.trimStart())
          continue
        }
        const trimmed = line.trim()
        if (!trimmed) continue
        if (/^#{1,6}\s+/.test(trimmed) && cur.length > 0) { sections.push(cur.join('\n')); cur = [] }
        cur.push(trimmed)
      }
      if (cur.length > 0) sections.push(cur.join('\n'))
    } else {
      const d = String(opts.delimiter ?? '') || '\n---\n'
      sections = clean.split(d).map(s => s.trim()).filter(Boolean)
    }
    const chunks: string[] = []
    for (const s of sections) chunks.push(...(s.length <= target * 2 ? [s] : splitLongParagraph(s, target)))
    return chunks.slice(0, CHUNK_MAX_COUNT)
  }
  // code：按顶层定义（def/class/function/const= 等）切分，一个定义一块；相邻小定义贪心合并到 2×target
  if (mode === 'code') {
    const re = codeDefRegex(opts.lang)
    if (!re) {
      const out: string[] = []
      let buf = ''
      for (const para of clean.split(/\n{2,}/)) {
        const t = para.trim()
        if (!t) continue
        for (const piece of (t.length > target * 2 ? hardSplitLines(t, target) : [t])) {
          if (!buf) { buf = piece; continue }
          if (buf.length + piece.length + 2 <= target) buf += '\n\n' + piece
          else { out.push(buf); buf = piece }
        }
      }
      if (buf) out.push(buf)
      return out.slice(0, CHUNK_MAX_COUNT)
    }
    const segments: string[] = []
    let cur: string[] = []
    for (const line of clean.split('\n')) {
      if (re.test(line) && cur.some(l => l.trim())) { segments.push(cur.join('\n')); cur = [] }
      cur.push(line)
    }
    if (cur.some(l => l.trim())) segments.push(cur.join('\n'))
    const chunks: string[] = []
    let buf = ''
    for (const seg of segments) {
      const t = seg.trim()
      if (!t) continue
      if (t.length > target * 2) { if (buf) { chunks.push(buf); buf = '' } chunks.push(...hardSplitLines(t, target)); continue }
      if (!buf) { buf = t; continue }
      if (buf.length + t.length + 2 <= target * 2) buf += '\n\n' + t
      else { chunks.push(buf); buf = t }
    }
    if (buf) chunks.push(buf)
    return chunks.slice(0, CHUNK_MAX_COUNT)
  }
  // auto：缩进归组 + 贪心打包到 target
  const entries: string[] = []
  for (const raw of clean.split('\n')) {
    const line = raw.replace(/\s+$/, '')
    if (!line.trim()) continue
    if (/^\s/.test(raw) && entries.length > 0) {
      const last = entries.length - 1
      entries[last] = `${entries[last]}\n${line.trim()}`
      if (entries[last].length > target * 2) {
        const last2 = entries[last]
        entries.splice(last, 1, ...splitLongParagraph(last2, target))
      }
    } else {
      entries.push(line.trim())
    }
  }
  const units: string[] = []
  for (const p of entries) {
    units.push(...(p.length <= target ? [p] : splitLongParagraph(p, target)))
  }
  const chunks: string[] = []
  let buf = ''
  for (const u of units) {
    if (buf && buf.length + 1 + u.length > target) {
      chunks.push(buf)
      buf = ''
    }
    buf = buf ? `${buf}\n${u}` : u
  }
  if (buf.trim()) chunks.push(buf)
  return chunks.slice(0, CHUNK_MAX_COUNT)
}

// ── 块标题提取（TS 黄金实现）：Markdown 标题 / 中文编号标题，否则取首句截断 ──
export function deriveChunkTitleTs(text: string): string {
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean)
  for (const l of lines.slice(0, 3)) {
    const md = /^#{1,6}\s+(.{2,60})/.exec(l)
    if (md) return md[1].trim().slice(0, 30)
    const num = /^(?:第[一二三四五六七八九十百\d]+[章节部分讲课]|[（(]?\d{1,3}[）).、]|[一二三四五六七八九十]{1,3}[、..])\s*(\S.{1,50})/.exec(l)
    if (num) return num[1].trim().slice(0, 30)
  }
  const flat = lines.join(' ').replace(/\s+/g, ' ').trim()
  return flat.slice(0, 24) || '（无标题）'
}

// ── 原生分发：默认走原生（优先 UTF-16 码元直传版本），异常或不可用时回退 TS 实现 ──
// 设 LLAMA_STUDIO_NATIVE_TEXT=ts 可强制走 TS（差分测试/排障用）。
const nativeTextDisabled = (op: string): boolean => {
  const v = (process.env.LLAMA_STUDIO_NATIVE_TEXT || '').toLowerCase()
  if (v === 'ts' || v === 'off') {
    recordNativeFallback(op, 'ENV_FORCE_TS')
    return true
  }
  return false
}

export function tokenize(text: string): string[] {
  const forcedTs = nativeTextDisabled('tokenize')
  const native = forcedTs ? null : getNativeIndexEngine()
  if (native) {
    try {
      return native.tokenize(text)
    } catch (err) {
      console.warn('[native-index] tokenize 调用失败，回退 TS 实现：', err)
      recordNativeFallback('tokenize', 'NATIVE_ERROR')
    }
  } else if (!forcedTs) {
    recordNativeFallback('tokenize', 'ENGINE_UNAVAILABLE')
  }
  return tokenizeTs(text)
}

export function chunkText(text: string, opts: KnowledgeChunkOptions = {}): string[] {
  const forcedTs = nativeTextDisabled('chunkText')
  const native = forcedTs ? null : getNativeIndexEngine()
  if (native) {
    try {
      const optsJson = JSON.stringify(opts ?? {})
      if (native.chunkTextUtf16) return native.chunkTextUtf16(text, optsJson)
      if (native.chunkText) return native.chunkText(text, optsJson)
    } catch (err) {
      console.warn('[native-index] chunkText 调用失败，回退 TS 实现：', err)
      recordNativeFallback('chunkText', 'NATIVE_ERROR')
    }
  } else if (!forcedTs) {
    recordNativeFallback('chunkText', 'ENGINE_UNAVAILABLE')
  }
  return chunkTextTs(text, opts)
}

export function deriveChunkTitle(text: string): string {
  const forcedTs = nativeTextDisabled('deriveChunkTitle')
  const native = forcedTs ? null : getNativeIndexEngine()
  if (native) {
    try {
      if (native.deriveChunkTitleUtf16) return native.deriveChunkTitleUtf16(text)
      if (native.deriveChunkTitle) return native.deriveChunkTitle(text)
    } catch (err) {
      console.warn('[native-index] deriveChunkTitle 调用失败，回退 TS 实现：', err)
      recordNativeFallback('deriveChunkTitle', 'NATIVE_ERROR')
    }
  } else if (!forcedTs) {
    recordNativeFallback('deriveChunkTitle', 'ENGINE_UNAVAILABLE')
  }
  return deriveChunkTitleTs(text)
}
