// ╔══════════════════════════════════════════════════════════════════════════════╗
// ║ 区域：agent-message —— 消息流渲染（顶栏指标 / 用户气泡 / 思考链 / 流式正文）  ║
// ╚══════════════════════════════════════════════════════════════════════════════╝
// 搬移自 AgentCodeView.tsx 的「Markdown 渲染」区域与「模块级 UI 子组件」区域中的
// 消息渲染部分（ThinkBlock 家族 / StreamingContent / AgentMessageRow 等）。
// 逻辑与注释均未改动，仅补齐 import。
//
// 对外导出：AgentTopBarCtx、AgentPrefillBar、AgentMarkdown、UserMessageEntry、
//           ThinkBlock、HistorySummaryBubble、StreamingBadge、StreamingMarkdown、
//           StreamingContent、TopbarBtn、AniIconButton、renderSegmentsFor、
//           stoppedBadge、AgentMessageRow

import React, { useState, useMemo, useRef, useEffect, useLayoutEffect, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { Brain } from 'lucide-react'
// 消息行操作按钮全部走动态图标（包内图标自带 hover 动画，无需 ref 触发）
import { ChevronRightIcon, CircleStopIcon, FileTextIcon, RefreshCwIcon, CopyIcon, CheckIcon, Volume2Icon, PlayIcon, Trash2Icon } from '@animateicons/react/lucide'
import { useStore } from '../../../store/useStore'
import { useCollapseAnimation, COLLAPSE_DURATION_MS } from '../../../utils/useCollapseAnimation'
import { useSmoothStream } from '../hooks/useSmoothStream'
import { ThinkTextContent } from './ThinkTextContent'
import { AttachmentTextPreview } from './AttachmentTextPreview'
import { UserMessageFullText } from './UserMessageFullText'
import { ImagePill } from '../utils/ImagePill'
import { CHIP_ICON, claimChipTip, type ChipKind } from '../agent-input/RichInput'
import { splitByImageMarkers } from '../utils/imageMarker'
import { Markdown, renderPlainTextMath } from '../../../markdown/markstream'
import { MermaidCard, parseContentToBlocks } from '../../../mermaid'
import { ChartCard } from '../../../recharts'
import { SvgCard } from '../../../svg/SvgCard'
import { EChartsCard } from '../../../echarts/EChartsCard'
import { VegaLiteCard } from '../../../vegalite/VegaLiteCard'
import CodeBlock from '../../CodeBlock'
import { ToolCallGroup, FileChangeSummary } from '../agent-tools'
import { fmtCompactTok, fmtThinkDur, formatDuration } from '../utils/format'
import type { AgentMsgRowActions, RenderSegmentsOpts, AniIconHandle } from '../types'
import type { AgentMessage, Attachment } from '../../../../../shared/types'
import { useBubbleTip } from '../../useBubbleTip'

// 正文出现后需稳定这么久才算「开始写答案」，见 ThinkBlock 里的 answerSettled。
// 取值要大于「模型写一句就去调工具」的间隔（通常一两百毫秒），又小到用户察觉不到延迟。
const ANSWER_SETTLE_MS = 500

// ── 共享 ResizeObserver ──
// 用户消息的「是否被截断」要随宽度变化重量：原实现每条消息各建一个 ResizeObserver，
// 长会话里观察者数量与消息数同阶。收敛为「一个观察者 + WeakMap 回调」，数量与消息数无关。
const resizeCallbacks = new WeakMap<Element, () => void>()
let sharedResizeObserver: ResizeObserver | null = null
function observeResize(el: Element, cb: () => void): () => void {
  if (!sharedResizeObserver) {
    sharedResizeObserver = new ResizeObserver(entries => {
      for (const entry of entries) resizeCallbacks.get(entry.target)?.()
    })
  }
  resizeCallbacks.set(el, cb)
  sharedResizeObserver.observe(el)
  return () => {
    resizeCallbacks.delete(el)
    sharedResizeObserver?.unobserve(el)
  }
}

// ── 顶栏指标隔离组件：自订阅 modelMetrics，避免主进程每 2s 广播指标时
//    触发整个工作台全量重渲染（原实现直接在 AgentCodeView 订阅整棵 modelMetrics 树）──
export const AgentTopBarCtx = React.memo(function AgentTopBarCtx({
  active,
  onToggle,
  btnRef,
}: {
  active: boolean
  onToggle: () => void
  btnRef: React.RefObject<HTMLButtonElement | null>
}) {
  const metrics = useStore(s => {
    const rc = s.cards.find(c => c.status === 'running')
    return rc ? s.modelMetrics[rc.template.id] : undefined
  })
  const ctxNCtx = metrics?.nCtx || 0
  const ctxUsed = metrics?.nPromptTokens || 0
  const ctxPct = ctxNCtx > 0 ? Math.min(100, (ctxUsed / ctxNCtx) * 100) : 0
  const ctxWarning = ctxPct >= 80
  const ctxNoModel = !metrics
  return (
    <button
      ref={btnRef}
      className={`agent-ctx-inline ${ctxWarning ? 'warn' : ''} ${active ? 'active' : ''}`}
      onClick={onToggle}
    >
      <span className="agent-ctx-inline-bar">
        <span className="agent-ctx-inline-fill" style={{ width: `${ctxPct}%` }} />
        <span className="agent-ctx-inline-mark" />
      </span>
      <span className="agent-ctx-inline-pct">{ctxNoModel ? '—' : `${ctxPct.toFixed(0)}%`}</span>
      {!ctxNoModel && (
        <span className="agent-ctx-inline-tokens">{`${fmtCompactTok(ctxUsed)}/${fmtCompactTok(ctxNCtx)}`}</span>
      )}
    </button>
  )
})

// ── 预填充进度：波形声纹 ──────────────────────────────────────────────────
// 两层几何完全相同的柱阵叠在一起：底层是未完成的浅色柱，顶层是已完成的深色柱，
// 顶层用 mask 横向裁出进度边界 —— 两层根数、间距一致，所以边界处严丝合缝。
// 柱子起伏是纯 CSS 动画（每根错开 55ms 负延迟），不进 JS：
// 每帧只写一个 mask 百分比和一个数字，开销极小。
// 宽度交给 flex:1 吃掉工具行中间那段空白（左侧按钮组与右侧控件组之间），
// 因此不占额外高度、不改动输入框原有布局。
//
// ⚠️ 临时预览开关：置 true 时无论有没有模型在跑都强制显示，并本地跑一条循环动画，
//    方便不启动模型就直接看动态效果；看完改回 false 即恢复「仅在预填充进行中显示」。
const PREFILL_PREVIEW = false
/** 预览动画一圈的时长（ms）：前 85% 从 0 走到 98%，余下停在 98% 一瞬再回零 */
const PREFILL_PREVIEW_MS = 2400
/** 柱子根数：固定根数 + space-between，宽度自适应，两层必然对齐 */
const PREFILL_WAVE_BARS = 44
/** 相邻柱子的动画负延迟步长（ms）：越小波纹越平缓 */
const PREFILL_WAVE_STEP_MS = 55

// 柱阵行抽成 memo：mask 每帧都在变，但这层没有任何 props，可以完全跳过重渲染。
const PrefillWaveRow = React.memo(function PrefillWaveRow({ on }: { on?: boolean }) {
  return (
    <span className={`agent-prefill-wave-row${on ? ' agent-prefill-wave-row--on' : ''}`}>
      {Array.from({ length: PREFILL_WAVE_BARS }, (_, i) => (
        <i key={i} className="agent-prefill-wave-bar" style={{ animationDelay: `${-i * PREFILL_WAVE_STEP_MS}ms` }} />
      ))}
    </span>
  )
})

export const AgentPrefillBar = React.memo(function AgentPrefillBar() {
  const realProgress = useStore(s => {
    const rc = s.cards.find(c => c.status === 'running')
    return rc ? (s.modelMetrics[rc.template.id]?.prefillProgress ?? null) : null
  })
  const active = PREFILL_PREVIEW || (realProgress !== null && realProgress < 1)

  // 真实值放 ref：rAF 每帧读最新值即可，effect 不必因它重建
  //（重建会把 cur 打回 0，动画每来一个指标就闪一下）。
  const realRef = useRef<number | null>(null)
  realRef.current = realProgress

  const [shown, setShown] = useState(0)
  useEffect(() => {
    if (!active) return
    let raf = 0
    let cur = 0
    const t0 = performance.now()
    const step = (now: number) => {
      if (PREFILL_PREVIEW) {
        // 预览：本地循环，0 → 98% 走完停一瞬再回零。
        // 不走到 100% 是因为 progress >= 1 会 return null 把整条藏掉，预览时反而看不见。
        const t = ((now - t0) % PREFILL_PREVIEW_MS) / PREFILL_PREVIEW_MS
        cur = t < 0.85 ? (t / 0.85) * 0.98 : 0.98
      } else {
        // 真实：后端按块上报，直接跟值会一跳一跳，这里指数逼近把台阶抹平。
        // mask 里的渐变无法用 CSS transition 插值，所以平滑只能自己做。
        const target = realRef.current ?? 0
        cur = Math.abs(target - cur) < 0.002 ? target : cur + (target - cur) * 0.16
      }
      setShown(cur)
      raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
    return () => cancelAnimationFrame(raf)
  }, [active])

  if (!active) return null
  const pct = Math.max(0, Math.min(1, shown)) * 100
  const mask = `linear-gradient(90deg, #000 0 ${pct}%, transparent ${pct}%)`
  return (
    <div className="agent-prefill" title="正在预填充上下文…">
      <span className="agent-prefill-wave" aria-hidden="true">
        <PrefillWaveRow />
        <span className="agent-prefill-wave-clip" style={{ maskImage: mask, WebkitMaskImage: mask }}>
          <PrefillWaveRow on />
        </span>
      </span>
      <span className="agent-prefill-pct">{pct.toFixed(0)}%</span>
    </div>
  )
})

// 完成态正文：final=true 收敛，代码块一次性高亮，mermaid 渲染成图表
export const AgentMarkdown = React.memo(function AgentMarkdown({ content }: { content: string }) {
  return <Markdown content={content} final variant="agent" />
})

// ── 用户消息气泡：纯文本渲染 + 超长限高淡出 ──────────────────────────────
// 用户输入一律按普通字符串显示：不走 Markdown（rehype-raw/sanitize 管线会把
// <LineChart> 这类自定义标签剥成空白）、不渲染 HTML/SVG/图表组件、不套代码块
// 框、不做语法高亮。{text} 文本插值天然转义，`<`、```、反引号都原样可见，
// 任何内容都不会「显示成空白」。pre-wrap 保留换行/空格/缩进，代码结构不乱；
// 字体吃 --font，跟随「设置 › 界面字体」预设，与输入框、模型正文同一套；
// 超长行自动换行不撑破气泡。
// 图片胶囊排在正文之前、与文字同处一行：`[图] 文字`。
// 超长消息显示限制：露前 5 行（行数改 styles/agent-code.css 的 --user-msg-lines），最后一行
// 由实到虚平滑淡出，不写任何提示文字；被截到的那条可点 → 正中弹窗看全文（.msg-full）。
// 复制按钮与发给模型的内容始终是完整原文。

/** 气泡里的折叠块：默认只显示标签，点一下原地展开成原文（再点收起）。
    纯展示组件——正文已经发给模型了，这里只影响"看得见多少"。 */
/** 气泡里的胶囊：点一下把这段内容开在**右侧预览区**（不是就地展开，也不是输入框那套编辑弹窗）。
    悬停弹自定义预览卡（复用输入框胶囊的 .chat-inline-chip-tip 样式）显示引用/折叠/代码内容——
    取代原先的原生 title 提示（原生框样式突兀且挡内容）；点击与悬停互不影响。 */
function SentChip({ label, text, kind, onOpen }: {
  label: string
  text: string
  kind: ChipKind
  onOpen?: (label: string, text: string) => void
}) {
  // 引用块的正文是 `> 逐行`（发给模型的样子），给人看时去掉前缀
  const shown = kind === 'quote' ? text.replace(/^> ?/gm, '') : text
  const [tipRect, setTipRect] = useState<DOMRect | null>(null)
  // 悬停桥：离开胶囊延迟关（鼠标可移进卡里滚动阅读），进卡取消，离卡立即关。
  // 只有内容可滚动的卡才延迟关——短内容卡立即关，跨胶囊快速移动不会短暂重叠。
  const tipCloseRef = useRef<number | null>(null)
  const tipCardRef = useRef<HTMLDivElement>(null)
  const closeTip = useCallback(() => setTipRect(null), [])
  return (
    <>
      <span
        className="user-msg-chip"
        data-kind={kind}
        role="button"
        tabIndex={0}
        onMouseEnter={e => {
          if (tipCloseRef.current) { clearTimeout(tipCloseRef.current); tipCloseRef.current = null }
          setTipRect(e.currentTarget.getBoundingClientRect())
          claimChipTip(closeTip)
        }}
        onMouseLeave={() => {
          if (tipCloseRef.current) clearTimeout(tipCloseRef.current)
          const card = tipCardRef.current
          if (card && card.scrollHeight > card.clientHeight + 1) {
            tipCloseRef.current = window.setTimeout(() => { tipCloseRef.current = null; closeTip() }, 150)
          } else {
            closeTip()
          }
        }}
        onClick={() => { setTipRect(null); onOpen?.(label, shown) }}
        onKeyDown={e => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen?.(label, shown) }
        }}
      >
        <span className="user-msg-chip-icon" dangerouslySetInnerHTML={{ __html: CHIP_ICON[kind] }} />
        {label}
      </span>
      {tipRect && createPortal(
        <div
          ref={tipCardRef}
          className="chat-inline-chip-tip chat-msg-markdown"
          style={{ left: Math.max(8, Math.min(tipRect.left, window.innerWidth - 380)), top: tipRect.top - 8 }}
          onMouseEnter={() => {
            if (tipCloseRef.current) { clearTimeout(tipCloseRef.current); tipCloseRef.current = null }
          }}
          onMouseLeave={() => { tipCloseRef.current = null; closeTip() }}
        >
          <Markdown content={shown} final variant="agent" />
        </div>,
        document.body,
      )}
    </>
  )
}

export const UserMessageEntry = React.memo(function UserMessageEntry({ content, attachments, chipRanges, onOpenImage, onOpenText }: {
  content: string
  attachments?: Attachment[]
  /** 内联胶囊在 content 里的字符区间（折叠/代码两类）：气泡里显示成胶囊 */
  chipRanges?: { start: number; end: number; label: string; kind: string }[]
  /** 点胶囊：把这段内容开在右侧预览区 */
  onOpenText?: (label: string, text: string) => void
  /** 点图片胶囊开右侧预览：有磁盘路径的读原文件，只有内存图的用 dataUrl 建标签。
   *  走哪条路由外层判定（见 AgentCodeViewLayout 的 previewImageAttachment）。 */
  onOpenImage?: (a: Attachment) => void
}) {
  // 全文弹窗：只有被截断的长消息才打得开
  const [fullOpen, setFullOpen] = useState(false)
  // 文件附件（PDF / DOCX / txt / 代码…）点开看抽取文本——即模型真正读到的那段
  const [previewAtt, setPreviewAtt] = useState<Attachment | null>(null)
  const images = useMemo(
    () => (attachments ?? []).filter(a => a.type === 'image' && (a.fullDataUrl || a.dataUrl)),
    [attachments]
  )
  const files = useMemo(
    () => (attachments ?? []).filter(a => a.type === 'file'),
    [attachments]
  )
  const srcOf = (a: Attachment) => a.dataUrl || a.fullDataUrl || ''
  // 原生 title 换自定义气泡（与导航栏同款，见 useBubbleTip；return 里放一次 {tipNode}）
  const { tipHandlers: tip, tipNode } = useBubbleTip()
  // 点胶囊开右侧预览。此前这里要求 a.path 存在才挂 onClick——于是从剪贴板粘贴、
  // 或从浏览器 / 看图软件拖进来的图（取不到磁盘路径）只能悬停看小图，点它毫无反应。
  // 现在只要外层给了回调就挂上：有路径读原文件，没路径用内存里的 dataUrl 建预览标签。
  const openOf = (a: Attachment) => (onOpenImage ? () => onOpenImage(a) : undefined)
  const text = typeof content === 'string' ? content : String(content ?? '')
  // 正文与图片分开：旧消息的正文里带着行内记号（`图片:名`），这里把记号摘掉、对应图片认领出来；
  // 没有对应附件的记号原样留作文字，不吞字。同名多张按出现顺序一一对应（命中即消费）。
  // 认领到的图片与没被认领的图片合并成一行，排在正文之前——与输入框「胶囊在上、文字在下」同一顺序。
  const { bodyText, bodyImages } = useMemo(() => {
    const pool = [...images]
    const taken: Attachment[] = []
    let out = ''
    for (const s of splitByImageMarkers(text)) {
      if (s.kind === 'text') { out += s.text; continue }
      const at = pool.findIndex(a => (a.marker ? a.marker === s.raw : a.name === s.name))
      if (at < 0) { out += s.raw; continue }
      taken.push(pool.splice(at, 1)[0]!)
    }
    return { bodyText: out, bodyImages: [...taken, ...pool] }
  }, [text, images])
  // 图片胶囊与正文排在同一行，胶囊在文字之前：`[图] 文字`。
  // 胶囊本身是 inline-flex 的 span（.agent-img-pill 的 vertical-align 就是按行内基线调过的），
  // 直接作为 .user-plain-text 的行内子节点排进去即可——绝不能再套一层 div/flex 容器：
  // 一旦成了块级盒子，它就会把文字挤到下一行，变成上下两行。
  // 胶囊与文字之间补一个空格（正文里本来就以空格分词），文字换行时后续行自然从左边起排。
  // 按胶囊区间把正文切成「文本段 / 折叠块」交替。bodyText 与 text 不一致说明
  // 摘过旧的图片行内记号，偏移已不可信 → 退回整段纯文本。
  const bodySegments = useMemo(() => {
    if (!chipRanges?.length || bodyText !== text) return null
    // 零长区间 = 图片/文件的插入点（正文里没有字符，靠 label 认领附件）
    const sorted = [...chipRanges].filter(r => r.start >= 0 && r.end <= bodyText.length && r.end >= r.start)
      .sort((a, b) => a.start - b.start)
    if (sorted.length === 0) return null
    const imgPool = [...bodyImages]
    const filePool = [...files]
    type Seg =
      | { kind: 'text'; text: string }
      | { kind: 'chip'; label: string; text: string; chipKind: ChipKind }
      | { kind: 'image'; att: Attachment }
      | { kind: 'file'; att: Attachment }
    const segs: Seg[] = []
    let cur = 0
    for (const r of sorted) {
      if (r.start < cur) continue
      if (r.start > cur) segs.push({ kind: 'text', text: bodyText.slice(cur, r.start) })
      if (r.end > r.start) {
        segs.push({ kind: 'chip', label: r.label, text: bodyText.slice(r.start, r.end), chipKind: (r.kind as ChipKind) ?? 'fold' })
      } else if (r.kind === 'image') {
        const at = imgPool.findIndex(a => a.name === r.label)
        if (at >= 0) segs.push({ kind: 'image', att: imgPool.splice(at, 1)[0]! })
      } else if (r.kind === 'file') {
        const at = filePool.findIndex(a => a.name === r.label)
        if (at >= 0) segs.push({ kind: 'file', att: filePool.splice(at, 1)[0]! })
      }
      cur = r.end
    }
    if (cur < bodyText.length) segs.push({ kind: 'text', text: bodyText.slice(cur) })
    // 池里剩下的（旧消息 / 名字对不上）仍按老样子排在正文前
    return { segs, restImages: imgPool, restFiles: filePool }
  }, [bodyText, text, chipRanges, bodyImages, files])
  const restImages = bodySegments ? bodySegments.restImages : bodyImages
  const bodyInner = (
    <>
      {restImages.map((a, i) => (
        <ImagePill key={`img-${a.name}-${i}`} name={a.name} src={srcOf(a)} onClick={openOf(a)} />
      ))}
      {restImages.length > 0 && bodyText ? ' ' : null}
      {bodySegments
        ? bodySegments.segs.map((seg, i) => {
          if (seg.kind === 'text') return <React.Fragment key={`t-${i}`}>{renderPlainTextMath(seg.text)}</React.Fragment>
          if (seg.kind === 'image') {
            return <ImagePill key={`img-${i}`} name={seg.att.name} src={srcOf(seg.att)} onClick={openOf(seg.att)} />
          }
          if (seg.kind === 'file') {
            return (
              <button type="button" key={`f-${i}`} className="user-msg-file user-msg-file--inline" onClick={() => setPreviewAtt(seg.att)}>
                <FileTextIcon size={12} />
                <span className="user-msg-file-name">{seg.att.name}</span>
              </button>
            )
          }
          return <SentChip key={`chip-${i}`} label={seg.label} text={seg.text} kind={seg.chipKind} onOpen={onOpenText} />
        })
        : renderPlainTextMath(bodyText)}
    </>
  )
  const restFiles = bodySegments ? bodySegments.restFiles : files
  const fileNode = restFiles.length > 0 ? (
    <div className="user-msg-files">
      {restFiles.map((a, i) => (
        <button
          type="button"
          key={`${a.name}-${i}`}
          className="user-msg-file"
          {...tip(`${a.name}（点击预览抽取到的文本）`)}
          onClick={() => setPreviewAtt(a)}
        >
          <FileTextIcon size={12} />
          <span className="user-msg-file-name">{a.name}</span>
        </button>
      ))}
    </div>
  ) : null
  // 附件区统一出口：文件卡片 + 附件文本浮层。
  // 图片已并进气泡正文（正文之前独占一行），所以这里不再有图片块；
  // 图片胶囊悬停看预览卡，带磁盘路径的还能点开右侧「预览」工作区看原图。
  const attachmentNode = files.length > 0 || previewAtt ? (
    <>
      {fileNode}
      {previewAtt && <AttachmentTextPreview att={previewAtt} onClose={() => setPreviewAtt(null)} />}
    </>
  ) : null
  // 正文始终照常排完整段，只被 CSS 的 max-height 裁掉一截；量高判断「确实被裁到了」
  // 才追加淡出并可点（短消息既不淡出也点不开）
  const bodyRef = useRef<HTMLDivElement>(null)
  const [clamped, setClamped] = useState(false)
  useLayoutEffect(() => {
    const el = bodyRef.current
    if (!el) return
    const measure = () => setClamped(el.scrollHeight - el.clientHeight > 1)
    measure()
    // 会话栏拖宽、窗口缩放都会让正文重新折行、改变总高：重量一次，
    // 否则会出现「文字被裁掉却点不开」的消息
    return observeResize(el, measure)
  }, [bodyText])
  // 选正文不算点开：拖出选区后浏览器仍会在 mouseup 之后补发一次 click，那次放过
  const openFull = (e: React.MouseEvent) => {
    if (window.getSelection()?.isCollapsed === false) return
    e.stopPropagation()
    setFullOpen(true)
  }
  return (
    <>
    {tipNode}
    {/* 既没文字也没图片时不渲染空气泡；只有图片（正文被摘空）时照常成泡 */}
    {bodyText.trim() || bodyImages.length > 0 ? (
      <div
        className={`chat-msg-bubble chat-msg-markdown${clamped ? ' user-msg-clamped' : ''}`}
        onClick={clamped ? openFull : undefined}
        {...(clamped ? {
          // 被截断时这层 div 是可点击的交互元素，必须键盘可达（与工具卡头部同一套补齐方式）
          role: 'button',
          tabIndex: 0,
          'aria-label': '查看完整内容',
          onKeyDown: (e: React.KeyboardEvent) => {
            if (e.target !== e.currentTarget) return
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setFullOpen(true) }
          },
          ...tip('点击查看完整内容')
        } : {})}
      >
        <div ref={bodyRef} className="user-plain-text">{bodyInner}</div>
      </div>
    ) : null}
    {attachmentNode}
    {fullOpen && <UserMessageFullText text={bodyText} onClose={() => setFullOpen(false)} />}
    </>
  )
})


// ── 思考链（reasoning）解析：把含 <think>/<thinking> 的内容拆成「思考 / 正文」片段 ──
export type ContentSegment = { type: 'text'; value: string } | { type: 'think'; value: string; closed: boolean }
// 两种标签都要认：markstream 把 <thinking> 注册成了可信自定义标签（部分模型模板用长标签），
// 若这里只认 <think>，长标签模型的思考会被当成正文——界面能显示，时间线却切不开。
const THINK_OPEN_RE = /<think(?:ing)?(?:\s[^>]*)?>/i
const THINK_CLOSE_RE = /<\/(?:think(?:ing)?)>/i
export function parseThinkSegments(content: string): ContentSegment[] {
  const segments: ContentSegment[] = []
  let rest = content
  while (rest.length > 0) {
    const open = THINK_OPEN_RE.exec(rest)
    if (!open) {
      if (rest.trim()) segments.push({ type: 'text', value: rest })
      break
    }
    if (open.index > 0 && rest.slice(0, open.index).trim()) {
      segments.push({ type: 'text', value: rest.slice(0, open.index) })
    }
    rest = rest.slice(open.index + open[0].length)
    const close = THINK_CLOSE_RE.exec(rest)
    if (!close) {
      segments.push({ type: 'think', value: rest, closed: false })
      break
    }
    segments.push({ type: 'think', value: rest.slice(0, close.index), closed: true })
    rest = rest.slice(close.index + close[0].length)
  }
  return segments
}

// ── segments 时间线（pi 模式）──
// 时间线切分在 runPiTurn 内实时构建（appendTextDelta/buildSegs）：
// 思考/正文增量按 <think> 边界切段、工具声明切段，事件到达顺序即真实时间线。
// 渲染见 renderSegmentsFor：一级标题常驻；链内按时间线分批，过程正文拆到链外以正文气泡渲染，
// 仅最终正文段独立成泡。

// 思考块渲染节流间隔（与正文流式落盘节奏 ~30ms 同频）。
// 此前 120ms（8fps）在思考吐字快时每 120ms 跳一大块文字（4-5 个 token），观感「一顿一顿」；
// StreamingThinkText 逐行渲染后每次更新的重绘成本只有一行，40ms（25fps）完全撑得住。
const THINK_THROTTLE_MS = 40
// MIN_EXEC_DISPLAY_MS 已抽至 agent-code/utils/constants.ts（Agent 循环与消息区共用）

// previewLineNoFromTarget 已抽至 agent-code/utils/dom.ts（预览区与消息区共用）

/* ── 像素网格（chevron 波前，Drive 变体）──
   思考状态的统一视觉：首 token 前（ThinkBlock pending 态）与思考块的
   「思考中」头部共用，保证等待窗口到思考流式的视觉全程一致，
   无切换突兀感。650ms 周期短于 720ms 扫过总长，两个波前在飞行。 */
const LOADER_CHEVRON = Array.from({ length: 9 }, (_, i) => {
  const r = Math.floor(i / 3), c = i % 3
  return (c + Math.abs(r - 1)) * 90
})

const ThinkGrid = React.memo(function ThinkGrid() {
  return (
    <span aria-hidden className="agent-think-grid">
      {LOADER_CHEVRON.map((d, i) => (
        <span key={i} className="agent-think-cell" style={{ animationDelay: `${d}ms` }} />
      ))}
    </span>
  )
})

// 思考链内的元素（按模型真实时间线排列）：思考续段文本 / 工具卡组 / 过程正文段。
// 供 ThinkBlock 渲染：一级标题常驻最上方，链内元素按时间线分批——连续的「思考 + 工具」
// 收成一个二级标题块（批），过程正文段则拆到链外、以普通正文气泡独立渲染，
// 因此正文会把链切成多段、形成多个二级标题；仅最终正文段留在末尾独立成泡。
// streaming：该思考续段正在流式生长（恢复思考场景，位于 items 而非 value）。
// segKey：链内元素的稳定身份，只随「是哪一段」变，不随它在 items 里的位置变。
// 用源段序号（liveSegs 只追加不插入，下标即身份）；工具组用首个工具 id，这样尾部实时
// 工具卡转成正式工具段时 key 不变、不重挂。少了这层身份，items 只能用数组下标当 key，
// 一段正文被追认为过程正文插进中间位置时，它后面所有折叠块会整批卸载重挂（闪的来源）。
type ThinkChainItem =
  | { kind: 'think'; segKey: string; content: string; durationMs?: number; streaming?: boolean }
  | { kind: 'tools'; segKey: string; toolCalls: NonNullable<AgentMessage['toolCalls']>; durationMs?: number }
  // live：该正文段仍在流式生长（时间线最后一段），用轻量流式管线渲染
  | { kind: 'text'; segKey: string; content: string; live?: boolean }

// ── 批（Batch）：思考链内部的组织单位 ──────────────────────────────────────
// 一段连续的「思考段 + 工具段」合并为一个批，批与批之间由过程正文段切开。
// 批头即「二级标题」：只显示计数（有工具 →「N 次工具调用 · 1.8s」，纯思考 →「N 次思考」），
// 点开才是批内时间线。thinkCount = 批内思考段数，toolCount = 批内工具调用总数。
// active：该批之后尚未出现过程正文段、且整轮仍在流式 → 默认展开；否则默认收起
// （「跑着的批展开、跑完的批收成一行」，批结束的判据就是其后出现了过程正文）。
type BatchItem = Extract<ThinkChainItem, { kind: 'think' | 'tools' }>

type ChainEntry =
  | { kind: 'batch'; segKey: string; items: BatchItem[]; toolCount: number; thinkCount: number; durationMs?: number; active: boolean }
  | Extract<ThinkChainItem, { kind: 'text' }>

// 时间线 → 批序列：以过程正文段（text）为界，把连续的 think/tools 收成一批。
// 纯函数，流式与完成态同一套逻辑（与 segments 构建侧的顺序约定保持一致，不做任何排序）。
function groupIntoBatches(timeline: ThinkChainItem[], streaming: boolean): ChainEntry[] {
  const out: ChainEntry[] = []
  let cur: BatchItem[] = []
  const flush = (): void => {
    if (!cur.length) return
    let toolCount = 0
    let thinkCount = 0
    // 批内工具总耗时 = 批内各工具段定格时长之和（与链头 chainTotalMs 同一口径）。
    // 一段都没定格时不带该字段（批还在跑），批头就不显示时长。
    let toolDurationMs = 0
    let hasToolDuration = false
    for (const it of cur) {
      if (it.kind === 'tools') {
        toolCount += it.toolCalls.length
        if (it.durationMs != null) { toolDurationMs += it.durationMs; hasToolDuration = true }
      } else {
        thinkCount += 1
      }
    }
    // segKey 取批内首段的身份：批只会向后追加，首段不变 → key 稳定，不重挂
    out.push({
      kind: 'batch', segKey: `b:${cur[0]!.segKey}`, items: cur, toolCount, thinkCount,
      ...(hasToolDuration ? { durationMs: toolDurationMs } : {}),
      active: false,
    })
    cur = []
  }
  for (const it of timeline) {
    if (it.kind === 'text') { flush(); out.push(it); continue }
    cur.push(it)
  }
  flush()
  // 活跃批 = 时间线最后一项仍是批（其后没有过程正文）且整轮还在跑
  const last = out[out.length - 1]
  if (streaming && last && last.kind === 'batch') last.active = true
  return out
}

// 思考文本渲染（流式预览 / 完整纯文本窗口 / 短段 Markdown）已抽至
// ThinkTextContent.tsx；行窗口用共享组件 WindowedText.tsx：默认只挂载有界预览
// （THINK_PREVIEW_LINES / THINK_PREVIEW_CHARS），「查看完整思考」走行窗口
// （TEXT_ROW_CHARS 分段，超长自然行不再绕过窗口化）；复制始终使用完整原文。

// 思考段独立折叠块（链内嵌套折叠）：每个思考段（含首段）一个可收起/展开的子块。
// 展开态只跟「这一段是否还在流式生长」走——思考一结束就立刻折成一行「Thought: Xs」，
// 与批的「活跃批展开、跑完的批收成一行」是同一套语义。
// 默认不跟随容器展开态：跟随的话打开思考链会把所有思考段一并铺开，长链又回来了。
// 用户手动开合过的段保持粘性。工具卡与过程正文不折叠，工具卡始终默认收起。
// 折叠用 max-height 像素过渡 + 保持挂载，与容器级 ThinkBlock 同方案；展开体有高度上限
// （.agent-think-fold-body 内部滚动），单段六七十行不会撑长整条链。
//
// expandWithContainer：批级联动开关，只由 BatchFold 传 true。批头（「N 次工具调用 / N 次思考」）
// 是自包含的回合单元，点开它的人想看的就是「这一轮为什么这么做」，所以批开合时其下思考段
// 一并开合。一级标题（.agent-think-head）不传 —— 它是常驻总标题，跟随会把整条链全铺开。
const ThinkSegmentFold = React.memo(function ThinkSegmentFold({ content, durationMs, streaming, containerExpanded, expandWithContainer }: {
  content: string
  durationMs?: number
  streaming?: boolean
  containerExpanded?: boolean
  /** 是否跟随 containerExpanded 一并开合（仅批级使用，见上方说明） */
  expandWithContainer?: boolean
}) {
  // 只有「本段还在思考」才展开；思考结束（streaming 翻假）由下面的 effect 立即折叠。
  const active = !!streaming
  const bodyRef = useRef<HTMLDivElement>(null)
  const userToggledRef = useRef(false)
  const { expanded, visible, setExpanded, setVisible, expandedRef, onBodyTransitionEnd, collapse, toggle: handleToggle } =
    useCollapseAnimation(bodyRef, { initialExpanded: active, skipFirstAnim: active, beforeToggle: () => { userToggledRef.current = true } })
  // visible 只在下面的收起 effect 里读「当前是否已挂载」：用 ref 镜像，effect 就不必把 visible 放进依赖。
  // 放进依赖会出事——空闲预挂载把 visible 置 true 时会重跑 effect，把刚挂载的内容又收回去。
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  // 隐藏段冻结展示输入并停止 rAF 节流；原文仍由消息数据保留，重开时读取最新值。
  // 必须同时检查外层思考链，否则收起外层后内部 streaming 仍会持续更新隐藏 DOM。
  const contentActive = visible && expanded && containerExpanded !== false
  const lastVisibleContent = useRef(content)
  if (contentActive) lastVisibleContent.current = content
  const throttle = content.length > 20000 ? 90 : content.length > 8000 ? 60 : THINK_THROTTLE_MS
  const renderContent = useFrameThrottledValue(lastVisibleContent.current, !!streaming && contentActive, throttle)
  // 展开侧走「渲染期同步置位」而不是 effect + rAF：本段开始流式时，折叠体必须与
  // 「streaming 翻真」同一个 commit 就把内容挂上。旧写法下本段要晚两帧才挂载，
  // 而外层 .agent-think-anim 的 max-height 过渡已经开跑 → 展开呈阶梯状、末段再跳一下。
  // 渲染期 setState 自身是 React 支持的「从 props 派生 state」用法，会立即重渲染本组件再提交，
  // 不产生额外帧。
  if (!userToggledRef.current && active && (!visible || !expanded)) {
    if (!visible) setVisible(true)
    if (!expanded) setExpanded(true)
  }
  // 批头联动展开（expandWithContainer）：同样走渲染期同步置位 —— 批体的 max-height 已被
  // 批头置成 none，段若晚两帧才挂载，批体高度会先小后大，展开时跳一下。
  // !active 是必要的：本段仍在流式时由上面那条 active 分支负责，两者不能同时写。
  if (!userToggledRef.current && !active && expandWithContainer && containerExpanded === true && (!visible || !expanded)) {
    if (!visible) setVisible(true)
    if (!expanded) setExpanded(true)
  }
  // 收起侧仍留在 effect：collapse() 要读 DOM 高度并写 max-height，不能放在渲染期。
  useEffect(() => {
    if (userToggledRef.current) return
    if (active) return
    // 思考结束（streaming 翻假）→ 立即折成一行「Thought: Xs」，后面的过程正文接着铺开。
    // 容器收起引起的收起：不跑本段自己的像素过渡，只切状态并保持内容高度，
    // 由外层 .agent-think-anim 统一按同一时长裁剪。
    // 否则外层与链内每个折叠块会同时各跑一遍过渡，两层叠加使「收起」的体感速度约为
    // 「展开」的两倍（内层先把内容压掉、外层再收窗口），这正是展开/收起节奏不一致的来源。
    // 内容保持挂载也让外层有东西可裁——提前卸载会让收缩途中出现一段空白。
    if (containerExpanded === false) {
      const el = bodyRef.current
      if (el) el.style.maxHeight = 'none'
      setExpanded(false)
      return
    }
    // 批展开联动：本段由上面的渲染期同步置位保持展开，这里不能再收回去。
    if (expandWithContainer && containerExpanded === true) return
    if (visibleRef.current && expandedRef.current) collapse()
    else { setExpanded(false); setVisible(false) }
  }, [streaming, active, containerExpanded, expandWithContainer, collapse])
  // 与 ThinkBlock 相同的首展开优化：容器预挂载后，各思考段的 Markdown 内容也在
  // 浏览器空闲时段预挂载（保持收起、不可见）——否则首次点开容器时每个折叠块
  // 才现解析 Markdown/KaTeX，多段叠加成一帧的重活，表现为首展开卡顿。
  useEffect(() => {
    if (visible) return
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(() => setVisible(true), { timeout: 1500 })
      return () => window.cancelIdleCallback(id)
    }
    const t = setTimeout(() => setVisible(true), 300)
    return () => clearTimeout(t)
  }, [visible, setVisible])
  // 程序化展开（容器点开联动 / 流式自动展开）时直接置自适应高度：不走 0→scrollHeight
  // 过渡——容器高度测量早于折叠块展开，若留着 max-height:0 会出现「箭头已展开但内容
  // 被裁剪为空」。手动点击折叠头（userToggled）仍保留展开动画，跳过本 effect。
  // useLayoutEffect：绘制前生效，折叠块内容随容器同一帧完整呈现。
  useLayoutEffect(() => {
    const el = bodyRef.current
    if (!el || userToggledRef.current) return
    // 程序化展开（流式自动展开 / 批头联动展开）→ 直接置自适应高度，不走 0→scrollHeight 过渡。
    if (visible && expanded && (active || (expandWithContainer && containerExpanded === true))) {
      el.style.maxHeight = 'none'
    }
  }, [active, visible, expanded, renderContent, containerExpanded, expandWithContainer])
  // 折叠体内滚动（展开体有高度上限）：流式时贴底跟随最新思考，用户向上滚动阅读时
  // 暂停贴底、滚回底部附近自动恢复；链运行中段结束不重置滚动位置（保持阅读位置），
  // 链结束后复位回顶部，再次展开从头阅读
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickBottomRef = useRef(true)
  // 完整思考窗口 / Markdown 的挂载门：初值直接 true。
  // 段体只有 visible 为真才渲染，visible 为真本身就意味着「要显示」，重型内容应当与段体
  // 同帧就位。旧写法 useState(active) 在首次挂载时 active 还是 false（外层尚未展开），
  // 于是先渲染轻量预览、几帧后才换成重型内容——展开瞬间的「闪一下」正来自这里。
  // 收起后释放逻辑不变：contentActive 变 false → 过渡结束后卸载。
  const [heavyMounted, setHeavyMounted] = useState(true)
  useEffect(() => {
    if (contentActive) { setHeavyMounted(true); return }
    // transitionend 可能因隐藏父容器、减少动画或卸载而缺失，提供超时释放兜底。
    // 超时必须晚于过渡时长（COLLAPSE_DURATION_MS），否则重型内容会在收起动画途中被卸载，
    // 收缩的最后一小段会露出空白。
    const timer = window.setTimeout(() => setHeavyMounted(false), COLLAPSE_DURATION_MS + 150)
    return () => window.clearTimeout(timer)
  }, [contentActive])
  const handleFoldTransitionEnd = useCallback((e: React.TransitionEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return
    onBodyTransitionEnd(e)
    if (e.propertyName === 'max-height' && !expandedRef.current) setHeavyMounted(false)
  }, [onBodyTransitionEnd])
  useEffect(() => {
    if (!streaming || !contentActive) return
    const el = scrollRef.current
    if (el && stickBottomRef.current) el.scrollTop = el.scrollHeight
  }, [renderContent, streaming, contentActive])
  useEffect(() => {
    if (active) return
    const el = scrollRef.current
    stickBottomRef.current = true
    if (el) el.scrollTop = 0
  }, [active])
  const handleBodyScroll = (): void => {
    const el = scrollRef.current
    if (!el) return
    stickBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
  }
  // 稳定引用：避免每次渲染都用新箭头函数打破 ThinkTextContent 的 React.memo
  const renderMarkdown = useCallback((t: string) => <AgentMarkdown content={t} />, [])
  return (
    <div className="agent-think-fold">
      <button className="agent-think-fold-head" onClick={handleToggle}>
        {streaming ? (
          <span className="agent-think-fold-label live">思考中</span>
        ) : durationMs != null ? (
          <span className="agent-think-fold-label">Thought: {formatDuration(durationMs)}</span>
        ) : (
          <span className="agent-think-fold-label">思考过程</span>
        )}
        <ChevronRightIcon size={11} className={`agent-think-chevron ${expanded ? 'open' : ''}`} />
      </button>
      {visible && (
        <div className="agent-think-fold-anim" ref={bodyRef} onTransitionEnd={handleFoldTransitionEnd}>
          <div className="agent-think-fold-body" ref={scrollRef} onScroll={handleBodyScroll}>
            <ThinkTextContent text={streaming ? renderContent : lastVisibleContent.current} streaming={streaming} mounted={heavyMounted} renderMarkdown={renderMarkdown} />
          </div>
        </div>
      )}
    </div>
  )
})

// ── 二级标题块（链内「批」的容器）────────────────────────────────────────
// 批头即二级标题：橙色等宽标签（沿用 .agent-think-fold-head 的规格）+ 活跃态像素网格，
// 只显示计数（有工具 →「N 次工具调用」，纯思考 →「N 次思考」），字号/字重明显低于一级
// 总标题；批体：左竖线缩进（沿用 .agent-think-body 的规格），内部【原样复用】
// ThinkSegmentFold 与 ToolCallGroup —— 不新建批内条目组件，保持既有思考块与工具卡形态。
//
// 展开态默认跟随 active（活跃批展开、已结束批收起），用户点击后转为粘性、不再被自动态覆盖。
const BatchFold = React.memo(function BatchFold({ items, toolCount, thinkCount, durationMs, active, onPreviewFile, canUndoFor, onUndo }: {
  items: BatchItem[]
  toolCount: number
  thinkCount: number
  /** 批内工具总耗时（各工具段定格时长之和）；批还在跑时无值，批头就不显示时长 */
  durationMs?: number
  /** 活跃批：整轮仍在流式、且答案还没稳定开始输出 → 默认展开；否则自动收起 */
  active: boolean
  onPreviewFile?: (p: string, line?: number) => void
  canUndoFor?: (tc: NonNullable<AgentMessage['toolCalls']>[number]) => boolean
  onUndo?: (tc: NonNullable<AgentMessage['toolCalls']>[number]) => void
}) {
  const bodyRef = useRef<HTMLDivElement>(null)
  const userToggledRef = useRef(false)
  const { expanded, visible, setExpanded, setVisible, expandedRef, onBodyTransitionEnd, collapse, toggle: handleToggle } =
    useCollapseAnimation(bodyRef, { initialExpanded: active, skipFirstAnim: active, beforeToggle: () => { userToggledRef.current = true } })
  // 同 ThinkSegmentFold：effect 只读「当前是否已挂载」，用 ref 镜像避免把 visible 放进依赖
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  // 活跃批展开走「渲染期同步置位」：与容器同一个 commit 就把内容挂上，避免批头已展开、
  // 批体晚两帧才出现的阶梯感（同 ThinkSegmentFold 的展开侧处理）。
  if (!userToggledRef.current && active && (!visible || !expanded)) {
    if (!visible) setVisible(true)
    if (!expanded) setExpanded(true)
  }
  // 批结束（其后出现过程正文 / 整轮结束）→ 自动收起；用户手动开合过的批保持粘性。
  useEffect(() => {
    if (userToggledRef.current) return
    if (active) return
    if (visibleRef.current && expandedRef.current) collapse()
    else { setExpanded(false); setVisible(false) }
  }, [active, collapse])
  // 空闲预挂载：把批内 Markdown / 工具卡的首次解析成本从「首次点开」挪到空闲期（同 ThinkBlock）
  useEffect(() => {
    if (visible) return
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(() => setVisible(true), { timeout: 1500 })
      return () => window.cancelIdleCallback(id)
    }
    const t = setTimeout(() => setVisible(true), 300)
    return () => clearTimeout(t)
  }, [visible, setVisible])
  // 程序化展开（活跃批）直接置自适应高度：不走 0→scrollHeight 过渡，
  // 否则批体高度测量早于批内折叠块展开，会出现「批头已开、内容被裁」的观感。
  useLayoutEffect(() => {
    const el = bodyRef.current
    if (active && visible && expanded && el && !userToggledRef.current) el.style.maxHeight = 'none'
  }, [active, visible, expanded])
  return (
    <div className="agent-think-batch">
      <button className="agent-think-batch-head" onClick={handleToggle} aria-expanded={expanded}>
        {active && <ThinkGrid />}
        <span className={`agent-think-fold-label${active ? ' live' : ''}`}>
          {toolCount > 0 ? `${toolCount} 次工具调用` : `${thinkCount} 次思考`}
          {/* 工具耗时：与思考段折叠头的「Thought: 515ms」同粒度、同风格（橙色等宽标签） */}
          {durationMs != null ? ` · ${formatDuration(durationMs)}` : ''}
        </span>
        <ChevronRightIcon size={11} className={`agent-think-chevron ${expanded ? 'open' : ''}`} />
      </button>
      {visible && (
        <div className="agent-think-batch-anim" ref={bodyRef} onTransitionEnd={onBodyTransitionEnd}>
          <div className="agent-think-batch-body">
            {items.map((it) => (
              <div key={it.segKey} className="agent-think-item">
                {it.kind === 'think'
                  ? (
                    <ThinkSegmentFold
                      content={it.content}
                      durationMs={it.durationMs}
                      streaming={it.streaming}
                      containerExpanded={expanded}
                      // 批级联动：批头展开时，其下思考段一并展开；收起时一并收起。
                      expandWithContainer
                    />
                  )
                  : (
                    <ToolCallGroup
                      toolCalls={it.toolCalls}
                      onPreviewFile={onPreviewFile!}
                      canUndoFor={canUndoFor}
                      onUndo={onUndo}
                    />
                  )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
})

// ── 正文段统一渲染：文本气泡 / Mermaid / Chart / SVG 分块 ───────────────────
// 时间线布局（链外过程正文、最终结论）与传统布局（无 segments 的旧消息）共用这一份实现，
// 避免三处拷贝漂移。keyPrefix 区分来源，避免同一条消息内 key 冲突。
// wrapUi：是否给图表类块套 .agent-msg-ui（虚线分隔 + 上下留白）。时间线布局需要它把图表与
// 上方正文隔开；传统布局原本没有这层，保持原样以免视觉变化。
function renderContentBlocks(content: string, streaming: boolean, keyPrefix: string, wrapUi = true): React.ReactNode[] {
  return parseContentToBlocks(content, streaming).map((block, i) => {
    const key = `${keyPrefix}-${block.kind}-${i}`
    let node: React.ReactNode
    if (block.kind === 'mermaid') {
      node = <MermaidCard code={block.code} renderFallback={(c) => <CodeBlock language="" value={c} />} />
    } else if (block.kind === 'chart') {
      node = <ChartCard code={block.code} renderFallback={(c) => <CodeBlock language="" value={c} />} />
    } else if (block.kind === 'svg') {
      node = <SvgCard code={block.code} streaming={block.streaming === true} renderFallback={(c) => <CodeBlock language="" value={c} />} />
    } else if (block.kind === 'echarts') {
      node = <EChartsCard code={block.code} renderFallback={(c) => <CodeBlock language="" value={c} />} />
    } else if (block.kind === 'vegalite') {
      node = <VegaLiteCard code={block.code} renderFallback={(c) => <CodeBlock language="" value={c} />} />
    } else {
      node = (
        <div className={`chat-msg-bubble chat-msg-markdown${streaming ? ' chat-msg-bubble--streaming' : ''}`}>
          <StreamingMarkdown content={block.content} isStreaming={streaming} />
        </div>
      )
    }
    // 只有图表类块需要 .agent-msg-ui 包裹；文本气泡直接成泡
    return wrapUi && block.kind !== 'text'
      ? <div key={key} className="agent-msg-ui">{node}</div>
      : <React.Fragment key={key}>{node}</React.Fragment>
  })
}

// ── 思考链：一级总标题 + 二级标题块（批）/ 链外过程正文 ─────────────────────
// 一级标题（.agent-think-head）显示模型名 / 速度 / 思考时间，点它收起/展开链内容：
// 运行中自动展开（过程看得见）、回合结束自动收起（把版面让给最终输出），手动开合后保持粘性。
// 其下按时间线交替排列「二级标题块（批）」与「过程正文」。过程正文已从思考链中拆出，
// 作为普通正文气泡独立渲染——正文因此把链切成多段，形成多个链块（多个二级标题）。
export const ThinkBlock = React.memo(function ThinkBlock({ value, closed, isStreaming, msgStreaming, bodyAppeared, durationMs, items, onPreviewFile, canUndoFor, onUndo, pending, streamStartAt, runTotalMs, meta }: {
  value: string; closed: boolean; isStreaming?: boolean; msgStreaming?: boolean; bodyAppeared?: boolean; durationMs?: number
  // pending：首 token 前占位态（同一思考卡头部：「思考中」+ 流开始连续计时，不挂载内容），
  // 首个思考段到达后由同组件原地接管——不再「ThinkingLoader → ThinkBlock」两元素切换，
  // 消除视觉跳变与计时回退（loader 的 3.2s → 思考块重新从 0 数的现象）。
  pending?: boolean
  // streamStartAt：流开始时刻（ms）——实时头部时间据此连续计时（含 TTFT），不回退
  streamStartAt?: number
  // runTotalMs：本轮总耗时的定格值（整段墙钟）。有值时完成态头部直接用它，
  // 避免「分段时长之和」（不计正文输出与段间重新请求等待）与流式墙钟两套口径不一致导致跳变。
  runTotalMs?: number
  // meta：模型名 + token 计数徽标（调用方按流式/完成态构造），常驻头部「思考过程/思考已中断」
  // 两分支、完成后不消失——取代原「正文底部流式徽标、完成后消失」的展示位置。
  meta?: React.ReactNode
  // 收纳在本思考块展开体内的链内元素（首段思考 value 之后的交错序列：
  // think 续段 = 后续思考文本；tools = 工具卡组）。无则思考块保持纯文本。
  // 配套渲染回调与 ToolCallGroup 一致（文件预览跳转 / 撤销），由调用方透传。
  items?: ThinkChainItem[]
  onPreviewFile?: (p: string, line?: number) => void
  canUndoFor?: (tc: NonNullable<AgentMessage['toolCalls']>[number]) => boolean
  onUndo?: (tc: NonNullable<AgentMessage['toolCalls']>[number]) => void
}) {
  // thinking
  const thinking = isStreaming
  // 思考链内全部工具卡（items 中 tools 组并集）：存在未完成者（待执行/执行中/待确认）
  // 则思考链保持展开显示工具执行态（等待工具结果期间不收起），全部完成后恢复自动收起；
  // 工具总数用于折叠头部「N 次工具调用」标识。
  const chainToolCalls = (items ?? []).flatMap(it => (it.kind === 'tools' ? it.toolCalls : []))
  const hasLiveTools = !!chainToolCalls.some(t => (t.status ?? 'pending') !== 'done')
  const toolCount = chainToolCalls.length
  // 思考链累计思考时长 = 首段 durationMs + 链内各思考续段 durationMs 之和。
  // 头部「思考了 X 秒」与「思考中 X 秒」都用它（+ 当前未定格段的实时 elapsed），
  // 保证时间跨思考段/工具阶段连续增长、不回退：是整条思考链的思考总时间，而非首段时长。
  const chainTotalMs = (durationMs ?? 0) + (items ?? []).reduce(
    (acc, it) => acc + (it.kind === 'think' ? (it.durationMs ?? 0) : it.kind === 'tools' ? (it.durationMs ?? 0) : 0),
    0
  )
  // 「思考链总计时」：头部时间 = 已定格思考段累计 + 已固化工具阶段 + 当前阶段实时读秒。
  // 阶段划分：think（真流式思考中，含工具批之间等待下一轮思考的间隙——运行未结束，计时
  // 继续走）/ tools（链内工具执行中、消息仍流式）/ idle（链结束：最终正文已出现或消息完成）。
  // tools 阶段实时读秒，阶段结束时把耗时固化进 frozenToolsRef——时间跨思考段/工具执行
  // 连续增长、不回退：工具调用期间头部时间继续走，不再停止。
  const [elapsedMs, setElapsedMs] = useState(0)
  const phaseStartRef = useRef<number | null>(null)
  const frozenToolsRef = useRef(0)
  // pending 占位态以 isStreaming=true 挂载（同一「思考中」视觉），phase 自然归入 think，时钟照常走动
  // 阶段划分只看「运行是否结束」，不看「最后一段是不是正文」（那是流式临时态，
  // 新一轮思考一到就翻回 false）：运行中时钟连续走（streamStartAt 含 TTFT 不回退），
  // 运行结束才落 idle 定格——头部时间在流式全程连续增长，只在 done 时定格一次。
  const phase: 'think' | 'tools' | 'idle' = isStreaming
    ? 'think'
    : msgStreaming
      ? (hasLiveTools ? 'tools' : 'think')
      : 'idle'
  const phaseRef = useRef<'think' | 'tools' | 'idle'>('idle')
  useEffect(() => {
    const prev = phaseRef.current
    phaseRef.current = phase
    // 退出 tools 阶段：固化该阶段已读秒时长（思考段累计在 chainTotalMs，工具段在此固化）。
    // 工具批全 done 时已把该批跨度定格进 seg.durationMs（chainTotalMs 已含），
    // 这里只补未定格的剩余（多批工具时中间批已定格，差额 = 最后一批的实时跨度），避免双计。
    if (prev === 'tools' && phase !== 'tools' && phaseStartRef.current != null) {
      const stamped = (items ?? []).reduce(
        (acc, it) => acc + (it.kind === 'tools' ? (it.durationMs ?? 0) : 0),
        0
      )
      frozenToolsRef.current += Math.max(0, (Date.now() - phaseStartRef.current) - stamped)
    }
    if (phase === 'idle') { phaseStartRef.current = null; setElapsedMs(0); return }
    if (phase !== prev) { phaseStartRef.current = Date.now(); setElapsedMs(0) }
    if (phaseStartRef.current == null) phaseStartRef.current = Date.now()
    // 100ms tick 是必需的，不要当冗余删掉：① 无 streamStartAt 时它就是头部的秒数来源；
    // ② 有 streamStartAt 时 headMs 用 Date.now() 现算，没有 tick 就没有 commit 推动重渲染，
    //    工具执行阶段（无流式 delta）与慢速首 token 等待期的时钟会直接冻住。
    setElapsedMs(Date.now() - phaseStartRef.current)
    const timer = setInterval(() => setElapsedMs(Date.now() - (phaseStartRef.current ?? Date.now())), 100)
    return () => clearInterval(timer)
  }, [phase])
  // 头部展示的总时长：idle 时优先用本轮墙钟定格值（与流式最后一帧同一个数）；
  // 旧消息无该字段时回退到「思考段累计 + 固化工具时长」；think/tools 时实时跳动。
  const headMs = phase === 'idle'
    ? runTotalMs ?? chainTotalMs + frozenToolsRef.current
    : streamStartAt != null
      ? Date.now() - streamStartAt
      : chainTotalMs + frozenToolsRef.current + elapsedMs

  // 主文本（value = 首个思考段）是否为当前生长段：恢复思考（思考→工具→思考）后
  // 生长段位于 items（streamThinkItem），value 已定格。节流与逐行渲染管线
  // 已下沉到 ThinkSegmentFold（每个思考段独立折叠块各自持有一套）。
  const streamThinkItem = (items ?? []).find((it): it is Extract<ThinkChainItem, { kind: 'think' }> => it.kind === 'think' && !!it.streaming)

  // 正文出现后稳定 ANSWER_SETTLE_MS 才算「开始写答案」。为什么不直接用 bodyAppeared：
  // 它只表示「最后一段是正文」，模型写完一句就去调工具时这段正文会变成过程正文、
  // 标记翻回 false——拿它直接触发收起，整条链会合上又弹开。稳定窗口把这种瞬态滤掉，
  // 真正的答案会一直保持，500ms 后才收（用户此时已在读答案，链让位）。
  const [answerSettled, setAnswerSettled] = useState(false)
  useEffect(() => {
    if (!bodyAppeared) { setAnswerSettled(false); return }
    const t = setTimeout(() => setAnswerSettled(true), ANSWER_SETTLE_MS)
    return () => clearTimeout(t)
  }, [bodyAppeared])

  // 链内时间线 → 批序列：把首段思考（value）还原成时间线首项，与 items 一起分批。
  // 分批结果就是链内最终渲染顺序：批 / 过程正文段 交替（批头一行、过程正文平铺）。
  //
  // 「正文是否已经开始」用 answerSettled 而不是 bodyAppeared：bodyAppeared 只是
  // 「最后一段是不是正文」，模型先说一句再调工具时它会翻回去（见下方收起 effect 的说明），
  // 直接拿它当判据会让批开了又合。稳定窗口过后才认为答案真的开始了——批与外层在同一刻收起，
  // 只收一次，不再出现「先收工具、正文写完再收整链」的两段式。
  const entries = useMemo(() => {
    const timeline: ThinkChainItem[] = []
    if (value) timeline.push({ kind: 'think', segKey: 'value', content: value, durationMs, streaming: thinking && !streamThinkItem })
    if (items?.length) timeline.push(...items)
    return groupIntoBatches(timeline, !!msgStreaming && !answerSettled)
  }, [value, items, durationMs, thinking, streamThinkItem, msgStreaming, answerSettled])

  // 一级标题常驻、不折叠：外层不再有开合态，链内「批」各自按 active 自动开合（见 BatchFold）。
  // 头部「思考中」状态判定：消息仍在流式即「思考中」（思考/工具/正文/段间间隙统一），
  // 不看「本轮是否已出现正文」（流式临时态，会在两种标题间反复重建）。「思考过程 +
  // 思考了 X 秒」的定格标题只在运行结束（done）时生成一次。
  const showThinking = !!msgStreaming
  // 停止判定必须排除运行中：closed={!streaming} 后运行期间 closed 恒 false，
  // 若不带 msgStreaming 守卫，正文/工具阶段（thinking=false）会被误判「已中断」
  // 而给容器加上 stopped 样式。
  const wasStopped = !msgStreaming && !thinking && !closed

  // ── 外层收起/展开 ──────────────────────────────────────────────────────
  // 触发条件 =「回合在跑 且 正文还没稳定输出」：满足就展开，否则收起。
  // 收起因此有两个入口（正文稳定 / 回合结束），但两者共用同一条 collapse 路径，
  // 而且 answerSettled 一旦为真就不会再变回 false（除非那段正文被判定为过程正文），
  // 所以正常回合只看到一次收起。
  // 用户手动点过就保持粘性，直到下一轮开始再交回自动。
  const bodyRef = useRef<HTMLDivElement>(null)
  const userToggledRef = useRef(false)
  // manualExpandRef：这次展开是否来自手动点击 —— 手动展开保留像素过渡，程序化展开直接置 none
  const manualExpandRef = useRef(false)
  const { expanded, visible, setExpanded, setVisible, expandedRef, onBodyTransitionEnd: rawBodyTransitionEnd, collapse, toggle: handleToggle } =
    useCollapseAnimation(bodyRef, {
      initialExpanded: !!msgStreaming,
      skipFirstAnim: true,
      beforeToggle: () => {
        userToggledRef.current = true
        manualExpandRef.current = !expandedRef.current
      },
    })
  const handleBodyTransitionEnd = useCallback((e: React.TransitionEvent<HTMLDivElement>) => {
    if (e.propertyName === 'max-height') manualExpandRef.current = false
    rawBodyTransitionEnd(e)
  }, [rawBodyTransitionEnd])
  // 运行中展开；正文稳定输出后（answerSettled）或回合结束收起。
  // 两处收起走同一条路径：答案一开始写，批与外层在同一刻收——只收一次，不再有
  // 「先收过程思考/工具、正文写完再收整链」的两段式。
  // userToggled 只在「新回合开始」时复位：回合中途手动收起后，不会因为后面又出现
  // 工具轮次（bodyAppeared 翻回 false）而被自动弹开。
  const prevStreamingRef = useRef(!!msgStreaming)
  useEffect(() => {
    const streaming = !!msgStreaming
    if (streaming && !prevStreamingRef.current) userToggledRef.current = false
    prevStreamingRef.current = streaming
    if (streaming && !answerSettled) {
      if (userToggledRef.current) return
      setVisible(true)
      setExpanded(true)
      return
    }
    if (userToggledRef.current) return
    // 已经收起就别再调：collapse() 会把 maxHeight 重新撑到内容高度再收回，会闪一下
    if (expandedRef.current) collapse()
  }, [msgStreaming, answerSettled, collapse])
  // 收起态**不再**空闲预挂载内容体：预挂载会在刷新后（最多 1.5 秒）把内容体挂进来，
  // 挂载那一刻会带动一次布局变化，表现为「思考过程这一列把下面的正文挤下来一下」。
  // 首次展开由 expand() 的 else 分支在同一 commit 里 setVisible(true) + setExpanded(true)，
  // 不依赖预挂载，去掉后展开行为不变，只是首次点开会现场解析一次。
  // 程序化展开（运行中 / 新一轮）直接置自适应高度：内容随流式增长，不能锁死在某个像素值上。
  useLayoutEffect(() => {
    const el = bodyRef.current
    if (!el || !expanded || manualExpandRef.current) return
    el.style.maxHeight = 'none'
  }, [expanded, visible])

  return (
    <div className={`agent-think agent-think-chain ${thinking ? 'thinking' : ''} ${wasStopped ? 'stopped' : ''} ${msgStreaming ? 'agent-think--streaming' : ''}`}>
      {/* 一级标题：常驻总标题（模型名 / 速度 / 思考时间）——点它收起/展开链内容 */}
      <button className="agent-think-head" onClick={handleToggle} aria-expanded={expanded}>
        {showThinking ? (
          <span className="agent-think-status">
            {/* 思考中（含首 token 前 pending 占位）：像素网格 + 流光文案 + 连续计时，全程同一视觉 */}
            <ThinkGrid /> 思考中
            {/* 实时总时长（含固化工具时长）：思考链未结束前一直显示并持续增长，
                pending → 思考同一连续时钟（streamStartAt），不回退 */}
            <span className="agent-think-dur">{fmtThinkDur(headMs)}</span>
            {/* 工具执行中：头部同时显示工具总数徽标（与完成态一致） */}
            {toolCount > 0 && <span className="agent-think-tools-badge">{toolCount} 次工具调用</span>}
            {/* 模型名 + token 计数：思考链阶段也常驻（token 源 = 含思考标签的流文本，实时估算增长） */}
            {meta}
          </span>
        ) : wasStopped ? (
          <span className="agent-think-status">
            <Brain size={13} className="agent-think-brain" /> 思考已中断
            {toolCount > 0 && <span className="agent-think-tools-badge">{toolCount} 次工具调用</span>}
            {meta}
          </span>
        ) : (
          <span className="agent-think-status">
            <Brain size={13} className="agent-think-brain" /> 思考过程
            {headMs > 0 && <span className="agent-think-dur">思考了 {fmtThinkDur(headMs)}</span>}
            {toolCount > 0 && <span className="agent-think-tools-badge">{toolCount} 次工具调用</span>}
            {meta}
          </span>
        )}
        <ChevronRightIcon size={13} className={`agent-think-chevron ${expanded ? 'open' : ''}`} />
      </button>
      {visible && (
        <div className="agent-think-anim" ref={bodyRef} onTransitionEnd={handleBodyTransitionEnd}>
          {/* 思考内容层：整体左缩进一档，把「过程/推理」与最左的主标题、最终输出拉开层级。
              主标题（.agent-think-head）不缩进，最终输出在链外、同样不缩进。 */}
          <div className="agent-think-content">
            {/* 二级标题块（批）与链外过程正文交替：批按 active 自动开合，正文以普通正文气泡渲染 */}
            {entries.length === 0 ? (
              // pending 阶段（首 token 未到 / 模型加载上下文中）：动态等待提示，替代生硬的「（空）」
              <div className="agent-think-body">
                {thinking || pending
                  ? <span className="agent-think-waiting"><i /><i /><i />正在加载上下文…</span>
                  : <span className="agent-think-empty">（暂无内容）</span>}
              </div>
            ) : entries.map((e) => e.kind === 'batch' ? (
              <BatchFold
                key={e.segKey}
                items={e.items}
                toolCount={e.toolCount}
                thinkCount={e.thinkCount}
                durationMs={e.durationMs}
                active={e.active}
                onPreviewFile={onPreviewFile}
                canUndoFor={canUndoFor}
                onUndo={onUndo}
              />
            ) : (
              // 过程正文：已从思考链中拆出，按普通正文气泡渲染（同最终结论）
              <React.Fragment key={e.segKey}>
                {renderContentBlocks(e.content, !!e.live, `prose-${e.segKey}`)}
              </React.Fragment>
            ))}
          </div>
        </div>
      )}
    </div>
  )
})

// ── 历史摘要气泡：会话顶部展示「发送给模型的早期对话压缩摘要」──
// 默认折叠，展开后用 AgentMarkdown 渲染摘要。原始历史消息在界面上仍全部保留，
// 本气泡仅额外展示被压缩、发送时省略的内容，参照 ThinkBlock 的折叠交互与样式。
export const HistorySummaryBubble = React.memo(function HistorySummaryBubble({ summary, count }: { summary: string; count: number }) {
  const [expanded, setExpanded] = useState(false)
  const [visible, setVisible] = useState(false)
  const handleToggle = () => {
    if (expanded) { setExpanded(false); setVisible(false) }
    else { setVisible(true); requestAnimationFrame(() => setExpanded(true)) }
  }
  return (
    <div className={`agent-think agent-history-summary ${expanded ? 'expanded' : ''}`}>
      <button className="agent-think-toggle" onClick={handleToggle}>
        <span className="agent-think-status"><Brain size={12} /> 历史摘要（已压缩 {count} 条早期消息）</span>
        <ChevronRightIcon size={13} className={`agent-think-chevron ${expanded ? 'open' : ''}`} />
      </button>
      {visible && (
        <div className={`agent-think-body agent-think-summary-body ${expanded ? 'open' : ''}`}>
          {summary ? <AgentMarkdown content={summary} /> : <span className="agent-think-empty">（暂无摘要内容）</span>}
        </div>
      )}
    </div>
  )
})

// ── 流式元信息徽标（参考 pi-web 的模型输出文字流式设计）──
// 展示：模型名 + 解码 token 数 + 实时生成速度 t/s。
// 两者都用服务端真实数据（与「模型数据」监控面板的「生成进度」同源同义）：
// token 数 = /slots 的 n_decoded 原值；t/s = llama.cpp 自报的
// llamacpp:predicted_tokens_seconds（官方瞬时速率，不是本地差分推算）。
// 不再做任何本地估算（estimateTextTokens 已从本组件移除）。
export const StreamingBadge = React.memo(function StreamingBadge({ modelLabel, live = true, persistedTps, onRate, decoded, templateId }: {
  modelLabel?: string
  live?: boolean
  persistedTps?: number          // 完成态（刷新后）从消息还原持久化的最后速率
  onRate?: (v: number | null) => void  // 采样值上报（供持久化进消息，刷新后还原 t/s）
  decoded?: number               // 完成态：消息持久化的 n_decoded 原值（刷新后还原，不跟随当前变化）
  templateId?: string            // 模型指标 key（modelMetrics[templateId].nDecoded）
}) {
  // 只订阅本组件：主进程每 2s 广播指标时仅徽标重渲染，不触发行/整页
  const nDecoded = useStore(s => templateId ? s.modelMetrics[templateId]?.nDecoded : undefined)
  // 官方瞬时速率：llamacpp:predicted_tokens_seconds（/metrics，llama.cpp 自身计时的真实 t/s，
  // 非差分推算）；单值或历史数组（模型监控面板速度图同源）
  const decodeTokS = useStore(s => templateId ? s.modelMetrics[templateId]?.decodeTokS : undefined)
  const [tps, setTps] = useState<number | null>(null)
  // 上报回调走 ref：跨渲染稳定，避免父级箭头函数变化触发重复上报/重渲染循环
  const onRateRef = useRef(onRate)
  onRateRef.current = onRate
  // 流式中官方速率到达即显示并上报（供轮末持久化「刷新后还原」）；
  // 完成后保持最后一次采样值常驻，不跟随广播继续变化。
  const rate = Array.isArray(decodeTokS) ? decodeTokS[decodeTokS.length - 1] : decodeTokS
  const liveRate = live && rate != null && typeof rate === 'number' && rate > 0 ? rate : null
  useEffect(() => { if (live) setTps(liveRate) }, [live, liveRate])
  useEffect(() => { onRateRef.current?.(live ? liveRate : null) }, [live, liveRate])
  // token 数：流式中实时 n_decoded 原值；完成态用消息持久化值（不跟随当前变化）
  const shownTokens = live
    ? (nDecoded != null && nDecoded > 0 ? nDecoded : 0)
    : (decoded != null && decoded > 0 ? decoded : 0)
  // 流式采样值优先；完成态（tps 无采样、已保留或刷新后清空）用持久化值兜底
  const shownTps = tps ?? persistedTps ?? null
  // 速度分级配色：>=50 青、>=30 绿、>=15 黄、其余 红（与 pi-web 一致）
  const bg = shownTps == null ? 'var(--text-muted)' : shownTps >= 50 ? '#53b3cb' : shownTps >= 30 ? '#9bc53d' : shownTps >= 15 ? '#f9c22e' : '#e01a4f'
  // 原生 title 换自定义气泡（与导航栏同款，见 useBubbleTip）
  const { tipHandlers: tip, tipNode } = useBubbleTip()
  return (
    <div className="agent-stream-meta">
      {tipNode}
      {modelLabel && <span className="agent-stream-model">{modelLabel}</span>}
      <span className="agent-stream-tokens" {...tip('已解码 token 数（服务端 /slots n_decoded）')}>
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
          <line x1="5" y1="1.5" x2="5" y2="8.5" /><polyline points="2 6 5 8.5 8 6" />
        </svg>
        {shownTokens}
      </span>
      {shownTps != null && (
        <span className="agent-stream-tps" style={{ background: bg }}>{shownTps.toFixed(1)} t/s</span>
      )}
    </div>
  )
})

/* ─────────────────────────────────────────────────────────
 * THINKING LOADER — 已并入 ThinkBlock 的 pending 态（首 token 前占位）：
 * 同一思考卡头部 + 流开始连续计时 + 「模型思考中」，不再单独组件切换，
 * 消除「ThinkingLoader → 思考块」两元素替换的视觉跳变与计时回退。
 * ───────────────────────────────────────────────────────── */

// ── 流式正文（非思考段）Markdown 渲染 ──
// 模型主输出在流式期间每 ~30ms 落盘一次（STREAM_FLUSH_MS）。旧实现对每次落盘都做一次
// react-markdown 全量解析（remark-gfm/math + rehype-katex/raw/sanitize），文本越长单帧越贵，
// 于是叠了「帧节流 + 轻量插件栈」两层防御。改走 markstream 后这两层都不需要了，
// 具体理由见下面 StreamingMarkdown 的注释。


// 帧对齐节流 hook：rAF + 时间戳，真正把「内容变化」与「显示更新」解耦。
// 此前把 setDisplay 放在依赖 value 的 effect 里：内容一变就立即重渲染，rAF 循环形同虚设，
// 每个 commit（~30ms）都全量重解析 markdown——节流从未生效。现在：
//  - on=false：直通，内容变化立即透传；
//  - on=true：内容变化只写 latestRef，由 rAF 循环按 throttleMs 上限统一取最新值更新。
// 主线程忙时 rAF 自然降频（不积压任务），空闲时按 throttleMs 上限更新，吐字平滑。
function useFrameThrottledValue(value: string, active: boolean | undefined, throttleMs: number): string {
  const on = !!active
  const latestRef = useRef(value)
  latestRef.current = value
  const [display, setDisplay] = useState(value)
  // 非节流态：内容变化立即透传。用渲染期同步而非 effect——effect 晚一个 commit，
  // 在「节流 → 非节流」切换（流式结束）与思考链展开的瞬间会多闪一帧旧内容。
  if (!on && display !== latestRef.current) setDisplay(latestRef.current)
  // 节流态：rAF 循环按 throttleMs 上限取最新内容更新（不依赖 value，循环不被重置）
  useEffect(() => {
    if (!on) return
    let raf = 0
    let last = performance.now()
    const tick = (t: number) => {
      if (t - last >= throttleMs) {
        last = t
        setDisplay(latestRef.current)
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [on, throttleMs])
  return display
}

// 流式正文 Markdown：正文先经打字机平滑层（useSmoothStream），再交给 markstream。
// 历史沿革：旧 react-markdown 实现叠了「rAF 帧节流 + 轻量插件栈」两层防御，把重解析
// 频率与落盘频率解耦；markstream 接入后节点级复用让单次更新成本与全文长度弱相关
// （实测 50 tok/s 喂入时单次更新 7.1ms，react-markdown 现状 48.0ms；阻塞总时长
// 176ms vs 5878ms），公式/HTML 的 mid-state 也由解析器自维护，两层防御随之移除、
// 直传 content。但「到达节奏 = 显示节奏」仍在：token 突发时一帧蹦出一坨字、短暂
// 空窗时画面干等，观感「一顿一顿」。现由平滑层把到达与显示彻底解耦：
//   · 到达只写缓冲（ref），显示端 rAF 每帧从缓冲匀速取字，速率自适应实测吐字速率；
//   · 突发被摊到后续帧匀速释放，空窗自然放缓 —— 画面按帧匀速生长；
//   · 揭示输出仍是 target 的前缀，markstream 的节点级复用完全适用，解析成本不变；
//   · isStreaming=false（流结束）立即直通冲刷，终态与持久化内容严格一致。
export const StreamingMarkdown = React.memo(function StreamingMarkdown({ content, isStreaming }: { content: string; isStreaming?: boolean }) {
  const smooth = useSmoothStream(content, { active: !!isStreaming })
  if (!smooth) return null
  return <Markdown content={smooth} final={!isStreaming} variant="agent" />
})

// 旧消息（无 segments）的内容渲染：与 segments 消息同构——
// 按 <think> 边界切出的片段进 ThinkBlock（一级标题常驻；连续的思考+工具收成二级标题块，
// 过程正文段拆到链外以普通正文气泡渲染），仅最后一个正文段（最终结论）留在末尾独立成泡；
// 流式期间「最后一段是正文」只是临时最终态，思考恢复后声明式地自动回链。legacy 工具卡
// 无时间线信息，沿用旧规则收纳进链尾；无思考段时保持传统布局（工具卡独立成组、正文按序成泡）。
export const StreamingContent = React.memo(function StreamingContent({ content, streaming, thinkDone, toolCalls, runTotalMs, onPreviewFile, canUndoFor, onUndo }: {
  content: string; streaming?: boolean; thinkDone?: boolean;
  runTotalMs?: number
  toolCalls?: NonNullable<AgentMessage['toolCalls']>;
  onPreviewFile?: (p: string, line?: number) => void;
  canUndoFor?: (tc: NonNullable<AgentMessage['toolCalls']>[number]) => boolean;
  onUndo?: (tc: NonNullable<AgentMessage['toolCalls']>[number]) => void
}) {
  const { value, items, finalText, lastClosed, hasThink } = useMemo(() => {
    type Entry = { kind: 'think'; content: string; closed: boolean } | { kind: 'text'; content: string }
    const entries: Entry[] = []
    let lastClosed = true
    for (const seg of parseThinkSegments(content || '')) {
      if (seg.type === 'think') {
        // 已闭合的空思考段（<think></think> 噪声）跳过；未闭合空段保留（等待态占位）
        if (seg.closed && seg.value.trim() === '') continue
        entries.push({ kind: 'think', content: seg.value, closed: seg.closed })
        lastClosed = seg.closed
      } else {
        // 跳过空正文段：避免渲染出透明占位容器（padding + flex gap 造成的不可见空隙）
        if ((seg.value || '').trim() === '') continue
        entries.push({ kind: 'text', content: seg.value })
      }
    }
    const items: ThinkChainItem[] = []
    let value = ''
    let valueAssigned = false
    let finalText: string | null = null
    entries.forEach((e, i) => {
      if (e.kind === 'think') {
        // 生长中的思考段（未闭合且是最后一条）且不是主文本时，标记 streaming 走逐行流式渲染
        const isLive = !!streaming && !e.closed && i === entries.length - 1
        if (!valueAssigned) { value = e.content; valueAssigned = true; return }
        items.push(isLive ? { kind: 'think', segKey: `e${i}`, content: e.content, streaming: true } : { kind: 'think', segKey: `e${i}`, content: e.content })
        return
      }
      // 最后一个正文段 = 最终结论：留容器下方独立成泡；其余为过程正文收进容器
      if (i === entries.length - 1) { finalText = e.content; return }
      items.push({ kind: 'text', segKey: `e${i}`, content: e.content })
    })
    const hasThink = entries.some(e => e.kind === 'think')
    // legacy 工具卡无时间线信息，沿用旧规则收纳进容器尾部（仅在有思考段时进容器，
    // 无思考段保持独立成组的传统布局）
    if (hasThink && toolCalls?.length) items.push({ kind: 'tools', segKey: `t${toolCalls[0]!.id ?? 'tools'}`, toolCalls })
    return { value, items, finalText, lastClosed, hasThink }
  }, [content, streaming, toolCalls])

  // 过程正文段与最终正文的渲染结果整块 memo：父级每次重渲染不再重复 split/扫描全文。
  // keyPrefix 逐段带 segKey，保证多段之间 key 不冲突。
  const processNodes = useMemo(
    () => items.flatMap(it => (it.kind === 'text' ? renderContentBlocks(it.content, false, `p-${it.segKey}`, false) : [])),
    [items]
  )
  const finalNodes = useMemo(
    () => (finalText != null ? renderContentBlocks(finalText, !!streaming, 'final', false) : null),
    [finalText, streaming]
  )

  // 无思考段：传统布局——工具卡独立成组（不套思考链容器），正文段按序成泡
  // （此处 items 只含已完成的正文片段，生长中的正文段在 finalText）
  if (!hasThink) {
    return (
      <>
        {toolCalls?.length ? (
          <ToolCallGroup toolCalls={toolCalls} onPreviewFile={onPreviewFile!} canUndoFor={canUndoFor} onUndo={onUndo} />
        ) : null}
        {processNodes}
        {finalNodes}
      </>
    )
  }
  return (
    <>
      <ThinkBlock
        value={value}
        items={items}
        // thinkDone：本轮已进入工具/正文阶段时视为正常收尾（「思考过程」折叠态而非
        // 「思考中」转圈，也不误判「思考已中断」）；停止于未闭合思考段时 closed=false
        // → 头部显示「思考已中断」。
        closed={lastClosed || !!thinkDone}
        isStreaming={!!streaming && !lastClosed && !thinkDone}
        msgStreaming={!!streaming}
        bodyAppeared={finalText != null}
        runTotalMs={runTotalMs}
        onPreviewFile={onPreviewFile}
        canUndoFor={canUndoFor}
        onUndo={onUndo}
      />
      {/* 最终结论气泡：与过程正文共用同一分块渲染（renderContentBlocks），
          流式与完成只翻 isStreaming，不换组件身份 */}
      {finalNodes}
    </>
  )
})

/** 顶栏按钮（动态图标联动版）：鼠标落在按钮任意区域——图标/名称/留白——都通过 ref 触发图标动画；
 *  animateicons 默认只在图标自身 hover 时动画，名称与留白区域 hover 无响应，此处统一提升到按钮级。 */
export function TopbarBtn({ icon: Icon, size = 12, btnRef, baseClass = 'agent-code-topbar-btn', className, active, onClick, title, children, iconClassName }: {
  icon: React.ElementType
  size?: number
  btnRef?: React.Ref<HTMLButtonElement>
  baseClass?: string
  className?: string
  active?: boolean
  onClick?: () => void
  title?: string
  children?: React.ReactNode
  iconClassName?: string
}) {
  const iconRef = useRef<AniIconHandle>(null)
  // 原生 title 换自定义气泡（与导航栏同款）：已有图标 hover 动画，走 showTip/hideTip 合并进去
  const { tipNode, showTip, hideTip } = useBubbleTip()
  // 动态图标包（@animateicons）不是全量覆盖：Database / Wrench / FileDown / ImageDown
  // 没有动态版，ref 上拿不到 startAnimation。这类图标降级用一段 CSS 弹跳动画，
  // 保证所有顶栏按钮 hover 都有图标动效反馈，风格靠参数贴近 animateicons。
  const [cssBounce, setCssBounce] = useState(false)
  return (
    <button
      ref={btnRef}
      className={`${baseClass}${active ? ' active' : ''}${className ? ' ' + className : ''}`}
      onClick={onClick}
      onMouseEnter={(e) => {
        if (typeof iconRef.current?.startAnimation === 'function') iconRef.current.startAnimation()
        else setCssBounce(true)
        if (title) showTip(title, e.currentTarget)
      }}
      onMouseLeave={() => {
        iconRef.current?.stopAnimation?.()
        setCssBounce(false)
        hideTip()
      }}
    >
      {tipNode}
      <Icon ref={iconRef as never} size={size} className={`${iconClassName ?? ''}${cssBounce ? ' topbar-icon-bounce' : ''}`} />
      {children}
    </button>
  )
}

/** 输入框按钮（动态图标联动版）：整按钮 hover 即触发 @animateicons 动画，与顶栏 TopbarBtn 同款。 */
export const AniIconButton = React.forwardRef<HTMLButtonElement, {
  icon: React.ElementType
  size?: number
  onClick?: () => void
  onMouseDown?: (e: React.MouseEvent) => void
  className?: string
  title?: string
  disabled?: boolean
  children?: React.ReactNode
}>(function AniIconButton({ icon: Icon, size = 14, onClick, onMouseDown, className, title, disabled, children }, ref) {
  const iconRef = useRef<AniIconHandle>(null)
  // 原生 title 换自定义气泡（与导航栏同款）：已有图标 hover 动画，走 showTip/hideTip 合并进去；
  // title 仍由调用方透传（有可见文字的按钮不用加 aria-label，纯图标按钮此处统一从 title 派生可读名）。
  // disabled 的按钮收不到鼠标事件，事件挂外层 span 保住提示。
  const { tipNode, showTip, hideTip } = useBubbleTip()
  const handleEnter = (e: React.MouseEvent<HTMLElement>) => { iconRef.current?.startAnimation?.(); if (title) showTip(title, e.currentTarget) }
  const handleLeave = () => { iconRef.current?.stopAnimation?.(); hideTip() }
  if (disabled && title) {
    return (
      <>
        <span style={{ display: 'inline-flex' }} onMouseEnter={handleEnter} onMouseLeave={handleLeave}>
          <button
            ref={ref}
            className={className}
            onClick={onClick}
            onMouseDown={onMouseDown}
            aria-label={title}
            disabled={disabled}
          >
            <Icon ref={iconRef as never} size={size} />
            {children}
          </button>
        </span>
        {tipNode}
      </>
    )
  }
  return (
    <button
      ref={ref}
      className={className}
      onClick={onClick}
      onMouseDown={onMouseDown}
      aria-label={title}
      disabled={disabled}
      onMouseEnter={handleEnter}
      onMouseLeave={handleLeave}
    >
      {tipNode}
      <Icon ref={iconRef as never} size={size} />
      {children}
    </button>
  )
})

// ── 已完成助手消息行组件（React.memo）──
// 流式期间每次 commit（~50ms）整页都会重渲染；已完成消息的 msg 对象引用在 commit 之间
// 保持不变（只有流式那条消息被替换），所以用 React.memo + 稳定 actionsRef 让已完成行
// 完全跳过 reconcile——整页渲染成本从实测的 15-40ms 降到 ~2ms。
// AgentMsgRowActions / RenderSegmentsOpts 类型已抽至 agent-code/types（对外契约类型）

// segments 渲染（思考链 / 工具卡 / 正文气泡）：流式分支与完成分支共用同一实现
// （原为 AgentCodeView 内部闭包，抽到模块级供 AgentMessageRow 复用，避免两处拷贝漂移）。
//
// 时间线布局：一级标题常驻；思考段 + 工具卡组按 segments 原序分批收成二级标题块，
// 过程正文段拆到链外以普通正文气泡渲染（因此正文会把链切成多段）；带 final 标记的
// 正文段视为最终结论，独立成泡。工具卡一律收进链内（正文不承载工具卡）。
// 旧消息无该标记，回退到「最后一段 + 标题」的位置判断。
// 附带保证（沿用原平铺修复）：任意顺序的段都按位渲染，不丢内容。
export function renderSegmentsFor(segments: NonNullable<AgentMessage['segments']>, msgId: string, streaming: boolean, tailToolCalls: NonNullable<AgentMessage['toolCalls']> | undefined, o: RenderSegmentsOpts): React.ReactNode[] {
  // 流式尾部实时工具卡（尚未切分进 segments）：它的存在说明模型在最终正文后又发起了调用
  const hasTailTools = !!tailToolCalls && tailToolCalls.length > 0
  const lastSeg = segments[segments.length - 1]
  // 本消息是否存在思考段：旧消息回退判断需要
  const sawThink = segments.some(s => s.kind === 'think')
  let finalText: string | null = null
  let finalTextIdx = -1
  // 收尾说明：标题之前的文字降级为过程正文（仅旧消息回退路径使用）
  let finalLeadText: string | null = null
  // 新消息：边界由段上的 final 标记给出，不靠文字猜测
  const usesFinalMark = segments.some(s => s.kind === 'text' && s.final !== undefined)
  if (usesFinalMark) {
    for (let i = 0; i < segments.length; i++) {
      const s = segments[i]!
      if (s.kind === 'text' && s.final === true && s.content.trim() !== '') {
        if (!hasTailTools) {
          finalTextIdx = i
          finalText = s.content
        }
        break
      }
    }
  } else if (!hasTailTools && lastSeg && lastSeg.kind === 'text' && lastSeg.content.trim() !== '') {
    const raw = lastSeg.content
    const m = /(?:^|\n)#{1,6}[ \t]/.exec(raw)
    // 流式期间的提升门槛：交错推理（思考→正文→思考）场景下，生长中的过程正文随时是
    // 「最后一段」，无条件提升会让它跳出链外、思考恢复时又跳回链内。因此流式期间只在
    // 两类信号下才提升：① 本消息没有思考段（无思考链的普通消息，维持原行为）；
    // ② 正文已出现 Markdown 标题（真实最终输出的起跑信号）。非流式（整轮结束）无条件
    // 提升，正文定格到链外泡——那是唯一一次位置变化，属正常转场。
    const promotable = !streaming || !sawThink || m != null
    if (promotable) {
      finalTextIdx = segments.length - 1
      const cut = m ? (raw[m.index] === '#' ? m.index : m.index + 1) : -1
      if (cut > 0 && raw.slice(0, cut).trim() !== '') {
        finalLeadText = raw.slice(0, cut)
        finalText = raw.slice(cut)
      } else {
        finalText = raw
      }
    }
  }
  const items: ThinkChainItem[] = []
  let value = ''
  let valueDurationMs: number | undefined
  segments.forEach((seg, i) => {
    if (seg.kind === 'think') {
      // 生长中的思考段（最后一段且仍在流式）：即使内容暂空也保留（等待态/流式渲染标记）
      const isLive = streaming && !o.thinkDone && !hasTailTools && i === segments.length - 1
      if (seg.content.trim() === '' && !isLive) return
      // 首个非空思考段作为容器主文本（value，沿用流式节流管线）；其余为链内续段
      if (!value && seg.content.trim() !== '') {
        value = seg.content
        if (seg.durationMs != null) valueDurationMs = seg.durationMs
        return
      }
      items.push({ kind: 'think', segKey: `s${i}`, content: seg.content, ...(seg.durationMs != null ? { durationMs: seg.durationMs } : {}), ...(isLive ? { streaming: true } : {}) })
      return
    }
    if (seg.kind === 'tools') {
      if (seg.toolCalls.length > 0) items.push({ kind: 'tools', segKey: `t${seg.toolCalls[0]!.id}`, toolCalls: seg.toolCalls, ...(seg.durationMs != null ? { durationMs: seg.durationMs } : {}) })
      return
    }
    // 正文段按时间线收纳进容器；空正文段跳过
    if (i === finalTextIdx || seg.content.trim() === '') return
    items.push({
      kind: 'text',
      segKey: `s${i}`,
      content: seg.content,
      // 链内生长中的末段：用轻量流式管线，避免整段 Markdown 每帧重解析
      ...(streaming && i === segments.length - 1 ? { live: true } : {})
    })
  })
  // 收尾说明：接在最后一个批之后，作为链内最后一段过程正文（排在最终输出之前）。
  if (finalLeadText != null) items.push({ kind: 'text', segKey: 'final-lead', content: finalLeadText })
  if (hasTailTools) items.push({ kind: 'tools', segKey: `t${tailToolCalls![0]!.id}`, toolCalls: tailToolCalls! })

  const out: React.ReactNode[] = []
  if (sawThink || items.length > 0) {
    out.push(
      <ThinkBlock
        key="think-chain"
        value={value}
        durationMs={valueDurationMs}
        // closed 只表达「本次运行已结束」：流式期间恒 false、运行结束单调翻转为 true。
        // 不再并入 thinkDone——它是「思考↔正文/工具」的阶段电平，会随模型输出交替往返
        // 翻转（思考→正文→思考时 false→true→false），曾导致容器「收起 → 重开」反复横跳。
        // thinkDone 仅保留在下方 isStreaming 中控制「思考中」转圈。
        closed={!streaming}
        isStreaming={streaming && !o.thinkDone && !hasTailTools && lastSeg?.kind === 'think'}
        msgStreaming={streaming}
        bodyAppeared={finalTextIdx >= 0}
        streamStartAt={o.streamStartAt}
        runTotalMs={o.runTotalMs}
        meta={o.meta}
        items={items}
        onPreviewFile={o.onPreviewFile}
        canUndoFor={o.canUndoFor}
        onUndo={(tc) => o.onUndo(msgId, tc)}
      />
    )
  }
  if (finalTextIdx >= 0 && finalText != null) {
    // 最终正文与「链外过程正文」共用同一分块渲染（文本气泡 / Mermaid / Chart / SVG / ECharts）。
    // streaming 透传：流式期间不把未闭合的 mermaid/svg 代码当图表渲染（见 parseContentToBlocks：
    // 未闭合围栏会产出 streaming 标记，SvgCard 靠它走 innerHTML 渐进渲染分支）。
    out.push(<React.Fragment key="final-text">{renderContentBlocks(finalText, streaming, `final-${msgId}`)}</React.Fragment>)
  }
  return out
}

// 消息级「复制」：自带 2s 成功反馈（与 CodeBlock 同一复位节奏）。
// 独立成组件是为了复制态的两次变化不牵动整行消息重渲染。
const MessageCopyButton = React.memo(function MessageCopyButton({ text, onCopy, tip }: {
  text: string
  onCopy: (text: string) => void
  tip: ReturnType<typeof useBubbleTip>['tipHandlers']
}) {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current) }, [])
  const handleCopy = () => {
    onCopy(text)
    setCopied(true)
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => setCopied(false), 2000)
  }
  return (
    <button
      className="chat-msg-action-btn"
      aria-label={copied ? '已复制' : '复制'}
      {...tip(copied ? '已复制' : '复制')}
      onClick={handleCopy}
    >
      {copied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
    </button>
  )
})

// 「已停止生成」徽标（流式/完成分支共用）
export const stoppedBadge = (
  <div className="chat-msg-stopped-badge">
    <CircleStopIcon size={10} />
    <span>已停止生成</span>
  </div>
)

// 助手消息行：流式与完成的统一渲染者——streaming 期间订阅 liveAgentMsg 切片
// （selector 按消息 id 短路：非本行 commit 返回 null，零重渲染，保持「仅流式行 ~50ms
// 更新」的性能特性）；finalize 时 live 清空 → 回退到 msg 完成态渲染。流式/完成切换
// 只变化 props、不卸载重挂，思考块/工具卡/正文容器 DOM 全程连续 → 消除完成瞬间的跳动。

export const AgentMessageRow = React.memo(function AgentMessageRow({ msg, isLast, loading, actionsRef, streaming, modelLabel, thinkDone, streamStartAt, onRate, modelTemplateId, plainChat, isSpeaking }: {
  msg: AgentMessage
  isLast: boolean
  loading: boolean
  actionsRef: React.MutableRefObject<AgentMsgRowActions>
  streaming?: boolean
  modelLabel?: string
  thinkDone?: boolean
  streamStartAt?: number  // 流开始时刻：pending 思考卡与思考块实时计时共用（连续不回退）
  onRate?: (v: number | null) => void  // t/s 采样上报（parent 持久化进消息）
  modelTemplateId?: string  // 模型指标 key（StreamingBadge 订阅 modelMetrics[templateId].nDecoded 取真实解码数）
  /** 纯聊天模式：额外显示朗读 / 继续生成 / 删除（工作台模式不显示这些聊天向操作） */
  plainChat?: boolean
  /** 本条是否正在朗读。传布尔而不是 speakingId：布尔只在命中的那一行变化，
      传 id 会让窗口内每一行都拿到新 prop，一次朗读开关整屏重渲染。 */
  isSpeaking?: boolean
}) {
  // 流式切片订阅：id 不匹配时返回 null（引用恒定 → 该行不随其它 commit 重渲染）。
  // 流式行：live 每次 commit 是新对象 → 只这一行跟随更新。
  const live = useStore(s => (s.liveAgentMsg && s.liveAgentMsg.id === msg.id) ? s.liveAgentMsg : null)
  const isStreaming = !!streaming && !!live
  // 原生 title 换自定义气泡（与导航栏同款，见 useBubbleTip；return 里放一次 {tipNode}）
  const { tipHandlers: tip, tipNode } = useBubbleTip()
  const src = isStreaming ? live : msg
  const a = actionsRef.current
  const toolCalls = src.toolCalls ?? []
  const hasToolCalls = toolCalls.length > 0
  const allToolsDone = toolCalls.every(t => t.status === 'done')
  const showFileSummary = !isStreaming && hasToolCalls && allToolsDone
  const fileSummary = showFileSummary ? (
    <FileChangeSummary toolCalls={msg.toolCalls} onOpenChange={a.openGitDiffAt} canUndoAll={!!(msg.toolCalls?.some(t => a.canUndoFor(t)))} onUndoAll={() => a.handleUndoAll(msg.id, msg.toolCalls)} />
  ) : null
  const actions = !isStreaming ? (
    <div className="chat-msg-actions">
      {tipNode}
      <MessageCopyButton text={msg.content || ''} onCopy={a.copyMessage} tip={tip} />
      {isLast && (
        <span style={{ display: 'inline-flex' }} {...tip('重新生成')}>
          <button className="chat-msg-action-btn" aria-label="重新生成" onClick={() => a.regenerateAt(msg.id)} disabled={loading}><RefreshCwIcon size={13} /></button>
        </span>
      )}
      {/* 朗读 / 继续生成 / 删除只在纯聊天模式出现：工作台模式的消息带工具调用与文件改动，
          这些聊天向操作在那边没有意义，也不该混进工作流的操作区 */}
      {plainChat && msg.role === 'assistant' && (
        <>
          <button
            className="chat-msg-action-btn"
            aria-label={isSpeaking ? '停止朗读' : '朗读'}
            {...tip(isSpeaking ? '停止朗读' : '朗读')}
            onClick={() => (isSpeaking ? a.stopSpeak() : a.speakMessage(msg.id, msg.content || ''))}
          >
            {isSpeaking ? <CircleStopIcon size={12} /> : <Volume2Icon size={13} />}
          </button>
          {isLast && (
            <span style={{ display: 'inline-flex' }} {...tip('继续生成')}>
              <button className="chat-msg-action-btn" aria-label="继续生成" onClick={() => a.continueAt(msg.id)} disabled={loading}><PlayIcon size={13} /></button>
            </span>
          )}
          <span style={{ display: 'inline-flex' }} {...tip('删除这条回复')}>
            <button className="chat-msg-action-btn" aria-label="删除这条回复" onClick={() => a.deleteMessage(msg.id)} disabled={loading}><Trash2Icon size={13} /></button>
          </span>
        </>
      )}
    </div>
  ) : null
  // 撤销回调固定引用：内联箭头每次渲染都新建，会让下游 memo（StreamingContent）失效
  const onUndoStable = useCallback(
    (tc: NonNullable<AgentMessage['toolCalls']>[number]) => a.onUndo(msg.id, tc),
    [a, msg.id]
  )
  // 已切分进 segments 的工具调用 id：流式时把「当前轮尚未切分」的工具卡作为实时尾部追加，
  // 避免流式期所有工具卡堆在顶部、完成后才跳回交错。
  const liveToolCalls = useMemo(() => {
    if (!isStreaming || !live) return undefined
    const segmentedToolIds = new Set<string>()
    if (live.segments) for (const seg of live.segments) if (seg.kind === 'tools') for (const t of seg.toolCalls) segmentedToolIds.add(t.id)
    return (live.toolCalls || []).filter(t => !segmentedToolIds.has(t.id))
  }, [isStreaming, live])
  // 首 token 前（无正文/无思考/无工具）：pending 态思考卡（ThinkGrid + 思考中 + 连续计时），
  // 首个思考段到达后由同一思考卡接管，避免等待窗口留白且全程无跳变
  const pendingFirstToken = isStreaming && !src.content && !(src.segments?.length) && !hasToolCalls
  // 模型名/token 计数徽标：常驻思考块头部（流式中含 t/s 速率采样，
  // 完成后模型名/token 总数/t/s（持久化 lastTps 还原）保留不消失）
  // 用 useMemo 固定元素引用：它作为 ThinkBlock 的 prop，每次新建会让 memo 失效
  const label = src.modelLabel || modelLabel
  const meta = useMemo(() => (label ? (
    <StreamingBadge
      modelLabel={label}
      live={isStreaming}
      persistedTps={isStreaming ? undefined : src.lastTps}
      decoded={src.decodedTokens}
      onRate={onRate}
      templateId={modelTemplateId}
    />
  ) : null), [label, isStreaming, src.lastTps, src.decodedTokens, onRate, modelTemplateId])
  // segments 渲染结果整体 memo：items 数组、meta 元素、onUndo 引用全部稳定后，
  // ThinkBlock 的 memo 才真正生效（否则每 commit 都是新引用，memo 等于没写）
  const segmentsNode = useMemo(() => {
    if (!src.segments || src.segments.length === 0) return null
    return renderSegmentsFor(src.segments, msg.id, isStreaming, liveToolCalls, {
      thinkDone: isStreaming ? !!thinkDone : true,
      onPreviewFile: a.onPreviewFile, canUndoFor: a.canUndoFor, onUndo: a.onUndo,
      streamStartAt: isStreaming ? streamStartAt : undefined,
      runTotalMs: src.thinkTotalMs,
      meta
    })
  }, [src.segments, msg.id, isStreaming, liveToolCalls, thinkDone, a, streamStartAt, src.thinkTotalMs, meta])
  if (src.segments && src.segments.length > 0) {
    // segments 已切分：时间线布局（一级标题常驻 + 二级标题块 + 链外过程正文，最终正文独立成泡），
    // 完成后同一结构静态渲染（ThinkBlock closed、正文只翻 isStreaming）。
    return (
      <>
        {segmentsNode}

        {src.stopped && stoppedBadge}
        {fileSummary}
        {actions}
      </>
    )
  }
  // 兜底：流式首 token 前（pending 思考卡 + 实时内容）或旧消息（无 segments，传统布局）
  return (
    <>
      {src.stopped && stoppedBadge}
      {pendingFirstToken && (
        <ThinkBlock pending value="" closed={false} isStreaming msgStreaming streamStartAt={streamStartAt} />
      )}
      <StreamingContent content={src.content} streaming={isStreaming} toolCalls={src.toolCalls || undefined} runTotalMs={src.thinkTotalMs} onPreviewFile={a.onPreviewFile} canUndoFor={a.canUndoFor} onUndo={onUndoStable} />

      {!isStreaming && hasToolCalls && fileSummary}
      {!isStreaming && !hasToolCalls && actions}
    </>
  )
})
