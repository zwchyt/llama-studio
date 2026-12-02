import React, { useState, useEffect, useLayoutEffect, useCallback, useRef, useMemo } from 'react'
import { createPortal } from 'react-dom'
import { Plus, Trash2, FileText, Loader2, Search, Upload, X, AlertTriangle, FileUp, Pencil, Check, ChevronUp, ChevronDown, Copy, Eye, Settings2 } from 'lucide-react'
import { notify } from '../store/notificationStore'
import { safeCall } from '../utils/safeCall'
import { playEvent } from '../utils/sound'
import CustomSelect from './CustomSelect'
import { useBubbleTip } from './useBubbleTip'
import { extractTextFromFile } from '../utils/extractText'
import type { KnowledgeBaseMeta, KnowledgeDoc, KnowledgeDocContent, KnowledgeHit } from '../../../shared/types'
import '../styles/knowledge.css'
import '../styles/knowledge-dashboard.css'

// ── 高亮：按「命中词」切分文本为 命中/未命中 片段 ──
// 必须按词切，不能按整条查询串：检索走的是 tokenize 后的词（中文是二元组），
// 块常常只命中其中一两个词——用整条查询串做 indexOf 会一个都匹配不到，
// 于是出现「块被检索出来了却完全没有高亮」，让人看不出它为什么会被搜出来。
// 传入单个词时行为与旧实现完全一致（文档预览仍走这条路）。
function splitHighlight(text: string, terms: string[]): { t: string; hit: boolean }[] {
  const list = terms.map(t => t.trim().toLowerCase()).filter(Boolean)
  if (list.length === 0) return [{ t: text, hit: false }]
  const lower = text.toLowerCase()
  const out: { t: string; hit: boolean }[] = []
  let pos = 0
  while (pos < text.length) {
    // 从当前位置起找最先出现的那个词；同一位置取最长的，避免短词把长词切断
    let best = -1
    let bestLen = 0
    for (const term of list) {
      const i = lower.indexOf(term, pos)
      if (i === -1) continue
      if (best === -1 || i < best || (i === best && term.length > bestLen)) {
        best = i
        bestLen = term.length
      }
    }
    if (best === -1) { out.push({ t: text.slice(pos), hit: false }); break }
    if (best > pos) out.push({ t: text.slice(pos, best), hit: false })
    out.push({ t: text.slice(best, best + bestLen), hit: true })
    pos = best + bestLen
  }
  return out
}

function Hl({ text, terms }: { text: string; terms: string[] }) {
  if (terms.length === 0) return <>{text}</>
  return (
    <>
      {splitHighlight(text, terms).map((s, i) =>
        s.hit ? <mark key={i} className="kb-hl">{s.t}</mark> : <React.Fragment key={i}>{s.t}</React.Fragment>
      )}
    </>
  )
}

function formatChars(n?: number): string {
  if (n === undefined) return '—'
  if (n >= 10000) return (n / 10000).toFixed(1) + ' 万字'
  return n + ' 字'
}

type ChunkMode = 'auto' | 'heading' | 'delim' | 'single' | 'manual' | 'code'

// ── 分块偏好按知识库记忆：每个库各自记住上次用的分块方式，切换库时同步回显 ──
const KB_CHUNK_PREFS_KEY = 'llama-studio-kb-chunk-prefs'
interface KbChunkPref { mode: ChunkMode; size: number; delimiter: string }

function loadKbChunkPrefs(): Record<string, KbChunkPref> {
  try {
    const raw = localStorage.getItem(KB_CHUNK_PREFS_KEY)
    return raw ? JSON.parse(raw) : {}
  } catch { return {} }
}

// ── 命中卡片高度由用户自己调（结果区右上角的滑块），选择持久化 ──
// 块正文长度差异很大，固定值不可能人人合适：给一个可调区间，默认取中偏上。
const KB_HIT_H_KEY = 'llama-studio-kb-hit-height'
const HIT_H_MIN = 0
const HIT_H_MAX = 560
const HIT_H_STEP = 20
const HIT_H_DEFAULT = 260

function loadHitHeight(): number {
  try {
    const v = Number(localStorage.getItem(KB_HIT_H_KEY))
    return Number.isFinite(v) && v >= HIT_H_MIN && v <= HIT_H_MAX ? v : HIT_H_DEFAULT
  } catch { return HIT_H_DEFAULT }
}

// ── 手动分块编辑器：行号预览，点击两行定义一个块的区间；点击已覆盖行删除该区间 ──
function ManualChunkModal({ fileName, text, ranges, onChange, onCancel, onConfirm, busy }: {
  fileName: string
  text: string
  ranges: number[][]
  onChange: (r: number[][]) => void
  onCancel: () => void
  onConfirm: () => void
  busy: boolean
}) {
  const lines = useMemo(() => text.replace(/\r\n/g, '\n').split('\n'), [text])
  const [anchor, setAnchor] = useState<number | null>(null)
  const inRange = useMemo(() => {
    const m = new Map<number, number>()
    ranges.forEach((r, ri) => {
      for (let i = r[0]; i <= Math.min(r[1], lines.length); i++) m.set(i, ri)
    })
    return m
  }, [ranges, lines.length])
  const uncovered = useMemo(
    () => lines.filter((l, i) => !inRange.has(i + 1) && l.trim()).length,
    [lines, inRange]
  )
  // 原生 title 换自定义气泡（与导航栏同款，见 useBubbleTip）
  const { tipHandlers: tip, tipNode } = useBubbleTip()

  const clickLine = (n: number) => {
    const ri = inRange.get(n)
    if (ri !== undefined) { onChange(ranges.filter((_, i) => i !== ri)); setAnchor(null); return }
    if (anchor === null) { setAnchor(n); return }
    const s = Math.min(anchor, n)
    const e = Math.max(anchor, n)
    onChange([...ranges, [s, e]])
    setAnchor(null)
  }

  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') onCancel() }
    window.addEventListener('keydown', esc)
    return () => window.removeEventListener('keydown', esc)
  }, [onCancel])

  return createPortal(
    <div className="kb-modal-backdrop" onClick={onCancel}>
      {tipNode}
      <div className="kb-preview kb-manual" onClick={e => e.stopPropagation()}>
        <div className="kb-preview-head">
          <FileText size={16} />
          <span className="kb-preview-title">手动分块 · {fileName}</span>
          <span className="kb-preview-stats">{ranges.length} 块 · 已覆盖 {inRange.size}/{lines.length} 行</span>
          <button className="kb-row-btn" onClick={onCancel} aria-label="关闭" {...tip('关闭')}><X size={14} /></button>
        </div>
        <div className="kb-manual-tip">
          点击行号设为起点，再点另一行即成一个块（{anchor !== null ? `起点：第 ${anchor} 行` : '未选起点'}）；点击已覆盖的行可删除所在区间。未覆盖的 {uncovered} 行会自动并入最后一块，不会丢失。
        </div>
        <div className="kb-manual-body">
          {lines.map((l, i) => {
            const n = i + 1
            const ri = inRange.get(n)
            return (
              <div
                key={n}
                className={`kb-manual-line${ri !== undefined ? ` in-range r${ri % 6}` : ''}${anchor === n ? ' anchor' : ''}`}
                style={{ ['--ri' as string]: String(ri ?? 0) }}
                onClick={() => clickLine(n)}
              >
                <span className="kb-manual-num">{n}</span>
                <span className="kb-manual-text">{l || '\u00a0'}</span>
              </div>
            )
          })}
        </div>
        <div className="kb-manual-foot">
          <button className="kb-manual-btn" onClick={() => { onChange([]); setAnchor(null) }} disabled={busy}>清空</button>
          <span className="kb-manual-space" />
          <button className="kb-manual-btn" onClick={onCancel} disabled={busy}>取消</button>
          <button className="kb-manual-btn primary" onClick={onConfirm} disabled={busy || ranges.length === 0}>
            {busy ? '导入中…' : `确认导入（${ranges.length} 块）`}
          </button>
        </div>
      </div>
    </div>,
    document.body
  )
}

// 试搜索每次最多取 6 条，两个范围接口共用这个上限。
const SEARCH_HIT_LIMIT = 6

/** 两种检索接口归一化后的形状：界面状态只认这一份，不直接吃进程间返回。 */
interface SearchView {
  hits: KnowledgeHit[]
  lowConfidence: boolean
  lowKbNames: string[]
  missKbNames: string[]
  suggestedQuery: string
  topMargin: number
  searchedCount: number
}

export default function KnowledgeView() {
  // 原生 title 换自定义气泡（与导航栏同款，见 useBubbleTip；return 里放一次 {tipNode}）
  const { tipHandlers: tip, tipNode } = useBubbleTip()
  const [bases, setBases] = useState<KnowledgeBaseMeta[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [docs, setDocs] = useState<KnowledgeDoc[]>([])
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const [ingesting, setIngesting] = useState(false)
  const [ingestMsg, setIngestMsg] = useState('')
  const [dragOver, setDragOver] = useState(false)
  // ── 用户可控分块设置（导入文档时生效）──
  const [chunkMode, setChunkMode] = useState<ChunkMode>('auto')
  const [chunkSize, setChunkSize] = useState(1000)
  const [chunkDelim, setChunkDelim] = useState('---')
  // 手动分块：拖入单个文件后打开行号预览，点击行号区间定义块边界
  const [manualEditor, setManualEditor] = useState<{ name: string; text: string } | null>(null)
  const [manualRanges, setManualRanges] = useState<number[][]>([])
  // 命中卡片高度（px）：用户用结果区右上角的滑块调，写进 localStorage 下次沿用
  const [hitHeight, setHitHeight] = useState(loadHitHeight)

  useEffect(() => {
    try { localStorage.setItem(KB_HIT_H_KEY, String(hitHeight)) } catch { /* ignore */ }
  }, [hitHeight])

  // 切换知识库时恢复该库自己的分块偏好（无记录则回默认值）
  useEffect(() => {
    if (!activeId) return
    const p = loadKbChunkPrefs()[activeId]
    setChunkMode(p?.mode ?? 'auto')
    setChunkSize(typeof p?.size === 'number' ? p.size : 1000)
    setChunkDelim(typeof p?.delimiter === 'string' ? p.delimiter : '---')
  }, [activeId])

  // 任一分块设置变化时写回当前库的偏好（下次进入该库自动还原）
  useEffect(() => {
    if (!activeId) return
    try {
      const all = loadKbChunkPrefs()
      all[activeId] = { mode: chunkMode, size: chunkSize, delimiter: chunkDelim }
      localStorage.setItem(KB_CHUNK_PREFS_KEY, JSON.stringify(all))
    } catch { /* ignore */ }
  }, [activeId, chunkMode, chunkSize, chunkDelim])
  // 删除确认悬浮弹窗（锚定在删除按钮旁）
  const [delPop, setDelPop] = useState<{ id: string; name: string; anchor: DOMRect } | null>(null)
  const delPopRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const importInputRef = useRef<HTMLInputElement>(null)

  // ── 文档内容预览（点击文档行打开）──
  const [previewDoc, setPreviewDoc] = useState<KnowledgeDoc | null>(null)
  const [docContent, setDocContent] = useState<KnowledgeDocContent | null>(null)
  const [contentLoading, setContentLoading] = useState(false)
  const [viewMode, setViewMode] = useState<'full' | 'chunks'>('full')
  const [copied, setCopied] = useState(false)
  // ── 预览内搜索高亮 ──
  const [hlQuery, setHlQuery] = useState('')
  const [hlIdx, setHlIdx] = useState(0)
  const previewBodyRef = useRef<HTMLDivElement>(null)

  // ── 行内重命名（库 / 文档共用）──
  const [renaming, setRenaming] = useState<{ kind: 'kb' | 'doc'; id: string } | null>(null)
  const [renameValue, setRenameValue] = useState('')

  // ── 知识库概括：用户手写，注入检索工具指引供模型构造关键词 ──
  const [summaryEditing, setSummaryEditing] = useState<string | null>(null)
  const [summaryDraft, setSummaryDraft] = useState('')
  const [summarySaving, setSummarySaving] = useState(false)

  // ── 文档导航字段：一句定位 + 关键词 + 完整概括，用户手写；空值走代码回退 ──
  const [docNavEditing, setDocNavEditing] = useState<string | null>(null)
  const [docNavDraft, setDocNavDraft] = useState({ oneLine: '', keywords: '', full: '' })
  const [docNavSaving, setDocNavSaving] = useState(false)

  // 试搜索：范围由顶部按钮切换，默认只搜当前选中的库；打开「全部库」时跨全部知识库检索。
  const [query, setQuery] = useState('')
  const [searching, setSearching] = useState(false)
  /** 范围开关：false = 当前库，true = 全部库 */
  const [searchAll, setSearchAll] = useState(false)
  /** 文档筛选：只看已写导航信息 / 待补充的文档 */
  const [docFilter, setDocFilter] = useState<'all' | 'done' | 'todo'>('all')
  /** 结果排序：后端相关度顺序 / 按文档名展示 */
  const [hitSort, setHitSort] = useState<'score' | 'doc'>('score')
  const [hits, setHits] = useState<KnowledgeHit[]>([])
  const [lowConf, setLowConf] = useState(false)
  /** 置信度偏低的库名（只含「有命中但不达标」的库） */
  const [lowKbNames, setLowKbNames] = useState<string[]>([])
  /** 完全没命中的库名：这不是「不可靠」，只是库里没有相关内容 */
  const [missKbNames, setMissKbNames] = useState<string[]>([])
  /** 库内真实存在的高 idf 词，低置信时一键填入搜索框重搜 */
  const [suggested, setSuggested] = useState('')
  /** 本次检索覆盖的库数（用于展示检索范围） */
  const [searchedCount, setSearchedCount] = useState(0)
  /** top 分相对第二名的倍数（0 = 命中不足两条）：用于解释置信度判定 */
  const [topMargin, setTopMargin] = useState(0)
  const [searched, setSearched] = useState(false)

  // ── Dashboard 视图状态：仅控制展示，不触碰检索/导入逻辑 ──
  const [kdTab, setKdTab] = useState<'results' | 'manage' | 'distribution' | 'terms'>('results')
  const [kdExpanded, setKdExpanded] = useState<Set<number>>(new Set())
  const kdSearchRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        kdSearchRef.current?.focus()
        kdSearchRef.current?.select()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const activeBase = bases.find(b => b.id === activeId) || null
  const activeName = activeBase?.name ?? ''
  const activeSummary = activeBase?.summary ?? ''

  // 概览数字只从现有数据派生，不引入示例数据，也不新增接口。
  const overview = useMemo(() => {
    const docCount = bases.reduce((n, b) => n + (b.docCount || 0), 0)
    const chunkCount = bases.reduce((n, b) => n + (b.chunkCount || 0), 0)
    const done = docs.filter(d => !!d.summaryOneLine?.trim() || (d.keywords?.length ?? 0) > 0 || !!d.fullSummary?.trim()).length
    return { docCount, chunkCount, done, coverage: docs.length ? Math.round(done / docs.length * 100) : 0 }
  }, [bases, docs])

  const visibleDocs = useMemo(() => docs.filter(d => {
    const done = !!d.summaryOneLine?.trim() || (d.keywords?.length ?? 0) > 0 || !!d.fullSummary?.trim()
    return docFilter === 'all' || (docFilter === 'done' ? done : !done)
  }), [docs, docFilter])

  // 排序只在展示层做，检索接口与返回顺序不动。
  const sortedHits = useMemo(() => hitSort === 'score' ? hits
    : [...hits].sort((a, b) => a.docName.localeCompare(b.docName, 'zh')), [hits, hitSort])

  // ── Dashboard 面板派生数据：全部来自现有 bases / hits / docs，不引入示例数据 ──
  const kdHitByBase = useMemo(() => bases.map(b => ({
    id: b.id, name: b.name, chunks: b.chunkCount || 0,
    hits: hits.filter(h => h.kbName === b.name).length
  })), [bases, hits])
  const kdTerms = useMemo(() => {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    const out: string[] = []
    words.forEach(w => {
      out.push(w)
      if (/^[\u4e00-\u9fa5]{2,}$/.test(w)) {
        for (let i = 0; i < w.length - 1; i++) out.push(w.slice(i, i + 2))
      }
    })
    return [...new Set(out)]
  }, [query])
  const kdBaseColors = ['#22c55e', '#f97316', '#8b5cf6', '#3b82f6', '#eab308', '#ec4899']


  const refreshBases = useCallback(async () => {
    const list = await window.api.knowledgeList().catch(() => [])
    setBases(list)
    return list
  }, [])

  const loadDocs = useCallback(async (kbId: string) => {
    const kb = await window.api.knowledgeGet(kbId).catch(() => null)
    setDocs(kb?.docs || [])
  }, [])

  useEffect(() => {
    refreshBases().then(list => {
      if (list.length > 0) setActiveId(prev => prev || list[0].id)
    })
  }, [refreshBases])

  useEffect(() => {
    if (activeId) {
      loadDocs(activeId); setHits([]); setSearched(false); setQuery(''); setSummaryEditing(null)
      setDocFilter('all'); setHitSort('score')
    } else setDocs([])
  }, [activeId, loadDocs])

  async function handleCreate() {
    const name = newName.trim()
    if (!name) return
    const res = await safeCall(() => window.api.knowledgeCreate(name), '创建知识库失败')
    if (!res) return
    if (res.success && res.meta) {
      setNewName(''); setCreating(false)
      await refreshBases()
      setActiveId(res.meta.id)
    } else notify('创建失败：' + (res.error || '未知错误'), 'error')
  }

  function openSummaryEditor() {
    setSummaryEditing(activeId)
    setSummaryDraft(activeSummary)
  }

  async function saveSummary() {
    const kbId = activeId
    if (!kbId) return
    setSummarySaving(true)
    const res = await safeCall(() => window.api.knowledgeSetSummary(kbId, summaryDraft), '保存概括失败')
    setSummarySaving(false)
    if (!res) return
    if (res.success) {
      setSummaryEditing(null)
      await refreshBases()
      notify('概括已保存，新会话中生效', 'success')
    } else notify('保存失败：' + (res.error || '未知错误'), 'error')
  }

  function openDocNavEditor(d: KnowledgeDoc) {
    setDocNavEditing(d.id)
    setDocNavDraft({
      oneLine: d.summaryOneLine ?? '',
      keywords: (d.keywords ?? []).join('\n'),
      full: d.fullSummary ?? ''
    })
  }

  async function saveDocNav() {
    const kbId = activeId
    const docId = docNavEditing
    if (!kbId || !docId) return
    setDocNavSaving(true)
    // 只按顿号、逗号、换行分隔；不再用 \s 吞掉词内空格。保留重复项，用户写几条存几条。
    const keywords = docNavDraft.keywords.split(/[、,，\n\r]+/).map(s => s.trim()).filter(Boolean)
    const res = await safeCall(
      () => window.api.knowledgeSetDocSummary(kbId, docId, {
        summaryOneLine: docNavDraft.oneLine,
        keywords,
        fullSummary: docNavDraft.full
      }),
      '保存文档导航信息失败'
    )
    setDocNavSaving(false)
    if (!res) return
    if (res.success) {
      setDocNavEditing(null)
      await loadDocs(kbId)
      notify('文档定位与关键词已保存，新会话中生效', 'success')
    } else notify('保存失败：' + (res.error || '未知错误'), 'error')
  }

  // Esc 关闭删除确认悬浮弹窗
  useEffect(() => {
    if (!delPop) return
    function handleKey(e: KeyboardEvent) {
      if (e.key === 'Escape') setDelPop(null)
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [delPop])

  // 弹窗渲染后实测尺寸，精准锚在按钮旁：优先右侧垂直居中，空间不足翻到左侧
  useLayoutEffect(() => {
    const el = delPopRef.current
    if (!delPop || !el) return
    const { anchor } = delPop
    const w = el.offsetWidth
    const h = el.offsetHeight
    let x = anchor.right + 8
    if (x + w > window.innerWidth - 8) x = anchor.left - w - 8
    x = Math.max(8, x)
    let y = anchor.top + anchor.height / 2 - h / 2
    y = Math.max(8, Math.min(y, window.innerHeight - h - 8))
    el.style.left = `${x}px`
    el.style.top = `${y}px`
    el.style.visibility = 'visible'
  }, [delPop])

  function openDeletePop(e: React.MouseEvent, base: KnowledgeBaseMeta) {
    const anchor = (e.currentTarget as HTMLElement).getBoundingClientRect()
    setDelPop({ id: base.id, name: base.name, anchor })
  }

  async function handleDeleteBase(id: string) {
    const res = await safeCall(() => window.api.knowledgeDelete(id), '删除知识库失败')
    if (!res) return
    if (res.success) {
      const list = await refreshBases()
      if (activeId === id) setActiveId(list[0]?.id || null)
    } else notify('删除失败：' + (res.error || '未知错误'), 'error')
  }

  const ingestFiles = useCallback(async (files: File[]) => {
    if (!activeId || files.length === 0) return
    // 手动分块：一次只处理一个文件，解析后打开行号预览编辑器，由用户确认后再入库
    if (chunkMode === 'manual') {
      if (files.length > 1) { notify('手动分块一次只能导入一个文件，请单独拖入', 'error'); return }
      setIngesting(true)
      setIngestMsg(`正在解析：${files[0].name}`)
      const text = await extractTextFromFile(files[0])
      setIngesting(false)
      setIngestMsg('')
      if (!text.trim()) { notify('文件无法解析或为空', 'error'); return }
      setManualRanges([])
      setManualEditor({ name: files[0].name, text })
      return
    }
    setIngesting(true)
    let ok = 0, skip = 0
    for (let i = 0; i < files.length; i++) {
      const f = files[i]
      setIngestMsg(`正在解析 ${i + 1}/${files.length}：${f.name}`)
      const text = await extractTextFromFile(f)
      if (!text.trim()) { skip++; continue }
      const res = await window.api.knowledgeAddDoc(activeId, {
        name: f.name,
        text,
        chunking: {
          mode: chunkMode,
          ...(chunkMode !== 'single' ? { size: chunkSize } : {}),
          ...(chunkMode === 'delim' ? { delimiter: chunkDelim } : {}),
          ...(chunkMode === 'code' ? { lang: (f.name.split('.').pop() || '').toLowerCase() } : {})
        }
      })
      if (res.success) ok++
      else skip++
    }
    setIngesting(false)
    setIngestMsg('')
    await loadDocs(activeId)
    await refreshBases()
    notify(`已添加 ${ok} 个文档${skip > 0 ? `，跳过 ${skip} 个（无法解析或为空）` : ''}`, ok > 0 ? 'success' : 'error')
    playEvent(ok > 0 ? 'success' : 'error')
  }, [activeId, loadDocs, refreshBases, chunkMode, chunkSize, chunkDelim])

  // 手动分块确认：按用户点击的行号区间入库
  const confirmManualChunks = useCallback(async () => {
    if (!activeId || !manualEditor || manualRanges.length === 0) return
    setIngesting(true)
    const res = await window.api.knowledgeAddDoc(activeId, {
      name: manualEditor.name,
      text: manualEditor.text,
      chunking: { mode: 'manual', ranges: manualRanges }
    })
    setIngesting(false)
    setManualEditor(null)
    setManualRanges([])
    if (res.success) notify(`已按 ${res.chunkCount ?? manualRanges.length} 块导入「${manualEditor.name}」`, 'success')
    else notify('导入失败：' + (res.error || '未知错误'), 'error')
    playEvent(res.success ? 'success' : 'error')
    await loadDocs(activeId)
    await refreshBases()
  }, [activeId, manualEditor, manualRanges, loadDocs, refreshBases])

  function handleFileInput(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files || [])
    if (files.length > 0) ingestFiles(files)
    e.target.value = ''
  }

  function handleDrop(e: React.DragEvent) {
    e.preventDefault(); setDragOver(false)
    const files = Array.from(e.dataTransfer.files || [])
    if (files.length > 0) ingestFiles(files)
  }

  async function handleDeleteDoc(docId: string) {
    if (!activeId) return
    const res = await safeCall(() => window.api.knowledgeDeleteDoc(activeId, docId), '删除文档失败')
    if (!res) return
    if (res.success) { await loadDocs(activeId); await refreshBases() }
  }

  // 范围按钮决定走哪个接口：当前库用单库检索，全部库用跨库融合检索。
  // 两个接口返回结构不同，先归一化，界面状态只认 SearchView。
  async function runSearch(q: string, all: boolean): Promise<SearchView | null> {
    if (!all) {
      if (!activeId) return null
      const r = await window.api.knowledgeQuery(activeId, q, SEARCH_HIT_LIMIT).catch(() => null)
      if (!r) return null
      const scores = (r.hits ?? []).map(h => h.score)
      return {
        hits: r.hits ?? [],
        lowConfidence: r.lowConfidence ?? false,
        lowKbNames: [],
        missKbNames: [],
        suggestedQuery: r.suggestedQuery ?? '',
        // 单库内分数可比，直接取前两名的倍数；不足两条时给 0。
        topMargin: scores.length > 1 && scores[1]! > 0 ? Math.round((scores[0]! / scores[1]!) * 10) / 10 : 0,
        searchedCount: 1
      }
    }
    const r = await window.api.knowledgeQueryAll(q, SEARCH_HIT_LIMIT).catch(() => null)
    if (!r) return null
    return {
      hits: r.hits ?? [],
      lowConfidence: r.lowConfidence ?? false,
      lowKbNames: r.lowKbNames ?? [],
      missKbNames: r.missKbNames ?? [],
      suggestedQuery: r.suggestedQuery ?? '',
      topMargin: r.topMargin ?? 0,
      searchedCount: r.searched?.length ?? 0
    }
  }

  // override 用于「按建议关键词重搜」；scope 用于切换范围后按新范围立刻重搜。
  async function handleSearch(override?: string, scope?: boolean) {
    const q = (override ?? query).trim()
    if (!q) return
    if (override !== undefined) setQuery(override)
    const all = scope ?? searchAll
    setSearching(true); setSearched(true); setSummaryEditing(null)
    // 进程间返回可能来自旧版本主进程，缺字段时逐个兜底，避免写入 undefined 把面板崩掉。
    const view = await runSearch(q, all)
    setHits(view?.hits ?? [])
    setLowConf(view?.lowConfidence ?? false)
    setLowKbNames(view?.lowKbNames ?? [])
    setMissKbNames(view?.missKbNames ?? [])
    setSuggested(view?.suggestedQuery ?? '')
    setSearchedCount(view?.searchedCount ?? 0)
    setTopMargin(view?.topMargin ?? 0)
    setSearching(false)
  }

  function toggleScope() {
    const next = !searchAll
    setSearchAll(next)
    // 已有结果时按新范围重搜，避免按钮状态与结果范围对不上。
    if (searched && query.trim() && !searching) void handleSearch(undefined, next)
  }

  function resetSearch() {
    setSearched(false); setHits([]); setLowConf(false)
    setLowKbNames([]); setMissKbNames([]); setSuggested(''); setSearchedCount(0); setTopMargin(0)
  }

  // ── 打开/关闭预览时加载文档全文 ──
  useEffect(() => {
    if (!previewDoc || !activeId) { setDocContent(null); setContentLoading(false); return }
    let cancelled = false
    setContentLoading(true); setDocContent(null); setHlQuery(''); setHlIdx(0); setViewMode('full')
    window.api.knowledgeDocContent(activeId, previewDoc.id).then(res => {
      if (cancelled) return
      if (res.success && typeof res.text === 'string') {
        setDocContent({
          name: res.name ?? previewDoc.name, text: res.text,
          chunkCount: res.chunkCount ?? 0, chars: res.chars ?? res.text.length,
          chunks: res.chunks ?? []
        })
      } else {
        notify(res.error || '读取文档内容失败', 'error')
        setPreviewDoc(null)
      }
      setContentLoading(false)
    }).catch(() => {
      // IPC 失败兜底：不 catch 会导致预览弹窗 loading 永久转圈
      if (cancelled) return
      notify('读取文档内容失败', 'error')
      setContentLoading(false)
      setPreviewDoc(null)
    })
    return () => { cancelled = true }
  }, [previewDoc, activeId])

  // Esc 关闭预览
  useEffect(() => {
    if (!previewDoc) return
    function handleKey(e: KeyboardEvent) {
      if (e.key === 'Escape') setPreviewDoc(null)
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [previewDoc])

  // 命中数（整篇文档范围统计，与视图模式无关）
  const matchCount = useMemo(() => {
    const q = hlQuery.trim().toLowerCase()
    if (!q || !docContent) return 0
    let n = 0, pos = 0
    const lower = docContent.text.toLowerCase()
    while ((pos = lower.indexOf(q, pos)) !== -1) { n++; pos += q.length }
    return n
  }, [hlQuery, docContent])

  // 高亮导航：把当前命中滚动到视口中央并标记 .cur
  useEffect(() => {
    const el = previewBodyRef.current
    if (!el || !hlQuery.trim()) return
    const marks = el.querySelectorAll('mark.kb-hl')
    marks.forEach(m => m.classList.remove('cur'))
    if (marks.length === 0) return
    const cur = marks[Math.min(hlIdx, marks.length - 1)]
    cur.classList.add('cur')
    cur.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [hlIdx, hlQuery, docContent, viewMode])

  function nextMatch() {
    if (matchCount === 0) return
    setHlIdx(i => (i + 1) % matchCount)
  }
  function prevMatch() {
    if (matchCount === 0) return
    setHlIdx(i => (i - 1 + matchCount) % matchCount)
  }

  async function handleCopyDoc() {
    if (!docContent) return
    try {
      await navigator.clipboard.writeText(docContent.text)
      setCopied(true); setTimeout(() => setCopied(false), 1500)
    } catch { notify('复制失败', 'error') }
  }

  // ── 导出：JSON 下载 ──
  async function handleExport() {
    if (!activeBase) return
    const res = await window.api.knowledgeExport(activeBase.id)
    if (!res.success || !res.json) { notify(res.error || '导出失败', 'error'); return }
    const blob = new Blob([res.json], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${res.name || activeBase.name}.kb.json`
    a.click()
    URL.revokeObjectURL(url)
    notify(`已导出「${activeBase.name}」`, 'success')
  }

  // ── 导入：读取 .kb.json → 建新库 ──
  async function handleImportFile(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0]
    e.target.value = ''
    if (!f) return
    try {
      const json = await f.text()
      const res = await window.api.knowledgeImport(json)
      if (res.success && res.meta) {
        await refreshBases()
        setActiveId(res.meta.id)
        notify(`已导入「${res.meta.name}」（${res.meta.docCount} 个文档）`, 'success')
      } else notify(res.error || '导入失败', 'error')
    } catch { notify('读取文件失败', 'error') }
  }

  // ── 行内重命名 ──
  function startRename(kind: 'kb' | 'doc', id: string, current: string) {
    setRenaming({ kind, id }); setRenameValue(current)
  }
  async function commitRename() {
    if (!renaming) return
    const v = renameValue.trim()
    const { kind, id } = renaming
    setRenaming(null)
    if (!v) return
    if (kind === 'kb') {
      const r = await window.api.knowledgeRename(id, v)
      if (r.success) await refreshBases()
      else notify(r.error || '重命名失败', 'error')
    } else if (activeId) {
      const r = await window.api.knowledgeRenameDoc(activeId, id, v)
      if (r.success) await loadDocs(activeId)
      else notify(r.error || '重命名失败', 'error')
    }
  }

  // 库级提示合成一行：以前拆成两个 span + space-between，窄一点的栏里就折成两三行，
  // 看上去像横在卡片上方的一条空带。合成一句并允许省略号截断，整行永远只有一行高。
  const kbNote = [
    lowKbNames.length > 0 ? `${lowKbNames.join('、')} 区分度不足` : '',
    missKbNames.length > 0 ? `${missKbNames.join('、')} 无命中` : ''
  ].filter(Boolean).join(' · ')

  // ── 低置信提示要讲清「为什么」──
  // suggested 为空是「查询词无区分度」的可靠信号：search() 在这个分支里会主动清空建议词
  // （拿同一批没有区分度的词再搜一次，结果完全一样，所以它干脆不给建议）。
  // 这种情况必须说原因：用户搜的词本身很正常，是它在库里太常见而已——
  // 只写「结果可能不相关」会让人以为检索坏了，也不知道下一步该干什么。
  const lowConfNoSignal = lowConf && !suggested && hits.length > 0
  const hitScoreRange = (() => {
    if (hits.length === 0) return ''
    const ss = hits.map(h => h.score)
    const lo = Math.min(...ss)
    const hi = Math.max(...ss)
    return lo === hi ? hi.toFixed(2) : `${lo.toFixed(2)}–${hi.toFixed(2)}`
  })()
  // 命中是否全来自同一个文档：是的话说明这次检索实际只表达了「这个文档提到了这些词」
  const hitDocCount = new Set(hits.map(h => `${h.kbName ?? ''}\u0000${h.docName}`)).size
  const lowConfReason = lowConfNoSignal
    ? `查询词在库里过于常见、没有区分度：命中 ${hits.length} 条，分数挤在 ${hitScoreRange} 之间`
    + (hitDocCount === 1 ? `，且都来自同一个文档的 ${hits.length} 个块` : '')
    + '。这个排序没有参考价值——改用文档里实际出现的说法（具体名词、命令、英文标识符）重搜，比逐条读更有效。'
    : ''

  return (
    <div className="kb-view">
      {tipNode}

      {/* 顶栏：面包屑 + 搜索 + 导出 / 导入（复用组件已有处理函数） */}
      <div className="kd-topbar">
        <div className="kd-crumb">知识库 <span>/</span> <b>检索概览</b></div>
        <div className="kd-topsearch">
          <Search size={14} />
          <input
            ref={kdSearchRef}
            value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && !searching) void handleSearch() }}
            placeholder="检索分块内容、术语、标识符…"
          />
          <kbd>⌘K</kbd>
        </div>
        <div className="kd-topactions">
          <button className="kd-btn" disabled={!activeBase} onClick={handleExport}>导出</button>
          <button className="kd-btn primary" onClick={() => importInputRef.current?.click()}>导入文档</button>
        </div>
      </div>

      {/* 内嵌侧栏：知识库列表 + 本机索引 */}
      <aside className="kd-side">
        <div className="kd-side-label">知识库</div>
        <div className="kd-side-head">
          <span>我的知识库</span>
          <span style={{ display: 'inline-flex', gap: 2 }}>
            <button className="kd-mini" {...tip('导入知识库（.kb.json）')} onClick={() => importInputRef.current?.click()}><FileUp size={13} /></button>
            <button className="kd-mini" {...tip('新建知识库')} onClick={() => setCreating(v => !v)}><Plus size={13} /></button>
          </span>
        </div>
        <input ref={importInputRef} type="file" accept=".json" style={{ display: 'none' }} onChange={handleImportFile} />
        {creating && (
          <div className="kd-create">
            <input
              autoFocus className="kb-input"
              value={newName}
              onChange={e => setNewName(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') handleCreate(); if (e.key === 'Escape') { setCreating(false); setNewName('') } }}
              placeholder="知识库名称…"
            />
            <button className="kd-btn primary" onClick={handleCreate} disabled={!newName.trim()}>创建</button>
          </div>
        )}
        <div className="kd-lib-list">
          {bases.length === 0 && !creating && <div className="kb-empty-sm">还没有知识库，点击 + 新建</div>}
          {bases.map((b, i) => (
            <div
              key={b.id}
              className={`kd-lib ${activeId === b.id ? 'on' : ''}`}
              onClick={() => { setActiveId(b.id); resetSearch() }}
              onDoubleClick={() => startRename('kb', b.id, b.name)}
            >
              <i className="kd-dot" style={{ background: kdBaseColors[i % kdBaseColors.length] }} />
              {renaming?.kind === 'kb' && renaming.id === b.id ? (
                <input
                  autoFocus className="kb-input kd-rename"
                  value={renameValue}
                  onChange={e => setRenameValue(e.target.value)}
                  onClick={e => e.stopPropagation()}
                  onKeyDown={e => { if (e.key === 'Enter') commitRename(); if (e.key === 'Escape') setRenaming(null); e.stopPropagation() }}
                />
              ) : (
                <span className="kd-lib-name" {...tip(b.name)}>{b.name}</span>
              )}
              <span className="kd-lib-badge">{b.chunkCount || 0}</span>
              {activeId === b.id && (
                <span className="kd-lib-actions" onClick={e => e.stopPropagation()}>
                  <button className="kd-mini" {...tip('重命名')} onClick={() => startRename('kb', b.id, b.name)}><Pencil size={11} /></button>
                  <button className="kd-mini danger" {...tip('删除')} onClick={e => openDeletePop(e, b)}><Trash2 size={11} /></button>
                </span>
              )}
            </div>
          ))}
        </div>
        <div className="kd-side-card">
          <div className="kd-side-card-title"><i />本机索引</div>
          <div className="kd-progress"><i style={{ width: `${docs.length ? Math.min(100, Math.round(docs.length / Math.max(1, overview.docCount) * 100)) : 0}%` }} /></div>
          <div className="kd-side-card-meta"><span>{bases.length} 个库 · {overview.chunkCount} 块</span><button className="kd-link" onClick={() => setKdTab('manage')}>查看明细 →</button></div>
        </div>
      </aside>

      <div className="kd-subhead">
        <div>
          <h1>{kdTab === 'results' ? '检索概览' : kdTab === 'manage' ? '文档管理' : kdTab === 'distribution' ? '命中分布' : '检索词'}</h1>
          <p>{searchAll ? `跨 ${bases.length} 个知识库` : activeName ? `当前库《${activeName}》` : '未选择知识库'} · 命中 {hits.length} 块 · 关键词「{query || '—'}」</p>
        </div>
        <div className="kd-subactions">
          <button className="kd-ghost" onClick={toggleScope}>{searchAll ? '全部知识库' : '当前知识库'}</button>
          <button className="kd-ghost" onClick={() => setDocFilter(docFilter === 'all' ? 'done' : 'all')}>筛选{docFilter !== 'all' ? ' · 已概括' : ''}</button>
        </div>
      </div>

      <nav className="kd-tabs">
        {([['results', '检索结果'], ['manage', '文档管理'], ['distribution', '命中分布'], ['terms', '检索词']] as const).map(([id, label]) => (
          <button key={id} className={kdTab === id ? 'on' : ''} onClick={() => setKdTab(id)}>{label}</button>
        ))}
      </nav>

      <div className="kd-main">
        <div className="kd-scroll">
          {/* 四张统计卡：数值全部来自 bases / docs / overview */}
          <div className="kd-stats">
            <div className="kd-stat"><div className="kd-stat-label">知识库<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></svg></div><div className="kd-stat-value">{bases.length}</div><div className="kd-trend">↑ {bases.length} 个本地库</div></div>
            <div className="kd-stat"><div className="kd-stat-label">文档总数<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></svg></div><div className="kd-stat-value">{overview.docCount.toLocaleString()}</div><div className="kd-trend">↑ {overview.docCount} 个文档</div></div>
            <div className="kd-stat"><div className="kd-stat-label">内容分块<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></svg></div><div className="kd-stat-value">{overview.chunkCount.toLocaleString()}</div><div className="kd-trend">↑ {overview.chunkCount} 块已索引</div></div>
            <div className="kd-stat"><div className="kd-stat-label">概括完成度<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></svg></div><div className="kd-stat-value">{overview.coverage}%</div><div className="kd-trend mute">旧库该字段可缺省</div></div>
          </div>

          {kdTab === 'results' && (
            <>
              <div className="kd-panels">
                {/* 命中分布：每个库的命中块数，均值虚线 */}
                <div className="kd-panel">
                  <div className="kd-panel-head"><div><div className="kd-panel-title">命中分布</div><div className="kd-panel-sub">按知识库统计当前检索命中块数</div></div><span className="kd-badge">{hits.length} 命中</span></div>
                  <div className="kd-chart">
                    <div className="kd-yaxis"><span>100%</span><span>50%</span><span>0%</span></div>
                    <div className="kd-bars">
                      <div className="kd-dash" style={{ bottom: `${22 + (kdHitByBase.length ? Math.round(kdHitByBase.reduce((s, b) => s + b.hits, 0) / kdHitByBase.length / Math.max(1, ...kdHitByBase.map(b => b.hits)) * 100) : 0) / 100 * 162}px` }}><span>平均</span></div>
                      {kdHitByBase.map(b => (
                        <div key={b.id} className="kd-barcol">
                          <div className="kd-barwrap"><div className={`kd-bar ${activeId === b.id ? 'on' : ''}`} style={{ height: `${Math.max(3, b.hits / Math.max(1, ...kdHitByBase.map(x => x.hits)) * 100)}%` }}><span>{b.hits}</span></div></div>
                          <div className="kd-barlabel" {...tip(b.name)}>{b.name}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>

                {/* 分块构成：各库块数占比 */}
                <div className="kd-panel">
                  <div className="kd-panel-head"><div><div className="kd-panel-title">分块构成</div><div className="kd-panel-sub">按知识库切分的块数量</div></div><span className="kd-badge">{overview.chunkCount} chunks</span></div>
                  <div className="kd-bignum">{overview.chunkCount}<small>chunks · {bases.length} sources</small></div>
                  <div className="kd-tri">
                    {kdHitByBase.slice(0, 3).map(b => (
                      <div key={b.id} className="kd-tri-col"><div className="kd-tri-pct">{overview.chunkCount ? Math.round(b.chunks / overview.chunkCount * 100) : 0}%<span>{b.chunks}</span></div><div className="kd-tri-name" {...tip(b.name)}>{b.name}</div></div>
                    ))}
                  </div>
                  <div className="kd-stack">{kdHitByBase.map((b, i) => <i key={b.id} style={{ width: `${overview.chunkCount ? b.chunks / overview.chunkCount * 100 : 0}%`, background: kdBaseColors[i % kdBaseColors.length] }} />)}</div>
                  <div className="kd-legend">{kdHitByBase.slice(0, 4).map((b, i) => <span key={b.id}><em style={{ background: kdBaseColors[i % kdBaseColors.length] }} />{b.name} {b.chunks}</span>)}</div>
                </div>

                {/* 命中明细：前五块 */}
                <div className="kd-panel">
                  <div className="kd-panel-head"><div><div className="kd-panel-title">命中明细</div><div className="kd-panel-sub">按相关度排序的前 {Math.min(5, sortedHits.length)} 块</div></div><span className="kd-badge green">{hits.length} 命中</span></div>
                  <div className="kd-rows">
                    {sortedHits.slice(0, 5).map((h, i) => (
                      <div key={i} className="kd-row">
                        <div className="kd-row-name"><b>{h.docName}</b> · 第 {h.ordinal} 块</div>
                        <div className="kd-minibar"><i style={{ width: `${Math.max(4, h.score / Math.max(0.01, sortedHits[0]?.score ?? 1) * 100)}%` }} /></div>
                        <div className="kd-row-amt">{h.score.toFixed(2)}<small>命中 {h.matched?.length ?? 0} 词</small></div>
                      </div>
                    ))}
                    {sortedHits.length === 0 && <div className="kb-empty-sm">当前关键词没有命中</div>}
                  </div>
                </div>

                {/* 检索漏斗：花瓣图，数字全部来自现有状态 */}
                <div className="kd-panel">
                  <div className="kd-panel-head"><div><div className="kd-panel-title">检索漏斗</div><div className="kd-panel-sub">查询词 → 命中 → 展开 → 来源覆盖</div></div><span className="kd-badge">{hits.length} 块命中</span></div>
                  <div className="kd-funnel">
                    <svg viewBox="30 18 200 200" className="kd-flower">
                      {/*
                        花瓣 = 白色底瓣 + 一层朦胧的渐变色罩。
                        色罩铺满整瓣，但用「透明度渐变」从中心向外淡出：
                        中心浓（opacity≈0.95）→ 中段半透 → 数值对应位置完全透明。
                        数值决定淡出距离（√(value/max)），所以看不到任何硬边或折线，
                        只是颜色像遮罩一样渐渐晕开；再叠一层轻微模糊让过渡更柔。
                      */}
                      {(() => {
                        const petals: { name: string; value: number }[] = [
                          { name: '命中块', value: hits.length },
                          { name: '涉及库', value: new Set(hits.map(h => h.kbName)).size },
                          { name: '已展开', value: kdExpanded.size },
                          { name: '查询词', value: kdTerms.length },
                          { name: '当前库', value: kdHitByBase.find(b => b.id === activeId)?.chunks ?? 0 },
                          { name: '全部块', value: overview.chunkCount }
                        ]
                        const max = Math.max(1, ...petals.map(p => p.value))
                        // 每瓣四色阶用 CSS 变量（--kd-petal-{瓣}-{阶}），深浅主题各自定义，
                        // 从尖端到外端依次平滑过渡，跟随界面主题变化。
                        // 饱满瓣：两侧直线收向中心尖点，外端顶边宽而圆润，六瓣拼成一朵花
                        const PETAL = 'M 130 115 L 92 52 C 92 34 106 28 130 28 C 154 28 168 34 168 52 Z'
                        return (
                          <>
                            <defs>
                              <clipPath id="kdPetalClip"><path d={PETAL} /></clipPath>
                              <filter id="kdPetalSoft" x="-20%" y="-20%" width="140%" height="140%">
                                <feGaussianBlur stdDeviation="3.5" />
                              </filter>
                              {petals.map((p, i) => {
                                const ratio = Math.sqrt(p.value / max)
                                const c0 = `var(--kd-petal-${i}-0)`
                                const c1 = `var(--kd-petal-${i}-1)`
                                const c2 = `var(--kd-petal-${i}-2)`
                                const c3 = `var(--kd-petal-${i}-3)`
                                // 规则：尖端第一色对所有瓣都固定占 1/3（基础色带，不随数字变）；
                                // 数字大就在这 1/3 之外再往外增长第二、三、四色。
                                // end 至少 34（保证第一色铺满 1/3），数值越大 end 越大。
                                const end = Math.max(34, Math.min(100, 34 + ratio * 66))
                                const mid = 34 + (end - 34) * 0.4
                                const late = 34 + (end - 34) * 0.75
                                return (
                                  <linearGradient key={i} id={`kdPetalFill${i}`} x1="0" y1="1" x2="0" y2="0">
                                    {/* 尖端淡入，第一色稳住前 1/3 */}
                                    <stop offset="0%" stopColor={c0} stopOpacity="0.16" />
                                    <stop offset="10%" stopColor={c0} stopOpacity="0.72" />
                                    <stop offset="34%" stopColor={c0} stopOpacity="0.92" />
                                    {/* 数字越大，以下色阶越往外延伸 */}
                                    <stop offset={`${mid.toFixed(1)}%`} stopColor={c1} stopOpacity="0.8" />
                                    <stop offset={`${late.toFixed(1)}%`} stopColor={c2} stopOpacity="0.6" />
                                    <stop offset={`${end.toFixed(1)}%`} stopColor={c3} stopOpacity="0" />
                                    <stop offset="100%" stopColor={c3} stopOpacity="0" />
                                  </linearGradient>
                                )
                              })}
                            </defs>
                            {petals.map((p, i) => (
                              <g key={p.name}>
                                <g transform={`rotate(${i * 60} 130 115)`}>
                                  <path d={PETAL} className="kd-petal-base" strokeWidth="2.5" />
                                  {/* 色罩：整瓣铺满，渐变透明度淡出 + 轻微模糊，边缘全柔 */}
                                  <g clipPath="url(#kdPetalClip)">
                                    <path d={PETAL} fill={`url(#kdPetalFill${i})`} filter="url(#kdPetalSoft)" />
                                  </g>
                                  <path d={PETAL} className="kd-petal-outline" strokeWidth="2.5" />
                                </g>
                                {(() => {
                                  const rad = (i * 60 - 90) * Math.PI / 180
                                  // 半径收到 62，让数字与标签都落在瓣内，不越出外端弧顶
                                  const x = (130 + Math.cos(rad) * 62).toFixed(1)
                                  const y = (115 + Math.sin(rad) * 62).toFixed(1)
                                  return (
                                    <>
                                      <text x={x} y={(Number(y) - 1).toFixed(1)} textAnchor="middle" fontSize="16" fontWeight="600" className="kd-petal-num">{p.value}</text>
                                      <text x={x} y={(Number(y) + 11).toFixed(1)} textAnchor="middle" fontSize="9" className="kd-petal-label">{p.name}</text>
                                    </>
                                  )
                                })()}
                              </g>
                            ))}
                          </>
                        )
                      })()}
                    </svg>
                    <div className="kd-funnel-side">
                      <div className="kd-funnel-big">{hits.length}</div>
                      <div className="kd-funnel-cap">命中块 / 共 {overview.chunkCount} 块</div>
                      <div className="kd-kv"><span>命中占比</span><b>{overview.chunkCount ? Math.round(hits.length / overview.chunkCount * 100) : 0}%</b></div>
                      <div className="kd-kv"><span>涉及知识库</span><b>{new Set(hits.map(h => h.kbName)).size} / {bases.length}</b></div>
                      <div className="kd-kv"><span>查询词</span><b>{kdTerms.length}</b></div>
                      <div className="kd-kv"><span>检索覆盖库</span><b>{searchedCount || '—'}</b></div>
                      {topMargin > 0 && <div className="kd-kv"><span>top 优势</span><b>{topMargin}×</b></div>}
                      <div className="kd-kv"><span>已展开全文</span><b>{kdExpanded.size}</b></div>
                    </div>
                  </div>
                </div>
              </div>

              {/* 命中卡片网格 */}
              <div className="kd-panel kd-wide">
                <div className="kd-panel-head">
                  <div><div className="kd-panel-title">命中卡片</div><div className="kd-panel-sub">点击展开全文；高亮为实际命中的查询词</div></div>
                  <div className="kd-panel-tools">
                    {searched && (
                      <div className="kd-seg">
                        <button className={hitSort === 'score' ? 'on' : ''} onClick={() => setHitSort('score')}>按相关度</button>
                        <button className={hitSort === 'doc' ? 'on' : ''} onClick={() => setHitSort('doc')}>按文档</button>
                      </div>
                    )}
                    {searched && <label className="kd-hit-h" {...tip('调整每个命中卡片的高度')}>块高<input type="range" min={HIT_H_MIN} max={HIT_H_MAX} step={HIT_H_STEP} value={hitHeight} onChange={e => {
                      const v = Number(e.target.value)
                      setHitHeight(v)
                      // 滑到最低（0）时把所有已展开的卡片自动收起，避免展开态与最小块高冲突
                      if (v === 0) setKdExpanded(new Set())
                    }} /></label>}
                    <button className="kd-ghost" onClick={resetSearch} disabled={!searched}>返回</button>
                  </div>
                </div>
                {lowConf && (
                  <div className="kd-warn">
                    {lowConfReason || '命中置信度较低，结果可能不相关——建议换更具体的关键词重搜。'}
                    {!lowConfNoSignal && suggested && (
                      <span>
                        {suggested.split(/\s+/).map(t => <button key={t} className="kd-chip" onClick={() => handleSearch(t)} disabled={searching}>{t}</button>)}
                        <button className="kd-chip primary" onClick={() => handleSearch(suggested)} disabled={searching}>用这组词重搜</button>
                      </span>
                    )}
                  </div>
                )}
                {kbNote && <div className="kd-warn subtle" {...tip(kbNote)}>{kbNote}</div>}
                <div className="kd-cards" style={{ ['--kd-hit-h' as string]: `${hitHeight}px` }}>
                  {sortedHits.length === 0 ? (
                    <div className="kb-empty-sm">未检索到相关内容。检索是字面词法匹配——换更具体的关键词；命令 / API 原文请整条原样输入。</div>
                  ) : sortedHits.map((h, i) => {
                    const open = kdExpanded.has(i)
                    const y = 18 - Math.min(16, h.score * 3)
                    return (
                      <article key={i} className="kd-card">
                        <div className="kd-card-head"><span className="kd-tag">{h.kbName || activeName || '知识库'}</span><span className="kd-card-name" {...tip(`${h.docName} · 第 ${h.ordinal} 块`)}>{h.docName} · 第 {h.ordinal} 块</span></div>
                        <div className="kd-card-val">{h.score.toFixed(2)}<svg className="kd-spark" viewBox="0 0 62 20"><polyline points={`0,${y} 14,${Math.max(2, y - 4)} 28,${y + 2} 42,${Math.max(2, y - 6)} 62,${y}`} fill="none" stroke="#22c55e" strokeWidth="1.6" /></svg></div>
                        <div className="kd-card-trend">↑ 命中 {h.matched?.length ?? 0} 词 · {h.docName}</div>
                        <div className="kd-termchips">{(h.matched ?? []).slice(0, 4).map(t => <span key={t}>{t}</span>)}{h.adjacent ? <span className="seq">词序 {Math.round(h.adjacent * 100)}%</span> : null}</div>
                        {/* 正文始终渲染；直接用内联样式控制，展开=完整显示，块高 0 且未展开=隐藏，两者互不冲突 */}
                        <div
                          className="kd-card-text"
                          style={open ? { maxHeight: 'none' } : hitHeight === 0 ? { display: 'none' } : undefined}
                        ><Hl text={h.text} terms={h.matched ?? []} /></div>
                        <div className="kd-card-foot"><button className="kd-link" onClick={() => setKdExpanded(prev => { const n = new Set(prev); n.has(i) ? n.delete(i) : n.add(i); return n })}>{open ? '收起' : '展开全文'}</button></div>
                      </article>
                    )
                  })}
                </div>
              </div>
            </>
          )}

          {kdTab === 'distribution' && (
            <div className="kd-panels">
              <div className="kd-panel">
                <div className="kd-panel-head"><div><div className="kd-panel-title">命中分布</div><div className="kd-panel-sub">按知识库统计当前检索命中块数</div></div><span className="kd-badge">{hits.length} 命中</span></div>
                <div className="kd-chart"><div className="kd-yaxis"><span>100%</span><span>50%</span><span>0%</span></div><div className="kd-bars">
                  {kdHitByBase.map(b => <div key={b.id} className="kd-barcol"><div className="kd-barwrap"><div className={`kd-bar ${activeId === b.id ? 'on' : ''}`} style={{ height: `${Math.max(3, b.hits / Math.max(1, ...kdHitByBase.map(x => x.hits)) * 100)}%` }}><span>{b.hits}</span></div></div><div className="kd-barlabel">{b.name}</div></div>)}
                </div></div>
              </div>
              <div className="kd-panel">
                <div className="kd-panel-head"><div><div className="kd-panel-title">分块构成</div><div className="kd-panel-sub">按知识库切分的块数量</div></div><span className="kd-badge">{overview.chunkCount} chunks</span></div>
                <div className="kd-bignum">{overview.chunkCount}<small>chunks · {bases.length} sources</small></div>
                <div className="kd-tri">{kdHitByBase.slice(0, 3).map(b => <div key={b.id} className="kd-tri-col"><div className="kd-tri-pct">{overview.chunkCount ? Math.round(b.chunks / overview.chunkCount * 100) : 0}%<span>{b.chunks}</span></div><div className="kd-tri-name">{b.name}</div></div>)}</div>
                <div className="kd-stack">{kdHitByBase.map((b, i) => <i key={b.id} style={{ width: `${overview.chunkCount ? b.chunks / overview.chunkCount * 100 : 0}%`, background: kdBaseColors[i % kdBaseColors.length] }} />)}</div>
                <div className="kd-legend">{kdHitByBase.slice(0, 4).map((b, i) => <span key={b.id}><em style={{ background: kdBaseColors[i % kdBaseColors.length] }} />{b.name} {b.chunks}</span>)}</div>
              </div>
            </div>
          )}

          {kdTab === 'terms' && (
            <div className="kd-panel kd-wide">
              <div className="kd-panel-head"><div><div className="kd-panel-title">检索词</div><div className="kd-panel-sub">查询「{query || '—'}」切分后的词 / 二元组及命中块数</div></div><span className="kd-badge">{kdTerms.length} 词</span></div>
              <div className="kd-termgrid">
                {kdTerms.length === 0 && <div className="kb-empty-sm">输入关键词后显示命中词</div>}
                {kdTerms.map(t => {
                  const n = hits.filter(h => h.text.toLowerCase().includes(t)).length
                  return <div key={t} className="kd-termcard"><div className="kd-card-head"><span className="kd-tag">词</span><span className="kd-card-name">{t}</span></div><div className="kd-termnum">{n}<span> 块命中</span></div><div className="kd-card-trend">↑ {hits.length ? Math.round(n / hits.length * 100) : 0}% 覆盖率</div></div>
                })}
              </div>
            </div>
          )}

          {kdTab === 'manage' && (
            <div className="kd-panels">
              <div className="kd-panel">
                <div className="kd-panel-head"><div><div className="kd-panel-title">导入文档</div><div className="kd-panel-sub">当前库：{activeName || '未选择'}</div></div></div>
                <div className="kd-chunk">
                  <Settings2 size={13} />
                  <span>分块</span>
                  <CustomSelect
                    value={chunkMode}
                    onChange={v => setChunkMode(v as ChunkMode)}
                    disabled={ingesting}
                    aria-label="选择文档切分方式"
                    className="kb-chunk-select"
                    options={[
                      { value: 'auto', label: '自动分段' },
                      { value: 'heading', label: '按 Markdown 标题' },
                      { value: 'delim', label: '自定义分隔符' },
                      { value: 'single', label: '整篇单块' },
                      { value: 'code', label: '代码结构' },
                      { value: 'manual', label: '手动点行号' }
                    ]}
                  />
                  {chunkMode !== 'single' && chunkMode !== 'manual' && (
                    <label {...tip('单块目标字符数（200-4000）')}>块大小<input type="number" min={200} max={4000} step={100} value={chunkSize} disabled={ingesting} onChange={e => setChunkSize(Math.max(200, Math.min(4000, parseInt(e.target.value) || 1000)))} /></label>
                  )}
                  {chunkMode === 'delim' && (
                    <label {...tip('按此字符串切分文档')}>分隔符<input type="text" value={chunkDelim} disabled={ingesting} onChange={e => setChunkDelim(e.target.value)} /></label>
                  )}
                </div>
                <div
                  className={`kd-drop ${dragOver ? 'dragover' : ''}`}
                  onDragOver={e => { e.preventDefault(); setDragOver(true) }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={handleDrop}
                  onClick={() => !ingesting && fileInputRef.current?.click()}
                >
                  <input ref={fileInputRef} type="file" multiple accept=".txt,.md,.pdf,.docx,.json,.csv,.log,.js,.ts,.tsx,.jsx,.py,.java,.c,.cpp,.h,.go,.rs,.rb,.php,.html,.css,.xml,.yaml,.yml" style={{ display: 'none' }} onChange={handleFileInput} />
                  {ingesting ? <><Loader2 size={20} className="kb-spin" /><span>{ingestMsg || '正在导入…'}</span></> : <><Upload size={20} /><span>拖入或点击选择文档（txt / md / pdf / docx / 代码）</span></>}
                </div>
              </div>

              <div className="kd-panel">
                <div className="kd-panel-head"><div><div className="kd-panel-title">本库概括</div><div className="kd-panel-sub">模型检索前会先看到；用户手写，不预填</div></div>
                  {summaryEditing !== activeId && <button className="kd-ghost" onClick={openSummaryEditor}>{activeSummary ? '编辑' : '填写'}</button>}
                </div>
                {summaryEditing === activeId ? (
                  <div className="kd-summary-editor">
                    <textarea autoFocus className="kb-summary-textarea" value={summaryDraft} placeholder="用一两句话说明这个知识库里有什么、涉及哪些术语和文档…" onChange={e => setSummaryDraft(e.target.value)} onKeyDown={e => { if (e.key === 'Escape') setSummaryEditing(null); if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void saveSummary() } }} />
                    <div className="kd-summary-foot"><span>{summaryDraft.length} 字 · 新会话生效</span><button className="kd-ghost" onClick={() => setSummaryEditing(null)}>取消</button><button className="kd-btn primary" disabled={summarySaving} onClick={() => void saveSummary()}>{summarySaving ? '保存中…' : '保存'}</button></div>
                  </div>
                ) : (
                  <div className="kd-summary">{activeSummary || '还没写概括。写清楚这个库里有哪些主题、术语和文档，模型检索时会据此挑关键词。'}</div>
                )}
              </div>

              <div className="kd-panel kd-wide">
                <div className="kd-panel-head"><div><div className="kd-panel-title">文档</div><div className="kd-panel-sub">共 {docs.length} 个文档 · 已概括 {overview.done}</div></div>
                  <div className="kd-seg">
                    <button className={docFilter === 'all' ? 'on' : ''} onClick={() => setDocFilter('all')}>全部</button>
                    <button className={docFilter === 'done' ? 'on' : ''} onClick={() => setDocFilter('done')}>已概括 {overview.done}</button>
                    <button className={docFilter === 'todo' ? 'on' : ''} onClick={() => setDocFilter('todo')}>待补充 {docs.length - overview.done}</button>
                  </div>
                </div>
                <div className="kd-docrows">
                  {visibleDocs.length === 0 && <div className="kb-empty-sm">{docs.length === 0 ? '该知识库还没有文档' : '当前筛选下没有文档'}</div>}
                  {visibleDocs.map(d => (
                    <div key={d.id} className="kd-docrow" onClick={() => setPreviewDoc(d)} {...tip(d.summaryOneLine ? `${d.name} · ${d.summaryOneLine}` : d.name)}>
                      <span className="kd-docfile"><FileText size={13} /></span>
                      {renaming?.kind === 'doc' && renaming.id === d.id ? (
                        <input autoFocus className="kb-input kd-rename" value={renameValue} onChange={e => setRenameValue(e.target.value)} onClick={e => e.stopPropagation()} onKeyDown={e => { if (e.key === 'Enter') commitRename(); if (e.key === 'Escape') setRenaming(null); e.stopPropagation() }} />
                      ) : (
                        <span className="kd-docname">{d.name}</span>
                      )}
                      <span className="kd-docmeta">{d.chunkCount} 块 · {formatChars(d.chars)}</span>
                      <span className="kd-docactions" onClick={e => e.stopPropagation()}>
                        <button className="kd-mini" {...tip('设置定位与关键词')} onClick={() => openDocNavEditor(d)}><Settings2 size={12} /></button>
                        <button className="kd-mini" {...tip('预览内容')} onClick={() => setPreviewDoc(d)}><Eye size={12} /></button>
                        <button className="kd-mini" {...tip('重命名')} onClick={() => startRename('doc', d.id, d.name)}><Pencil size={12} /></button>
                        <button className="kd-mini danger" {...tip('删除')} onClick={() => handleDeleteDoc(d.id)}><X size={12} /></button>
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* 文档导航编辑：一句定位 + 关键词 + 完整概括，用户手写；不预填、不改已有内容 */}
      {docNavEditing && createPortal(
        <>
          <div className="kb-modal-backdrop" onClick={() => setDocNavEditing(null)} />
          <div className="kb-preview kb-docnav-modal">
            <div className="kb-preview-head">
              <Settings2 size={16} />
              <span className="kb-preview-title">设置文档定位与关键词</span>
              <button className="btn btn-ghost btn-icon" aria-label="关闭" onClick={() => setDocNavEditing(null)}><X size={14} /></button>
            </div>
            <div className="kb-docnav-body">
              <p style={{ margin: 0, opacity: 0.7, fontSize: 12 }}>一句定位 + 关键词别写长文，模型据此选文档并构造检索词；长篇说明放完整概括，默认不读。</p>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12 }}>
                一句定位
                <textarea
                  className="kb-summary-textarea"
                  value={docNavDraft.oneLine}
                  rows={2}
                  onChange={e => setDocNavDraft(p => ({ ...p, oneLine: e.target.value }))}
                  placeholder="例：ComfyUI 生图工作流的安装与节点配置"
                />
              </label>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12 }}>
                关键词（用顿号、逗号或换行分隔，可手动拉伸）
                <textarea
                  className="kb-summary-textarea"
                  value={docNavDraft.keywords}
                  rows={2}
                  onChange={e => setDocNavDraft(p => ({ ...p, keywords: e.target.value }))}
                  placeholder={'每行一个，或顿号分隔：\nComfyUI\n工作流\n节点\n工作流导出'}
                />
              </label>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12 }}>
                完整概括（可选，模型按需展开时才读）
                <textarea
                  className="kb-summary-textarea"
                  value={docNavDraft.full}
                  rows={6}
                  onChange={e => setDocNavDraft(p => ({ ...p, full: e.target.value }))}
                  placeholder="写清楚这个文档涵盖哪些主题、术语与章节。"
                />
              </label>
              <div className="kb-summary-editor-foot">
                <button className="btn btn-ghost btn-sm" onClick={() => setDocNavEditing(null)}>取消</button>
                <button className="btn btn-primary btn-sm" disabled={docNavSaving} onClick={() => void saveDocNav()}>
                  {docNavSaving ? '保存中…' : '保存'}
                </button>
              </div>
            </div>
          </div>
        </>,
        document.body
      )}
      {manualEditor && createPortal(
        <ManualChunkModal
          fileName={manualEditor.name}
          text={manualEditor.text}
          ranges={manualRanges}
          onChange={setManualRanges}
          onCancel={() => { setManualEditor(null); setManualRanges([]) }}
          onConfirm={confirmManualChunks}
          busy={ingesting}
        />,
        document.body
      )}
      {previewDoc && createPortal(
        <>
          <div className="kb-modal-backdrop" onClick={() => setPreviewDoc(null)} />
          <div className="kb-preview">
            <div className="kb-preview-head">
              <FileText size={16} className="kb-doc-icon" />
              <span className="kb-preview-title" {...tip(docContent?.name || previewDoc.name)}>{docContent?.name || previewDoc.name}</span>
              <span className="kb-preview-stats">
                {contentLoading ? '读取中…' : `${docContent?.chunkCount ?? 0} 块 · ${formatChars(docContent?.chars)}`}
              </span>
              <div className="kb-view-toggle">
                <button className={viewMode === 'full' ? 'on' : ''} onClick={() => setViewMode('full')}>全文</button>
                <button className={viewMode === 'chunks' ? 'on' : ''} onClick={() => setViewMode('chunks')}>分块</button>
              </div>
              <div className="kb-hl-bar">
                <Search size={12} />
                <input
                  className="kb-input kb-hl-input"
                  value={hlQuery}
                  onChange={e => { setHlQuery(e.target.value); setHlIdx(0) }}
                  onKeyDown={e => { if (e.key === 'Enter') nextMatch() }}
                  placeholder="预览内搜索…"
                />
                {hlQuery.trim() && (
                  <>
                    <span className="kb-hl-count">{matchCount > 0 ? `${Math.min(hlIdx, matchCount - 1) + 1}/${matchCount}` : '无命中'}</span>
                    <button className="btn btn-ghost btn-icon" disabled={matchCount === 0} onClick={prevMatch}><ChevronUp size={13} /></button>
                    <button className="btn btn-ghost btn-icon" disabled={matchCount === 0} onClick={nextMatch}><ChevronDown size={13} /></button>
                  </>
                )}
              </div>
              <span style={{ display: 'inline-flex' }} {...tip('复制全文')}>
                <button className="btn btn-ghost btn-icon" aria-label="复制全文" disabled={!docContent} onClick={handleCopyDoc}>
                  {copied ? <Check size={14} /> : <Copy size={14} />}
                </button>
              </span>
              <button className="btn btn-ghost btn-icon text-danger" aria-label="关闭（Esc）" {...tip('关闭（Esc）')} onClick={() => setPreviewDoc(null)}>
                <X size={15} />
              </button>
            </div>
            <div className="kb-preview-body" ref={previewBodyRef}>
              {contentLoading ? (
                <div className="kb-preview-loading"><Loader2 size={22} className="kb-spin" /></div>
              ) : !docContent ? (
                <div className="kb-empty-sm">无法加载文档内容</div>
              ) : viewMode === 'full' ? (
                <div className="kb-preview-text"><Hl text={docContent.text} terms={hlQuery.trim() ? [hlQuery] : []} /></div>
              ) : (
                <div className="kb-chunk-list">
                  {docContent.chunks.map(c => (
                    <div key={c.ordinal} className="kb-chunk-card">
                      <div className="kb-chunk-head">第 {c.ordinal} 块 · {c.text.replace(/\s/g, '').length.toLocaleString()} 字</div>
                      <div className="kb-chunk-text"><Hl text={c.text} terms={hlQuery.trim() ? [hlQuery] : []} /></div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </>,
        document.body
      )}

      {/* 删除确认悬浮弹窗：Portal 到 body，锚定在删除按钮旁 */}
      {delPop && createPortal(
        <>
          <div className="kb-del-pop-backdrop" onClick={() => setDelPop(null)} />
          <div ref={delPopRef} className="kb-del-pop" style={{ visibility: 'hidden' }}>
            <div className="kb-del-pop-title">
              <AlertTriangle size={13} />
              <span>删除知识库</span>
            </div>
            <div className="kb-del-pop-msg">「{delPop.name}」的所有文档与索引都会被移除，不可撤销。</div>
            <div className="kb-del-pop-actions">
              <button className="btn btn-ghost btn-sm" onClick={() => setDelPop(null)}>取消</button>
              <button
                className="btn btn-danger btn-sm"
                onClick={() => { handleDeleteBase(delPop.id); setDelPop(null) }}
              >删除</button>
            </div>
          </div>
        </>,
        document.body
      )}
    </div>
  )
}
