import { useState, useRef, useCallback, useEffect } from 'react'
import { ArrowLeftIcon, ArrowRightIcon, RefreshCwIcon, GlobeIcon, XIcon, ExternalLinkIcon, MousePointerClickIcon, HouseIcon, PlusIcon, MinusIcon } from '@animateicons/react/lucide'
import type { MousePointerClickIconHandle } from '@animateicons/react/lucide'
import '../styles/agent-browser.css'
import { registerBrowserNavigator } from './agent-code/utils/browserController'
import { useBubbleTip } from './useBubbleTip'
import BrowserPdfView from './agent-code/agent-preview/BrowserPdfView'
import { useThemeStore } from '../store/themeStore'
// 注释工具脚本（?raw 打包为字符串）：webview dom-ready 后 executeJavaScript 注入。
// 不走 webview preload 属性——preload 仅接受 file: 协议，dev 模式（http 页面）无法加载。
import AGENT_ANNOTATE_SCRIPT from '../utils/agentAnnotateScript.js?raw'

// Electron webview 元素的最小类型接口（仅声明组件实际使用的 API）
interface WebviewElement extends HTMLElement {
  setZoomFactor(factor: number): void
  canGoBack(): boolean
  canGoForward(): boolean
  loadURL(url: string): Promise<void>
  goBack(): void
  goForward(): void
  reload(): void
  stop(): void
  getURL(): string
  readonly isLoading: boolean
  focus(): void
  setAudioMuted(muted: boolean): void
  getWebContentsId(): number
  executeJavaScript(code: string): Promise<any>
}

// preload 上报的注释条目（与 agentAnnotateScript.js 的注释结构一致）
export interface UiAnnotation {
  id: string
  kind: 'element' | 'area' | 'multi' | 'text'
  elements: { selector: string; tag: string; name: string; summary: string }[]
  rect?: { x: number; y: number; w: number; h: number }
  text?: string
  styles: Record<string, string>
  component: string
  note: string
  url: string
  ts: number
}

export const ANNOTATION_KIND_LABEL: Record<UiAnnotation['kind'], string> = {
  element: '元素', area: '区域', multi: '多选', text: '文本',
}

// 注释 → 给 Agent 的结构化 Markdown（选择器/组件链/样式/反馈，仿 Agentation Schema）
export function formatAnnotations(list: UiAnnotation[]): string {
  const head = list[0]?.url || ''
  const lines = [
    '# 页面 UI 反馈注释',
    `页面: ${head}`,
    `数量: ${list.length} 条`,
    '',
    ...list.map((a, i) => {
      const style = Object.entries(a.styles || {}).map(([k, v]) => `${k}: ${v}`).join('; ')
      const l = [`## ${i + 1}. ${a.note}`]
      if (a.kind === 'area' && a.rect) {
        l.push('- 类型: 区域')
        l.push(`- 区域: ${Math.round(a.rect.w)}×${Math.round(a.rect.h)} @ (${Math.round(a.rect.x)}, ${Math.round(a.rect.y)})（视口坐标）`)
        if (a.elements.length) l.push(`- 覆盖元素: ${a.elements.map(e => '`' + e.selector + '`').join(' / ')}`)
      } else if (a.kind === 'multi') {
        l.push(`- 类型: 多选（${a.elements.length} 个元素）`)
        a.elements.forEach(e => l.push(`- 选择器: \`${e.selector}\`（<${e.tag}${e.name ? ' ' + e.name : ''}>${e.summary ? ' "' + e.summary + '"' : ''}）`))
        if (style) l.push(`- 计算样式: ${style}`)
      } else if (a.kind === 'text') {
        l.push('- 类型: 文本')
        if (a.text) l.push(`- 引用文本: "${a.text}"`)
        const e = a.elements[0]
        if (e) l.push(`- 元素: \`${e.selector}\`（<${e.tag}>）`)
      } else {
        const e = a.elements[0] || {}
        l.push(`- 选择器: \`${e.selector || ''}\``)
        l.push(`- 元素: <${e.tag || ''}${e.name ? ' ' + e.name : ''}>`)
        if (e.summary) l.push(`- 文本: "${e.summary}"`)
        if (a.component) l.push(`- React 组件链: ${a.component}`)
        if (style) l.push(`- 计算样式: ${style}`)
      }
      return l.filter(Boolean).join('\n')
    }),
  ]
  return lines.join('\n')
}

/** 网页选区 → 给 Agent 的引用文本 */
export function formatSelectionText(a: { text: string; url?: string }): string {
  const quoted = a.text.split(/\r?\n/).map(l => '> ' + l).join('\n')
  return a.url ? `${quoted}\n\n来源：${a.url}` : quoted
}

/** URL 是否是 PDF（路径以 .pdf 结尾，忽略查询串与 hash） */
function isPdfUrl(u: string): boolean {
  try {
    const p = new URL(u).pathname
    return /\.pdf$/i.test(p)
  } catch {
    return /\.pdf(?:[?#]|$)/i.test(u)
  }
}

/** 综合判断是否 PDF：.pdf 后缀直接认；/pdf/ 路径（如 arXiv）先让主进程校验 Content-Type，
 *  避免 /pdf/ 路径的 HTML 页被误判；普通 URL 不额外探测（不增加导航延迟） */
async function detectPdfUrl(u: string): Promise<boolean> {
  if (isPdfUrl(u)) return true
  let path = ''
  try { path = new URL(u).pathname } catch { return false }
  if (!/\/pdf\//i.test(path) && !/\/pdf$/i.test(path)) return false
  try {
    const r = await window.api.probePdfUrl(u)
    if (r && r.ok) return r.pdf === true
  } catch { /* 探测失败退回路径启发 */ }
  return true
}

export default function AgentBrowser({ visible = true, onSendToAgent, onQuoteToInput }: { visible?: boolean; onSendToAgent?: (text: string, label?: string) => void; onQuoteToInput?: (text: string, label?: string) => void }) {
  // 原生 title 换自定义气泡（与导航栏同款，见 useBubbleTip；return 里放一次 {tipNode}）
  const { tipHandlers: tip, tipNode, showTip, hideTip } = useBubbleTip()
  const theme = useThemeStore(s => s.theme)
  const themeRef = useRef(theme)
  themeRef.current = theme
  const sendRef = useRef(onSendToAgent)
  sendRef.current = onSendToAgent
  const quoteRef = useRef(onQuoteToInput)
  quoteRef.current = onQuoteToInput
  const [initialUrl, setInitialUrl] = useState('')
  const [pdfUrl, setPdfUrl] = useState<string | null>(null)
  const [pdfReloadKey, setPdfReloadKey] = useState(0)
  // PDF 页码跳转请求（seq 保证同一页重复请求也能触发跳转）
  const [pdfPageReq, setPdfPageReq] = useState<{ page: number; seq: number } | null>(null)
  const pdfHostRef = useRef<HTMLDivElement | null>(null)
  const [inputUrl, setInputUrl] = useState('')
  const [title, setTitle] = useState('')
  const [loading, setLoading] = useState(false)
  const [canGoBack, setCanGoBack] = useState(false)
  const [canGoForward, setCanGoForward] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [crashed, setCrashed] = useState(false)
  const [unresponsive, setUnresponsive] = useState(false)
  const [zoom, setZoom] = useState(1)
  const [annotateActive, setAnnotateActive] = useState(false)
  const [annotations, setAnnotations] = useState<UiAnnotation[]>([])
  const zoomRef = useRef(zoom)
  useEffect(() => { zoomRef.current = zoom }, [zoom])
  const webviewRef = useRef<WebviewElement | null>(null)
  // 元素选择按钮的动态指针图标：悬停时播放点击动画
  const annotateIconRef = useRef<MousePointerClickIconHandle>(null)
  // webview 是否已完成挂载并触发过 dom-ready：未就绪时调 executeJavaScript 会抛
  // "The WebView must be attached to the DOM and the dom-ready event emitted..."
  const readyRef = useRef(false)
  const execPage = useCallback((code: string) => {
    const wv = webviewRef.current
    if (!wv || !readyRef.current) return
    try { void wv.executeJavaScript(code).catch(() => {}) } catch {}
  }, [])
  const inputRef = useRef<HTMLInputElement>(null)

  // ── Agent browser_show：受控导航 ──
  // 主进程已校验/落盘出最终 URL，这里只负责让预览区加载它，并把加载结果回传主进程。
  // 回执由 did-stop-loading / did-fail-load 触发，本侧再兜一层超时避免工具永久挂起。
  const pendingNavRef = useRef<{ resolve: (r: { ok: boolean; title?: string; url?: string; error?: string }) => void; timer: ReturnType<typeof setTimeout>; url: string } | null>(null)
  // 导航回执里要带页面标题，但 navigator 只注册一次（闭包会固定），故用 ref 镜像 title
  const titleRef = useRef('')
  const settleNav = useCallback((r: { ok: boolean; title?: string; url?: string; error?: string }) => {
    const p = pendingNavRef.current
    if (!p) return
    pendingNavRef.current = null
    clearTimeout(p.timer)
    p.resolve(r)
  }, [])

  useEffect(() => {
    const off = registerBrowserNavigator(async (cmd) => {
      setInputUrl(cmd.url)
      setError(null)
      setCrashed(false)
      setUnresponsive(false)
      // PDF 链接：用内置 pdf.js 查看器（文本层可选，支持选区浮层）
      if (await detectPdfUrl(cmd.url)) {
        setPdfUrl(cmd.url)
        setInitialUrl('')
        if (typeof (cmd as { page?: number }).page === 'number' && (cmd as { page?: number }).page! >= 1) {
          setPdfPageReq(prev => ({ page: Math.floor((cmd as { page?: number }).page!), seq: (prev?.seq ?? 0) + 1 }))
        } else {
          setPdfPageReq(null)
        }
        const outcome = new Promise<{ ok: boolean; error?: string }>((resolve) => {
          const timer = setTimeout(() => resolve({ ok: false, error: '页面加载超时' }), 25000)
          pendingNavRef.current = { resolve, timer, url: cmd.url }
        })
        const r = await outcome
        return {
          ok: r.ok,
          url: cmd.url,
          title: r.ok ? (titleRef.current || cmd.title || '') : undefined,
          ...(r.error ? { error: r.error } : {})
        }
      }
      setPdfUrl(null)
      const wv = webviewRef.current
      const outcome = new Promise<{ ok: boolean; error?: string }>((resolve) => {
        const timer = setTimeout(() => resolve({ ok: false, error: '页面加载超时' }), 25000)
        pendingNavRef.current = { resolve, timer, url: cmd.url }
      })
      // webview 已挂载时改 src 不会重新导航，必须显式 loadURL；未挂载（首次/面板刚隐藏过）
      // 则由 setInitialUrl 挂载并带上 src。loadURL 的 Promise 在页面加载完成时 resolve，
      // 与 did-stop-loading 双通道互补（settleNav 幂等，先到的那个生效）。
      if (wv) {
        wv.loadURL(cmd.url)
          .then(() => settleNav({ ok: true }))
          .catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : ''
            // 重定向会让 loadURL 以 ERR_ABORTED 拒绝，但页面仍在继续加载，
            // 此时不能报失败，交给 did-stop-loading / did-fail-load / 超时收尾
            if (/abort/i.test(msg)) return
            settleNav({ ok: false, error: msg || '页面加载失败' })
          })
      } else {
        setInitialUrl(cmd.url)
      }
      const r = await outcome
      const loadedUrl = (() => { try { return webviewRef.current?.getURL() || cmd.url } catch { return cmd.url } })()
      return {
        ok: r.ok,
        url: loadedUrl,
        title: r.ok ? (titleRef.current || cmd.title || '') : undefined,
        ...(r.error ? { error: r.error } : {})
      }
    })
    return () => {
      off()
      // 导航进行中面板被卸载（切面板 / 关面板）：清掉 25s 兜底定时器，并让等待中的
      // 工具调用立刻拿到结果——否则它要白等满 25s 才收到「页面加载超时」。
      const p = pendingNavRef.current
      if (p) {
        clearTimeout(p.timer)
        pendingNavRef.current = null
        p.resolve({ ok: false, error: '浏览器面板已关闭' })
      }
    }
  }, [])

  // 注释模式开关：通知 webview 内的注释工具（preload 会回传状态）
  // 开启前先清掉页内遗留注释，保证这次选中的元素是唯一待发送的一条
  const toggleAnnotate = useCallback(() => {
    if (!readyRef.current) return
    const next = !annotateActive
    const js = next
      ? 'window.__agentAnnotate && (window.__agentAnnotate.clear(), window.__agentAnnotate.toggle())'
      : 'window.__agentAnnotate && window.__agentAnnotate.toggle()'
    execPage(js)
    setAnnotateActive(next)
  }, [annotateActive, execPage])

  // 轮询取回注释工具状态（active + 注释列表）。为什么必须轮询：
  // ① 注入脚本在 guest 页面上下文，webview 不能挂 preload（只接受 file: 协议，dev 的
  //    http 页面加载不了），页面侧没有 IPC 通道能推给宿主；
  // ② 页面内还有 Ctrl+Shift+F 可以自行开关注释，宿主不轮询就永远不知道。
  // 注释模式下（active）把间隔收紧到 250ms：页面里点「发送给 Agent」后要尽快把新注释
  // 取回并直接发出，不再经右下角列表面板。
  useEffect(() => {
    if (!initialUrl || !visible) return
    const wv = webviewRef.current
    if (!wv) return
    let stopped = false
    let activeNow = false
    let autoSent = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const tick = async () => {
      if (stopped) return
      if (!readyRef.current) {
        timer = setTimeout(() => void tick(), 800)
        return
      }
      try {
        const polled = await wv.executeJavaScript('window.__agentAnnotate ? { snap: window.__agentAnnotate.snapshot(), act: window.__agentAnnotate.takeSelectionAction ? window.__agentAnnotate.takeSelectionAction() : null } : null')
        const snap = polled && polled.snap
        const act = polled && polled.act
        if (act && act.text && !stopped) {
          const text = formatSelectionText(act)
          const label = `网页选区 · ${String(act.text).replace(/\s+/g, ' ').slice(0, 14)}`
          if (act.type === 'send') sendRef.current?.(text, label)
          else if (act.type === 'quote') quoteRef.current?.(text, label)
        }
        if (snap && !stopped) {
          activeNow = !!snap.active
          setAnnotateActive(prev => prev === activeNow ? prev : activeNow)
          const next: UiAnnotation[] = snap.annotations || []
          // 新注释出现：直接发送给 Agent（一步到位），并清空页内注释与角标
          if (activeNow && next.length > 0 && !autoSent) {
            autoSent = true
            const first = next[0]
            const label = next.length === 1
              ? `UI 注释 · ${(first.note || first.elements[0]?.selector || '元素').slice(0, 16)}`
              : `UI 注释 · ${next.length} 条`
            sendRef.current?.(formatAnnotations(next), label)
            setAnnotations([])
            execPage('window.__agentAnnotate && window.__agentAnnotate.clear()')
          } else if (!autoSent) {
            setAnnotations(prev => {
              if (prev.length === next.length && prev.every((a, i) => a.id === next[i].id && a.note === next[i].note && a.kind === next[i].kind)) return prev
              return next
            })
          }
          if (next.length === 0) autoSent = false
        }
      } catch {}
      if (!stopped) timer = setTimeout(() => void tick(), activeNow ? 250 : 400)
    }
    void tick()
    return () => { stopped = true; if (timer) clearTimeout(timer) }
  }, [initialUrl, visible, execPage])

  // webview dom-ready 后绑定事件
  useEffect(() => {
    if (!initialUrl) return
    const wv = webviewRef.current
    if (!wv) return

    const onDomReady = () => {
      readyRef.current = true
      // 上报 guest id：主进程 browser_screenshot 据此定位当前预览页（id 由主进程注册表校验）
      try { window.api.piAgent.browserSetGuest(wv.getWebContentsId()) } catch { /* 早期 webview 可能取不到 */ }
      // 设置缩放（从 ref 读取最新值，避免将 zoom 加入 effect 依赖导致所有监听重绑）
      try { wv.setZoomFactor(zoomRef.current) } catch {}
      // 注入注释工具脚本（页面每次加载后重新注入；脚本自带防重复保护），并把当前主题同步给页面内弹窗
      wv.executeJavaScript(AGENT_ANNOTATE_SCRIPT)
        .then(() => wv.executeJavaScript(`window.__agentAnnotate && window.__agentAnnotate.setTheme(${JSON.stringify(themeRef.current)})`))
        .catch(() => {})
    }
    const onStartLoad = () => { readyRef.current = false; setLoading(true); setError(null); setAnnotateActive(false); setAnnotations([]) }
    const onStopLoad = () => {
      setLoading(false)
      try {
        setCanGoBack(wv.canGoBack())
        setCanGoForward(wv.canGoForward())
      } catch {}
      // browser_show 回执：加载完成
      settleNav({ ok: true })
    }
    const onNavigate = (e: any) => {
      setInputUrl(e.url)
      // SPA 页内跳转（did-navigate-in-page）不触发加载事件，仅靠 did-stop-loading
      // 更新会让后退/前进按钮状态滞后（有历史可退但按钮灰着），这里同步刷新。
      try {
        setCanGoBack(wv.canGoBack())
        setCanGoForward(wv.canGoForward())
      } catch {}
    }
    const onTitleUpdate = (e: any) => {
      setTitle(e.title || '')
      titleRef.current = e.title || ''
    }
    const onFailLoad = (e: any) => {
      // 忽略 aborted（用户取消）和子框架错误
      if (e.errorCode === -3 || e.isMainFrame === false) return
      setError(`加载失败: ${e.errorDescription || e.errorCode}`)
      setLoading(false)
      // browser_show 回执：加载失败（不伪装成功）
      settleNav({ ok: false, error: e.errorDescription ? `页面加载失败：${e.errorDescription}` : `页面加载失败（错误码 ${e.errorCode}）` })
    }
    // PDF 链接同步判定（.pdf 后缀或 /pdf/ 路径，如 arXiv）：命中则转内置 PDF 查看器
    const syncPdfHeuristic = (u: string): boolean => {
      if (isPdfUrl(u)) return true
      try {
        const path = new URL(u).pathname
        return /\/pdf\//i.test(path) || /\/pdf$/i.test(path)
      } catch { return false }
    }
    const openPdfViewer = (u: string): void => {
      setInputUrl(u)
      setError(null)
      setPdfUrl(u)
      setInitialUrl('')
    }
    // 页面内点击链接要跳到 PDF：拦下 webview 原生导航，改走 PDF 查看器
    const onWillNavigate = (e: any) => {
      const u = e.url
      if (!u || u === 'about:blank') return
      if (syncPdfHeuristic(u)) { e.preventDefault(); openPdfViewer(u) }
    }
    // 拦截新窗口：在当前 webview 中打开（PDF 则走查看器）
    const onNewWindow = (e: any) => {
      e.preventDefault()
      const targetUrl = e.url
      if (!targetUrl) return
      if (syncPdfHeuristic(targetUrl)) { openPdfViewer(targetUrl); return }
      wv.loadURL(targetUrl).catch(() => {})
    }
    // 渲染进程崩溃恢复
    const onCrashed = () => {
      setCrashed(true)
      setLoading(false)
    }
    // 页面无响应提示
    const onUnresponsive = () => setUnresponsive(true)
    const onResponsive = () => setUnresponsive(false)
    // 渲染进程异常退出
    const onProcessGone = () => {
      setCrashed(true)
      setLoading(false)
    }

    wv.addEventListener('dom-ready', onDomReady)
    wv.addEventListener('did-start-loading', onStartLoad)
    wv.addEventListener('did-stop-loading', onStopLoad)
    wv.addEventListener('did-navigate', onNavigate)
    wv.addEventListener('did-navigate-in-page', onNavigate)
    wv.addEventListener('page-title-updated', onTitleUpdate)
    wv.addEventListener('did-fail-load', onFailLoad)
    wv.addEventListener('new-window', onNewWindow)
    wv.addEventListener('will-navigate', onWillNavigate)
    wv.addEventListener('crashed', onCrashed)
    wv.addEventListener('unresponsive', onUnresponsive)
    wv.addEventListener('responsive', onResponsive)
    wv.addEventListener('render-process-gone', onProcessGone)

    // 事件可能在页面已加载完之后才绑上（本地预览文件秒开），这时不会再有
    // did-stop-loading：URL 已停在目标页且不在加载中就补一次回执。
    try {
      const pending = pendingNavRef.current
      if (pending && !wv.isLoading && wv.getURL() === pending.url) settleNav({ ok: true })
    } catch { /* getURL 在个别时机不可用，交给超时兜底 */ }

    return () => {
      readyRef.current = false
      // webview 即将卸载：清掉主进程记录的活跃 guest，避免截到已销毁页面
      window.api.piAgent.browserSetGuest(null).catch(() => {})
      wv.removeEventListener('dom-ready', onDomReady)
      wv.removeEventListener('did-start-loading', onStartLoad)
      wv.removeEventListener('did-stop-loading', onStopLoad)
      wv.removeEventListener('did-navigate', onNavigate)
      wv.removeEventListener('did-navigate-in-page', onNavigate)
      wv.removeEventListener('page-title-updated', onTitleUpdate)
      wv.removeEventListener('did-fail-load', onFailLoad)
      wv.removeEventListener('new-window', onNewWindow)
    wv.removeEventListener('will-navigate', onWillNavigate)
      wv.removeEventListener('crashed', onCrashed)
      wv.removeEventListener('unresponsive', onUnresponsive)
      wv.removeEventListener('responsive', onResponsive)
      wv.removeEventListener('render-process-gone', onProcessGone)
    }
  // 隐藏时卸载 webview（销毁 guest 渲染进程），可见时重新挂载 → 事件需随 visible 重绑
  }, [initialUrl, visible, settleNav])

  // 应用主题切换时，把新主题同步给页面内的注释弹窗（webview 未就绪时跳过，dom-ready 时会补同步）
  useEffect(() => {
    execPage(`window.__agentAnnotate && window.__agentAnnotate.setTheme(${JSON.stringify(theme)})`)
  }, [theme, initialUrl, visible, execPage])

  // 隐藏时暂停 webview 后台活动，可见时恢复
  useEffect(() => {
    const wv = webviewRef.current
    if (!wv || !initialUrl) return
    try {
      if (!visible) {
        wv.setAudioMuted(true)
      } else {
        wv.setAudioMuted(false)
      }
    } catch {}
  }, [visible, initialUrl])

  // webview 卸载导致导航历史（guest 会话内）丢失：重置前进/后退按钮，
  // 避免切回后按钮显示可导航但实际历史已空
  useEffect(() => {
    if (!visible) {
      setCanGoBack(false)
      setCanGoForward(false)
    }
  }, [visible])

  // PDF 视图激活时把它的窗口矩形上报主进程，供 browser_screenshot 截主窗口后裁剪
  useEffect(() => {
    const el = pdfHostRef.current
    if (!pdfUrl || !visible || !el) {
      void window.api.piAgent.browserSetPdfView(false).catch(() => {})
      return
    }
    const report = () => {
      const r = el.getBoundingClientRect()
      if (r.width > 0 && r.height > 0) {
        void window.api.piAgent.browserSetPdfView(true, { x: r.left, y: r.top, w: r.width, h: r.height }).catch(() => {})
      }
    }
    report()
    const ro = new ResizeObserver(report)
    ro.observe(el)
    window.addEventListener('resize', report)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', report)
      void window.api.piAgent.browserSetPdfView(false).catch(() => {})
    }
  }, [pdfUrl, visible])

  // 崩溃后重新加载
  const handleRecover = useCallback(() => {
    setCrashed(false)
    setUnresponsive(false)
    setError(null)
    const wv = webviewRef.current
    if (wv) {
      try { wv.reload() } catch {
        // 如果 reload 失败，重新加载 URL
        try { wv.loadURL(inputUrl || initialUrl) } catch {}
      }
    }
  }, [inputUrl, initialUrl])

  const navigate = useCallback(async (targetUrl?: string) => {
    let final = (targetUrl ?? inputUrl).trim()
    if (!final) return
    if (!/^https?:\/\//i.test(final)) {
      if (/^[a-z0-9][-a-z0-9]*\.[a-z]{2,}/i.test(final)) {
        final = 'https://' + final
      } else {
        final = `https://www.google.com/search?q=${encodeURIComponent(final)}`
      }
    }
    setInputUrl(final)
    setError(null)
    if (await detectPdfUrl(final)) {
      setPdfUrl(final)
      setInitialUrl('')
      return
    }
    setPdfUrl(null)
    const wv = webviewRef.current
    if (wv) {
      wv.loadURL(final).catch(() => { /* 忽略重定向引起的 ERR_ABORTED */ })
    } else {
      setInitialUrl(final)
    }
  }, [inputUrl])

  const goBack = useCallback(() => { webviewRef.current?.goBack() }, [])
  const goForward = useCallback(() => { webviewRef.current?.goForward() }, [])
  const reload = useCallback(() => { webviewRef.current?.reload() }, [])
  const stop = useCallback(() => { webviewRef.current?.stop() }, [])
  const openExternal = useCallback(() => {
    const wv = webviewRef.current
    const currentUrl = wv ? wv.getURL() : inputUrl
    if (currentUrl) window.open(currentUrl, '_blank')
  }, [inputUrl])

  const handleZoom = useCallback((dir: 1 | -1) => {
    setZoom(prev => {
      const next = Math.max(0.5, Math.min(2, prev + dir * 0.1))
      try { webviewRef.current?.setZoomFactor(next) } catch {}
      return next
    })
  }, [])

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      navigate()
      // 导航后将焦点转移到 webview
      setTimeout(() => webviewRef.current?.focus(), 50)
    }
  }, [navigate])

  // Ctrl+L 聚焦地址栏（仅浏览器面板可见时：组件常驻隐藏挂载，
  // 不门控会在全应用任意界面劫持 Ctrl+L，把焦点抢到不可见的地址栏）
  useEffect(() => {
    if (!visible) return
    const onGlobalKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'l') {
        e.preventDefault()
        inputRef.current?.focus()
        inputRef.current?.select()
      }
    }
    window.addEventListener('keydown', onGlobalKey)
    return () => window.removeEventListener('keydown', onGlobalKey)
  }, [visible])

  return (
    <div className="agent-browser">
      {tipNode}
      <div className="agent-browser-toolbar">
        <button className="agent-browser-nav-btn" onClick={goBack} disabled={!canGoBack || !!pdfUrl}>
          <ArrowLeftIcon size={14} />
        </button>
        <button className="agent-browser-nav-btn" onClick={goForward} disabled={!canGoForward || !!pdfUrl}>
          <ArrowRightIcon size={14} />
        </button>
        <button className="agent-browser-nav-btn" onClick={() => { if (pdfUrl) { setPdfReloadKey(k => k + 1); return } loading ? stop() : reload() }} aria-label={loading ? '停止加载' : '重新加载'} {...tip(loading ? '停止加载' : '重新加载')}>
          {loading ? <XIcon size={14} /> : <RefreshCwIcon size={14} />}
        </button>
        <button className="agent-browser-nav-btn" onClick={() => { try { webviewRef.current?.stop() } catch {} setPdfUrl(null); setInitialUrl(''); setInputUrl(''); setTitle(''); setError(null); setCanGoBack(false); setCanGoForward(false) }}>
          <HouseIcon size={14} />
        </button>
        <div className="agent-browser-urlbar">
          <GlobeIcon size={12} className="agent-browser-urlbar-icon" />
          <input
            ref={inputRef}
            className="agent-browser-urlbar-input"
            value={inputUrl}
            onChange={(e) => setInputUrl(e.target.value)}
            onKeyDown={handleKeyDown}
            onFocus={(e) => e.target.select()}
            placeholder="输入网址或搜索..."
            spellCheck={false}
          />
          {loading && <span className="agent-browser-loading-dot" />}
        </div>
        <div className="agent-browser-toolbar-right">
          <button
            className={`agent-browser-nav-btn${annotateActive ? ' agent-browser-nav-btn--active' : ''}`}
            onClick={toggleAnnotate}
            onMouseEnter={(e) => { annotateIconRef.current?.startAnimation?.(); showTip('元素选择器：点选页面元素添加注释', e.currentTarget) }}
            onMouseLeave={() => { annotateIconRef.current?.stopAnimation?.(); hideTip() }}
            aria-label="元素选择器：点选页面元素添加注释"
          >
            <MousePointerClickIcon ref={annotateIconRef} size={14} />
            {annotations.length > 0 && <span className="agent-browser-annotate-count">{annotations.length}</span>}
          </button>
          <span style={{ display: 'inline-flex' }} {...tip('缩小')}>
          <button className="agent-browser-nav-btn" onClick={() => handleZoom(-1)} disabled={zoom <= 0.5} aria-label="缩小">
            <MinusIcon size={13} />
          </button>
          </span>
          <span style={{ display: 'inline-flex' }} {...tip('放大')}>
          <button className="agent-browser-nav-btn" onClick={() => handleZoom(1)} disabled={zoom >= 2} aria-label="放大">
            <PlusIcon size={13} />
          </button>
          </span>
          <button className="agent-browser-nav-btn" onClick={openExternal}>
            <ExternalLinkIcon size={13} />
          </button>
        </div>
      </div>
      {title && <div className="agent-browser-title" {...tip(title)}>{title}</div>}
      {(pdfUrl || initialUrl) ? (
        <>
          {error && <div className="agent-browser-error">{error}</div>}
          {crashed && (
            <div className="agent-browser-error" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span>页面进程已崩溃</span>
              <button className="agent-browser-nav-btn" onClick={handleRecover} style={{ width: 'auto', padding: '2px 8px', fontSize: 11 }}>
                <RefreshCwIcon size={11} /> 恢复
              </button>
            </div>
          )}
          {unresponsive && !crashed && (
            <div className="agent-browser-error" style={{ background: 'color-mix(in srgb, #f90 10%, transparent)', color: '#d97706' }}>
              页面无响应，等待恢复中…
            </div>
          )}
          {/* 面板隐藏时卸载 webview：销毁 guest 渲染进程，停止页面渲染/解码/动画
              （display:none 不会暂停 webview 渲染，重型页面会持续占用 CPU/GPU）；
              浏览器会话状态（URL/标题/缩放/注释）都在 React state，切回后重新挂载自动加载 */}
          {visible && (pdfUrl ? (
            <div className="agent-browser-pdf-host" ref={pdfHostRef} style={{ display: 'flex', flex: 1, minHeight: 0, minWidth: 0 }}>
            <BrowserPdfView
              key={`${pdfUrl}#${pdfReloadKey}`}
              url={pdfUrl}
              zoom={zoom}
              page={pdfPageReq?.page}
              pageSeq={pdfPageReq?.seq}
              onSendToAgent={(text, label) => sendRef.current?.(text, label)}
              onQuoteToInput={(text, label) => quoteRef.current?.(text, label)}
              onLoad={(r) => {
                if (r.ok && r.title) { titleRef.current = r.title; setTitle(r.title) }
                settleNav(r.ok ? { ok: true, url: pdfUrl, title: r.title } : { ok: false, error: r.error || 'PDF 加载失败' })
              }}
            />
            </div>
          ) : (
            <webview
              ref={webviewRef as any}
              className="agent-browser-webview"
              src={initialUrl}
              partition="persist:agent-browser"
              /* @ts-ignore */
              allowpopups="true"
            />
          ))}
        </>
      ) : (
        <div className="agent-browser-empty">输入网址或搜索关键词后按 Enter</div>
      )}
    </div>
  )
}
