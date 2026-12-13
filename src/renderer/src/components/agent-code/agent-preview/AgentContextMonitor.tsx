// ╔══════════════════════════════════════════════════════════════════════════════╗
// ║ 区域：AgentContextMonitor —— 右侧 F6「上下文」工作区（终端监视器风格）        ║
// ╚══════════════════════════════════════════════════════════════════════════════╝
// 参考图：深色监视器面板 / 大写分节标题 / 等宽数字 / 橙色主读数 / 青色资源读数 /
// 分段式电量条。数据来源与输入框上方的上下文浮层是同一套（由 useAgentContextStats
// 统一计算），这里只负责「像一块设备面板那样」把它排出来：
//   REACTOR  会话 / 模型 / 运行时间
//   CONTEXT  上下文占用（主读数 + 压缩线 + 剩余空间）
//   DECODE   生成速度 / 预填充 / 首字延迟（附 30 次采样折线）
//   GPU      利用率 / 温度 / 功耗 / 显存
//   HOST     CPU / 内存
//   PROMPT   上下文构成 + 工具占用
//   TREND    最近若干轮的上下文增长
//   COMPACT  压缩记录
// 不减少原浮层里的任何信息：浮层保留，本面板是同一批数据的「常驻大屏」形态。

import React, { useMemo, useState } from 'react'
import { useStore } from '../../../store/useStore'
import type { AgentProject, AgentSession } from '../../../../../shared/types'
import {
  COMPRESS_THRESHOLD,
  COMPACT_REASON_LABEL,
  fmtClock,
  fmtTok,
  useAgentContextStats,
} from '../hooks/useAgentContextStats'

const TOOL_ROWS = 6

export type AgentContextMonitorProps = {
  /** 正在运行的模型模板 id（用于查 metrics）；未启动为 null */
  templateId: string | null
  /** 模型启动时间，用于运行时间统计 */
  startedAt?: number
  /** 本会话累计请求数 */
  requests: number
  /** 本会话累计 tokens */
  cumTokens: number
  /** 当前会话（用于估算上下文构成与增长） */
  session?: AgentSession | null
  /** 当前工作区 */
  project: AgentProject
}

// ── 小工具 ──────────────────────────────────────────────────────────────

const clampPct = (v: number | null | undefined): number | null =>
  v == null || !Number.isFinite(v) ? null : Math.max(0, Math.min(100, v))

const fmtNum = (n: number | null | undefined): string =>
  n == null || !Number.isFinite(n) ? '—' : Math.round(n).toLocaleString()

/** 速度读数：百位以上取整，小值保留一位，和监视器的等宽数字观感一致 */
const fmtSpeed = (n: number | null | undefined): string => {
  if (n == null || !Number.isFinite(n)) return '—'
  return n >= 100 ? Math.round(n).toLocaleString() : n.toFixed(1)
}

/** MB → GiB（系统指标给的是 MB；1 GiB = 1024 MiB） */
const fmtGb = (mb: number | null | undefined): string =>
  mb == null || !Number.isFinite(mb) ? '—' : (mb / 1024).toFixed(1)

/** 沿位置插值出一条颜色带：t ∈ [0,1] → 该处的颜色。
 *  用 CSS color-mix 在 oklch 里混（感知均匀，过渡不会发灰发脏），
 *  色值仍然走 --acm-* 令牌，深浅两套主题自动跟随，不必在 JS 里解析色值。 */
function rampColor(stops: ReadonlyArray<readonly [number, string]>, t: number): string {
  const p = Math.max(0, Math.min(1, t))
  let a = stops[0]!
  let b = stops[stops.length - 1]!
  for (let i = 0; i < stops.length - 1; i++) {
    if (p >= stops[i]![0] && p <= stops[i + 1]![0]) { a = stops[i]!; b = stops[i + 1]!; break }
  }
  const span = b[0] - a[0]
  if (span <= 0) return b[1]
  const f = Math.max(0, Math.min(1, (p - a[0]) / span))
  if (f === 0) return a[1]
  if (f === 1) return b[1]
  return `color-mix(in oklch, ${b[1]} ${(f * 100).toFixed(1)}%, ${a[1]})`
}

/** 上下文水位色带：绿 → 青 → 蓝 → 橙 → 红。
 *  橙色那一档正好压在压缩线（80%）上：越过这条线才进入暖色区，
 *  颜色本身就是警告，不必等 pct 跨过阈值才整条翻红。 */
const CTX_RAMP: ReadonlyArray<readonly [number, string]> = [
  [0, 'var(--acm-green)'],
  [0.25, 'var(--acm-teal)'],
  [0.55, 'var(--acm-blue)'],
  [COMPRESS_THRESHOLD, 'var(--acm-orange)'],
  [1, 'var(--acm-red)'],
]

/** 显存水位色带：形状同上，但暖色区往后压到 90%。
 *  LLM 推理常年吃满 80%~95% 显存是常态，照搬上下文那条 80% 的口径会让面板长期一片橙红，
 *  反而失去警示意义——只有逼近上限（90% 以上）才转暖。 */
const VRAM_RAMP: ReadonlyArray<readonly [number, string]> = [
  [0, 'var(--acm-green)'],
  [0.35, 'var(--acm-teal)'],
  [0.65, 'var(--acm-blue)'],
  [0.9, 'var(--acm-orange)'],
  [1, 'var(--acm-red)'],
]

/** 一格一格的电量条：每一格都是独立元素，各自带小圆角。
 *  格数决定每格的宽高比——24 格在面板宽度下每格约 10~14px 宽、9px 高，
 *  是「横向长方形」而不是竖条；想更宽就把这个数调小，想更密就调大。
 *  宽度靠 flex 均分，面板变窄时整排一起收窄，不需要测量宽度。 */
const METER_SEGS = 24

function Meter({ pct, color, ramp, mark }: {
  pct: number | null | undefined
  color?: string
  /** 给了色带就按「格子的位置」上色：左边安全色、右边危险色，与当前水位无关 */
  ramp?: ReadonlyArray<readonly [number, string]>
  mark?: number
}) {
  const v = clampPct(pct)
  const filled = v == null ? 0 : Math.round((v / 100) * METER_SEGS)
  return (
    <div
      className="acm-meter"
      style={{ '--acm-color': color ?? 'var(--acm-orange)' } as React.CSSProperties}
    >
      {Array.from({ length: METER_SEGS }, (_, i) => {
        const on = i < filled
        return (
          <i
            key={i}
            className={on ? 'on' : undefined}
            style={on && ramp ? { background: rampColor(ramp, i / (METER_SEGS - 1)) } : undefined}
          />
        )
      })}
      {mark != null && <u style={{ left: `${mark}%` }} />}
    </div>
  )
}

export function AgentContextMonitor({
  templateId, startedAt, requests, cumTokens, session, project,
}: AgentContextMonitorProps) {
  // 服务端模型指标 + 本地估算分项 + 增长 / 压缩记录：和浮层同一份 hook
  const {
    metrics, template, nCtx, used, cache, hitRate, pct, warning, toCompress, uptime,
    noModel, stopped, deltaPct, displayTotal, categories, windowPct,
    toolRows, toolMax, toolTotal, spark, growth, compactions,
  } = useAgentContextStats({ templateId, startedAt, session, project })
  // 系统资源指标（常驻广播，与模型是否运行无关）
  const sys = useStore(s => s.systemMetrics)
  const sparkId = React.useId().replace(/:/g, '')

  const [toolQuery, setToolQuery] = useState('')
  const [toolsExpanded, setToolsExpanded] = useState(false)
  const shownTools = useMemo(() => {
    const q = toolQuery.trim().toLowerCase()
    const list = q ? toolRows.filter(([name]) => name.toLowerCase().includes(q)) : toolRows
    return q || toolsExpanded ? list : list.slice(0, TOOL_ROWS)
  }, [toolRows, toolQuery, toolsExpanded])

  const gpuUtil = clampPct(sys?.gpuUtilization)
  const gpuTemp = sys?.gpuTemperature ?? null
  const powerDraw = sys?.gpuPowerDraw ?? null
  const powerLimit = sys?.gpuPowerLimit ?? null
  const vramUsed = sys?.vramUsedMb ?? null
  const vramTotal = sys?.vramTotalMb ?? null
  const vramPct = vramUsed != null && vramTotal ? (vramUsed / vramTotal) * 100 : null
  const cpuPct = clampPct(sys?.cpuUsage)
  const ramUsed = sys?.ramUsedMb ?? null
  const ramTotal = sys?.ramTotalMb ?? null
  const ramPct = ramUsed != null && ramTotal ? (ramUsed / ramTotal) * 100 : null
  const procCpu = clampPct(metrics?.cpuUsage)

  // ── 设备面板细项（参考图里的 moc / szyna pamięci / sclk / PCIe 那一组）──
  // 功耗占比：与参考图「moc 74%」同义，由绝对瓦数换算，不额外采集
  const powerPct = powerDraw != null && powerLimit ? (powerDraw / powerLimit) * 100 : null
  const memBusPct = clampPct(sys?.gpuMemBusPct)
  const memTemp = sys?.gpuMemTempC ?? null
  const fanPct = sys?.gpuFanPct ?? null
  const clkCore = sys?.gpuClockCoreMhz ?? null
  const clkMem = sys?.gpuClockMemMhz ?? null
  const cpuSpeed = sys?.cpuSpeedMhz ?? null
  // PCIe 链路（参考图右上角的「PCIe4 x16」）；老驱动读不到就退回原来的采样标记
  const pcieText = sys?.pcieGen != null && sys?.pcieWidth != null ? `PCIe${sys.pcieGen} x${sys.pcieWidth}` : ''
  const hasGpuDetail = memTemp != null || fanPct != null || clkCore != null || clkMem != null

  const modelName = template?.name || metrics?.templateName || '未选择模型'
  const sessionTitle = session?.title || '新会话'
  const projectTitle = project.title || '当前工作区'
  const stateText = noModel ? '未启动' : stopped ? '已停止' : warning ? '上下文紧张' : metrics?.isProcessing ? '生成中' : '空闲'
  const stateClass = noModel ? 'idle' : stopped ? 'idle' : warning ? 'warn' : metrics?.isProcessing ? 'live' : ''
  // 至少两次采样才画折线；只有一次采样时，主读数仍应显示那一次的速度。
  // 这里必须判 Array：主进程的批量拉取会给单值，store 虽然已归一化，读侧再兜一层
  const decodeNow = spark?.now
    ?? (Array.isArray(metrics?.decodeTokS) ? metrics!.decodeTokS.filter(v => v > 0).slice(-1)[0] : null)
    ?? null
  const ttft = metrics?.ttftMs != null ? metrics.ttftMs / 1000 : null
  const totalDecoded = metrics?.nDecoded ?? 0
  const activeCats = categories.filter(c => c.tokens > 0).length

  return (
    <div className="agent-ctx-monitor">
      {/* 顶部：像参考图里手机的标题条一样，左侧是身份，中间是会话名，右侧是状态 */}
      <div className="acm-top">
        <span className="acm-top-brand"><i />F6 CONTEXT</span>
        <span className="acm-top-session" title={sessionTitle}>{sessionTitle}</span>
        <span className="acm-top-sub">panel · context</span>
        <span className={`acm-top-live${metrics?.isProcessing ? ' on' : ''}`}>
          {metrics?.isProcessing ? 'LIVE' : stopped || noModel ? 'OFF' : 'IDLE'}
        </span>
      </div>

      <div className="acm-scroll">
        {/* REACTOR：工作区 / 模型 / 运行时间 */}
        <section className="acm-sec acm-sec--reactor">
          <div className="acm-sechead">
            <span className="acm-secname">REACTOR</span>
            <span className="acm-secdesc" title={project.workspaceDir}>{projectTitle}</span>
            <span className="acm-secr">up {uptime}<span className="acm-chev">›</span></span>
          </div>
          <div className="acm-model">
            <i className={metrics?.isProcessing ? 'on' : ''} />
            <span className="acm-model-tag">MODEL</span>
            <b title={modelName}>{modelName}</b>
            <span className={`acm-state${stateClass ? ` ${stateClass}` : ''}`}>{stateText}</span>
          </div>
        </section>

        {/* CONTEXT：上下文占用主视区 */}
        <section className="acm-sec acm-sec--context">
          <div className="acm-sechead">
            <span className="acm-secname">CONTEXT</span>
            <span className="acm-secdesc">上下文窗口</span>
            <span className="acm-secr">{nCtx > 0 ? `${nCtx.toLocaleString()} token` : '窗口未知'}</span>
          </div>

          <div className="acm-hero">
            <div className={`acm-hero-big${warning ? ' warn' : ''}`}>
              {nCtx > 0 ? <>{pct.toFixed(0)}<small>%</small></> : '—'}
            </div>
            <div className="acm-hero-side">
              <b>{used.toLocaleString()} <span>tok</span></b>
              <span>used / {nCtx > 0 ? nCtx.toLocaleString() : '—'} tok</span>
            </div>
          </div>

          {/* 水位色带：颜色只跟格子的位置有关，左边的格永远偏安全色、右边偏危险色 */}
          <Meter pct={pct} ramp={CTX_RAMP} mark={COMPRESS_THRESHOLD * 100} />

          <div className="acm-duo">
            <div className="acm-stat">
              <span className="k">已用 / USED</span>
              <span className="v">{used.toLocaleString()}<small>tok</small></span>
              <span className="s">缓存命中 {fmtTok(cache)}</span>
            </div>
            <div className="acm-stat">
              <span className="k">距压缩 / TO COMPACT</span>
              <span className="v">{toCompress.toLocaleString()}<small>tok</small></span>
              <span className="s">压缩线 {Math.round(COMPRESS_THRESHOLD * 100)}% · 剩余 {Math.max(0, 100 - Math.round(pct))}%</span>
            </div>
          </div>

          <div className="acm-line">
            <span>命中率 <b>{used > 0 ? `${hitRate.toFixed(1)}%` : '—'}</b></span>
            <span>未命中 <b>{Math.max(0, used - cache).toLocaleString()}</b></span>
            {deltaPct != null && <span className="hot">▲ 较上轮 {deltaPct.toFixed(1)}%</span>}
            <span className="sp">{noModel ? '等待模型启动' : warning ? '已超压缩线' : '窗口充足'}</span>
          </div>
        </section>

        {/* DECODE：生成 / 预填充速度 */}
        <section className="acm-sec acm-sec--decode">
          <div className="acm-sechead">
            <span className="acm-secname">DECODE</span>
            <span className="acm-secdesc">生成速度</span>
            <span className="acm-secr">最近 80 采样</span>
          </div>

          <div className="acm-decode">
            <div className="acm-decode-main">
              <b>{fmtSpeed(decodeNow)}</b>
              <span>tok/s</span>
            </div>
            <div className="acm-decode-side">
              <div>
                <span>prefill</span>
                <b>{fmtSpeed(metrics?.prefillTokS)}</b>
                <small>tok/s</small>
              </div>
              <div>
                <span>TTFT</span>
                <b>{ttft != null ? ttft.toFixed(2) : '—'}</b>
                <small>s</small>
              </div>
            </div>
          </div>

          {spark ? (
            <svg className="acm-spark" viewBox="0 0 244 52" preserveAspectRatio="none" aria-hidden="true">
              <defs>
                <linearGradient id={sparkId} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="var(--acm-orange)" stopOpacity=".24" />
                  <stop offset="100%" stopColor="var(--acm-orange)" stopOpacity="0" />
                </linearGradient>
              </defs>
              <path className="acm-spark-area" d={spark.area} fill={`url(#${sparkId})`} />
              <path className="acm-spark-line" d={spark.line} />
              <circle cx={spark.last[0]} cy={spark.last[1]} r="2.2" />
            </svg>
          ) : (
            <div className="acm-empty">还没有采样</div>
          )}

          <div className="acm-line">
            <span>峰值 <b>{spark ? spark.peak.toFixed(1) : '—'}</b></span>
            <span>平均 <b>{spark ? spark.avg.toFixed(1) : '—'}</b></span>
            <span>已解码 <b>{fmtTok(totalDecoded)}</b> tok</span>
            <span className="sp">{metrics?.isProcessing ? '正在生成' : '未在生成'}</span>
          </div>
        </section>

        {/* GPU：利用率 / 温度 / 功耗 / 显存 */}
        <section className="acm-sec acm-sec--gpu">
          <div className="acm-sechead">
            <span className="acm-secname">GPU</span>
            <span className="acm-secdesc" title={sys?.gpuName}>{sys?.gpuName || '未检测到显卡'}</span>
            <span className="acm-secr">{pcieText || (sys ? 'local sample' : 'no data')}</span>
          </div>

          <div className="acm-hwrow">
            <div className="acm-hw">
              <span className="k">util</span>
              <div className="v orange">{fmtNum(gpuUtil)}<small>%</small></div>
            </div>
            <div className="acm-hw">
              <span className="k">junction</span>
              <div className="v teal">{fmtNum(gpuTemp)}<small>°C</small></div>
            </div>
            <div className="acm-hw">
              <span className="k">power</span>
              <div className="v orange">
                {fmtNum(powerDraw)}<small> W</small>
                {powerLimit != null && <em>/ {fmtNum(powerLimit)} W</em>}
              </div>
            </div>
          </div>

          <Meter pct={gpuUtil} color="var(--acm-orange)" />

          <div className="acm-res">
            <div className="acm-res-head">
              <span>VRAM</span>
              <b>{fmtGb(vramUsed)} / {fmtGb(vramTotal)} GiB</b>
            </div>
            <Meter pct={vramPct} ramp={VRAM_RAMP} />
          </div>

          {/* 功耗占比 / 显存总线：参考图 VRAM 下方那两条「moc 74%」「szyna pamięci 31%」 */}
          <div className="acm-res">
            <div className="acm-res-head">
              <span>power</span>
              <b>{powerPct != null ? `${powerPct.toFixed(0)}%` : '—'}</b>
            </div>
            <Meter pct={powerPct} color="var(--acm-orange)" />
          </div>

          <div className="acm-res">
            <div className="acm-res-head">
              <span>mem bus</span>
              <b>{memBusPct != null ? `${memBusPct.toFixed(0)}%` : '—'}</b>
            </div>
            <Meter pct={memBusPct} color="var(--acm-teal)" />
          </div>

          {/* 小字读数行：显存温度 / 风扇 / 核心与显存时钟。老驱动读不到就整行不出现 */}
          {hasGpuDetail && (
            <div className="acm-line">
              {memTemp != null && <span>mem <b>{memTemp}°</b></span>}
              {fanPct != null && <span>went. <b>{fmtNum(fanPct)}%</b></span>}
              {clkCore != null && <span>sclk <b>{fmtNum(clkCore)}</b></span>}
              {clkMem != null && <span>mclk <b>{fmtNum(clkMem)}</b></span>}
            </div>
          )}

          <div className="acm-line">
            <span>显存占用 <b>{vramPct != null ? `${vramPct.toFixed(0)}%` : '—'}</b></span>
            <span>采样 <b>{sys ? fmtClock(sys.lastUpdated) : '—'}</b></span>
            <span className="sp">{sys ? '每 2s' : '等待系统指标'}</span>
          </div>
        </section>

        {/* HOST：CPU / 内存 */}
        <section className="acm-sec acm-sec--host">
          <div className="acm-sechead">
            <span className="acm-secname">HOST</span>
            <span className="acm-secdesc">CPU / RAM</span>
            <span className="acm-secr">进程 {fmtNum(procCpu)}%</span>
          </div>

          <div className="acm-res">
            <div className="acm-res-head">
              <span>CPU</span>
              <b>{fmtNum(cpuPct)}%</b>
              {cpuSpeed != null && <em>{fmtNum(cpuSpeed)} MHz</em>}
            </div>
            <Meter pct={cpuPct} color="var(--acm-teal)" />
          </div>

          <div className="acm-res">
            <div className="acm-res-head">
              <span>RAM</span>
              <b>{fmtGb(ramUsed)} / {fmtGb(ramTotal)} GiB</b>
            </div>
            <Meter pct={ramPct} color="var(--acm-teal)" />
          </div>

          <div className="acm-line">
            <span>内存占用 <b>{ramPct != null ? `${ramPct.toFixed(0)}%` : '—'}</b></span>
            <span>模型进程 CPU <b>{fmtNum(procCpu)}%</b></span>
          </div>
        </section>

        {/* PROMPT：上下文构成 + 工具占用 */}
        <section className="acm-sec acm-sec--prompt">
          <div className="acm-sechead">
            <span className="acm-secname">PROMPT</span>
            <span className="acm-secdesc">上下文构成 · 估算</span>
            <span className="acm-secr">{activeCats} 类</span>
          </div>

          {displayTotal > 0 ? (
            <>
              <div className="acm-stack">
                {categories.map(c => (
                  <span
                    key={c.key}
                    style={{ width: `${windowPct(c.tokens)}%`, background: c.color }}
                    title={`${c.label}：${c.tokens.toLocaleString()} token（${windowPct(c.tokens).toFixed(0)}%）`}
                  />
                ))}
              </div>
              <div className="acm-legend">
                {categories.map(c => (
                  <div key={c.key} className="acm-leg">
                    <i style={{ background: c.color }} />
                    <b>{c.label}</b>
                    <u>{c.tokens.toLocaleString()}</u>
                    <em>{windowPct(c.tokens).toFixed(0)}%</em>
                  </div>
                ))}
              </div>
            </>
          ) : (
            <div className="acm-empty">暂无会话内容</div>
          )}

          {toolRows.length > 0 && (
            <div className="acm-sub">
              <div className="acm-subhead">
                <span>TOOLS</span>
                <input
                  className="acm-filter"
                  value={toolQuery}
                  onChange={e => setToolQuery(e.target.value)}
                  placeholder="过滤工具…"
                  aria-label="过滤工具"
                />
                {toolRows.length > TOOL_ROWS && !toolQuery && (
                  <button type="button" className="acm-more" onClick={() => setToolsExpanded(v => !v)}>
                    {toolsExpanded ? '收起' : '展开'}
                  </button>
                )}
              </div>
              <div className="acm-tools">
                {shownTools.map(([name, tok]) => (
                  <div key={name} className="acm-tool">
                    <b title={name}>{name}</b>
                    <span className="bar"><i style={{ width: `${toolMax > 0 ? (tok / toolMax) * 100 : 0}%` }} /></span>
                    <em>{tok.toLocaleString()}</em>
                    <s>{toolTotal > 0 ? `${((tok / toolTotal) * 100).toFixed(0)}%` : '0%'}</s>
                  </div>
                ))}
                {shownTools.length === 0 && <div className="acm-empty">没有匹配的工具</div>}
              </div>
            </div>
          )}
        </section>

        {/* TREND：最近若干轮的上下文增长 */}
        {growth && (
          <section className="acm-sec acm-sec--trend">
            <div className="acm-sechead">
              <span className="acm-secname">TREND</span>
              <span className="acm-secdesc">上下文增长 · 最近 {growth.vals.length} 轮</span>
              <span className="acm-secr">
                {growth.peakJump > 0 ? `峰值 +${fmtTok(growth.peakJump)}` : '平稳'}
              </span>
            </div>
            <div className="acm-gbars">
              {growth.vals.map((v, i) => (
                <div
                  key={i}
                  className={`acm-gbar${growth.peakJump > 0 && i === growth.peakIdx ? ' peak' : ''}`}
                  title={`第 ${growth.startRound + i} 轮 · ${v.toLocaleString()} token`}
                >
                  <i style={{ height: `${(v / Math.max(1, growth.vals[growth.vals.length - 1]!)) * 100}%` }} />
                </div>
              ))}
            </div>
            <div className="acm-gaxis">
              {growth.vals.map((_, i) => <span key={i}>{growth.startRound + i}</span>)}
            </div>
          </section>
        )}

        {/* COMPACT：压缩记录 */}
        <section className="acm-sec acm-sec--compact">
          <div className="acm-sechead">
            <span className="acm-secname">COMPACT</span>
            <span className="acm-secdesc">压缩记录</span>
            <span className="acm-secr">共 {compactions.length} 次</span>
          </div>
          {compactions.length === 0 ? (
            <div className="acm-empty">尚无压缩记录</div>
          ) : (
            <div className="acm-log">
              {compactions.map((r, i) => (
                <div className="acm-log-row" key={`${r.at}-${i}`}>
                  <span className="idx">#{i + 1}</span>
                  <span className="tm">{fmtClock(r.at)}</span>
                  <span className="rs">{COMPACT_REASON_LABEL[r.reason] ?? r.reason}</span>
                  <span className="chg">
                    {r.tokensBefore != null && r.tokensAfter != null
                      ? `${fmtTok(r.tokensBefore)} → ${fmtTok(r.tokensAfter)}`
                      : r.coveredCount > 0 ? `覆盖 ${r.coveredCount} 条` : '—'}
                  </span>
                  {r.ok ? <span className="ok">OK</span> : <span className="err" title={r.errorMessage}>FAIL</span>}
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* 页脚：与浮层 ctxp-meta 同一组元数据，位置固定在面板底部 */}
      <div className="acm-foot">
        <span>{modelName}</span>
        {template?.backendVersion && <span>引擎 {template.backendVersion}</span>}
        {template?.serverPort ? <span>端口 {template.serverPort}</span> : null}
        {requests > 0 && <span>请求 {requests}</span>}
        {cumTokens > 0 && <span>累计 {fmtTok(cumTokens)}</span>}
        <span className="sp">采样 {metrics ? fmtClock(metrics.lastUpdated) : '—'}</span>
      </div>
    </div>
  )
}
