/**
 * KPI 卡专用 ECharts 迷你折线图（实时滚动窗口）。
 *
 * 与聊天里的 EChartsCard 不同：这里直接吃数值数组，不走 JSON option 解析，
 * 专供「运行状态」四个实时指标卡。canvas renderer，体积走 echarts 全量包
 * （和 EChartsCanvas 共享同一份依赖，不额外增包）。
 *
 * 上游是 250ms 一帧的高频推送，所以这里的每个设计都是为了「不抖、不跳、不伸缩」：
 * - 固定 60 槽位横轴（60 × 250ms = 15s）：x 轴永远是 0..59，新点从右进、旧点向左流。
 *   点数恒定 → 曲线不会因为序列长短变化被横向挤压/拉伸。
 *   不足一窗时线性铺满整宽，避免短序列（如 TTFT 只留 12 点）缩在右端一小截。
 * - 更新动画 250ms + linear：与采样节奏同频，首尾无缝接续。cubicOut 会在下一次
 *   更新前「刹停」，观感就是一顿一顿的脉动。
 * - y 轴带迟滞：只有数据顶出边界才扩张、空白过半才回收，不再每帧重算 min/max
 *   （那会让整条线上下跳）。
 * - 因果 EMA 压毛刺，末端回填真实采样值，曲线右端与卡片大数字一致。
 * - 末端锚点圆点：给「当前值」一个视觉落点。
 */
import { useEffect, useRef } from 'react'
import * as echarts from 'echarts'
import { useThemeStore } from '../store/themeStore'

/** 固定窗口点数：60 × 250ms = 15s */
const WINDOW = 60

/** 从隐藏页切回来时，先空这么久再播生长动画（ms），等切页过渡稳定下来 */
const REVEAL_DELAY_MS = 250

/** 生长（擦除）动画本身的时长（ms）：擦除边界从左侧扫到右端的速度 */
const REVEAL_WIPE_MS = 1100

/** 横轴槽位恒为 0..59，用常量引用，避免每次 setOption 重建坐标轴 */
const SLOT_INDEX = Array.from({ length: WINDOW }, (_, i) => i)

type Props = {
  values?: number[]
  color: string
  height?: number
}

type AxisRange = { lo: number; hi: number }

function sanitize(values: number[] | undefined): number[] {
  const out: number[] = []
  for (const v of values ?? []) {
    if (typeof v === 'number' && isFinite(v)) out.push(v)
  }
  return out
}

/** 因果 EMA：只用过去点压毛刺；末端回填真实采样，避免曲线末端滞后于读数 */
function smoothCausal(raw: number[]): number[] {
  if (raw.length < 3) return raw.slice()
  const alpha = 0.55
  const out: number[] = []
  let prev = raw[0] ?? 0
  out.push(prev)
  for (let i = 1; i < raw.length; i++) {
    const v = raw[i] ?? prev
    prev += alpha * (v - prev)
    out.push(prev)
  }
  const last = raw[raw.length - 1]
  if (last !== undefined) out[out.length - 1] = last
  return out
}

/** y 轴自适应 + 迟滞：扩张即时、回收分步，避免每帧重算导致的上下跳动 */
function adaptRange(prev: AxisRange | null, dataMin: number, dataMax: number): AxisRange {
  if (!(dataMax > 0)) return prev ?? { lo: 0, hi: 1 }
  if (!prev) {
    const pad = Math.max((dataMax - dataMin) * 0.25, dataMax * 0.02, 1e-6)
    return { lo: dataMin - pad, hi: dataMax + pad }
  }
  const span = Math.max(prev.hi - prev.lo, 1e-6)
  let { lo, hi } = prev
  if (dataMax > hi) return { lo: Math.min(lo, dataMin - span * 0.06), hi: dataMax + span * 0.14 }
  if (dataMin < lo) return { lo: dataMin - span * 0.14, hi: Math.max(hi, dataMax + span * 0.06) }
  // 空白超过半幅才回收，一次收 16%：偶尔微调一次，而不是每帧抖一下
  if (hi - dataMax > span * 0.5) hi = dataMax + span * 0.16
  if (dataMin - lo > span * 0.5) lo = dataMin - span * 0.16
  return { lo, hi }
}

let colorProbe: HTMLCanvasElement | null = null
/** 展开 var(--x) 的多层嵌套（主题变量可能本身是 color-mix(in srgb, var(--silk-3) …)） */
function expandCssVars(value: string): string {
  let out = value
  for (let i = 0; i < 6 && /var\(/.test(out); i++) {
    out = out.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^)]*))?\)/g, (_, name: string, fallback?: string) => {
      const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
      return v || fallback?.trim() || '#888'
    })
  }
  return out.replace(/var\([^)]*\)/g, '#888')
}
/** ECharts 用 canvas，不认 CSS 变量 / color-mix / oklch；借 2D canvas 解析成 #rrggbb */
function resolveColor(color: string): string {
  if (typeof color !== 'string' || !color.trim()) return '#888'
  const css = expandCssVars(color.trim())
  if (!colorProbe) colorProbe = document.createElement('canvas')
  colorProbe.width = 1
  colorProbe.height = 1
  const ctx = colorProbe.getContext('2d', { willReadFrequently: true })
  if (!ctx) return '#888'
  const SENTINEL = '#123456'
  ctx.fillStyle = SENTINEL
  ctx.fillStyle = css
  // 无效色值会被 canvas 忽略，仍停在哨兵色上
  if (ctx.fillStyle === SENTINEL) return '#888'
  ctx.clearRect(0, 0, 1, 1)
  ctx.fillStyle = css
  ctx.fillRect(0, 0, 1, 1)
  try {
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data
    return `#${[r, g, b].map(v => v.toString(16).padStart(2, '0')).join('')}`
  } catch {
    return '#888'
  }
}
/** modifyAlpha 对不可解析颜色会返回 undefined，直接塞进 addColorStop 会抛 SyntaxError */
function withAlpha(color: string, alpha: number): string {
  return echarts.color.modifyAlpha(color, alpha) ?? color
}

/**
 * 左→右擦除式入场。
 *
 * 不用 ECharts 自带的入场动画：折线是「逐点绘制」，末端锚点却是独立 scatter 系列的
 * 「缩放淡入」，它一出现就停在终点、不跟着线走，看着像点先到了、线才慢慢追上来。
 * 改成在容器上做一次 clip 擦除，线 / 面积 / 锚点画在同一块画布上，一起被揭示，天然同步。
 */
function revealWithWipe(el: HTMLElement | null): Animation | null {
  if (!el) return null
  return el.animate(
    [{ clipPath: 'inset(0 100% 0 0)' }, { clipPath: 'inset(0 0% 0 0)' }],
    { duration: REVEAL_WIPE_MS, easing: 'cubic-bezier(.25,.8,.35,1)', fill: 'both' }
  )
}

export default function KpiSparkline({ values, color, height = 34 }: Props) {
  const elRef = useRef<HTMLDivElement | null>(null)
  const chartRef = useRef<echarts.EChartsType | null>(null)
  const isDark = useThemeStore((s) => s.theme === 'dark')
  // 本地满采样滚动窗口 + 上一帧上游长度：上游超长会 thin() 抽稀（长度骤减），
  // 直接用会让曲线周期性丢掉一半历史，所以这里自己维护窗口。
  const bufRef = useRef<number[]>([])
  const prevLenRef = useRef(0)
  const rangeRef = useRef<AxisRange | null>(null)
  const sigRef = useRef('')
  // 区分「首次挂载」和「主题切换重建」：前者要生长动画，后者不该重播
  const drawnRef = useRef(false)
  const instantRef = useRef(false)
  // 最近一次下发的 option：页面从 display:none 切回来时要拿它重播入场动画
  const optionRef = useRef<Parameters<echarts.EChartsType['setOption']>[0] | null>(null)
  // 上一帧容器宽度：0 → 非 0 说明是「从隐藏页切回来」，而不是普通缩放
  const lastWidthRef = useRef(-1)
  // 页面不可见 / 等待重播期间停止绘制：否则画布会留着旧曲线，切回来先闪一帧
  const hiddenRef = useRef(false)
  const revealTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const wipeRef = useRef<Animation | null>(null)

  // 创建 / 销毁实例（主题切换时重建，和 EChartsCanvas 同款）
  useEffect(() => {
    const el = elRef.current
    if (!el) return
    // 与 EChartsCanvas 同款：0 尺寸时先给临时可见尺寸再 init，避免
    // "Can't get DOM width or height" 警告刷屏（主题切换 / 隐藏页重建都会命中）。
    // init 后立刻清掉，ResizeObserver 会用真实尺寸 resize 修正。
    const zeroW = el.clientWidth === 0
    const zeroH = el.clientHeight === 0
    let chart: echarts.EChartsType
    try {
      // 0 尺寸时把临时宽高传进 opts：不再刷 "Can't get DOM width or height" 警告；
      // 隐藏页切回来时 ResizeObserver 会用真实宽高 resize 替换
      chart = echarts.init(el, isDark ? 'dark' : undefined, {
        renderer: 'canvas',
        ...(zeroW ? { width: 120 } : {}),
        ...(zeroH ? { height: 60 } : {}),
      })
    } catch {
      return
    }
    chartRef.current = chart
    // 主题切换只换实例，缓冲和轴区间保留（同一份数据），清签名强制重画一次。
    // 前提是 prevLenRef 仍与上游长度同步，所以下次 push 不会重复追加。
    sigRef.current = ''
    instantRef.current = drawnRef.current
    lastWidthRef.current = -1
    hiddenRef.current = false
    let frame = 0
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const w = el.clientWidth
        if (w === 0) {
          // 页面被 display:none 藏起来了（见 App.tsx 的 .view-page）：清空画布并停止绘制。
          // 不做这步的话，画布会留着上一轮的整条曲线，切回来时先闪一帧旧图。
          lastWidthRef.current = 0
          hiddenRef.current = true
          if (revealTimerRef.current) { clearTimeout(revealTimerRef.current); revealTimerRef.current = null }
          chart.clear()
          return
        }
        const wasHidden = lastWidthRef.current === 0
        lastWidthRef.current = w
        chart.resize({ width: w, height: el.clientHeight > 0 ? el.clientHeight : 60 })
        if (!wasHidden) return
        // 从隐藏页切回来：先保持空白，等页面稳定下来再播生长动画。
        // 立刻开播会和切页本身的过渡抢同一帧，观感还是「跳出来」。
        hiddenRef.current = true
        chart.clear()
        if (revealTimerRef.current) clearTimeout(revealTimerRef.current)
        revealTimerRef.current = setTimeout(() => {
          revealTimerRef.current = null
          hiddenRef.current = false
          const stored = optionRef.current
          if (!stored) return
          // 先按最终形状画好（关掉 ECharts 自带入场动画），再由擦除动画负责揭示
          chart.setOption({ ...stored, animation: false }, true)
          wipeRef.current?.cancel()
          wipeRef.current = revealWithWipe(el)
        }, REVEAL_DELAY_MS)
      })
    })
    ro.observe(el)
    return () => {
      ro.disconnect()
      cancelAnimationFrame(frame)
      if (revealTimerRef.current) { clearTimeout(revealTimerRef.current); revealTimerRef.current = null }
      wipeRef.current?.cancel()
      chart.dispose()
      chartRef.current = null
    }
  }, [isDark])

  useEffect(() => {
    const chart = chartRef.current
    if (!chart) return

    const raw = sanitize(values)
    const prevLen = prevLenRef.current
    let buf = bufRef.current

    if (raw.length === 0) {
      buf = []
    } else if (prevLen === 0 || raw.length <= 1) {
      // 首帧，或进程重启（累计计数器归零、序列被截断成 1 点）：按现有数据重建
      buf = raw.slice(-WINDOW)
    } else if (raw.length > prevLen) {
      // 正常推进：把新增的点补进本地窗口
      buf = buf.concat(raw.slice(prevLen)).slice(-WINDOW)
    } else if (raw.length < prevLen) {
      // 上游抽稀：新数组是旧序列的降采样，沿用本地满采样窗口，只在确实来了新采样时补点
      const last = raw[raw.length - 1]
      if (last !== undefined && last !== buf[buf.length - 1]) buf = buf.concat([last]).slice(-WINDOW)
    }
    prevLenRef.current = raw.length
    bufRef.current = buf

    // 固定 60 槽位：x 永远 0..59，只有 y 在动 —— 曲线不会被横向挤压/拉伸。
    // 不足一窗时线性铺满整宽（否则短序列会缩在右端一小截），够一窗后按 1:1 左流。
    const smoothed = smoothCausal(buf)
    const slots: (number | null)[] = new Array<number | null>(WINDOW).fill(null)
    if (smoothed.length === 1) {
      slots[WINDOW - 1] = Number((smoothed[0] ?? 0).toFixed(3))
    } else if (smoothed.length >= WINDOW) {
      const recent = smoothed.slice(-WINDOW)
      for (let i = 0; i < WINDOW; i++) {
        const v = recent[i]
        if (v !== undefined) slots[i] = Number(v.toFixed(3))
      }
    } else if (smoothed.length > 1) {
      const last = smoothed.length - 1
      for (let s = 0; s < WINDOW; s++) {
        const t = (s * last) / (WINDOW - 1)
        const i0 = Math.floor(t)
        const i1 = Math.min(last, i0 + 1)
        const a = smoothed[i0] ?? 0
        const b = smoothed[i1] ?? a
        slots[s] = Number((a + (b - a) * (t - i0)).toFixed(3))
      }
    }

    const range = adaptRange(
      rangeRef.current,
      buf.length ? Math.min(...buf) : 0,
      buf.length ? Math.max(...buf) : 0,
    )
    const lineColor = resolveColor(color)

    // 数据与轴都没变就不 setOption：空闲时上游仍每帧推一帧，重绘会让曲线无谓地动
    const sig = `${slots.join(',')}|${range.lo.toFixed(4)}|${range.hi.toFixed(4)}|${lineColor}`
    if (sig === sigRef.current) return
    sigRef.current = sig
    rangeRef.current = range

    let lastIdx = -1
    for (let i = slots.length - 1; i >= 0; i--) {
      if (slots[i] != null) { lastIdx = i; break }
    }
    const lastVal = lastIdx >= 0 ? slots[lastIdx] ?? null : null

    // 主题切换重建后的第一帧：直接以正确形状出现，不播「从零生长」
    const instant = instantRef.current
    instantRef.current = false
    // 首次画出真实数据的这一帧：交给擦除动画做入场（而不是 ECharts 自带的逐点绘制），
    // 这样末端锚点和线是一起被揭示的
    const firstDraw = !drawnRef.current && buf.length > 0

    const option: Parameters<echarts.EChartsType['setOption']>[0] = {
      backgroundColor: 'transparent',
      animation: !instant && !firstDraw,
      animationDuration: instant || firstDraw ? 0 : 600,  // 入场由擦除动画负责
      animationDurationUpdate: 250,    // 与 250ms 采样同频
      animationEasing: 'cubicOut',
      animationEasingUpdate: 'linear', // 线性才能首尾接续，不出现「减速后急停」
      grid: { left: 0, right: 3, top: 4, bottom: 3 },
      xAxis: {
        type: 'category',
        show: false,
        boundaryGap: false,
        data: SLOT_INDEX,
      },
      yAxis: {
        type: 'value',
        show: false,
        min: range.lo,
        max: range.hi,
      },
      series: [
        {
          type: 'line',
          data: slots,
          smooth: true,
          // 末端是极端值时（如 TTFT 从 12ms 跳到 3000ms），默认样条会在最后一段
          // 过冲到数据点上方，看起来就像「线已经上去了、点还在下面」。monotone
          // 约束掉过冲，线尾和锚点才对得上。
          smoothMonotone: 'x',
          symbol: 'none',
          connectNulls: false,
          silent: true,
          lineStyle: { width: 1.8, color: lineColor, cap: 'round' },
          areaStyle: {
            color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
              { offset: 0, color: withAlpha(lineColor, 0.3) },
              { offset: 1, color: withAlpha(lineColor, 0) },
            ]),
          },
          z: 2,
        },
        {
          // 末端锚点：给当前值一个视觉落点（无数据时不画）。
          // 它是独立系列，必须把动画参数显式对齐折线，否则两条系列各走各的时间线，
          // 大跳变时点会明显落后于线。
          type: 'scatter',
          data: lastVal === null ? [] : [[lastIdx, lastVal]],
          symbolSize: 5,
          silent: true,
          animation: !firstDraw && !instant,
          animationDuration: instant || firstDraw ? 0 : 600,
          animationDurationUpdate: 250,
          animationEasing: 'cubicOut',
          animationEasingUpdate: 'linear',
          animationDelay: 0,
          animationDelayUpdate: 0,
          itemStyle: {
            color: lineColor,
            shadowBlur: 6,
            shadowColor: withAlpha(lineColor, 0.55),
          },
          z: 3,
        },
      ],
    }
    optionRef.current = option
    drawnRef.current = true
    // 兜底：若容器已经不可见（display:none）而 ResizeObserver 没上报 0，
    // 这里也要停下来 —— 否则画布留着旧曲线，切回来先闪一帧
    const host = elRef.current
    if (host && host.clientWidth === 0) {
      if (!hiddenRef.current) chart.clear()   // 清掉旧曲线，避免切回来时闪一帧
      lastWidthRef.current = 0
      hiddenRef.current = true
    }
    // 页面不可见 / 正在等待重播：只更新 option，不画
    if (hiddenRef.current) return
    chart.setOption(option, { notMerge: false, lazyUpdate: true })
    if (firstDraw) {
      wipeRef.current?.cancel()
      wipeRef.current = revealWithWipe(host)
    }
  }, [values, color, isDark])

  return <div ref={elRef} style={{ width: '100%', height }} />
}
