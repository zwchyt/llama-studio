// 内置浏览器 PDF 预览：主进程抓取 PDF 字节 → pdf.js 渲染 canvas + 可选中文本层。
// 自带 PDF 工具栏（页码跳转 / 缩放 / 旋转 / 适应宽度），选区旁弹「发送给 Agent / 引用到输入框」。
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getDocument, renderTextLayer, type PDFDocumentProxy } from 'pdfjs-dist'
import { ChevronLeft, ChevronRight, ZoomIn, ZoomOut, RotateCw, Maximize } from 'lucide-react'
import 'pdfjs-dist/build/pdf.worker.js'
import 'pdfjs-dist/web/pdf_viewer.css'

export interface BrowserPdfViewProps {
  url: string
  zoom: number
  /** 打开后要跳到的页码（1 开始） */
  page?: number
  /** 页码请求序号：同一页重复请求也能触发一次跳转 */
  pageSeq?: number
  onSendToAgent?: (text: string, label?: string) => void
  onQuoteToInput?: (text: string, label?: string) => void
  /** PDF 解析完成/失败回执（给浏览器导航回执用） */
  onLoad?: (r: { ok: boolean; title?: string; error?: string }) => void
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function fileNameOf(url: string): string {
  try {
    const p = new URL(url).pathname.split('/').filter(Boolean).pop() || ''
    return decodeURIComponent(p) || 'PDF'
  } catch {
    return 'PDF'
  }
}

/** Unicode 数学字母/数字（𝑥、𝛼、𝐀 等）归一化成普通字符，避免复制后显示成乱码方块 */
const MATH_ALPHANUM_RANGES: Array<[number, number, 'A' | 'a' | '0', number]> = [
  [0x1D400, 0x1D419, 'A', 26], [0x1D41A, 0x1D433, 'a', 26], // bold
  [0x1D434, 0x1D44D, 'A', 26], [0x1D44E, 0x1D467, 'a', 26], // italic
  [0x1D468, 0x1D481, 'A', 26], [0x1D482, 0x1D49B, 'a', 26], // bold italic
  [0x1D4D0, 0x1D4E9, 'A', 26], [0x1D4EA, 0x1D503, 'a', 26], // bold script
  [0x1D504, 0x1D51D, 'A', 26], [0x1D51E, 0x1D537, 'a', 26], // fraktur
  [0x1D538, 0x1D551, 'A', 26], [0x1D552, 0x1D56B, 'a', 26], // double-struck
  [0x1D56C, 0x1D585, 'A', 26], [0x1D586, 0x1D59F, 'a', 26], // bold fraktur
  [0x1D5A0, 0x1D5B9, 'A', 26], [0x1D5BA, 0x1D5D3, 'a', 26], // sans
  [0x1D5D4, 0x1D5ED, 'A', 26], [0x1D5EE, 0x1D607, 'a', 26], // sans bold
  [0x1D608, 0x1D621, 'A', 26], [0x1D622, 0x1D63B, 'a', 26], // sans italic
  [0x1D63C, 0x1D655, 'A', 26], [0x1D656, 0x1D66F, 'a', 26], // sans bold italic
  [0x1D670, 0x1D689, 'A', 26], [0x1D68A, 0x1D6A3, 'a', 26], // monospace
  [0x1D7CE, 0x1D7D7, '0', 10], [0x1D7D8, 0x1D7E1, '0', 10], // bold / double-struck 数字
  [0x1D7E2, 0x1D7EB, '0', 10], [0x1D7EC, 0x1D7F5, '0', 10], [0x1D7F6, 0x1D7FF, '0', 10],
]
function normalizeMathUnicode(input: string): string {
  let out = ''
  for (const ch of input) {
    const cp = ch.codePointAt(0) ?? 0
    // 希腊字母块（粗体/斜体/粗斜体/无衬线等，每块 58 个码位：前 25 大写、偏移 26 起 25 小写）
    if (cp >= 0x1D6A8 && cp <= 0x1D7CB) {
      const within = (cp - 0x1D6A8) % 58
      if (within < 25) { out += String.fromCharCode(0x391 + within); continue }
      if (within >= 26 && within <= 50) { out += String.fromCharCode(0x3B1 + (within - 26)); continue }
    }
    let mapped: string | null = null
    for (const [lo, hi, base, len] of MATH_ALPHANUM_RANGES) {
      if (cp >= lo && cp <= hi) {
        const idx = cp - lo
        mapped = String.fromCharCode(base.charCodeAt(0) + Math.min(idx, len - 1))
        break
      }
    }
    out += mapped ?? ch
  }
  return out
}

/** 从 PDF 文本层按坐标重建选区文本：pdf.js 的 span 在 DOM 里是内容流顺序，
 *  公式（上下标/分式）直接 toString 会乱序；这里按行(y)再按列(x)排序拼回去 */
function selectedPdfText(root: HTMLElement | null): string {
  const sel = window.getSelection()
  if (!root || !sel || sel.isCollapsed || sel.rangeCount === 0) return ''
  const range = sel.getRangeAt(0)
  const out: string[] = []
  const pages = Array.from(root.querySelectorAll('.browser-pdf-page'))
  for (const pageEl of pages) {
    const spans = Array.from(pageEl.querySelectorAll('.textLayer span')) as HTMLElement[]
    const picked: Array<{ x: number; y: number; t: string }> = []
    for (const sp of spans) {
      if (!range.intersectsNode(sp)) continue
      let t = ''
      for (const node of Array.from(sp.childNodes)) {
        if (node.nodeType === 3) {
          const tn = node as Text
          const data = tn.data
          let start = 0
          let end = data.length
          if (tn === range.startContainer) start = range.startOffset
          if (tn === range.endContainer) end = range.endOffset
          if (end > start) t += data.slice(start, end)
        }
      }
      t = t.replace(/\s+/g, ' ').trim()
      if (!t) continue
      const r = sp.getBoundingClientRect()
      picked.push({ x: r.left, y: r.top, t })
    }
    if (!picked.length) continue
    picked.sort((a, b) => (Math.abs(a.y - b.y) > 4 ? a.y - b.y : a.x - b.x))
    const lines: string[] = []
    let cur = ''
    let lastY: number | null = null
    for (const p of picked) {
      if (lastY === null || Math.abs(p.y - lastY) > 4) {
        if (cur) lines.push(cur.trim())
        cur = p.t
      } else {
        cur += (/[A-Za-z0-9]$/.test(cur) && /^[A-Za-z0-9]/.test(p.t) ? ' ' : '') + p.t
      }
      lastY = p.y
    }
    if (cur) lines.push(cur.trim())
    out.push(lines.join('\n'))
  }
  return normalizeMathUnicode(out.join('\n').trim())
}

function formatSelection(text: string, url: string): string {
  const quoted = text.split(/\r?\n/).map(l => '> ' + l).join('\n')
  return url ? `${quoted}\n\n来源：${url}` : quoted
}

function PdfPageView({ pdf, num, zoom, widthBase, rotation }: { pdf: PDFDocumentProxy; num: number; zoom: number; widthBase: number; rotation: number }) {
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const textRef = useRef<HTMLDivElement | null>(null)
  const taskRef = useRef<{ cancel: () => void } | null>(null)
  const drawnRef = useRef(false)
  const drawingRef = useRef(false)
  const [box, setBox] = useState<{ w: number; h: number } | null>(null)
  const [drawn, setDrawn] = useState(false)
  const [failed, setFailed] = useState(false)

  // 页面尺寸按当前旋转取（90/270 度时宽高互换）
  useEffect(() => {
    let cancelled = false
    pdf.getPage(num).then(p => {
      if (cancelled) return
      const vp = p.getViewport({ scale: 1, rotation })
      setBox({ w: vp.width, h: vp.height })
    }).catch(() => { if (!cancelled) setFailed(true) })
    return () => { cancelled = true }
  }, [pdf, num, rotation])

  // 缩放 / 宽度 / 旋转变化：退回未渲染态重新画（位图按绘制时尺寸定死）
  useEffect(() => { drawnRef.current = false; setDrawn(false) }, [zoom, widthBase, rotation])

  const draw = useCallback(async (): Promise<void> => {
    const wrap = wrapRef.current
    const canvas = canvasRef.current
    const tl = textRef.current
    if (!wrap || !canvas || !tl || !box) return
    if (drawingRef.current) return
    drawingRef.current = true
    try {
      const page = await pdf.getPage(num)
      const cssW = Math.max(240, Math.round(widthBase * zoom))
      const dpr = window.devicePixelRatio || 1
      const scale = cssW / box.w
      // canvas 按物理像素渲染（余量 1.2 防缩放发虚），CSS 尺寸 100% 跟随容器
      const renderViewport = page.getViewport({ scale: scale * dpr * 1.2, rotation })
      canvas.width = Math.ceil(renderViewport.width)
      canvas.height = Math.ceil(renderViewport.height)
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      const task = page.render({ canvasContext: ctx, viewport: renderViewport })
      taskRef.current = task
      await task.promise
      taskRef.current = null
      // 文本层：CSS 像素视口，span 绝对定位铺在 canvas 上，文字透明可选中
      const cssViewport = page.getViewport({ scale, rotation })
      tl.innerHTML = ''
      tl.style.width = `${Math.ceil(cssViewport.width)}px`
      tl.style.height = `${Math.ceil(cssViewport.height)}px`
      tl.style.setProperty('--scale-factor', String(scale))
      const textContent = await page.getTextContent()
      const tlTask = renderTextLayer({ textContentSource: textContent, container: tl, viewport: cssViewport })
      await tlTask.promise
      drawnRef.current = true
      setDrawn(true)
    } catch {
      taskRef.current = null
      setFailed(true)
    } finally {
      drawingRef.current = false
    }
  }, [pdf, num, box, zoom, widthBase, rotation])

  // 离屏释放：几百页文档只懒渲染不释放，内存会一路涨。离视口超过 900px 就把
  // canvas 位图与文本层清掉（drawn=false），滚回来时再重画。
  useEffect(() => {
    const el = wrapRef.current
    if (!el || !box) return
    const io = new IntersectionObserver(entries => {
      const e = entries[0]
      if (!e) return
      if (e.isIntersecting) {
        if (!drawnRef.current) void draw()
      } else if (drawnRef.current) {
        const c = canvasRef.current
        const tl = textRef.current
        if (c) { c.width = 0; c.height = 0 }
        if (tl) tl.innerHTML = ''
        drawnRef.current = false
        setDrawn(false)
      }
    }, { rootMargin: '900px 0px' })
    io.observe(el)
    return () => io.disconnect()
  }, [box, draw])
  // 首次 / 缩放 / 旋转 / 宽度变化后若元素在视口附近，立即重画
  useEffect(() => {
    const el = wrapRef.current
    if (!el || drawn || !box) return
    const r = el.getBoundingClientRect()
    if (r.bottom > -900 && r.top < window.innerHeight + 900) void draw()
  }, [box, drawn, draw])

  useEffect(() => () => { taskRef.current?.cancel() }, [])

  return (
    <div
      className="pdf-page browser-pdf-page"
      data-page={num}
      ref={wrapRef}
      style={box ? { aspectRatio: `${box.w} / ${box.h}`, width: `${Math.round(widthBase * zoom)}px` } : undefined}
    >
      <canvas ref={canvasRef} style={{ width: '100%', height: '100%', display: 'block' }} />
      <div ref={textRef} className="textLayer" />
      {!drawn && (
        <div className="pdf-page-state">{failed ? `第 ${num} 页渲染失败` : box ? '渲染中…' : '读取页面…'}</div>
      )}
    </div>
  )
}

export default function BrowserPdfView({ url, zoom, page, pageSeq, onSendToAgent, onQuoteToInput, onLoad }: BrowserPdfViewProps) {
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [widthBase, setWidthBase] = useState(820)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const onLoadRef = useRef(onLoad)
  onLoadRef.current = onLoad
  const sendRef = useRef(onSendToAgent)
  sendRef.current = onSendToAgent
  const quoteRef = useRef(onQuoteToInput)
  quoteRef.current = onQuoteToInput

  // ── 工具栏状态：缩放（相对适应宽度 1.0）、旋转、当前页 ──
  const [pdfScale, setPdfScale] = useState(1)
  const [rotation, setRotation] = useState(0)
  const [currentPage, setCurrentPage] = useState(1)
  const [pageInput, setPageInput] = useState('1')
  const numPages = pdf?.numPages ?? 0
  const effZoom = zoom * pdfScale

  useEffect(() => {
    setPdf(null)
    setError(null)
    setPdfScale(1)
    setRotation(0)
    setCurrentPage(1)
    setPageInput('1')
    let cancelled = false
    let doc: PDFDocumentProxy | null = null
    ;(async () => {
      try {
        const res = await window.api.fetchBinaryUrl(url)
        if (cancelled) return
        if (!res?.ok || !res.base64) {
          const msg = res?.error || 'PDF 下载失败'
          setError(msg)
          onLoadRef.current?.({ ok: false, error: msg })
          return
        }
        const d = await getDocument({ data: b64ToBytes(res.base64) }).promise
        if (cancelled) { void d.destroy(); return }
        doc = d
        setPdf(d)
        onLoadRef.current?.({ ok: true, title: fileNameOf(res.finalUrl || url) })
      } catch (e) {
        if (cancelled) return
        const msg = e instanceof Error ? e.message : String(e)
        setError(`PDF 解析失败：${msg}`)
        onLoadRef.current?.({ ok: false, error: msg })
      }
    })()
    return () => {
      cancelled = true
      void doc?.destroy()
    }
  }, [url])

  // 容器宽度：页面宽度跟随滚动区宽度（适应宽度）
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const measure = () => setWidthBase(Math.max(320, el.clientWidth - 32))
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // ── 当前页跟踪：滚动时取视口中心所在的页 ──
  const updateCurrentPage = useCallback(() => {
    const sc = scrollRef.current
    if (!sc) return
    const pages = Array.from(sc.querySelectorAll('.browser-pdf-page')) as HTMLElement[]
    if (!pages.length) return
    const sr = sc.getBoundingClientRect()
    const mid = sr.top + sr.height / 2
    let best = 1
    for (const p of pages) {
      const r = p.getBoundingClientRect()
      const n = Number(p.dataset.page || 0)
      if (n && r.top <= mid && r.bottom >= mid) { best = n; break }
      if (n && r.top > mid) { best = n; break }
    }
    setCurrentPage(prev => {
      if (prev !== best) setPageInput(String(best))
      return best
    })
  }, [])
  useEffect(() => {
    const sc = scrollRef.current
    if (!sc || !pdf) return
    let raf = 0
    const onScroll = () => {
      if (raf) return
      raf = requestAnimationFrame(() => { raf = 0; updateCurrentPage() })
    }
    sc.addEventListener('scroll', onScroll, { passive: true })
    const t = window.setTimeout(updateCurrentPage, 60)
    return () => { sc.removeEventListener('scroll', onScroll); window.clearTimeout(t); cancelAnimationFrame(raf) }
  }, [pdf, updateCurrentPage])

  const jumpToPage = useCallback((n: number) => {
    const sc = scrollRef.current
    if (!sc || !numPages) return
    const target = Math.min(numPages, Math.max(1, Math.floor(n) || 1))
    const el = sc.querySelector(`.browser-pdf-page[data-page="${target}"]`) as HTMLElement | null
    if (el) sc.scrollTop = Math.max(0, el.offsetTop - 8)
    setCurrentPage(target)
    setPageInput(String(target))
  }, [numPages])

  const fitWidth = useCallback(() => setPdfScale(1), [])

  // 外部请求跳页（browser_show 带 page）：PDF 加载完成后跳到指定页
  const lastPageSeqRef = useRef<number | null>(null)
  useEffect(() => {
    if (!pdf || !page || page < 1) return
    const seq = pageSeq ?? 0
    if (lastPageSeqRef.current === seq) return
    lastPageSeqRef.current = seq
    const t = window.setTimeout(() => jumpToPage(page), 80)
    return () => window.clearTimeout(t)
  }, [pdf, page, pageSeq, jumpToPage])

  // ── 选区浮层：拖选文本后弹出「发送给 Agent / 引用到输入框」 ──
  const [selPop, setSelPop] = useState<{ x: number; y: number; text: string } | null>(null)
  const onMouseUp = useCallback((e: React.MouseEvent) => {
    const t = e.target as HTMLElement | null
    if (t && t.closest && t.closest('.browser-pdf-selbar')) return
    window.setTimeout(() => {
      const sel = window.getSelection()
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) { setSelPop(null); return }
      // 按坐标重建（公式不乱序）+ Unicode 数学字母归一化
      const text = selectedPdfText(scrollRef.current)
      if (!text) { setSelPop(null); return }
      if (text.length > 2000) { setSelPop(null); return }
      const rect = sel.getRangeAt(0).getBoundingClientRect()
      setSelPop({
        x: Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - 280)),
        y: Math.max(8, rect.top - 40),
        text,
      })
    }, 0)
  }, [])
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null
      if (t && t.closest && t.closest('.browser-pdf-selbar')) return
      setSelPop(null)
    }
    const onScroll = () => setSelPop(null)
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [])
  const emit = useCallback((type: 'send' | 'quote') => {
    if (!selPop) return
    const payload = formatSelection(selPop.text, url)
    const label = `网页选区 · ${selPop.text.replace(/\s+/g, ' ').slice(0, 14)}`
    if (type === 'send') sendRef.current?.(payload, label)
    else quoteRef.current?.(payload, label)
    setSelPop(null)
    try { window.getSelection()?.removeAllRanges() } catch { /* ignore */ }
  }, [selPop, url])

  const pages = useMemo(() => (pdf ? Array.from({ length: pdf.numPages }, (_, i) => i + 1) : []), [pdf])

  return (
    <div className="browser-pdf-view" ref={rootRef}>
      <div className="browser-pdf-toolbar">
        <div className="browser-pdf-toolbar-inner">
        <button type="button" className="browser-pdf-tbtn" onClick={() => jumpToPage(currentPage - 1)} disabled={currentPage <= 1} title="上一页" aria-label="上一页">
          <ChevronLeft size={13} />
        </button>
        <input
          className="browser-pdf-pageinput"
          value={pageInput}
          onChange={(e) => setPageInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
          onKeyDown={(e) => { if (e.key === 'Enter') jumpToPage(Number(pageInput)) }}
          onBlur={() => jumpToPage(Number(pageInput) || currentPage)}
          aria-label="页码"
        />
        <span className="browser-pdf-pagetotal">/ {numPages || '–'}</span>
        <button type="button" className="browser-pdf-tbtn" onClick={() => jumpToPage(currentPage + 1)} disabled={currentPage >= numPages} title="下一页" aria-label="下一页">
          <ChevronRight size={13} />
        </button>
        <span className="browser-pdf-tsep" />
        <button type="button" className="browser-pdf-tbtn" onClick={() => setPdfScale(s => Math.max(0.5, Math.round((s - 0.1) * 10) / 10))} title="缩小" aria-label="缩小">
          <ZoomOut size={13} />
        </button>
        <span className="browser-pdf-zoomlabel" title="缩放比例">{Math.round(pdfScale * 100)}%</span>
        <button type="button" className="browser-pdf-tbtn" onClick={() => setPdfScale(s => Math.min(3, Math.round((s + 0.1) * 10) / 10))} title="放大" aria-label="放大">
          <ZoomIn size={13} />
        </button>
        <button type="button" className="browser-pdf-tbtn" onClick={fitWidth} title="适应宽度" aria-label="适应宽度">
          <Maximize size={13} />
        </button>
        <span className="browser-pdf-tsep" />
        <button type="button" className="browser-pdf-tbtn" onClick={() => setRotation(r => (r + 90) % 360)} title="旋转 90°" aria-label="旋转">
          <RotateCw size={13} />
        </button>
        </div>
      </div>
      <div className="browser-pdf-scroll" ref={scrollRef} onMouseUp={onMouseUp}>
        {error ? (
          <div className="agent-browser-error">{error}</div>
        ) : !pdf ? (
          <div className="browser-pdf-loading">正在加载 PDF…</div>
        ) : (
          <div className="browser-pdf-pages">
            {pages.map(n => (
              <PdfPageView key={n} pdf={pdf} num={n} zoom={effZoom} widthBase={widthBase} rotation={rotation} />
            ))}
          </div>
        )}
      </div>
      {selPop && (
        <div
          className="browser-pdf-selbar"
          style={{ left: selPop.x, top: selPop.y }}
          onMouseDown={(e) => { e.preventDefault(); e.stopPropagation() }}
        >
          <button type="button" className="browser-pdf-selbtn browser-pdf-selbtn--primary" onClick={() => emit('send')}>发送给 Agent</button>
          <button type="button" className="browser-pdf-selbtn" onClick={() => emit('quote')}>引用到输入框</button>
        </div>
      )}
    </div>
  )
}
