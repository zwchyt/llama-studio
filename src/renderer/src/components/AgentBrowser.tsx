import { useState, useRef, useCallback, useEffect } from 'react'
import { ArrowLeftIcon, ArrowRightIcon, RefreshCwIcon, GlobeIcon, XIcon, ExternalLinkIcon, MousePointerClickIcon, HouseIcon, PlusIcon, MinusIcon } from '@animateicons/react/lucide'
import type { MousePointerClickIconHandle } from '@animateicons/react/lucide'
import '../styles/agent-browser.css'
import { registerBrowserNavigator } from './agent-code/utils/browserController'
import { useBubbleTip } from './useBubbleTip'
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
        if (a.elements.length) l.push('- 覆盖元素: ' + a.elements.map(e => '`' + e.selector + '`').join(' / '))
      } else if (a.kind === 'multi') {
        l.push('- 类型: 多选（' + a.elements.length + ' 个元素）')
        a.elements.forEach(e => l.push(`- 选择器: \`${e.selector}\`（<${e.tag}${e.name ? ' ' + e.name : ''}>${e.summary ? ' "' + e.summary + '"' : ''}）`))
        if (style) l.push('- 计算样式: ' + style)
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
        if (a.component) l.push('- React 组件链: ' + a.component)
        if (style) l.push('- 计算样式: ' + style)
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

/** PDF 链接（.pdf 后缀或 /pdf/ 路径，如 arXiv）：原生查看器按 Content-Type 自动识别 PDF，
 *  这里只用于判断能否把 browser_show 的 page 参数拼成 #page=N。 */
function isPdfLikeUrl(u: string): boolean {
  if (isPdfUrl(u)) return true
  try {
    const path = new URL(u).pathname
    return /\/pdf\//i.test(path) || /\/pdf$/i.test(path)
  } catch { return false }
}

/** PDF 页码跳转：Chromium 原生 PDF 查看器支持 #page=N */
function withPdfPage(u: string, page: number | undefined): string {
  if (typeof page !== 'number' || !Number.isFinite(page) || page < 1) return u
  if (!isPdfLikeUrl(u)) return u
  try {
    const url = new URL(u)
    url.hash = `page=${Math.floor(page)}`
    return url.toString()
  } catch { return u }
}

// ── 多标签模型 ─────────────────────────────────────────────
// 每个标签持有自己的 URL / 标题 / 历史状态 / 缩放 / 注释，对应一个独立 <webview>。
// 面板可见时非激活标签保留 webview（display:none）以保留页面与前进后退历史；
// 面板隐藏（visible=false）时全部卸载，只保留标签数据，重新显示时按 URL 重新加载。
const MAX_TABS = 10
let tabSeq = 0

interface BrowserTab {
  id: string
  /** webview 的 src：创建时确定的初始 URL（隐藏后重新显示时按它加载） */
  url: string
  /** 地址栏显示的 URL（跟随页面内导航更新） */
  inputUrl: string
  title: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  error: string | null
  crashed: boolean
  unresponsive: boolean
  zoom: number
  annotateActive: boolean
  annotations: UiAnnotation[]
}

function createTab(url = '', title = ''): BrowserTab {
  return {
    id: `browser-tab-${++tabSeq}`,
    url,
    inputUrl: url,
    title,
    loading: false,
    canGoBack: false,
    canGoForward: false,
    error: null,
    crashed: false,
    unresponsive: false,
    zoom: 1,
    annotateActive: false,
    annotations: [],
  }
}

function tabLabel(tab: BrowserTab): string {
  if (tab.title) return tab.title
  const raw = tab.inputUrl || tab.url
  if (!raw) return '新标签页'
  try {
    const u = new URL(raw)
    const path = u.pathname && u.pathname !== '/' ? u.pathname : ''
    return (u.host + path).slice(0, 60)
  } catch {
    return raw.slice(0, 60)
  }
}

/** 同 URL 匹配（忽略 hash：PDF 的 #page=N 差异仍算同一个文档） */
function normalizeForMatch(u: string): string {
  try {
    const url = new URL(u)
    url.hash = ''
    return url.toString()
  } catch { return u }
}

type NavResult = { ok: boolean; title?: string; url?: string; error?: string }

function BrowserTabPane({
  tab, active, visible, theme,
  onRegister, onUpdate, onNavSettled, onDomReady, onNewWindow, onSend, onQuote,
}: {
  tab: BrowserTab
  active: boolean
  visible: boolean
  theme: string
  onRegister: (id: string, el: WebviewElement | null) => void
  onUpdate: (id: string, patch: Partial<BrowserTab> | ((t: BrowserTab) => Partial<BrowserTab>)) => void
  onNavSettled: (id: string, r: NavResult) => void
  onDomReady: (id: string, wv: WebviewElement) => void
  onNewWindow: (url: string) => void
  onSend: (text: string, label?: string) => void
  onQuote: (text: string, label?: string) => void
}) {
  const wvRef = useRef<WebviewElement | null>(null)
  // webview 是否已完成挂载并触发过 dom-ready：未就绪时调 executeJavaScript 会抛
  const readyRef = useRef(false)
  const tabRef = useRef(tab)
  tabRef.current = tab
  const themeRef = useRef(theme)
  themeRef.current = theme
  const onRegisterRef = useRef(onRegister)
  onRegisterRef.current = onRegister
  const onUpdateRef = useRef(onUpdate)
  onUpdateRef.current = onUpdate
  const onNavSettledRef = useRef(onNavSettled)
  onNavSettledRef.current = onNavSettled
  const onDomReadyRef = useRef(onDomReady)
  onDomReadyRef.current = onDomReady
  const onNewWindowRef = useRef(onNewWindow)
  onNewWindowRef.current = onNewWindow
  const onSendRef = useRef(onSend)
  onSendRef.current = onSend
  const onQuoteRef = useRef(onQuote)
  onQuoteRef.current = onQuote

  const execPage = useCallback((code: string) => {
    const wv = wvRef.current
    if (!wv || !readyRef.current) return
    try { void wv.executeJavaScript(code).catch(() => {}) } catch {}
  }, [])

  const setWvRef = useCallback((el: any) => {
    const node = el as WebviewElement | null
    wvRef.current = node
    onRegisterRef.current(tab.id, node)
  }, [tab.id])

  const hasWebview = visible && !!tab.url

  // webview 事件绑定（visible 或 URL 变化导致 webview 重新挂载时重绑）
  useEffect(() => {
    if (!hasWebview) return
    const wv = wvRef.current
    if (!wv) return
    const id = tab.id

    const onDomReady = () => {
      readyRef.current = true
      onDomReadyRef.current(id, wv)
      try { wv.setZoomFactor(tabRef.current.zoom) } catch {}
      // 注入注释工具脚本（页面每次加载后重新注入；脚本自带防重复保护），并把当前主题同步给页面内弹窗
      wv.executeJavaScript(AGENT_ANNOTATE_SCRIPT)
        .then(() => wv.executeJavaScript(`window.__agentAnnotate && window.__agentAnnotate.setTheme(${JSON.stringify(themeRef.current)})`))
        .catch(() => {})
    }
    const onStartLoad = () => {
      readyRef.current = false
      onUpdateRef.current(id, { loading: true, error: null, annotateActive: false, annotations: [] })
    }
    const onStopLoad = () => {
      let back = false
      let fwd = false
      try { back = wv.canGoBack(); fwd = wv.canGoForward() } catch {}
      onUpdateRef.current(id, { loading: false, canGoBack: back, canGoForward: fwd })
      // browser_show 回执：加载完成
      onNavSettledRef.current(id, { ok: true })
    }
    const onNavigate = (e: any) => {
      let back = false
      let fwd = false
      try { back = wv.canGoBack(); fwd = wv.canGoForward() } catch {}
      onUpdateRef.current(id, { inputUrl: e.url, canGoBack: back, canGoForward: fwd })
    }
    const onTitleUpdate = (e: any) => {
      onUpdateRef.current(id, { title: e.title || '' })
    }
    const onFailLoad = (e: any) => {
      // 忽略 aborted（用户取消）和子框架错误
      if (e.errorCode === -3 || e.isMainFrame === false) return
      const msg = e.errorDescription ? `页面加载失败：${e.errorDescription}` : `页面加载失败（错误码 ${e.errorCode}）`
      onUpdateRef.current(id, { error: `加载失败: ${e.errorDescription || e.errorCode}`, loading: false })
      // browser_show 回执：加载失败（不伪装成功）
      onNavSettledRef.current(id, { ok: false, error: msg })
    }
    // 拦截新窗口：在面板内新建标签打开（PDF 由原生 PDF 查看器处理）
    const onNewWindow = (e: any) => {
      e.preventDefault()
      const targetUrl = e.url
      if (!targetUrl) return
      onNewWindowRef.current(targetUrl)
    }
    const onCrashed = () => onUpdateRef.current(id, { crashed: true, loading: false })
    const onUnresponsive = () => onUpdateRef.current(id, { unresponsive: true })
    const onResponsive = () => onUpdateRef.current(id, { unresponsive: false })
    const onProcessGone = () => onUpdateRef.current(id, { crashed: true, loading: false })

    wv.addEventListener('dom-ready', onDomReady)
    wv.addEventListener('did-start-loading', onStartLoad)
    wv.addEventListener('did-stop-loading', onStopLoad)
    wv.addEventListener('did-navigate', onNavigate)
    wv.addEventListener('did-navigate-in-page', onNavigate)
    wv.addEventListener('page-title-updated', onTitleUpdate)
    wv.addEventListener('did-fail-load', onFailLoad)
    wv.addEventListener('new-window', onNewWindow)
    wv.addEventListener('crashed', onCrashed)
    wv.addEventListener('unresponsive', onUnresponsive)
    wv.addEventListener('responsive', onResponsive)
    wv.addEventListener('render-process-gone', onProcessGone)

    // 事件可能在页面已加载完之后才绑上（本地预览文件秒开），这时不会再有
    // did-stop-loading：URL 已停在目标页且不在加载中就补一次回执。
    try {
      if (!wv.isLoading && wv.getURL()) onNavSettledRef.current(id, { ok: true })
    } catch { /* getURL 在个别时机不可用，交给超时兜底 */ }

    return () => {
      readyRef.current = false
      wv.removeEventListener('dom-ready', onDomReady)
      wv.removeEventListener('did-start-loading', onStartLoad)
      wv.removeEventListener('did-stop-loading', onStopLoad)
      wv.removeEventListener('did-navigate', onNavigate)
      wv.removeEventListener('did-navigate-in-page', onNavigate)
      wv.removeEventListener('page-title-updated', onTitleUpdate)
      wv.removeEventListener('did-fail-load', onFailLoad)
      wv.removeEventListener('new-window', onNewWindow)
      wv.removeEventListener('crashed', onCrashed)
      wv.removeEventListener('unresponsive', onUnresponsive)
      wv.removeEventListener('responsive', onResponsive)
      wv.removeEventListener('render-process-gone', onProcessGone)
    }
  }, [tab.id, hasWebview])

  // 注释模式状态轮询（仅当前激活标签）：active 时收紧到 250ms 以便选区/注释尽快回传
  useEffect(() => {
    if (!active || !visible || !tab.url) return
    const wv = wvRef.current
    if (!wv) return
    const id = tab.id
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
          if (act.type === 'send') onSendRef.current(text, label)
          else if (act.type === 'quote') onQuoteRef.current(text, label)
        }
        if (snap && !stopped) {
          activeNow = !!snap.active
          onUpdateRef.current(id, t => (t.annotateActive === activeNow ? {} : { annotateActive: activeNow }))
          const next: UiAnnotation[] = snap.annotations || []
          // 新注释出现：直接发送给 Agent（一步到位），并清空页内注释与角标
          if (activeNow && next.length > 0 && !autoSent) {
            autoSent = true
            const first = next[0]
            const label = next.length === 1
              ? `UI 注释 · ${(first.note || first.elements[0]?.selector || '元素').slice(0, 16)}`
              : `UI 注释 · ${next.length} 条`
            onSendRef.current(formatAnnotations(next), label)
            onUpdateRef.current(id, { annotations: [] })
            execPage('window.__agentAnnotate && window.__agentAnnotate.clear()')
          } else if (!autoSent) {
            onUpdateRef.current(id, t => {
              const prev = t.annotations
              if (prev.length === next.length && prev.every((a, i) => a.id === next[i].id && a.note === next[i].note && a.kind === next[i].kind)) return {}
              return { annotations: next }
            })
          }
          if (next.length === 0) autoSent = false
        }
      } catch {}
      if (!stopped) timer = setTimeout(() => void tick(), activeNow ? 250 : 400)
    }
    void tick()
    return () => { stopped = true; if (timer) clearTimeout(timer) }
  }, [active, visible, tab.url, tab.id, execPage])

  // 主题切换：同步给页面内注释弹窗（webview 未就绪时跳过，dom-ready 时会补同步）
  useEffect(() => {
    if (!visible || !tab.url) return
    execPage(`window.__agentAnnotate && window.__agentAnnotate.setTheme(${JSON.stringify(theme)})`)
  }, [theme, visible, tab.url, execPage])

  // 缩放跟随标签状态
  useEffect(() => {
    const wv = wvRef.current
    if (!wv || !visible || !tab.url) return
    try { wv.setZoomFactor(tab.zoom) } catch {}
  }, [tab.zoom, visible, tab.url])

  // 非激活标签静音，避免后台标签页出声
  useEffect(() => {
    const wv = wvRef.current
    if (!wv || !visible || !tab.url) return
    try { wv.setAudioMuted(!active) } catch {}
  }, [active, visible, tab.url])

  if (!visible || !tab.url) return null

  return (
    <webview
      ref={setWvRef}
      className="agent-browser-webview"
      style={{ display: active ? 'flex' : 'none' }}
      src={tab.url}
      partition="persist:agent-browser"
      /* @ts-ignore */
      allowpopups="true"
      /* @ts-ignore */
      plugins="true"
    />
  )
}

export default function AgentBrowser({ visible = true, onSendToAgent, onQuoteToInput }: { visible?: boolean; onSendToAgent?: (text: string, label?: string) => void; onQuoteToInput?: (text: string, label?: string) => void }) {
  // 原生 title 换自定义气泡（与导航栏同款，见 useBubbleTip；return 里放一次 {tipNode}）
  const { tipHandlers: tip, tipNode, showTip, hideTip } = useBubbleTip()
  const theme = useThemeStore(s => s.theme)
  const sendRef = useRef(onSendToAgent)
  sendRef.current = onSendToAgent
  const quoteRef = useRef(onQuoteToInput)
  quoteRef.current = onQuoteToInput

  const [tabs, setTabs] = useState<BrowserTab[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  // 没有任何标签时地址栏的临时输入
  const [draftInput, setDraftInput] = useState('')
  const tabsRef = useRef(tabs)
  tabsRef.current = tabs
  const activeIdRef = useRef(activeId)
  activeIdRef.current = activeId
  const draftInputRef = useRef(draftInput)
  draftInputRef.current = draftInput

  const webviewsRef = useRef(new Map<string, WebviewElement>())
  // 按标签记录等待中的 browser_show 回执（超时兜底，避免工具永久挂起）
  const pendingNavRef = useRef(new Map<string, { resolve: (r: NavResult) => void; timer: ReturnType<typeof setTimeout>; url: string }>())
  const inputRef = useRef<HTMLInputElement>(null)
  // 元素选择按钮的动态指针图标：悬停时播放点击动画
  const annotateIconRef = useRef<MousePointerClickIconHandle>(null)

  const activeTab = tabs.find(t => t.id === activeId) ?? null

  const updateTab = useCallback((id: string, patch: Partial<BrowserTab> | ((t: BrowserTab) => Partial<BrowserTab>)) => {
    setTabs(prev => prev.map(t => {
      if (t.id !== id) return t
      const p = typeof patch === 'function' ? patch(t) : patch
      return Object.keys(p).length ? { ...t, ...p } : t
    }))
  }, [])

  const registerWebview = useCallback((id: string, el: WebviewElement | null) => {
    if (el) webviewsRef.current.set(id, el)
    else webviewsRef.current.delete(id)
  }, [])

  const settleNav = useCallback((tabId: string, r: NavResult) => {
    const p = pendingNavRef.current.get(tabId)
    if (!p) return
    pendingNavRef.current.delete(tabId)
    clearTimeout(p.timer)
    p.resolve(r)
  }, [])

  const findTabByUrl = useCallback((u: string): BrowserTab | undefined => {
    const key = normalizeForMatch(u)
    return tabsRef.current.find(t => {
      const cur = t.inputUrl || t.url
      return !!cur && normalizeForMatch(cur) === key
    })
  }, [])

  const addTab = useCallback((tab: BrowserTab) => {
    setTabs(prev => {
      const next = [...prev, tab]
      return next.length > MAX_TABS ? next.slice(next.length - MAX_TABS) : next
    })
    setActiveId(tab.id)
  }, [])

  // 页面内新窗口链接（target=_blank 等）：同 URL 激活已有标签，否则新建标签
  const openUrlInNewTab = useCallback((url: string) => {
    const existing = findTabByUrl(url)
    if (existing) {
      setActiveId(existing.id)
      const wv = webviewsRef.current.get(existing.id)
      if (wv) {
        updateTab(existing.id, { inputUrl: url, error: null })
        wv.loadURL(url).catch(() => {})
      } else {
        updateTab(existing.id, { url, inputUrl: url, error: null })
      }
      return
    }
    addTab(createTab(url))
  }, [findTabByUrl, addTab, updateTab])

  const handleTabDomReady = useCallback((id: string, wv: WebviewElement) => {
    if (id !== activeIdRef.current) return
    try { void window.api.piAgent.browserSetGuest(wv.getWebContentsId()) } catch { /* 早期 webview 可能取不到 */ }
  }, [])

  // ── Agent browser_show：受控导航（不同 URL 新开标签，同 URL 激活已有标签并刷新）──
  useEffect(() => {
    const off = registerBrowserNavigator(async (cmd) => {
      // PDF 交给 webview 的 Chromium 原生 PDF 查看器显示；page 参数转成 #page=N 跳转
      const targetUrl = withPdfPage(cmd.url, (cmd as { page?: number }).page)
      const existing = findTabByUrl(targetUrl)
      let tabId: string
      if (existing) {
        tabId = existing.id
        setActiveId(tabId)
        const wv = webviewsRef.current.get(tabId)
        updateTab(tabId, {
          // webview 已挂载时用 loadURL 刷新；未挂载（面板隐藏/刚建）则更新 src 以便挂载时加载
          ...(wv ? {} : { url: targetUrl }),
          inputUrl: targetUrl,
          error: null,
          crashed: false,
          unresponsive: false,
          loading: true,
        })
      } else {
        const tab = createTab(targetUrl, cmd.title || '')
        tabId = tab.id
        addTab(tab)
      }
      const outcome = new Promise<NavResult>((resolve) => {
        const timer = setTimeout(() => resolve({ ok: false, error: '页面加载超时' }), 25000)
        pendingNavRef.current.set(tabId, { resolve, timer, url: targetUrl })
      })
      const wv = webviewsRef.current.get(tabId)
      if (wv) {
        wv.loadURL(targetUrl)
          .then(() => settleNav(tabId, { ok: true }))
          .catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : ''
            // 重定向会让 loadURL 以 ERR_ABORTED 拒绝，但页面仍在继续加载，
            // 此时不能报失败，交给 did-stop-loading / did-fail-load / 超时收尾
            if (/abort/i.test(msg)) return
            settleNav(tabId, { ok: false, error: msg || '页面加载失败' })
          })
      }
      const r = await outcome
      const cur = tabsRef.current.find(t => t.id === tabId)
      const loadedUrl = (() => { try { return webviewsRef.current.get(tabId)?.getURL() || targetUrl } catch { return targetUrl } })()
      return {
        ok: r.ok,
        url: loadedUrl,
        title: r.ok ? (cur?.title || cmd.title || '') : undefined,
        ...(r.error ? { error: r.error } : {}),
      }
    })
    return () => {
      off()
      // 组件卸载时让等待中的工具调用立刻拿到结果，而不是白等满 25s
      for (const p of pendingNavRef.current.values()) {
        clearTimeout(p.timer)
        p.resolve({ ok: false, error: '浏览器面板已关闭' })
      }
      pendingNavRef.current.clear()
    }
  }, [findTabByUrl, updateTab, addTab, settleNav])

  // 面板隐藏时卸载所有 webview（销毁 guest）；可见时把活跃标签的 guest 上报给主进程（供截图定位）
  useEffect(() => {
    if (!visible) {
      void window.api.piAgent.browserSetGuest(null).catch(() => {})
      setTabs(prev => prev.map(t => (t.canGoBack || t.canGoForward || t.loading) ? { ...t, canGoBack: false, canGoForward: false, loading: false } : t))
      return
    }
    const id = activeId
    const wv = id ? webviewsRef.current.get(id) : null
    if (wv) {
      try { void window.api.piAgent.browserSetGuest(wv.getWebContentsId()) } catch { /* 未就绪时由 dom-ready 补报 */ }
    }
  }, [visible, activeId, tabs.length])

  // 地址栏输入
  const handleInputChange = (v: string) => {
    if (activeTab) updateTab(activeTab.id, { inputUrl: v })
    else setDraftInput(v)
  }

  const navigate = useCallback((targetUrl?: string) => {
    const curTab = tabsRef.current.find(t => t.id === activeIdRef.current) ?? null
    let final = (targetUrl ?? curTab?.inputUrl ?? draftInputRef.current).trim()
    if (!final) return
    if (!/^https?:\/\//i.test(final)) {
      if (/^[a-z0-9][-a-z0-9]*\.[a-z]{2,}/i.test(final)) {
        final = 'https://' + final
      } else {
        final = `https://www.google.com/search?q=${encodeURIComponent(final)}`
      }
    }
    setDraftInput('')
    if (!curTab) {
      addTab(createTab(final))
      return
    }
    updateTab(curTab.id, { inputUrl: final, error: null, crashed: false, unresponsive: false })
    const wv = webviewsRef.current.get(curTab.id)
    if (wv) {
      wv.loadURL(final).catch(() => { /* 忽略重定向引起的 ERR_ABORTED */ })
    } else {
      updateTab(curTab.id, { url: final })
    }
  }, [addTab, updateTab])

  const closeTab = useCallback((id: string) => {
    const cur = tabsRef.current
    const idx = cur.findIndex(t => t.id === id)
    if (idx < 0) return
    const next = cur.filter(t => t.id !== id)
    setTabs(next)
    if (activeIdRef.current === id) {
      setActiveId(next[Math.min(idx, next.length - 1)]?.id ?? null)
    }
  }, [])

  const openNewTab = useCallback(() => {
    addTab(createTab())
    setTimeout(() => inputRef.current?.focus(), 30)
  }, [addTab])

  const goBack = useCallback(() => {
    const id = activeIdRef.current
    if (id) webviewsRef.current.get(id)?.goBack()
  }, [])
  const goForward = useCallback(() => {
    const id = activeIdRef.current
    if (id) webviewsRef.current.get(id)?.goForward()
  }, [])
  const reload = useCallback(() => {
    const id = activeIdRef.current
    if (id) webviewsRef.current.get(id)?.reload()
  }, [])
  const stop = useCallback(() => {
    const id = activeIdRef.current
    if (id) webviewsRef.current.get(id)?.stop()
  }, [])

  const goHome = useCallback(() => {
    const id = activeIdRef.current
    if (!id) return
    const wv = webviewsRef.current.get(id)
    try { wv?.stop() } catch {}
    updateTab(id, {
      url: '', inputUrl: '', title: '', loading: false, canGoBack: false, canGoForward: false,
      error: null, crashed: false, unresponsive: false, annotateActive: false, annotations: [],
    })
  }, [updateTab])

  const openExternal = useCallback(() => {
    const id = activeIdRef.current
    const wv = id ? webviewsRef.current.get(id) : null
    const tab = tabsRef.current.find(t => t.id === id)
    const currentUrl = (() => { try { return wv?.getURL() || tab?.inputUrl || '' } catch { return tab?.inputUrl || '' } })()
    if (currentUrl) window.open(currentUrl, '_blank')
  }, [])

  const handleZoom = useCallback((dir: 1 | -1) => {
    const id = activeIdRef.current
    if (!id) return
    const tab = tabsRef.current.find(t => t.id === id)
    if (!tab) return
    const next = Math.max(0.5, Math.min(2, Math.round((tab.zoom + dir * 0.1) * 10) / 10))
    updateTab(id, { zoom: next })
    try { webviewsRef.current.get(id)?.setZoomFactor(next) } catch {}
  }, [updateTab])

  // 注释模式开关：通知当前激活标签的 webview 内注释工具
  const toggleAnnotate = useCallback(() => {
    const id = activeIdRef.current
    if (!id) return
    const wv = webviewsRef.current.get(id)
    const tab = tabsRef.current.find(t => t.id === id)
    if (!wv || !tab) return
    const next = !tab.annotateActive
    const js = next
      ? 'window.__agentAnnotate && (window.__agentAnnotate.clear(), window.__agentAnnotate.toggle())'
      : 'window.__agentAnnotate && window.__agentAnnotate.toggle()'
    try { void wv.executeJavaScript(js).catch(() => {}) } catch {}
    updateTab(id, { annotateActive: next })
  }, [updateTab])

  // 崩溃后重新加载
  const handleRecover = useCallback(() => {
    const id = activeIdRef.current
    if (!id) return
    const tab = tabsRef.current.find(t => t.id === id)
    updateTab(id, { crashed: false, unresponsive: false, error: null })
    const wv = webviewsRef.current.get(id)
    if (wv) {
      try { wv.reload() } catch {
        try { if (tab) wv.loadURL(tab.inputUrl || tab.url) } catch {}
      }
    }
  }, [updateTab])

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      navigate()
      setTimeout(() => {
        const id = activeIdRef.current
        if (id) webviewsRef.current.get(id)?.focus()
      }, 50)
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

  const inputValue = activeTab ? activeTab.inputUrl : draftInput
  const zoom = activeTab?.zoom ?? 1
  const loading = activeTab?.loading ?? false
  const annotateActive = activeTab?.annotateActive ?? false
  const annotations = activeTab?.annotations ?? []

  return (
    <div className="agent-browser">
      {tipNode}
      <div className="agent-browser-toolbar">
        <button className="agent-browser-nav-btn" onClick={goBack} disabled={!activeTab?.canGoBack}>
          <ArrowLeftIcon size={14} />
        </button>
        <button className="agent-browser-nav-btn" onClick={goForward} disabled={!activeTab?.canGoForward}>
          <ArrowRightIcon size={14} />
        </button>
        <button className="agent-browser-nav-btn" onClick={() => { loading ? stop() : reload() }} disabled={!activeTab?.url} aria-label={loading ? '停止加载' : '重新加载'} {...tip(loading ? '停止加载' : '重新加载')}>
          {loading ? <XIcon size={14} /> : <RefreshCwIcon size={14} />}
        </button>
        <button className="agent-browser-nav-btn" onClick={goHome} disabled={!activeTab}>
          <HouseIcon size={14} />
        </button>
        <div className="agent-browser-urlbar">
          <GlobeIcon size={12} className="agent-browser-urlbar-icon" />
          <input
            ref={inputRef}
            className="agent-browser-urlbar-input"
            value={inputValue}
            onChange={(e) => handleInputChange(e.target.value)}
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
            disabled={!activeTab?.url}
            onMouseEnter={(e) => { annotateIconRef.current?.startAnimation?.(); showTip('元素选择器：点选页面元素添加注释', e.currentTarget) }}
            onMouseLeave={() => { annotateIconRef.current?.stopAnimation?.(); hideTip() }}
            aria-label="元素选择器：点选页面元素添加注释"
          >
            <MousePointerClickIcon ref={annotateIconRef} size={14} />
            {annotations.length > 0 && <span className="agent-browser-annotate-count">{annotations.length}</span>}
          </button>
          <span style={{ display: 'inline-flex' }} {...tip('缩小')}>
            <button className="agent-browser-nav-btn" onClick={() => handleZoom(-1)} disabled={!activeTab || zoom <= 0.5} aria-label="缩小">
              <MinusIcon size={13} />
            </button>
          </span>
          <span style={{ display: 'inline-flex' }} {...tip('放大')}>
            <button className="agent-browser-nav-btn" onClick={() => handleZoom(1)} disabled={!activeTab || zoom >= 2} aria-label="放大">
              <PlusIcon size={13} />
            </button>
          </span>
          <button className="agent-browser-nav-btn" onClick={openExternal} disabled={!activeTab}>
            <ExternalLinkIcon size={13} />
          </button>
        </div>
      </div>
      {/* 标签栏：地址栏下方，不同链接各占一个标签，点击切换；横向滚动支持多标签 */}
      <div className="agent-browser-tabstrip">
        {tabs.map(tab => (
          <div
            key={tab.id}
            className={`agent-browser-tab${tab.id === activeId ? ' is-active' : ''}`}
            title={tabLabel(tab)}
            onClick={() => setActiveId(tab.id)}
            onMouseDown={(e) => { if (e.button === 1) { e.preventDefault(); closeTab(tab.id) } }}
          >
            <span className="agent-browser-tab-title">{tabLabel(tab)}</span>
            {tab.loading && <span className="agent-browser-tab-loading" />}
            <button
              type="button"
              className="agent-browser-tab-close"
              onClick={(e) => { e.stopPropagation(); closeTab(tab.id) }}
              aria-label="关闭标签页"
            >
              <XIcon size={10} />
            </button>
          </div>
        ))}
        <button type="button" className="agent-browser-tab-new" onClick={openNewTab} aria-label="新建标签页" {...tip('新建标签页')}>
          <PlusIcon size={13} />
        </button>
      </div>
      {activeTab?.title && <div className="agent-browser-title" {...tip(activeTab.title)}>{activeTab.title}</div>}
      <div className="agent-browser-panes">
        {activeTab?.error && <div className="agent-browser-error">{activeTab.error}</div>}
        {activeTab?.crashed && (
          <div className="agent-browser-error" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span>页面进程已崩溃</span>
            <button className="agent-browser-nav-btn" onClick={handleRecover} style={{ width: 'auto', padding: '2px 8px', fontSize: 11 }}>
              <RefreshCwIcon size={11} /> 恢复
            </button>
          </div>
        )}
        {activeTab?.unresponsive && !activeTab.crashed && (
          <div className="agent-browser-error" style={{ background: 'color-mix(in srgb, #f90 10%, transparent)', color: '#d97706' }}>
            页面无响应，等待恢复中…
          </div>
        )}
        {/* 面板可见时每个标签各挂一个 webview（非激活标签 display:none 保留页面/历史）；
            面板隐藏时全部卸载，只保留标签数据，重新显示时按 URL 重新加载 */}
        {tabs.map(tab => (
          <BrowserTabPane
            key={tab.id}
            tab={tab}
            active={tab.id === activeId}
            visible={visible}
            theme={theme}
            onRegister={registerWebview}
            onUpdate={updateTab}
            onNavSettled={settleNav}
            onDomReady={handleTabDomReady}
            onNewWindow={openUrlInNewTab}
            onSend={(text, label) => sendRef.current?.(text, label)}
            onQuote={(text, label) => quoteRef.current?.(text, label)}
          />
        ))}
        {(!activeTab || !activeTab.url) && (
          <div className="agent-browser-empty">输入网址或搜索关键词后按 Enter</div>
        )}
      </div>
    </div>
  )
}
