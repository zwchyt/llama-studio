// ╔══════════════════════════════════════════════════════════════════════════════╗
// ║ 区域：useAgentContextStats —— 上下文统计的单一数据源（浮层卡片 / 右侧监视面板共用）║
// ╚══════════════════════════════════════════════════════════════════════════════╝
// 这套「服务端 metrics + 本地估算分项 + 增长 / 压缩记录」原先只长在 AgentContextPanel
// 里。右侧 F6「上下文」面板需要同一组数字，若各算一份，两处口径迟早会漂。这里把纯数据
// 部分抽成 hook：旧浮层与右侧监视面板共用同一份计算，UI 外壳各写各的（浮层是弹卡，面板
// 是终端监视器）。所有公式、阈值与格式化文案均从 AgentContextPanel 原样搬出，行为不变。

import { useEffect, useMemo, useRef, useState } from 'react'
import { useStore } from '../../../store/useStore'
import type { AgentProject, AgentSession } from '../../../../../shared/types'
import { estimateTextTokens, coveredPrefixCount } from '../../../utils/contextBudget'
import { estimateContextMeasured } from '../../../utils/contextBreakdown'

/** 压缩阈值参考线（本地 LLM 仅作警告，不改变行为） */
export const COMPRESS_THRESHOLD = 0.8
/** 增长柱状图最多显示的轮数 */
export const GROWTH_POINTS = 12

/** 会话级上下文窗口缓存的 localStorage key 前缀：模型停止/应用刷新后仍能按会话找回实测窗口 */
const CTX_WIN_KEY = 'acm.ctxwin.'

function readCachedWindow(sessionId: string): number | undefined {
  try {
    const n = Number(localStorage.getItem(CTX_WIN_KEY + sessionId))
    return Number.isFinite(n) && n > 0 ? n : undefined
  } catch { return undefined }
}
function writeCachedWindow(sessionId: string, tokens: number): void {
  try { localStorage.setItem(CTX_WIN_KEY + sessionId, String(tokens)) } catch { /* 隐私模式下忽略 */ }
}

/** 压缩记录触发来源文案：与压缩卡片同一套口径（那份在 AgentCodeViewLayout，此处独立以免循环依赖） */
export const COMPACT_REASON_LABEL: Record<string, string> = {
  manual: '手动',
  threshold: '自动 · 水位',
  overflow: '自动 · 溢出',
}

// 运行时间格式化为 HH:MM:SS
export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  return [h, m, sec].map(n => String(n).padStart(2, '0')).join(':')
}

/** token 数的紧凑写法：1.42M / 78.4k / 840 */
export function fmtTok(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(2) + 'M'
  if (n >= 10_000) return (n / 1000).toFixed(1) + 'k'
  return Math.round(n).toLocaleString()
}

/** 压缩记录只要「时:分」 */
export function fmtClock(at: number): string {
  return new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
}

export interface AgentContextStatsInput {
  /** 正在运行的模型模板 id（用于查 metrics）；未启动为 null */
  templateId: string | null
  /** 模型启动时间，用于运行时间统计 */
  startedAt?: number
  /** 当前会话（用于估算上下文构成与增长） */
  session?: AgentSession | null
  /** 当前项目（系统提示 / 知识库来源） */
  project?: AgentProject
}

/**
 * 上下文统计 hook。
 *
 * 数据口径（勿改）：上下文占用来自模型服务端 metrics（self-dev 真相源），而非 Pi；
 * Pi 仅作运行时，其自动压缩已禁用，真实上下文由自研 memory/summary 注入历史决定。
 * 因此这里读 modelMetrics.nPromptTokens 即为当前真实 KV 占用，不应改成读 Pi 的
 * turn_end.usage（那只是单轮 token，非会话级上下文）。
 */
export function useAgentContextStats({ templateId, startedAt, session, project }: AgentContextStatsInput) {
  // 停机后按会话显示各自最后的读数：以 session.id 为键存 store，面板卸载重开也还在
  const sessionId = session?.id ?? ''
  const rawMetrics = useStore(s => (templateId ? s.modelMetrics[templateId] : undefined))
  const saved = useStore(s => (sessionId ? s.lastContextSnapshots[sessionId] : undefined))
  const saveSnapshot = useStore(s => s.saveContextSnapshot)
  useEffect(() => {
    if (!rawMetrics || !sessionId) return
    saveSnapshot(sessionId, { metrics: rawMetrics, startedAt, lastSeenAt: Date.now() })
    // 实测窗口落 localStorage：停止模型/刷新应用后仍可按会话找回，不再掉回 128k 兜底
    if (rawMetrics.nCtx > 0) writeCachedWindow(sessionId, rawMetrics.nCtx)
  }, [rawMetrics, startedAt, sessionId, saveSnapshot])
  const metrics = rawMetrics ?? saved?.metrics ?? undefined
  const template = useStore(s => (templateId ? s.cards.find(c => c.template.id === templateId)?.template : undefined))
  // 取不到服务端 n_ctx 时的兜底窗口来源（按贴近真实配置排序）：
  //   1) 启动参数 --ctx-size / -c（模型实际就是以此窗口跑的，最直接）
  //   2) 端点手填 contextWindow
  //   3) 128k 兜底
  const launchCtx = useMemo(() => {
    if (!template) return undefined
    const ps = template.paramSet
    const args = (ps && template.argsByParamSet?.[ps]) || template.args
    const raw = args['--ctx-size'] ?? args['-c']
    const n = typeof raw === 'number' ? raw : Number(raw)
    return Number.isFinite(n) && n > 0 ? n : undefined
  }, [template])
  const endpointCtx = useStore(s => {
    const epId = template?.endpointId
    return epId ? s.modelEndpoints.find(e => e.id === epId)?.contextWindow : undefined
  })

  // 仅用 setter 每秒触发一次重渲染以刷新运行时间；tick 值本身不参与渲染，故跳过声明
  const [, setTick] = useState(0)

  // 运行时间需要每秒刷新
  useEffect(() => {
    if (!startedAt) return
    const t = setInterval(() => setTick(x => x + 1), 1000)
    return () => clearInterval(t)
  }, [startedAt])

  const nCtx = metrics?.nCtx || 0
  const used = metrics?.nPromptTokens || 0
  const cache = metrics?.nPromptTokensCache || 0
  const hitRate = used > 0 ? (cache / used) * 100 : 0
  const pct = nCtx > 0 ? Math.min(100, (used / nCtx) * 100) : 0
  const warning = pct >= COMPRESS_THRESHOLD * 100
  const toCompress = Math.max(0, Math.floor(nCtx * COMPRESS_THRESHOLD) - used)
  const uptime = startedAt
    ? fmtDuration(Date.now() - startedAt)
    : (saved?.startedAt ? fmtDuration(saved.lastSeenAt - saved.startedAt) : '—')
  const noModel = !templateId && !saved
  const stopped = !templateId && !!saved

  // 较上轮涨幅：metrics 每两秒广播一次，但 used 只在请求之间变，所以「值变了」即「换了一轮」
  const prevUsedRef = useRef<number | null>(null)
  const [deltaPct, setDeltaPct] = useState<number | null>(null)
  useEffect(() => {
    prevUsedRef.current = null
    setDeltaPct(null)
  }, [session?.id])
  useEffect(() => {
    if (used <= 0) return
    const prev = prevUsedRef.current
    if (prev != null && prev > 0 && prev !== used) setDeltaPct(((used - prev) / prev) * 100)
    prevUsedRef.current = used
  }, [used])

  // 上下文构成：本地估算分项，再用差额对齐到真实总量（见 util 注释）
  const measured = estimateContextMeasured(session ?? undefined, project)
  const displayTotal = used > 0 ? used : measured.total
  const otherTok = used > 0 ? Math.max(0, used - measured.total) : 0
  const categories = useMemo<Array<{ key: string; label: string; tokens: number; color: string }>>(
    () => [
      ...measured.categories,
      { key: 'other', label: '其他（内置指引/知识库/开销）', tokens: otherTok, color: '#6b7280' },
    ],
    [measured, otherTok],
  )
  // 统一口径：每个分类「占整个上下文窗口」的比例（而非归一化到已用总量）。
  // 输入框上下文浮层与 F6 监视面板共用这一份，避免同一份数据两处百分比对不上。
  // 窗口来源优先级：服务端实测 n_ctx > 本会话缓存的实测窗口(跨停止/刷新) > 启动参数 ctx-size > 端点手填 > 128k 兜底。
  // 缓存让停止模型、刷新应用后仍显示该会话真实的上下文窗口，不再掉回 128k。
  const cachedWindow = sessionId ? readCachedWindow(sessionId) : undefined
  const windowTok = nCtx > 0 ? nCtx
    : (cachedWindow && cachedWindow > 0) ? cachedWindow
    : (launchCtx && launchCtx > 0) ? launchCtx
    : (endpointCtx && endpointCtx > 0) ? endpointCtx
    : 128000
  const windowPct = (tokens: number) => windowTok > 0 ? Math.min(100, (tokens / windowTok) * 100) : 0
  const catPct = windowPct

  // 工具占用排行（含搜索与展开）
  const toolRows = useMemo(
    () => Object.entries(measured.toolByName).sort((a, b) => b[1] - a[1]),
    [measured],
  )
  const toolMax = toolRows.length ? toolRows[0]![1] : 0
  const toolTotal = useMemo(() => toolRows.reduce((a, [, v]) => a + v, 0), [toolRows])

  // 生成速度折线：decodeTokS 是「只记在解码的档」的环形缓冲（80 个有效采样）。
  // 数据里已经不含空闲 0（见 App.tsx 的写入条件），这里的首尾裁剪只是兜底：
  // 兼容旧数据、以及将来若有整段数组载荷进来。中间的 0 若存在也不丢——那是真实的
  // 掉速谷，丢掉会把谷填平、把时间轴压缩，曲线退化成一条缓坡。
  const sparkLive = useMemo(() => {
    const raw = Array.isArray(metrics?.decodeTokS) ? metrics!.decodeTokS : []
    let start = 0
    while (start < raw.length && !(raw[start]! > 0)) start++
    let end = raw.length
    // 尾部 0 剪掉让最后一轮的波形原地保留（与 App.tsx 里 decodeWave 的冻结策略同源），
    // 否则生成结束后曲线会一路塌到底、二十秒后整块消失
    while (end > start && raw[end - 1] === 0) end--
    const vals = raw.slice(start, end)
    if (vals.length < 2) return null
    const W = 244, H = 52, pad = 5
    const min = Math.min(...vals)
    const max = Math.max(...vals)
    const span = max - min || 1
    const pts = vals.map((v, i) => [
      (i / (vals.length - 1)) * W,
      H - pad - ((v - min) / span) * (H - pad * 2),
    ] as const)
    const path = pts.map(p => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' L')
    // 峰值 / 平均 / 当前只统计有效速率：0 是空隙，不该把平均值拉下来
    const positive = vals.filter(v => v > 0)
    return {
      line: 'M' + path,
      area: `M0,${H} L` + path + ` L${W},${H} Z`,
      last: pts[pts.length - 1]!,
      peak: max,
      avg: positive.reduce((a, b) => a + b, 0) / positive.length,
      now: positive[positive.length - 1]!,
    }
  }, [metrics?.decodeTokS])

  // 生成结束（isProcessing 变 false）后把最后一轮波形定格：
  // 序列虽然不再被空闲帧追加，但保险起见仍兜一份快照，避免任何空序列把折线和大读数
  // 一起清掉。只有换模型 / 停止模型（templateId 变空）才丢弃——数据留到停机为止。
  const lastSparkRef = useRef<typeof sparkLive>(null)
  const live = !!metrics?.isProcessing
  // 生成中每帧都刷新快照；非生成态只在「还没快照」时播种一次（例如面板是这一轮结束后
  // 才打开的），之后不再跟着实时序列走
  if (sparkLive && (live || !lastSparkRef.current)) lastSparkRef.current = sparkLive
  useEffect(() => { lastSparkRef.current = null }, [templateId])
  const spark = live
    ? (sparkLive ?? lastSparkRef.current)   // 生成中：实时波形
    : (lastSparkRef.current ?? sparkLive)   // 已结束：定格最后一轮（刚打开面板时退回实时值）

  // 上下文增长：按轮累计估算，再整体缩放到真实占用，保证最后一根柱子等于真实值。
  // 依赖故意用「消息条数 / 压缩边界 / 真实占用」而不是 session 对象：流式输出时 session
  // 每来一段就换引用，跟着它算等于每帧全量重扫一遍所有消息文本。这里一轮只算一次。
  const sessionRef = useRef(session)
  sessionRef.current = session
  const msgCount = session?.messages?.length ?? 0
  const coveredCount = session?.memory?.coveredCount ?? 0
  const growth = useMemo(() => {
    const s = sessionRef.current
    const msgs = s?.messages ?? []
    if (msgs.length === 0) return null
    const start = coveredPrefixCount(s?.memory, msgs)
    const rounds: number[] = []
    let acc = 0
    for (let i = start; i < msgs.length; i++) {
      const m = msgs[i]!
      acc += estimateTextTokens(m.content || '')
      for (const tc of m.toolCalls ?? []) {
        acc += estimateTextTokens(tc.args ?? '') + estimateTextTokens(tc.result ?? '')
      }
      const next = msgs[i + 1]
      if (!next || next.role === 'user') rounds.push(acc)
    }
    const tail = rounds.slice(-GROWTH_POINTS)
    if (tail.length < 2) return null
    const est = tail[tail.length - 1] || 0
    const k = used > 0 && est > 0 ? used / est : 1
    const vals = tail.map(v => Math.round(v * k))
    let peakIdx = 0
    let peakJump = 0
    for (let i = 1; i < vals.length; i++) {
      const jump = vals[i]! - vals[i - 1]!
      if (jump > peakJump) { peakJump = jump; peakIdx = i }
    }
    return { vals, peakIdx, peakJump, startRound: rounds.length - tail.length + 1 }
  }, [msgCount, coveredCount, used])

  const compactions = session?.memory?.compactions ?? []

  return {
    sessionId,
    rawMetrics,
    metrics,
    template,
    nCtx,
    used,
    cache,
    hitRate,
    pct,
    warning,
    toCompress,
    uptime,
    noModel,
    stopped,
    deltaPct,
    measured,
    displayTotal,
    otherTok,
    categories,
    catPct,
    windowPct,
    windowTok,
    toolRows,
    toolMax,
    toolTotal,
    spark,
    growth,
    compactions,
  }
}
