// ╔══════════════════════════════════════════════════════════════════════════════╗
// ║ 本地知识库 RAG 服务（knowledgeService）—— BM25 关键词检索，全程离线            ║
// ║                                                                              ║
// ║ 分块：段落感知贪心合并（目标 ~1000 字符），段落不从中间截断，                  ║
// ║       边界断开；单文档块数设上限防失控。                                       ║
// ║ 检索：复用 retrievalService 的 tokenize（驼峰/下划线拆分 + 命令行 flag + CJK 二元组），      ║
// ║       精简 BM25 打分（idf + k1/b）+ 词序（相邻词对）加权，附 idf 加权覆盖率做低置信兜底。   ║
// ║       跨库合并走 RRF 排名融合（各库 idf 量纲不同，裸分不可跨库比较）。                      ║
// ║ 持久化：每个知识库一个目录（KNOWLEDGE_DIR/<kbId>/），_kb.json 存库信息，        ║
// ║         每个文档一个 JSON（<文档名>.json），含该文档的全部分块。                ║
// ║ 索引：按 kbId 惰性构建、驻内存缓存；文档增删时失效，下次查询重建。             ║
// ╚══════════════════════════════════════════════════════════════════════════════╝
import { ipcMain } from 'electron'
import { join, resolve, sep } from 'path'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, unlinkSync, statSync, rmSync } from 'fs'
import { randomUUID } from 'crypto'
import type { KnowledgeBaseMeta, KnowledgeHit } from '../../shared/types'
import { tokenize, chunkText, deriveChunkTitle } from './textCore'
import { getNativeIndexEngine, type NativeKbIndex } from '../native/indexEngine'
import { buildKbIndexTs, searchKbTs, type KbChunkInput, type KbIndexTs } from './kbIndexTs'
import { recordNativeFallback } from './nativeContract'
import type { KnowledgeChunkOptions } from './textCore'
export { deriveChunkTitle }
export type { KnowledgeChunkOptions }
// 排序与剪枝策略放在共享模块：工具侧的跨库合并要用同一份实现（避免两处漂移）
import {
  mergeKbHits,
  KNOWLEDGE_LIST_TOOL_NAME, KNOWLEDGE_OVERVIEW_TOOL_NAME,
  KNOWLEDGE_SEARCH_TOOL_NAME, KNOWLEDGE_READ_TOOL_NAME,
  KNOWLEDGE_TOOL_TOP_K_DEFAULT as TOOL_TOP_K_DEFAULT,
  KNOWLEDGE_TOOL_TOP_K_MAX as TOOL_TOP_K_MAX,
  formatKnowledgeBaseList, formatKnowledgeDocCards, formatKnowledgeDocSummary,
  formatKnowledgeCatalog, formatKnowledgeChunks,
  KNOWLEDGE_ONELINE_MAX,
  type KnowledgeDocCard,
} from '../../shared/tools/knowledgeSpecs'

// ── 分块参数 ──
const DOC_TEXT_CAP = 4 * 1024 * 1024 // 单文档文本上限（4MB）
const QUERY_LIMIT_DEFAULT = 8
const QUERY_LIMIT_MAX = 12
// ── 持久化数据结构 ──
// 库概括不设长度上限：写多长由用户在界面里自己控制，代码不做截断。
interface KbChunk { docId: string; docName: string; ordinal: number; text: string; title?: string }
// 文档级导航字段：一句定位 + 关键词由用户手写（工具二的文档卡直接取用），
// fullSummary 是可选展开的完整概括。三者都可选，旧文档缺字段时工具层走回退，不写空值。
interface KbDoc {
  id: string
  name: string
  chunkCount: number
  chars?: number
  chunkMode?: string
  summaryOneLine?: string
  keywords?: string[]
  fullSummary?: string
}
interface KbFile { id: string; name: string; createdAt: string; summary?: string; docs: KbDoc[]; chunks: KbChunk[] }

interface IndexCacheEntry {
  native: NativeKbIndex | null
  ts: KbIndexTs | null
  kbName: string
  docIds: Set<string>
  chunks: KbChunkInput[]
}
let KNOWLEDGE_DIR = ''
const indexes = new Map<string, IndexCacheEntry>()
function dropIndex(kbId: string): void {
  const e = indexes.get(kbId)
  if (e?.native) { try { e.native.clear() } catch { /* ignore */ } }
  indexes.delete(kbId)
}
function ensureDir(): void {
  if (KNOWLEDGE_DIR && !existsSync(KNOWLEDGE_DIR)) mkdirSync(KNOWLEDGE_DIR, { recursive: true })
}

function isSafeId(id: string): boolean {
  return typeof id === 'string' && id.length > 0 && !/[\\/]/.test(id) && !id.includes('..')
}

// 目录名用知识库名称（安全化）；id 仍是稳定 UUID，存在 _kb.json 里，改名不影响绑定
const kbDirCache = new Map<string, string>() // id -> 目录名

function safeKbDirName(name: string): string {
  let s = String(name ?? '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim()
  if (!s) s = '未命名知识库'
  if (s.length > 100) s = s.slice(0, 100)
  return s
}

// 按 id 找库目录名：优先缓存，缓存失效则扫描各目录的 _kb.json
function findKbDirName(id: string): string | null {
  const cached = kbDirCache.get(id)
  if (cached && existsSync(join(KNOWLEDGE_DIR, cached, '_kb.json'))) return cached
  kbDirCache.delete(id)
  try {
    for (const f of readdirSync(KNOWLEDGE_DIR)) {
      if (f.endsWith('.json')) continue
      const mp = join(KNOWLEDGE_DIR, f, '_kb.json')
      if (!existsSync(mp)) continue
      try {
        const m = JSON.parse(readFileSync(mp, 'utf-8')) as KbMetaFile
        if (m && m.id === id) { kbDirCache.set(id, f); return f }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return null
}

function kbDir(id: string): string | null {
  const name = findKbDirName(id)
  return name ? join(KNOWLEDGE_DIR, name) : null
}
function kbMetaPath(dir: string): string {
  return join(dir, '_kb.json')
}
// 旧格式：knowledge/<id>.json（单文件含全部文档）；仅用于兼容与迁移
function kbLegacyPath(id: string): string {
  return join(KNOWLEDGE_DIR, `${id}.json`)
}

// 文档名 → 文件名：替换非法字符、限长；重名由 saveKb 追加序号
function safeDocFileName(name: string): string {
  let s = String(name ?? '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim()
  if (!s) s = 'untitled'
  if (s.length > 120) s = s.slice(0, 120)
  return s
}

interface KbMetaFile { id: string; name: string; createdAt: string; summary?: string }
interface KbDocFile {
  id: string
  name: string
  chunkMode?: string
  chars?: number
  summaryOneLine?: string
  keywords?: string[]
  fullSummary?: string
  chunks?: { ordinal: number; text: string; title?: string }[]
}

// 读库：优先新结构（目录 + _kb.json + 每文档一个 json），回退旧单文件
function loadKb(id: string): KbFile | null {
  if (!isSafeId(id)) return null
  const dir = kbDir(id)
  if (dir && existsSync(dir)) {
    const rBase = resolve(KNOWLEDGE_DIR)
    const rDir = resolve(dir)
    if (rDir !== rBase && !rDir.startsWith(rBase + sep)) return null
    try {
      const meta = JSON.parse(readFileSync(kbMetaPath(dir), 'utf-8')) as KbMetaFile
      const docs: KbDoc[] = []
      const chunks: KbChunk[] = []
      for (const f of readdirSync(dir)) {
        if (!f.endsWith('.json') || f === '_kb.json') continue
        const d = JSON.parse(readFileSync(join(dir, f), 'utf-8')) as KbDocFile
        if (!d || typeof d.id !== 'string' || typeof d.name !== 'string') continue
        const list = Array.isArray(d.chunks) ? d.chunks : []
        docs.push({
          id: d.id, name: d.name, chunkCount: list.length, chars: d.chars, chunkMode: d.chunkMode,
          ...(typeof d.summaryOneLine === 'string' && d.summaryOneLine ? { summaryOneLine: d.summaryOneLine } : {}),
          ...(Array.isArray(d.keywords) && d.keywords.length ? { keywords: d.keywords.filter(k => typeof k === 'string' && k.trim()) } : {}),
          ...(typeof d.fullSummary === 'string' && d.fullSummary ? { fullSummary: d.fullSummary } : {})
        })
        const validChunks = list.filter(c => c && typeof c.text === 'string' && Number.isInteger(c.ordinal))
        // 兼容旧 0-based 数据：最小块号为 0 时整体 +1，统一成 1-based
        const minOrdinal = validChunks.reduce((m, c) => Math.min(m, c.ordinal), Number.MAX_SAFE_INTEGER)
        const shift = minOrdinal === 0 ? 1 : 0
        for (const c of validChunks) {
          chunks.push({ docId: d.id, docName: d.name, ordinal: c.ordinal + shift, text: c.text, title: c.title })
        }
      }
      docs.sort((a, b) => a.name.localeCompare(b.name))
      chunks.sort((a, b) => a.docName.localeCompare(b.docName) || a.ordinal - b.ordinal)
      return { id: meta.id, name: meta.name, createdAt: meta.createdAt, docs, chunks, ...(meta.summary ? { summary: meta.summary } : {}) }
    } catch { return null }
  }
  const legacy = kbLegacyPath(id)
  if (!existsSync(legacy)) return null
  const rBase = resolve(KNOWLEDGE_DIR)
  const rLegacy = resolve(legacy)
  if (rLegacy !== rBase && !rLegacy.startsWith(rBase + sep)) return null
  try { return JSON.parse(readFileSync(legacy, 'utf-8')) as KbFile } catch { return null }
}

// 写库：目录名用库名，_kb.json 存库信息，每文档一个文件；改名时删旧目录，清理失效文档文件
function saveKb(kb: KbFile): void {
  ensureDir()
  const oldName = findKbDirName(kb.id)
  const taken = new Set<string>()
  try {
    for (const f of readdirSync(KNOWLEDGE_DIR)) {
      if (f === oldName) continue
      if (!f.endsWith('.json') && existsSync(join(KNOWLEDGE_DIR, f, '_kb.json'))) taken.add(f)
    }
  } catch { /* ignore */ }
  const base = safeKbDirName(kb.name)
  let dirName = base
  let i = 2
  while (taken.has(dirName)) dirName = `${base} (${i++})`
  const dir = join(KNOWLEDGE_DIR, dirName)
  mkdirSync(dir, { recursive: true })
  const meta: KbMetaFile = { id: kb.id, name: kb.name, createdAt: kb.createdAt, ...(kb.summary ? { summary: kb.summary } : {}) }
  writeFileSync(kbMetaPath(dir), JSON.stringify(meta, null, 2))
  const used = new Set<string>(['_kb.json'])
  for (const doc of kb.docs) {
    const dbase = safeDocFileName(doc.name)
    let file = `${dbase}.json`
    let j = 2
    while (used.has(file)) { file = `${dbase} (${j++}).json` }
    used.add(file)
    const docChunks = kb.chunks
      .filter(c => c.docId === doc.id)
      .sort((a, b) => a.ordinal - b.ordinal)
      .map(c => ({ ordinal: c.ordinal, text: c.text, ...(c.title ? { title: c.title } : {}) }))
    const payload: KbDocFile = {
      id: doc.id, name: doc.name,
      ...(doc.chunkMode ? { chunkMode: doc.chunkMode } : {}),
      ...(doc.chars !== undefined ? { chars: doc.chars } : {}),
      ...(doc.summaryOneLine ? { summaryOneLine: doc.summaryOneLine } : {}),
      ...(doc.keywords?.length ? { keywords: doc.keywords } : {}),
      ...(doc.fullSummary ? { fullSummary: doc.fullSummary } : {}),
      chunks: docChunks
    }
    writeFileSync(join(dir, file), JSON.stringify(payload, null, 2))
  }
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.json') || used.has(f)) continue
    try { unlinkSync(join(dir, f)) } catch { /* ignore */ }
  }
  // 库改名：删掉旧目录
  if (oldName && oldName !== dirName) {
    try { rmSync(join(KNOWLEDGE_DIR, oldName), { recursive: true, force: true }) } catch { /* ignore */ }
  }
  kbDirCache.set(kb.id, dirName)
  const legacy = kbLegacyPath(kb.id)
  if (existsSync(legacy)) { try { unlinkSync(legacy) } catch { /* ignore */ } }
}

function metaOf(kb: KbFile): KnowledgeBaseMeta {
  return {
    id: kb.id, name: kb.name, createdAt: kb.createdAt,
    docCount: kb.docs.length, chunkCount: kb.chunks.length,
    ...(kb.summary ? { summary: kb.summary } : {})
  }
}

// ── KB 元数据缓存（M11）：列表/重名检测只需元信息，却会全量解析含全部分块的大 JSON。
// 按 (kbId → 文件 mtime) 缓存 meta，文件未变时零解析；保存/改名后 mtime 变化自动失效。──
const kbMetaCache = new Map<string, { meta: KnowledgeBaseMeta; mtimeMs: number }>()
// 元数据 mtime：取库目录、_kb.json、各文档文件、旧单文件的最大值
function kbMtimeMs(id: string): number {
  let max = -1
  const bump = (p: string) => { try { const m = statSync(p).mtimeMs; if (m > max) max = m } catch { /* ignore */ } }
  const dir = kbDir(id)
  if (dir && existsSync(dir)) {
    bump(dir)
    try { for (const f of readdirSync(dir)) if (f.endsWith('.json')) bump(join(dir, f)) } catch { /* ignore */ }
  }
  const legacy = kbLegacyPath(id)
  if (existsSync(legacy)) bump(legacy)
  return max
}

function cachedKbMeta(id: string): KnowledgeBaseMeta | null {
  const mtimeMs = kbMtimeMs(id)
  if (mtimeMs < 0) return null
  const hit = kbMetaCache.get(id)
  if (hit && hit.mtimeMs === mtimeMs) return hit.meta
  const kb = loadKb(id)
  if (!kb) return null
  const meta = metaOf(kb)
  kbMetaCache.set(id, { meta, mtimeMs })
  return meta
}

/** 分块方式的中文标签（随文档持久化，列表按文档展示各自的方式） */
const chunkModeLabel = (mode?: string): string => {
  switch (mode) {
    case 'heading': return '标题分块'
    case 'delim': return '分隔符'
    case 'single': return '单块'
    case 'manual': return '手动划块'
    case 'code': return '代码结构'
    default: return '自动分段'
  }
}

/** 有效字符数：剔除空格/缩进/换行等所有空白字符后的长度（字数统计口径，避免空白虚高） */
function visibleCharLen(s: string): number {
  return s.replace(/\s/g, '').length
}

// ── 惰性构建 / 取内存索引 ──
// 命中缓存时直接查原生/TS 索引，不再 loadKb 读盘解析；写操作通过 dropIndex 失效。
const KB_INDEX_MAX = 16
function evictIndexes(): void {
  while (indexes.size >= KB_INDEX_MAX) {
    const oldest = indexes.keys().next().value
    if (oldest === undefined) break
    dropIndex(oldest)
  }
}

function buildIndexEntry(kb: KbFile): IndexCacheEntry {
  evictIndexes()
  const chunks: KbChunkInput[] = kb.chunks.map(c => ({
    docId: c.docId, docName: c.docName, ordinal: c.ordinal, text: c.text, title: c.title ?? '',
  }))
  const docIds = new Set(kb.docs.map(d => d.id))
  const engine = getNativeIndexEngine()
  if (engine) {
    try {
      const idx = engine.createKbIndex()
      idx.build(chunks)
      return { native: idx, ts: null, kbName: kb.name, docIds, chunks }
    } catch (err) {
      console.warn('[knowledge] 原生 KbIndex 构建失败，回退 TS 实现：', err)
      recordNativeFallback('kb.build', 'NATIVE_ERROR')
    }
  } else {
    recordNativeFallback('kb.build', 'ENGINE_UNAVAILABLE')
  }
  return { native: null, ts: buildKbIndexTs(chunks), kbName: kb.name, docIds, chunks }
}

function runSearch(entry: IndexCacheEntry, query: string, cap: number, docId?: string): { hits: KnowledgeHit[]; lowConfidence: boolean; suggestedQuery: string } {
  let r: { hits: KnowledgeHit[]; lowConfidence: boolean; suggestedQuery: string }
  if (entry.native) {
    try {
      r = entry.native.search(query, cap, docId) as { hits: KnowledgeHit[]; lowConfidence: boolean; suggestedQuery: string }
    } catch (err) {
      // 禁止静默失败：原生检索异常时降级到 TS 索引（按需构建）
      console.warn('[knowledge] 原生 KbIndex 检索失败，回退 TS 实现：', err)
      recordNativeFallback('kb.search', 'NATIVE_ERROR')
      if (!entry.ts) entry.ts = buildKbIndexTs(entry.chunks)
      r = searchKbTs(entry.ts, query, cap, docId)
    }
  } else {
    r = searchKbTs(entry.ts!, query, cap, docId)
  }
  for (const h of r.hits) h.kbName = entry.kbName
  return r
}
// ── 库概要（供 Agent 工具描述注入库名+文档清单，让模型知道绑定的库里有什么）──
export function describeKnowledgeBase(kbId: string): { name: string; docs: string[] } | null {
  const kb = loadKb(kbId)
  if (!kb) return null
  return { name: kb.name, docs: kb.docs.map(d => d.name) }
}

// ── 本机全部知识库清单（供 Agent 注入库名 enum 与用户手写的库概括）──
// 列出本机全部知识库 id：新结构是目录（读 _kb.json 里的 id），兼容旧单文件
function listKbIds(): string[] {
  if (!KNOWLEDGE_DIR || !existsSync(KNOWLEDGE_DIR)) return []
  const ids = new Set<string>()
  for (const f of readdirSync(KNOWLEDGE_DIR)) {
    if (f.endsWith('.json')) { ids.add(f.slice(0, -5)); continue }
    const mp = join(KNOWLEDGE_DIR, f, '_kb.json')
    if (!existsSync(mp)) continue
    try {
      const m = JSON.parse(readFileSync(mp, 'utf-8')) as KbMetaFile
      if (m && typeof m.id === 'string') { ids.add(m.id); kbDirCache.set(m.id, f) }
    } catch { /* ignore */ }
  }
  return [...ids]
}

export function listKnowledgeBases(): { id: string; name: string; summary?: string }[] {
  const out: { id: string; name: string; summary?: string }[] = []
  for (const id of listKbIds()) {
    const meta = cachedKbMeta(id)
    if (meta) out.push({ id: meta.id, name: meta.name, ...(meta.summary ? { summary: meta.summary } : {}) })
  }
  return out
}

// ── 按引用读取选中块的完整内容（四步链最后一段：模型传目录里的块编号，
// 由代码层换算成 docName+ordinal 精确定位，避免把无关块灌进上下文）──
export function readKnowledgeChunks(
  kbId: string,
  refs: { docName?: string; ordinal?: number }[]
): { hits: { docName: string; ordinal: number; title: string; text: string; kbName: string }[]; error?: string } {
  const kb = loadKb(kbId)
  if (!kb) return { hits: [], error: '知识库不存在' }
  const list = Array.isArray(refs) ? refs.slice(0, 8) : []
  if (list.length === 0) return { hits: [], error: '未指定要读取的块' }
  const out: { docName: string; ordinal: number; title: string; text: string; kbName: string }[] = []
  for (const r of list) {
    if (typeof r?.ordinal !== 'number' || !Number.isInteger(r.ordinal) || r.ordinal < 1) continue
    const name = typeof r.docName === 'string' ? r.docName : ''
    const c = kb.chunks.find(x => x.ordinal === r.ordinal && (name ? x.docName === name : true))
    if (c && !out.some(o => o.docName === c.docName && o.ordinal === c.ordinal)) {
      out.push({ docName: c.docName, ordinal: c.ordinal, title: c.title || deriveChunkTitle(c.text), text: c.text, kbName: kb.name })
    }
  }
  return { hits: out }
}

// ── 查询单库（工具三按已选库逐个调用；跨库合并由 callKnowledgeTool 里的融合排名做）──
export function queryKnowledgeBase(kbId: string, query: string, limit?: number, docId?: string): { hits: KnowledgeHit[]; lowConfidence: boolean; suggestedQuery: string } {
  const empty = { hits: [] as KnowledgeHit[], lowConfidence: true, suggestedQuery: '' }
  if (!query || typeof query !== 'string') return empty
  const cap = Math.max(1, Math.min(Math.floor(limit ?? QUERY_LIMIT_DEFAULT), QUERY_LIMIT_MAX))
  const q = query.slice(0, 2000)
  const cached = indexes.get(kbId)
  if (cached) {
    if (docId && !cached.docIds.has(docId)) return empty
    return runSearch(cached, q, cap, docId)
  }
  const kb = loadKb(kbId)
  if (!kb) return empty
  if (docId && !kb.docs.some(d => d.id === docId)) return empty
  const entry = buildIndexEntry(kb)
  indexes.set(kb.id, entry)
  return runSearch(entry, q, cap, docId)
}
// ── 跨全部知识库检索 ──
// 供知识库界面的「试搜索」使用：一次检索所有库、按相关度合并排序。
// 与 Agent 工具侧的合并语义保持一致（工具侧在此之上还有低置信自动重搜与硬门槛，
// 那是给模型用的；界面要展示真实检索质量，所以不过滤，只如实标注）。
export interface AllKbSearchResult {
  hits: KnowledgeHit[]
  /** 全部库都低置信：整体不可信 */
  lowConfidence: boolean
  /** 置信度偏低的库名（只统计有命中的库；零命中的库归入 missKbNames） */
  lowKbNames: string[]
  /** 完全没命中的库名（不是「不可靠」，只是库里没有相关内容） */
  missKbNames: string[]
  /** 库内真实存在的高 idf 词，低置信时可直接填入搜索框重搜 */
  suggestedQuery: string
  /** top 分相对第二名的倍数（不足两条命中时为 0）：界面据此解释置信度判定 */
  topMargin: number
  /** 实际参与检索的库，供界面展示检索范围 */
  searched: { id: string; name: string }[]
}

export function queryAllKnowledgeBases(query: string, limit?: number): AllKbSearchResult {
  const bases = listKnowledgeBases()
  const empty: AllKbSearchResult = { hits: [], lowConfidence: true, lowKbNames: [], missKbNames: [], suggestedQuery: '', topMargin: 0, searched: [] }
  if (!query || typeof query !== 'string' || !bases.length) return { ...empty, searched: bases }
  const cap = Math.max(1, Math.min(Math.floor(limit ?? QUERY_LIMIT_DEFAULT), QUERY_LIMIT_MAX))
  const per = bases.map(b => queryKnowledgeBase(b.id, query, cap))
  // 合并：与工具侧共用 mergeKbHits（RRF 排名融合 + 全局相对剪枝），保证「跨库搜索」两处行为一致。
  // 注意不要在这里再按 score 排序或比较——score 是各库内部的 BM25 分，量纲不可比。
  const hits = mergeKbHits(per, cap)
  const withHits = per.filter(r => r.hits.length > 0)
  const lowKbNames: string[] = []
  const missKbNames: string[] = []
  per.forEach((r, i) => {
    const name = bases[i]!.name
    // 零命中的库不能算「置信度偏低」——它只是没有相关内容。
    // 混为一谈会让人以为整个检索不可靠：明明 top 30 / 第二名 1.9 这种一眼有答案的结果，
    // 只因为列表里另一个库没命中就报警告。
    if (r.hits.length === 0) missKbNames.push(name)
    else if (r.lowConfidence) lowKbNames.push(name)
  })
  // 建议关键词：各库按 idf 给出的高区分度词取并集（去重保序，最多 6 个）
  const seen = new Set<string>()
  const terms: string[] = []
  for (const r of per) {
    for (const t of r.suggestedQuery.split(/\s+/)) {
      if (!t || seen.has(t)) continue
      seen.add(t)
      terms.push(t)
      if (terms.length >= 6) break
    }
    if (terms.length >= 6) break
  }
  return {
    hits,
    // 整体是否可信：只看「有命中的库」——它们全部不达标才算整体低置信。
    // 零命中的库不进这个判断：没有相关内容 ≠ 命中的结果不可靠。
    // （全部库都零命中时 hits 为空，界面走「未检索到相关内容」分支，这里给 false 避免双重提示。）
    lowConfidence: withHits.length > 0 && withHits.every(r => r.lowConfidence),
    lowKbNames,
    missKbNames,
    suggestedQuery: terms.join(' '),
    // top 相对第二名的倍数：界面用它解释「为什么这次算高置信」——
    // 倍数够大就说明 top 明显优于其余，不该被绝对阈值误判成低置信。
    // 只在「前两名同属一个库」时才算：库内 BM25 分可比，跨库不可比（idf 各算各的）。
    // 跨库时给 0，界面会跳过这段说明，免得用一个没意义的倍数去解释排序。
    topMargin: hits[0] && hits[1] && hits[0].kbName === hits[1].kbName && hits[1].score > 0
      ? Math.round((hits[0].score / hits[1].score) * 10) / 10
      : 0,
    searched: bases,
  }
}

// ── IPC 注册（由 ipc.ts 的 registerIpcHandlers 调用）──
// ── 四个知识库工具的统一执行入口（主进程唯一实现）──
// pi worker 注册的工具与渲染层自研注册中心的工具都转发到这里：规格、提示词、格式化在
// knowledgeSpecs，检索与读取在本文件，两条链路不再各写一套执行逻辑。

// 会话级状态：已选库编号列表、四步进度、最近一次目录的块编号映射。
// 只活在主进程内存，按会话标识隔开；不写磁盘、不随消息历史持久化。
interface KbToolSession {
  selectedKbIds: string[]
  listDone: boolean
  overviewDone: boolean
  catalog: Map<string, { kbId: string; docName: string; ordinal: number }>
  // D 编号 → 真实文档编号：工具二默认只给 D1/D2…，执行层在这里映射回稳定 docId。
  docMap: Map<string, { kbId: string; docId: string }>
}
const KB_SESSION_MAX = 64
// 工具侧的条数来自共享规格，与界面「试搜索」的 8/12 分开，改工具不会连界面结果一起变少。
const kbToolSessions = new Map<string, KbToolSession>()
function getKbSession(sessionId: string): KbToolSession {
  const hit = kbToolSessions.get(sessionId)
  if (hit) {
    kbToolSessions.delete(sessionId)
    kbToolSessions.set(sessionId, hit)
    return hit
  }
  const fresh: KbToolSession = { selectedKbIds: [], listDone: false, overviewDone: false, catalog: new Map(), docMap: new Map() }
  kbToolSessions.set(sessionId, fresh)
  while (kbToolSessions.size > KB_SESSION_MAX) {
    const oldest = kbToolSessions.keys().next().value
    if (oldest === undefined) break
    kbToolSessions.delete(oldest)
  }
  return fresh
}
/** 库被删掉后，会话里残留的编号要清掉，否则后续检索会指向不存在的库。 */
function pruneKbIds(s: KbToolSession, libs: readonly { id: string }[]): string[] {
  const alive = new Set(libs.map(l => l.id))
  s.selectedKbIds = s.selectedKbIds.filter(id => alive.has(id))
  return s.selectedKbIds
}
function logKbTool(sessionId: string, toolName: string, detail: string): void {
  console.log(`[kb-tool] session=${sessionId} tool=${toolName} ${detail}`)
}
/** 库类型由现有信息派生，不往库文件里加字段：项目绑定库 / 本机库。 */
function kbTypeOf(kbId: string, boundKbId: string): string {
  return boundKbId && kbId === boundKbId ? '项目绑定' : '本机'
}

/** 文档卡回退：用户没写一句定位时，取首块前若干字；没写关键词时，从首块标题+正文抽高频词。
    只影响工具二的展示，不写回磁盘、不参与 BM25 索引。 */
function docCardOf(kb: KbFile, d: KbDoc): KnowledgeDocCard {
  const first = kb.chunks.filter(c => c.docId === d.id).sort((a, b) => a.ordinal - b.ordinal)[0]
  const firstText = (first?.text ?? '').replace(/\s+/g, ' ').trim()
  const one = (d.summaryOneLine ?? '').replace(/\s+/g, ' ').trim().slice(0, KNOWLEDGE_ONELINE_MAX)
    || firstText.slice(0, KNOWLEDGE_ONELINE_MAX)
    || d.name
  let keywords = (d.keywords ?? []).filter(k => typeof k === 'string' && k.trim())
  if (keywords.length === 0) {
    const freq = new Map<string, number>()
    for (const t of tokenize(`${first?.title ?? ''} ${firstText}`)) freq.set(t, (freq.get(t) ?? 0) + 1)
    keywords = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([t]) => t)
  }
  return { docId: d.id, docName: d.name, summaryOneLine: one, keywords, chunkCount: d.chunkCount }
}

/** 按稳定 docId 找文档；找不到返回 null（工具二据此提示重新取卡片）。 */
function findDoc(kb: KbFile, docId: string): KbDoc | null {
  return kb.docs.find(d => d.id === docId) ?? null
}

/** docId 入参解析：D 编号（工具二默认只给短号）映射回真实 docId，原样 UUID 也兼容。
    返回 { docId, kbId? }；D 编号不在表里时 docId 为空，由调用方提示重新取文档列表。 */
function resolveDocRef(s: KbToolSession, raw: string): { docId: string; kbId?: string } {
  const value = raw.trim()
  if (/^D\d+$/i.test(value)) {
    const hit = s.docMap.get(value.toUpperCase())
    return hit ? { docId: hit.docId, kbId: hit.kbId } : { docId: '' }
  }
  return { docId: value } // 兼容旧调用方直接传真实 docId
}

/** 选中库时重建 D 编号表：整库文档按当前顺序编号，D1…Dn，翻页不改变编号。 */
function rebuildDocMap(s: KbToolSession, kbId: string, docs: readonly { id: string }[]): void {
  s.docMap.clear()
  docs.forEach((d, i) => s.docMap.set(`D${i + 1}`, { kbId, docId: d.id }))
}

/** 文档内检索：先按 docId 收窄，整库无命中由调用方决定是否回退，避免把无关块混进结果。 */
function queryScoped(kbId: string, query: string, cap: number, docId: string) {
  const inDoc = queryKnowledgeBase(kbId, query, cap, docId)
  if (inDoc.hits.length > 0) return { result: inDoc, scoped: true }
  const whole = queryKnowledgeBase(kbId, query, cap)
  return { result: whole, scoped: false }
}

export function callKnowledgeTool(toolName: string, args: Record<string, unknown>): string {
  const libs = listKnowledgeBases()
  const summaries = libs.map(l => ({
    id: l.id, name: l.name, summary: l.summary ?? '',
    docCount: cachedKbMeta(l.id)?.docCount
  }))
  const sessionId = typeof args._sessionId === 'string' && args._sessionId.trim() ? args._sessionId.trim() : 'default'
  const boundKbId = typeof args._boundKbId === 'string' ? args._boundKbId : ''
  const session = getKbSession(sessionId)

  // 内部初始化：纯聊天等不走「列表→概括」的链路，由代码层预置默认检索范围。
  if (toolName === '_knowledge_init') {
    const raw = Array.isArray(args.kbIds) ? args.kbIds.map(String) : []
    const alive = new Set(libs.map(l => l.id))
    const valid = raw.filter(id => alive.has(id))
    // 传进来的库编号可能已全部失效（库被删），这时退回全部库，别预置出空范围。
    session.selectedKbIds = valid.length ? valid : libs.map(l => l.id)
    session.listDone = true
    session.overviewDone = true
    session.catalog.clear()
    session.docMap.clear()
    logKbTool(sessionId, toolName, `preset=${session.selectedKbIds.length}`)
    return `已初始化知识库会话，默认检索 ${session.selectedKbIds.length} 个库。`
  }

  if (toolName === KNOWLEDGE_LIST_TOOL_NAME) {
    session.listDone = true
    session.overviewDone = false
    session.selectedKbIds = []
    session.catalog.clear()
    session.docMap.clear()
    logKbTool(sessionId, toolName, `libs=${libs.length} selection-reset`)
    return formatKnowledgeBaseList(summaries)
  }

  if (toolName === KNOWLEDGE_OVERVIEW_TOOL_NAME) {
    const want = typeof args.kb === 'string' ? args.kb.trim() : ''
    if (!want) {
      logKbTool(sessionId, toolName, 'rejected=empty-selection')
      return '请先用 kb 指定要选中的知识库（用 knowledge_list 返回的库名）。'
    }
    const picked = libs.find(l => l.name === want || l.id === want)
    if (!picked) {
      logKbTool(sessionId, toolName, `rejected=not-found(${want})`)
      return `未找到知识库「${want}」。请先调用 knowledge_list 取最新库名。`
    }
    const alive = pruneKbIds(session, libs)

    // 可选展开：传 docId（D 编号）才返回该文档的关键词与概括，常路径不走这里。
    // 展开不重置已选库与目录；D 编号必须先在上一次默认调用里建好表。
    const rawDocId = typeof args.docId === 'string' ? args.docId.trim() : ''
    if (rawDocId) {
      const ref = resolveDocRef(session, rawDocId)
      if (/^D\d+$/i.test(rawDocId) && ref.kbId && ref.kbId !== picked.id) {
        logKbTool(sessionId, toolName, `rejected=doc-cross-lib(${rawDocId})`)
        return `文档编号 ${rawDocId.toUpperCase()} 不属于知识库「${picked.name}」。请重新调用 knowledge_overview 取该库的文档名列表。`
      }
      const kb = loadKb(picked.id)
      const doc = ref.docId && kb ? findDoc(kb, ref.docId) : null
      if (!kb || !doc) {
        logKbTool(sessionId, toolName, `rejected=doc-not-found(${rawDocId})`)
        return `文档编号 ${rawDocId} 不在知识库「${picked.name}」里。请重新调用 knowledge_overview 取文档名列表。`
      }
      const card = docCardOf(kb, doc)
      logKbTool(sessionId, toolName, `expand-doc=${rawDocId} alive=${alive.length}`)
      return formatKnowledgeDocSummary(picked.name, card, doc.fullSummary ?? '')
    }

    // 默认：换库，只保留当前库，旧目录与 D 编号表立即失效。
    session.selectedKbIds = [picked.id]
    session.overviewDone = true
    session.catalog.clear()
    const kb = loadKb(picked.id)
    if (!kb) {
      logKbTool(sessionId, toolName, 'rejected=kb-gone')
      return `知识库「${picked.name}」暂时读不到，请稍后重试或重新调用 knowledge_list。`
    }
    rebuildDocMap(session, picked.id, kb.docs)
    const cards = kb.docs.map(d => docCardOf(kb, d))
    const cursor = Math.max(0, Math.floor(typeof args.cursor === 'number' ? args.cursor : 0))
    logKbTool(sessionId, toolName, `selected=${picked.id} docs=${cards.length} cursor=${cursor} alive=${alive.length}`)
    return formatKnowledgeDocCards({ name: picked.name, id: picked.id }, cards, cursor)
  }

  if (toolName === KNOWLEDGE_SEARCH_TOOL_NAME) {
    if (libs.length === 0) return '本机尚未创建任何知识库。'
    const selected = pruneKbIds(session, libs)
    if (!session.listDone || !session.overviewDone || selected.length === 0) {
      logKbTool(sessionId, toolName, 'rejected=no-selection')
      return '当前会话还没有选中的知识库，检索已拒绝。请先调用 knowledge_list 获取库名，再用 knowledge_overview 选中要查的库；检索范围由代码层注入本工具，不需要你填写。'
    }
    const targets = selected
      .map(id => libs.find(l => l.id === id))
      .filter((l): l is { id: string; name: string } => !!l)
    const query = String(args.query ?? '')
    // 工具侧的条数与界面「试搜索」分开：改这里不会让界面结果变少。
    const cap = Math.max(1, Math.min(Math.floor(typeof args.limit === 'number' ? args.limit : TOOL_TOP_K_DEFAULT), TOOL_TOP_K_MAX))
    session.catalog.clear() // 每次检索重新编号，旧目录立即失效
    // docId 由 knowledge_overview 的文档名列表给出（D 编号或真实 docId）：
    // 限定在该文档所属库内、先做文档内检索，无命中自动回退整库；不在已选库则拒绝。
    const rawDocId = typeof args.docId === 'string' ? args.docId.trim() : ''
    let docId = ''
    if (rawDocId) {
      docId = resolveDocRef(session, rawDocId).docId
      if (!docId) {
        logKbTool(sessionId, toolName, `rejected=doc-not-found(${rawDocId})`)
        return `文档编号 ${rawDocId} 不在当前文档列表里。请重新调用 knowledge_overview 取文档名列表；若只想整库检索，不要传 docId。`
      }
    }
    let scopedNote = ''
    let scopeTargets = targets
    if (docId) {
      const owner = targets.find(t => { const k = loadKb(t.id); return !!k && !!findDoc(k, docId) })
      if (!owner) {
        logKbTool(sessionId, toolName, `rejected=doc-not-in-selection(${rawDocId})`)
        return `文档编号 ${rawDocId} 不在当前选中的知识库里。请重新调用 knowledge_overview 取文档名列表；若只想整库检索，不要传 docId。`
      }
      scopeTargets = [owner]
    }
    const runQuery = (q: string) => scopeTargets.map(t => {
      const scoped = docId ? queryScoped(t.id, q, cap, docId) : null
      const r = scoped ? scoped.result : queryKnowledgeBase(t.id, q, cap)
      if (docId && scoped) {
        scopedNote = scoped.scoped
          ? `（已在文档「${findDoc(loadKb(t.id)!, docId)?.name ?? docId}」内检索）`
          : '（该文档内无命中，已自动回退到整库检索）'
      }
      for (const h of r.hits) {
        h.kbId = t.id
        h.kbType = kbTypeOf(t.id, boundKbId)
      }
      return r
    })
    const results = runQuery(query)
    const merge = (rs: typeof results) => mergeKbHits(rs, cap)
    const suggestFrom = (rs: typeof results): string => {
      const seen = new Set<string>()
      const out: string[] = []
      for (const r of rs) {
        for (const term of (r.suggestedQuery ?? '').split(/\s+/)) {
          if (!term || seen.has(term)) continue
          seen.add(term)
          out.push(term)
          if (out.length >= 6) return out.join(' ')
        }
      }
      return out.join(' ')
    }
    let merged = merge(results)
    let lowConfidence = results.length > 0 && results.every(r => r.lowConfidence)
    let suggestion = suggestFrom(results)
    let retried = false
    let adopted = results
    // 零命中 / 低置信 → 用建议关键词自动重搜一次（确定性兜底，不依赖模型配合）
    if ((merged.length === 0 || lowConfidence) && suggestion && suggestion !== query.trim()) {
      const retry = runQuery(suggestion)
      const retryMerged = merge(retry)
      const retryLow = retry.length > 0 && retry.every(r => r.lowConfidence)
      if (!retryLow || (retryMerged[0]?.fusionScore ?? 0) > (merged[0]?.fusionScore ?? 0)) {
        merged = retryMerged
        lowConfidence = retryLow
        suggestion = suggestFrom(retry) || suggestion
        adopted = retry
        retried = true
      }
    }
    const libLabel = `（已检索 ${scopeTargets.length} 个已选知识库：${scopeTargets.map(t => t.name).join('、')}）${scopedNote}`
    if (merged.length === 0) {
      return `知识库未命中任何内容。${libLabel}\n`
        + (suggestion ? `建议改用这些关键词重搜：${suggestion}\n` : '')
        + '检索是字面词法匹配（没有向量/语义通道）：请换更具体的关键词重搜——中文文档用中文词、代码术语用英文标识符（如 sequenceDiagram）；命令 / API / 报错原文请整条原样传入，保留词序与 --flag 参数。'
        + (retried ? '\n（已按建议关键词自动重搜过一次，仍无命中。）' : '')
    }
    if (lowConfidence) {
      return `知识库检索置信度不足，本次结果已丢弃（低相关度命中比无命中更容易误导）。${libLabel}\n`
        + (suggestion ? `建议改用这些关键词重搜：${suggestion}\n` : '建议换更具体的关键词重搜。\n')
        + '检索是字面词法匹配：中文文档用中文词、代码术语用英文标识符（如 sequenceDiagram）；命令 / API / 报错原文整条原样传入，保留词序与 --flag 参数。'
        + (retried ? '\n（已按建议关键词自动重搜过一次，仍不达标。）' : '')
        + '\n若换词后仍无结果，说明当前知识库里很可能没有相关内容，请直接说明，不要勉强引用。'
    }
    // 块编号 → 定位信息：工具四只认这份最近目录，日志里同时记下映射便于按块编号回查。
    merged.forEach((h, i) => {
      const chunkId = `C${i + 1}`
      h.chunkId = chunkId
      if (h.kbId) session.catalog.set(chunkId, { kbId: h.kbId, docName: h.docName, ordinal: h.ordinal })
    })
    logKbTool(sessionId, toolName, `libs=${targets.length} hits=${merged.length} chunks=${session.catalog.size} cap=${cap}`
      + (merged.length ? ` [${merged.map(h => `${h.chunkId}=${h.kbId}/${h.docName}/${h.ordinal}`).join(' ')}]` : ''))
    // 自动附带排名第一块正文：只给编号、块标题、文档名与块号，相关度/词序不占上下文。
    const top = merged[0]!
    const auto = `\n\n【${top.chunkId} · ${top.title || '（无标题）'}】${top.docName} · 第${top.ordinal}块\n${top.text}`
    const someLow = adopted.some(r => r.lowConfidence)
    const hint = someLow ? '\n\n（部分知识库命中置信度偏低，引用请谨慎，必要时换关键词重搜。）' : ''
    const scope = scopedNote ? `${scopedNote}\n` : ''
    return scope + formatKnowledgeCatalog({ hits: merged, lowConfidence: someLow }) + auto + hint
  }

  if (toolName === KNOWLEDGE_READ_TOOL_NAME) {
    const raw = args.chunkIds
    // 目录最多 TOOL_TOP_K_MAX 条，去重后无须再截断；无效编号在下面整批报出，不静默吞掉。
    const ids = [...new Set(
      (Array.isArray(raw) ? raw.map(v => String(v).trim()) : typeof raw === 'string' ? [raw.trim()] : [])
        .filter(Boolean)
    )]
    if (ids.length === 0) {
      logKbTool(sessionId, toolName, 'rejected=empty-chunk-ids')
      return `请用 chunkIds 传最近一次 knowledge_search 目录里的块编号（C1、C2…），单次最多 ${TOOL_TOP_K_MAX} 个。`
    }
    if (!session.listDone || !session.overviewDone || session.catalog.size === 0) {
      logKbTool(sessionId, toolName, 'rejected=skipped-steps')
      return '读取被拒绝：当前没有可用的检索目录。请先按顺序调用 knowledge_list → knowledge_overview → knowledge_search，并确保检索有命中；块编号只来自最近一次检索目录。'
    }
    const selected = pruneKbIds(session, libs)
    const unknown = ids.filter(id => !session.catalog.has(id))
    if (unknown.length > 0) {
      logKbTool(sessionId, toolName, `rejected=unknown-chunks(${unknown.join(',')})`)
      const shown = unknown.slice(0, TOOL_TOP_K_MAX).join('、')
      const more = unknown.length > TOOL_TOP_K_MAX ? ` 等 ${unknown.length} 个` : ''
      return `块编号 ${shown}${more} 不在最近一次检索目录里。请重新调用 knowledge_search，再按新目录里的块编号读取。`
    }
    const plan = ids.map(id => ({ id, ref: session.catalog.get(id)! }))
    const cross = plan.filter(p => !selected.includes(p.ref.kbId))
    if (cross.length > 0) {
      logKbTool(sessionId, toolName, `rejected=cross-library(${cross.map(c => c.id).join(',')})`)
      return `块编号 ${cross.map(c => c.id).join('、')} 指向已选范围之外的知识库（可能是换库或库被删除）。请重新调用 knowledge_overview 选库并重新检索。`
    }
    const byKb = new Map<string, { docName: string; ordinal: number }[]>()
    for (const p of plan) {
      const g = byKb.get(p.ref.kbId) ?? []
      g.push({ docName: p.ref.docName, ordinal: p.ref.ordinal })
      byKb.set(p.ref.kbId, g)
    }
    type ReadHit = { docName: string; ordinal: number; title: string; text: string; kbName: string; chunkId?: string; kbId?: string; kbType?: string }
    const found = new Map<string, ReadHit>()
    for (const [id, rs] of byKb) {
      for (const h of readKnowledgeChunks(id, rs).hits ?? []) found.set(`${id}|${h.docName}|${h.ordinal}`, h)
    }
    const ordered: ReadHit[] = []
    for (const p of plan) {
      const h = found.get(`${p.ref.kbId}|${p.ref.docName}|${p.ref.ordinal}`)
      if (h) ordered.push({ ...h, chunkId: p.id, kbId: p.ref.kbId, kbType: kbTypeOf(p.ref.kbId, boundKbId) })
    }
    if (ordered.length === 0) {
      logKbTool(sessionId, toolName, 'rejected=chunks-gone')
      return '这些块在库里已经不存在（文档可能被删除）。请重新调用 knowledge_search 取新目录。'
    }
    logKbTool(sessionId, toolName, `chunks=${ordered.map(o => `${o.chunkId}=${o.kbId}/${o.docName}/${o.ordinal}`).join(' ')}`)
    return formatKnowledgeChunks({ hits: ordered })
  }

  return `未知的知识库工具：${toolName}`
}

export function registerKnowledgeIpc(appRoot: string): void {
  KNOWLEDGE_DIR = join(appRoot, 'knowledge')
  ensureDir()

  ipcMain.handle('knowledge-list', async (): Promise<KnowledgeBaseMeta[]> => {
    ensureDir()
    const out: KnowledgeBaseMeta[] = []
    for (const id of listKbIds()) {
      const meta = cachedKbMeta(id)
      if (meta) out.push(meta)
    }
    out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
    return out
  })

  ipcMain.handle('knowledge-create', async (_e, name: string) => {
    const trimmed = String(name ?? '').trim().slice(0, 100) || '未命名知识库'
    const kb: KbFile = { id: randomUUID(), name: trimmed, createdAt: new Date().toISOString(), docs: [], chunks: [] }
    saveKb(kb)
    return { success: true, meta: metaOf(kb) }
  })

  ipcMain.handle('knowledge-delete', async (_e, id: string) => {
    if (!isSafeId(id)) return { success: false, error: '无效的知识库 ID' }
    const rBase = resolve(KNOWLEDGE_DIR)
    const dir = kbDir(id)
    if (dir) {
      const rDir = resolve(dir)
      if (rDir !== rBase && !rDir.startsWith(rBase + sep)) return { success: false, error: '访问被拒绝' }
      try { if (existsSync(dir)) rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
    const legacy = kbLegacyPath(id)
    try { if (existsSync(legacy)) unlinkSync(legacy) } catch { /* ignore */ }
    kbDirCache.delete(id)
    kbMetaCache.delete(id)
    dropIndex(id)
    return { success: true }
  })

  ipcMain.handle('knowledge-add-doc', async (_e, kbId: string, doc: { name: string; text: string; chunking?: KnowledgeChunkOptions }) => {
    const kb = loadKb(kbId)
    if (!kb) return { success: false, error: '知识库不存在' }
    const name = String(doc?.name ?? '').trim().slice(0, 200) || '未命名文档'
    const text = String(doc?.text ?? '')
    if (!text.trim()) return { success: false, error: '文档内容为空' }
    // 去重同名：先移除旧同名文档的块
    const dupIds = new Set(kb.docs.filter(d => d.name === name).map(d => d.id))
    if (dupIds.size > 0) {
      kb.docs = kb.docs.filter(d => !dupIds.has(d.id))
      kb.chunks = kb.chunks.filter(c => !dupIds.has(c.docId))
    }
    const docId = randomUUID()
    const chunkOpts = doc?.chunking && typeof doc.chunking === 'object' ? doc.chunking : {}
    const pieces = chunkText(text, { ...chunkOpts, lang: (name.split('.').pop() || '').toLowerCase() })
    if (pieces.length === 0) return { success: false, error: '分块结果为空' }
    pieces.forEach((p, i) => kb.chunks.push({ docId, docName: name, ordinal: i + 1, text: p, title: deriveChunkTitle(p) }))
    // chars = 有效字符数（剔除空格/缩进/换行等空白），供文档列表/预览展示统计
    const cleanedLen = visibleCharLen(text.replace(/\r\n/g, '\n').slice(0, DOC_TEXT_CAP))
    // 记录该文档实际使用的分块方式（每个文档可不同，列表按文档展示）
    const modeLabel = chunkModeLabel(chunkOpts.mode)
    kb.docs.push({ id: docId, name, chunkCount: pieces.length, chars: cleanedLen, chunkMode: modeLabel })
    saveKb(kb)
    dropIndex(kbId) // 失效，下次查询重建
    return { success: true, chunkCount: pieces.length, meta: metaOf(kb) }
  })

  ipcMain.handle('knowledge-delete-doc', async (_e, kbId: string, docId: string) => {
    const kb = loadKb(kbId)
    if (!kb) return { success: false, error: '知识库不存在' }
    kb.docs = kb.docs.filter(d => d.id !== docId)
    kb.chunks = kb.chunks.filter(c => c.docId !== docId)
    saveKb(kb)
    dropIndex(kbId)
    return { success: true, meta: metaOf(kb) }
  })

  // 返回单库文档列表（供视图展示，含每文档块数）
  ipcMain.handle('knowledge-get', async (_e, kbId: string) => {
    const kb = loadKb(kbId)
    if (!kb) return null
    return { id: kb.id, name: kb.name, createdAt: kb.createdAt, docs: kb.docs }
  })

  ipcMain.handle('knowledge-query', async (_e, kbId: string, query: string, limit?: number): Promise<{ hits: KnowledgeHit[]; lowConfidence: boolean; suggestedQuery: string }> => {
    return queryKnowledgeBase(kbId, query, limit)
  })

  // 跨全部知识库检索（界面「试搜索」用；与 Agent 工具的合并语义一致，但不过滤低置信）
  ipcMain.handle('knowledge-query-all', async (_e, query: string, limit?: number): Promise<AllKbSearchResult> => {
    return queryAllKnowledgeBases(query, limit)
  })

  // 四个知识库工具的统一调用口：pi worker 与渲染层自研注册中心都转发到这里
  ipcMain.handle('knowledge-tool-call', async (_e, toolName: string, args: Record<string, unknown>) => {
    return callKnowledgeTool(String(toolName ?? ''), args && typeof args === 'object' ? args : {})
  })

  // ── 文档内容预览：按 ordinal 拼接该文档全部分块还原全文 ──
  ipcMain.handle('knowledge-doc-content', async (_e, kbId: string, docId: string) => {
    const kb = loadKb(kbId)
    if (!kb) return { success: false as const, error: '知识库不存在' }
    const doc = kb.docs.find(d => d.id === docId)
    if (!doc) return { success: false as const, error: '文档不存在' }
    const chunks = kb.chunks
      .filter(c => c.docId === docId)
      .sort((a, b) => a.ordinal - b.ordinal)
      .map(c => ({ ordinal: c.ordinal, text: c.text }))
    const text = chunks.map(c => c.text).join('\n\n')
    return { success: true as const, name: doc.name, chunkCount: chunks.length, chars: visibleCharLen(text), text, chunks }
  })

  // ── 导出：整个库序列化为 JSON（含 docs + 全部分块，可跨机器导入）──
  ipcMain.handle('knowledge-export', async (_e, kbId: string) => {
    const kb = loadKb(kbId)
    if (!kb) return { success: false, error: '知识库不存在' }
    const payload = {
      app: 'llama-studio', type: 'knowledge-base', version: 1,
      name: kb.name, createdAt: kb.createdAt, summary: kb.summary ?? '',
      docs: kb.docs, chunks: kb.chunks.map(({ docId, docName, ordinal, text }) => ({ docId, docName, ordinal, text }))
    }
    return { success: true, name: kb.name, json: JSON.stringify(payload, null, 2) }
  })

  // ── 导入：解析导出 JSON 建新库（全新 id 防碰撞；重名自动加后缀；docName 以 docs 列表回填）──
  ipcMain.handle('knowledge-import', async (_e, json: string) => {
    try {
      const raw = JSON.parse(String(json ?? '')) as { name?: unknown; summary?: unknown; docs?: unknown; chunks?: unknown }
      if (!raw || !Array.isArray(raw.docs) || !Array.isArray(raw.chunks)) return { success: false, error: '文件格式不正确（缺少 docs/chunks 字段）' }
      const name = String(raw.name ?? '').trim().slice(0, 100) || '导入的知识库'
      let finalName = name
      const existingNames = new Set<string>()
      for (const id of listKbIds()) {
        const meta = cachedKbMeta(id)
        if (meta) existingNames.add(meta.name)
      }
      if (existingNames.has(finalName)) {
        let i = 2
        while (existingNames.has(`${name} (${i})`)) i++
        finalName = `${name} (${i})`
      }
      const idMap = new Map<string, string>()
      const docs: KbDoc[] = []
      type ImportDoc = { id?: unknown; name?: unknown; chunkCount?: unknown; chars?: unknown; chunkMode?: unknown; summaryOneLine?: unknown; keywords?: unknown; fullSummary?: unknown }
      for (const d of raw.docs as ImportDoc[]) {
        if (!d || typeof d.id !== 'string') continue
        const nid = randomUUID()
        idMap.set(d.id, nid)
        docs.push({
          id: nid,
          name: String(d.name ?? '未命名文档').trim().slice(0, 200) || '未命名文档',
          chunkCount: Math.max(0, Math.floor(Number(d.chunkCount) || 0)),
          chars: Number(d.chars) > 0 ? Number(d.chars) : undefined,
          chunkMode: typeof d.chunkMode === 'string' ? d.chunkMode : undefined,
          ...(typeof d.summaryOneLine === 'string' && d.summaryOneLine ? { summaryOneLine: d.summaryOneLine } : {}),
          ...(Array.isArray(d.keywords) && d.keywords.length ? { keywords: d.keywords.filter(k => typeof k === 'string' && k.trim()) } : {}),
          ...(typeof d.fullSummary === 'string' && d.fullSummary ? { fullSummary: d.fullSummary } : {})
        })
      }
      const chunks: KbChunk[] = []
      // 导出文件可能是旧 0-based 编号：按文档分组、按原序号排序后统一重排为 1-based，避免 0 与 1 撞号
      const rawChunks = (raw.chunks as { docId?: unknown; ordinal?: unknown; text?: unknown }[])
        .filter(c => c && typeof c.docId === 'string' && typeof c.text === 'string' && c.text.trim())
      const byOldDoc = new Map<string, typeof rawChunks>()
      for (const c of rawChunks) {
        const arr = byOldDoc.get(c.docId as string) ?? []
        arr.push(c)
        byOldDoc.set(c.docId as string, arr)
      }
      for (const [oldDocId, arr] of byOldDoc) {
        const nid = idMap.get(oldDocId)
        if (!nid) continue
        arr.sort((a, b) => Number(a.ordinal) - Number(b.ordinal))
        arr.forEach((c, idx) => chunks.push({
          docId: nid, docName: '', ordinal: idx + 1, text: (c.text as string).slice(0, DOC_TEXT_CAP)
        }))
      }
      for (const c of chunks) c.docName = docs.find(d => d.id === c.docId)?.name ?? '未命名文档'
      if (docs.length === 0 || chunks.length === 0) return { success: false, error: '文件中没有可导入的文档内容' }
      const kb: KbFile = {
        id: randomUUID(), name: finalName, createdAt: new Date().toISOString(), docs, chunks,
        ...(typeof raw.summary === 'string' && raw.summary.trim() ? { summary: raw.summary.trim() } : {})
      }
      saveKb(kb)
      dropIndex(kb.id)
      return { success: true, meta: metaOf(kb) }
    } catch (err) {
      return { success: false, error: '解析失败：' + (err instanceof Error ? err.message : String(err)) }
    }
  })

  // ── 重命名知识库 ──
  ipcMain.handle('knowledge-rename', async (_e, kbId: string, name: string) => {
    const kb = loadKb(kbId)
    if (!kb) return { success: false, error: '知识库不存在' }
    const nn = String(name ?? '').trim().slice(0, 100)
    if (!nn) return { success: false, error: '名称不能为空' }
    kb.name = nn
    saveKb(kb)
    // 缓存条目持有 kbName，改名后必须失效，否则命中结果的来源库名仍是旧名
    dropIndex(kbId)
    return { success: true, meta: metaOf(kb) }
  })

  // ── 知识库概括：用户手写，随库文件保存；由概括工具按需返回，不截断 ──
  ipcMain.handle('knowledge-set-summary', async (_e, kbId: string, text: string) => {
    const kb = loadKb(kbId)
    if (!kb) return { success: false, error: '知识库不存在' }
    const s = String(text ?? '').trim()
    if (s) kb.summary = s
    else delete kb.summary
    // 概括不参与 BM25 索引，无需失效 indexes；saveKb 改变 mtime 会让 kbMetaCache 自动失效。
    saveKb(kb)
    return { success: true, meta: metaOf(kb) }
  })

  // ── 文档导航字段（一句定位 / 关键词 / 完整概括）：用户手写，随文档文件保存。
  // 只改指定文档的三个字段，不重建索引（这些字段不参与 BM25），不动其它文档与库概括。
  ipcMain.handle('knowledge-set-doc-summary', async (_e, kbId: string, docId: string, patch: {
    summaryOneLine?: string; keywords?: string[]; fullSummary?: string
  }) => {
    const kb = loadKb(kbId)
    if (!kb) return { success: false, error: '知识库不存在' }
    const doc = kb.docs.find(d => d.id === docId)
    if (!doc) return { success: false, error: '文档不存在' }
    const p = patch && typeof patch === 'object' ? patch : {}
    // 用户手写内容不设长度/条数上限：写多少存多少，只是 trim 去首尾空白。
    const one = typeof p.summaryOneLine === 'string' ? p.summaryOneLine.trim() : undefined
    if (one) doc.summaryOneLine = one
    else delete doc.summaryOneLine
    const kws = Array.isArray(p.keywords)
      ? p.keywords.filter(k => typeof k === 'string' && k.trim()).map(k => k.trim())
      : []
    if (kws.length) doc.keywords = kws
    else delete doc.keywords
    const full = typeof p.fullSummary === 'string' ? p.fullSummary.trim() : undefined
    if (full) doc.fullSummary = full
    else delete doc.fullSummary
    // saveKb 只重写文档文件与 _kb.json；这些字段不进索引，无需 indexes.delete。
    saveKb(kb)
    return { success: true }
  })

  // ── 重命名文档：同步更新所有块的冗余 docName ──
  ipcMain.handle('knowledge-rename-doc', async (_e, kbId: string, docId: string, name: string) => {
    const kb = loadKb(kbId)
    if (!kb) return { success: false, error: '知识库不存在' }
    const nn = String(name ?? '').trim().slice(0, 200)
    if (!nn) return { success: false, error: '名称不能为空' }
    const doc = kb.docs.find(d => d.id === docId)
    if (!doc) return { success: false, error: '文档不存在' }
    doc.name = nn
    for (const c of kb.chunks) if (c.docId === docId) c.docName = nn
    saveKb(kb)
    dropIndex(kbId)
    return { success: true }
  })
}
