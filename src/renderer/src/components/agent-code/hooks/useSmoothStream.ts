import { useEffect, useRef, useState } from 'react'
import { markdownSafeCut } from '../utils/markdownSafeCut'

interface SmoothStreamOptions {
  /** 是否处于流式态：true 匀速揭示；false 直通（立即显示全部并停掉揭示循环） */
  active: boolean
  /** 缓冲积压上限（字符）：超过则本帧全量追平，防止高吞吐时视觉滞后无限放大 */
  maxLagChars?: number
}

// 到达速率估计：按到达间隔指数加权；首段用「字符 / 0.08s」初始化
const INIT_GAP = 0.08
const ARRIVAL_TAU = 0.28
const INST_MIN = 12
const INST_MAX = 2400
const GAP_MIN = 0.016
const GAP_MAX = 0.35
// 批次间隔估计 + 目标缓冲：留约一个批次的产量，让两次到达之间也有字可放，画面不空窗
const BATCH_INIT = 0.065
const BATCH_EMA = 0.35
const DESIRED_MIN = 0.025
const DESIRED_MAX = 0.14
// 揭示速率平滑：快升慢降
const SPEED_UP_TAU = 0.065
const SPEED_DOWN_TAU = 0.14
// 停顿衰减：仅无积压时生效；揭示侧有 SPEED_FLOOR 兜底
const QUIET_AFTER = 0.2
const DECAY_TAU = 0.45
const RATE_FLOOR = 12
const SPEED_FLOOR = 16
// Markdown 安全揭示：未闭合片段按住超过该时长后释放，避免永久卡字
// （表格行 1.0s；行内代码/链接/强调 1.5s，正常流式期间一律等语法闭合）
const TABLE_HOLD_RELEASE_SECS = 1.0
const INLINE_HOLD_RELEASE_SECS = 1.5
// 主线程卡顿兜底：单帧间隔超过该值直接追平
const STALL_SNAP_SECS = 0.25
// 低功耗降级：连续慢帧后改为 ≤30Hz 直接出最新内容
const SLOW_FRAME_SECS = 1 / 30
const COALESCE_INTERVAL_MS = 1000 / 30

/**
 * 流式正文平滑揭示（打字机层）：到达与显示解耦。
 *
 * 背景：模型吐字（SSE token → IPC）天然不均匀——有时一帧挤进 4-5 个 token，
 * 有时 200ms 挤不出 1 个。直通渲染时「到达节奏 = 显示节奏」，到达抖动 1:1 映射
 * 成画面抖动，观感「一顿一顿」。
 *
 * 本层把到达与显示拆开：
 *   · 到达侧：新内容只写 targetRef（零渲染成本），突发再猛也不触发重渲染；
 *   · 显示侧：单一 rAF 循环每帧从缓冲取字上屏。到达速率按到达间隔指数加权估计，
 *     揭示速率用「目标缓冲 + 泄漏桶」贴住到达速率（快升慢降）：积压高于约一个批次的
 *     产量就加速追赶，低于则按积压比例减速 —— 慢速模型也能逐帧均匀吐字，快速模型
 *     尾字延迟有界；积压超过 maxLagChars 时本帧追平。
 * 流式结束（active=false）立即直通冲刷，终态与持久化内容严格一致。
 *
 * 揭示只推进浮点游标（posRef），上屏时 slice(0, floor(pos))：markstream 对「前缀增长」
 * 输入做节点级复用，单次更新成本与全文长度弱相关，与打字机节奏天然契合。
 */
export function useSmoothStream(target: string, { active, maxLagChars = 400 }: SmoothStreamOptions): string {
  const [shown, setShown] = useState(target)
  // 已揭示字符游标（浮点，target 的字符偏移）：上屏 = slice(0, floor(pos))，不持有第二份全文
  const posRef = useRef(target.length)
  // 已上屏的整数长度（避免每帧重复 setShown）
  const shownLenRef = useRef(target.length)
  // 到达速率估计（字符/秒）；0 = 尚无估计
  const rateRef = useRef(0)
  // 当前揭示速率（字符/秒）：快升慢降平滑后的值；0 = 尚未起步
  const speedRef = useRef(0)
  // 批次间隔估计（秒）：目标缓冲按它折算
  const batchDtRef = useRef(BATCH_INIT)
  const lastLenRef = useRef(target.length)
  // 上次观测到增量的时刻（ms）；0 = 本轮尚未收到增量
  const lastArrivalRef = useRef(0)
  // 连续慢帧计数 / 低功耗降级开关 / 上次降级上屏时刻
  const slowStreakRef = useRef(0)
  const coalesceRef = useRef(false)
  const lastEmitRef = useRef(0)
  // 到达侧只写 ref：任何帧内的新内容都不直接触发渲染
  const targetRef = useRef(target)
  targetRef.current = target

  // 直通态（流式结束/未激活）：渲染期同步追平（对齐 useFrameThrottledValue 的做法，
  // 不用 effect —— effect 晚一个 commit，流式结束瞬间会多闪一帧旧内容）
  if (!active && shown !== target) setShown(target)
  if (!active && posRef.current !== target.length) {
    posRef.current = target.length
    shownLenRef.current = target.length
  }

  useEffect(() => {
    if (!active) return
    // 每次进入流式态从干净状态起步：清掉上一轮/上一段残留的速率与到达时刻
    lastLenRef.current = targetRef.current.length
    posRef.current = Math.min(posRef.current, targetRef.current.length)
    shownLenRef.current = Math.floor(posRef.current)
    rateRef.current = 0
    speedRef.current = 0
    batchDtRef.current = BATCH_INIT
    lastArrivalRef.current = 0
    slowStreakRef.current = 0
    coalesceRef.current = false
    lastEmitRef.current = 0
    let raf = 0
    let last = performance.now()
    const tick = (t: number): void => {
      const rawDt = (t - last) / 1000
      const dt = Math.min(0.25, rawDt) // 帧间隔（秒）；后台标签页回来时限幅
      last = t
      const len = targetRef.current.length

      // 内容收缩（新一轮复用同一组件实例的防御分支）：偏移直接贴平并清空速率估计
      if (len < shownLenRef.current || len < posRef.current) {
        posRef.current = len
        shownLenRef.current = len
        lastLenRef.current = len
        rateRef.current = 0
        speedRef.current = 0
        batchDtRef.current = BATCH_INIT
        lastArrivalRef.current = 0
        setShown(targetRef.current)
        raf = requestAnimationFrame(tick)
        return
      }

      // 卡顿/后台回来（单帧间隔超阈值）：直接追平，不逐字补课
      if (rawDt > STALL_SNAP_SECS) {
        posRef.current = len
        shownLenRef.current = len
        speedRef.current = 0
        lastArrivalRef.current = 0
        setShown(targetRef.current)
        raf = requestAnimationFrame(tick)
        return
      }

      // ── 到达速率：按到达间隔指数加权；首段直接初始化 ──
      const grown = len - lastLenRef.current
      lastLenRef.current = len
      const lag = len - posRef.current
      if (grown > 0) {
        const first = lastArrivalRef.current === 0
        const gap = first ? INIT_GAP : Math.min(GAP_MAX, Math.max(GAP_MIN, (t - lastArrivalRef.current) / 1000))
        const inst = Math.min(INST_MAX, Math.max(INST_MIN, grown / gap))
        if (first) {
          rateRef.current = Math.min(420, Math.max(24, grown / INIT_GAP))
          batchDtRef.current = Math.max(DESIRED_MIN, Math.min(DESIRED_MAX, gap))
          // 首个增量直接上屏：首字不等待平滑层起步
          posRef.current = Math.min(len, posRef.current + grown)
        } else {
          rateRef.current += (inst - rateRef.current) * (1 - Math.exp(-gap / ARRIVAL_TAU))
          batchDtRef.current = batchDtRef.current * (1 - BATCH_EMA) + gap * BATCH_EMA
        }
        lastArrivalRef.current = t
      } else if (lag <= 0 && lastArrivalRef.current !== 0 && (t - lastArrivalRef.current) / 1000 > QUIET_AFTER) {
        // 仅无积压时衰减：有积压说明正该按原速率把缓冲排完，降速只会制造顿挫
        rateRef.current = Math.max(RATE_FLOOR, rateRef.current * Math.exp(-dt / DECAY_TAU))
      }

      // 连续慢帧（<30fps）→ 低功耗降级：≤30Hz 直接出最新内容，减少渲染次数
      if (rawDt > SLOW_FRAME_SECS) slowStreakRef.current++
      else slowStreakRef.current = 0
      if (slowStreakRef.current >= 3) coalesceRef.current = true

      // ── 本帧揭示：泄漏桶目标速率（积压高则加速，低则按比例减速）──
      if (lag > 0) {
        if (coalesceRef.current) {
          if (lastEmitRef.current === 0 || t - lastEmitRef.current >= COALESCE_INTERVAL_MS) {
            lastEmitRef.current = t
            posRef.current = len
            if (len > shownLenRef.current) {
              shownLenRef.current = len
              setShown(targetRef.current)
            }
          }
        } else {
          if (lag > maxLagChars) {
            posRef.current = len
          } else {
            const arrRate = Math.max(SPEED_FLOOR, rateRef.current)
            // 目标缓冲按「约三个批次」折算（下限 0.12s 产量）：留够缓冲，两次到达之间也有字可放
            const cDes = Math.max(1, rateRef.current * Math.min(0.5, Math.max(0.12, batchDtRef.current * 3)))
            const tau = Math.min(0.26, Math.max(0.075, batchDtRef.current * 1.45))
            const vTarget = lag >= cDes
              ? arrRate + (lag - cDes) / tau
              : Math.max(arrRate * (lag / cDes), SPEED_FLOOR)
            if (speedRef.current === 0) speedRef.current = vTarget
            else {
              const st = vTarget > speedRef.current ? SPEED_UP_TAU : SPEED_DOWN_TAU
              speedRef.current += (vTarget - speedRef.current) * (1 - Math.exp(-dt / st))
            }
            posRef.current = Math.min(len, posRef.current + speedRef.current * dt)
          }
          // Markdown 安全揭示：未闭合语法（行内代码/链接/强调/表格行）先按住，等语法闭合再整段上屏；
          // 游标继续前进不回收，到达安静超时后释放被按住的片段，避免永久卡字
          const text = targetRef.current
          const quiet = lastArrivalRef.current === 0 ? 0 : (t - lastArrivalRef.current) / 1000
          const allowTable = quiet > TABLE_HOLD_RELEASE_SECS
          const allowInline = quiet > INLINE_HOLD_RELEASE_SECS
          const candidate = Math.min(len, Math.floor(posRef.current))
          const safe = Math.max(shownLenRef.current, markdownSafeCut(text, candidate, allowTable, allowInline))
          if (safe > shownLenRef.current) {
            shownLenRef.current = safe
            setShown(text.slice(0, safe))
          }
        }
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [active, maxLagChars])

  return shown
}
