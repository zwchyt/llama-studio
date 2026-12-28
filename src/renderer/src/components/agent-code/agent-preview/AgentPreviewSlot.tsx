// ╔══════════════════════════════════════════════════════════════════════════════╗
// ║ 区域：AgentPreviewSlot —— 右侧面板槽位（文件树 / 浏览器 / 终端 / 变更 / 预览 / 上下文）║
// ╚══════════════════════════════════════════════════════════════════════════════╝
// 从 AgentCodeView.tsx 的 JSX 中原样搬出（结构与注释未改），仅把原来靠闭包读取的
// 状态与回调改为显式 props。
//
// ⚠️ 这是一次「视图先行」的拆分：右侧面板的状态（openTabs / 各 viewMode / 注释 /
//    编辑草稿）与回调目前仍由 AgentCodeView 持有，因此本组件 props 较多（约 45 项）。
//    下一步应把这一整块状态收进 hooks/useAgentPreviewTabs.ts，届时本组件只需接收
//    该 hook 的返回值，props 数量可降到个位数。先拆视图是为了让 useAgentPreviewTabs
//    的接口边界有据可依，而不是凭空设计。

import React, { Suspense, useDeferredValue, useRef, useState, useEffect, useLayoutEffect, useCallback } from 'react'
import { EllipsisVerticalIcon, ChevronRightIcon, EyeIcon, CodeIcon, FolderOpenIcon, PencilIcon, PlusIcon, SaveIcon, SendIcon, MessageSquarePlusIcon, Trash2Icon, XIcon, CopyIcon, WrapTextIcon } from '@animateicons/react/lucide'
import AgentFileTree from '../../AgentFileTree'
import AgentBrowser, { ANNOTATION_KIND_LABEL, type UiAnnotation } from '../../AgentBrowser'
import AgentGitDiff from '../../AgentGitDiff'
import { AgentContextMonitor } from './AgentContextMonitor'
// 从独立模块引（不是从 ../../MonacoEditor）：那句静态具名导入会把 monaco 整条依赖链拉进本 chunk，
// 让下面的 React.lazy(MonacoEditor) 彻底失效。见 utils/monacoLang.ts 的说明。
import { extToMonacoLang } from '../../../utils/monacoLang'
import { useAgentTerminalStore } from '../../../store/terminalStore'
import { useStore } from '../../../store/useStore'
import { usePopoverDismiss } from '../../../utils/usePopoverDismiss'
import { useBubbleTip } from '../../useBubbleTip'
import { isSentinelTabPath } from '../utils/constants'
import { CHAT_PANEL_ORDER, PANEL_ICON, PANEL_LABEL, PANEL_ORDER, PANEL_SHORTCUT } from '../utils/panels'
import { rovingKeyNav } from '../utils/rovingKeyNav'
import { AgentMarkdown } from '../agent-message'
// PdfViewer 内部静态依赖 pdfjs+worker（≈2MB）：改为 React.lazy —— 只在真正打开
// PDF 预览标签的那一刻才加载对应 chunk，避免 pdfjs 常驻首屏主 bundle
// （与 extractText.ts 的按需加载同批优化；Suspense 包裹见下方渲染处）。
const PdfViewer = React.lazy(() => import('./PdfViewer').then(m => ({ default: m.PdfViewer })))
import { PREVIEW_LIMITS, type useAgentPreviewTabs } from '../hooks/useAgentPreviewTabs'
import type { AniIconHandle } from '../types'
import type { PanelView, RightPanelMode } from '../hooks/useAgentUiState'
import type { AgentProject, AgentSession } from '../../../../../shared/types'

const MonacoEditor = React.lazy(() => import('../../MonacoEditor'))
// 终端同理：它拖着整个 @xterm/*（含样式表），而只有用户切到「终端」面板时才需要。
// 静态 import 会把它算进工作台主 chunk（首次进入要下的那 7.3MB）。
const TerminalView = React.lazy(() => import('../../TerminalView'))

type PreviewDomain = ReturnType<typeof useAgentPreviewTabs>
type GitChanges = Parameters<typeof AgentGitDiff>[0]['data']

export type AgentPreviewSlotProps = {
  /** 预览域（useAgentPreviewTabs 的返回值）：标签页 / 视图模式 / 编辑态 / 打开与关闭回调 */
  preview: PreviewDomain
  activeProject: AgentProject
  rightPanelMode: RightPanelMode
  treeOpen: boolean
  /** 通用模式（由所属工作区的 mode 推导）：文件树列整列不出现——它是编码工作台的东西。
      预览 / 浏览器 / 终端保留（顶栏仍能进入），所以只收树，不整块收掉右侧面板。 */
  plainChat: boolean
  rightResizing: boolean
  startRightResize: (e: React.PointerEvent) => void
  previewHandleIconRef: React.RefObject<{ startAnimation: () => void; stopAnimation: () => void } | null>
  terminalMounted: boolean
  handlePreviewMouseDown: (e: React.MouseEvent) => void
  handlePreviewMouseUp: (e: React.MouseEvent) => void
  // 打开文件 / 片段
  openFileAtLine: (abs: string, line?: number) => void
  addCodeSnippet: (startLine: number, endLine: number, text: string) => void
  insertAtCursor: (text: string) => void
  /** 面板内工作区选择界面：点一行=打开并切到该工作区（不影响其它已打开的） */
  showRightTab: (tab: PanelView) => void
  /** 已打开的工作区标签（顺序 = 打开顺序），顶部标签条按它渲染 */
  openPanels: PanelView[]
  /** 关闭某个标签：不影响其它已打开的工作区 */
  closePanel: (view: PanelView) => void
  /** 标签条右键菜单：关闭除 keep 外的其他标签 / 关闭 keep 右侧（打开顺序在其后）的标签 / 关闭全部 */
  closeOtherPanels: (keep: PanelView) => void
  closePanelsRight: (view: PanelView) => void
  closeAllPanels: () => void
  // HTML UI 注释
  htmlAnnotateActive: boolean
  htmlAnnotations: UiAnnotation[]
  injectHtmlAnnotate: () => void
  toggleHtmlAnnotate: () => void
  clearHtmlAnnotations: () => void
  removeHtmlAnnotation: (id: string) => void
  sendHtmlAnnotations: () => void
  sendAnnotationsToAgent: (text: string, label?: string) => void
  /** 浏览器选区「引用到输入框」：把选中文字作为引用 chip 填进聊天输入框 */
  onQuoteToInput?: (text: string, label?: string) => void
  // Git 变更面板
  gitChanges: GitChanges | null
  gitLoading: boolean
  gitFocusPath: string | null
  onGitFocusHandled: () => void
  refreshGitChanges: (silent?: boolean) => void
  // 变更面板「分支」作用域：与输入区分支选择器共用 useAgentGit 的那一份状态
  currentBranch: string | null
  branches: string[]
  checkoutBranch: (branch: string) => Promise<void>
  onWorkspaceFilesChanged: () => void
  /** F6 上下文监视面板的数据源（与输入框上方浮层同一套） */
  contextPanel: {
    templateId: string | null
    startedAt?: number
    requests: number
    cumTokens: number
    session: AgentSession | null
  }
}

export function AgentPreviewSlot({
  preview, activeProject, rightPanelMode, treeOpen, plainChat, rightResizing,
  startRightResize, previewHandleIconRef,
  terminalMounted, handlePreviewMouseDown, handlePreviewMouseUp,
  openFileAtLine, addCodeSnippet, insertAtCursor, showRightTab, openPanels, closePanel,
  closeOtherPanels, closePanelsRight, closeAllPanels,
  htmlAnnotateActive, htmlAnnotations, injectHtmlAnnotate, toggleHtmlAnnotate,
  clearHtmlAnnotations, removeHtmlAnnotation, sendHtmlAnnotations, sendAnnotationsToAgent, onQuoteToInput,
  gitChanges, gitLoading, gitFocusPath, onGitFocusHandled, refreshGitChanges, onWorkspaceFilesChanged,
  currentBranch, branches, checkoutBranch, contextPanel,
}: AgentPreviewSlotProps) {
  // 顶层视图名（App 级）直接从 store 读，避免为此再透传一层 props
  const currentView = useStore(s => s.view)
  // 预览域整体解构，避免在调用处铺开 30 余个 props
  const {
    openTabs, setOpenTabs, activeTab, activeTabPath, setActiveTabPath,
    htmlViewMode, setHtmlViewMode, mdViewMode, setMdViewMode,
    htmlPreviewRef, tabMenu, setTabMenu, tabMenuRef,
    previewHighlight, previewWordWrap, setPreviewWordWrap, previewEditing, setPreviewEditing, previewDraft, setPreviewDraft,
    isPreviewHtml, isPreviewMarkdown, htmlPreviewSrcDoc,
    openPreview, savePreviewFile, closeTab, closeOtherTabs, closeAllTabs, loadMorePreview,
  } = preview
  // 续读条上的体积展示：KB 一档、MB 一档，未知（读不到 fileSize）显问号
  const fmtBytes = (n?: number | null) => {
    if (n == null) return '?'
    return n >= 1024 * 1024 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`
  }
  // Markdown 预览：markstream 会把整篇文档同步解析 + 逐个块挂载，长文档一次上千毫秒。
  // 直接读 activeTab.content 会让这份开销落进「点开文件」那次 click 处理器的同步渲染里，
  // DevTools 就报 'click' handler took 1209ms。useDeferredValue 把这次渲染降到低优先级：
  // 点击处理器立刻返回，解析与挂载挪到之后那次低优先级渲染（与 HTML 预览的 srcDoc 同一套处理）。
  const deferredMdContent = useDeferredValue(
    isPreviewMarkdown && mdViewMode === 'preview' ? (activeTab?.content ?? '') : '',
  )
  // 文件树列在「非 files 视图」与通用模式下都不出现，两种情况都算「树已收起」。
  // 再加一条 !treeOpen：顶栏关闭 浏览器/终端/变更 时会把 mode 复位成 'files' 并同时
  // 收起面板，两个 state 在同一次渲染生效——若只看 mode，整块面板会在 200ms 的收起
  // 过渡里先亮出一棵文件树再淡出（明显闪一下）。面板收起时树本来就不该渲染。
  const treeHidden = plainChat || rightPanelMode !== 'files' || !treeOpen
  // 树收起后若又没有打开的预览标签、也不在浏览器/终端/变更模式，右侧槽里其实空无一物：
  // 此时整槽收起，否则会剩一条约 19px 的边框空条挂在右缘（树是 display:none，
  // 但 collapser 自身的 border + margin 仍在）。
  const slotEmpty = plainChat && rightPanelMode === 'files' && openTabs.length === 0
  // treeOnly 只决定面板挂不挂 panel-resizable 类（那条规则改的是预览组的伸缩方式，
  // 见 agent-code.css）；两种情况面板宽度都由 --agent-right-width 定，左缘手柄通用。
  const treeOnly = openPanels.every(v => v === 'files')
  // 纯「选择工作区」界面（没有任何已打开工作区）：此时右栏只有入口卡，
  // 没有标签条 / 文件树需要保宽度，面板可以一直缩到窗口实际可用宽度。
  const pickerOnly = rightPanelMode === 'menu' && openPanels.length === 0
  // 聊天模式只保留浏览器 / 预览 / 上下文三个工作区（编辑模式六个）
  const panelOrder = plainChat ? CHAT_PANEL_ORDER : PANEL_ORDER
  // 所有工作区全开时「+」已无可添加项，按钮和菜单都不渲染，避免点出空菜单
  const allPanelsOpen = openPanels.length > 0 && panelOrder.every(v => openPanels.includes(v))

  // ── 收起动画对齐左栏：两层修正 ——
  //    1) 位移：collapsed 态的 margin-right 需等于面板自身宽度（--agent-right-collapse-offset）。
  //       文件树模式宽度由内容撑开、可拖模式会被窗口收窄封顶（max-width: calc(100% - 16px)），
  //       CSS 拿不到自身宽度，只能 JS 实测写入。
  //    2) 时长：左右同为 0.25s 时，宽面板必然滑得更快（px/s 与宽度成正比，左栏 ~216px、
  //       右栏常 ~480px+，速度差 2 倍以上）。按时长 ∝ 位移换算（--agent-right-collapse-dur），
  //       让两侧 px/s 与左栏一致；0.15s~0.6s 上下限防止极端宽度下动画过闪或过拖。
  //    用 ResizeObserver 持续实测（同时观察左栏 collapser，拖左栏宽度也会重算），
  //    直接写 CSS 变量不走 setState——拖拽改宽每帧触发，重渲染这个重组件会拖卡顿。
  //    注意：收起态（含过渡途中）跳过测量，原因见 measure 内注释。
  const collapserRef = useRef<HTMLDivElement>(null)
  // 工作区标签条：五个标签全开时，面板缩小的下限应由「标签排开所需宽度」决定，
  // 而不是把标签裁掉。标签条是 overflow-x:auto，scrollWidth 即所有标签的完整内容宽；
  // 测出来写成面板 min-width 变量，开几个标签下限就跟着变几个。
  const panelTabsRef = useRef<HTMLDivElement>(null)
  // 拖宽期间不测量：测得的宽度每帧都变，写回面板根就等于每帧一次整树样式重算（拖拽时
  // 发虚的来源之一）。松手后由下面那个 effect 补测一次，收起位移仍等于终宽。
  const draggingRef = useRef(false)
  draggingRef.current = rightResizing
  const measureRef = useRef<(() => void) | null>(null)
  // 下限计算函数的强制入口：动画结束后补算一次（RO 回调在动画期间是被挡住的）
  const syncRef = useRef<(() => void) | null>(null)
  // 开合动画期间不测量。ResizeObserver 在动画里是逐帧回调的，而 measure 会把当前宽度
  // 写进 --agent-right-collapse-dur（时长按位移等比换算）——duration 每帧变一次，
  // 动画速度就忽快忽慢，肉眼就是「展开到一半腾一下、然后再走完」。
  // 动画结束后补测一次，拿到终宽供下次收起使用。
  const animatingRef = useRef(false)
  useEffect(() => {
    animatingRef.current = true
    const t = window.setTimeout(() => {
      animatingRef.current = false
      // 动画期间测量与下限计算都被跳过，这里补一次，拿到终值供下次开合与窗口下限使用
      measureRef.current?.()
      syncRef.current?.()
    }, 1200)
    return () => window.clearTimeout(t)
  }, [treeOpen])
  useEffect(() => {
    const el = collapserRef.current
    if (!el) return
    const leftEl = document.querySelector('.agent-code-sidebar-collapser') as HTMLElement | null
    const measure = () => {
      if (draggingRef.current) return
      // 开合动画途中：宽度本来就在变，此刻写进去的时长 / 位移都是中间值
      if (animatingRef.current) return
      // 收起态（含收起过渡途中）不测量：panel-resizable 的 max-width: calc(100% - 16px)
      // 以槽宽为基准，槽随 margin 收缩时面板会被挤压变窄——把挤出来的小宽度写进变量，
      // margin 就收不干净（右侧残留空档）。collapsed 类在过渡开始即加上，跳过即可。
      if (el.classList.contains('collapsed')) return
      const w = el.offsetWidth
      if (w <= 0) return
      // 值没变就不写：这两个是「继承型」自定义属性，写在面板根上会让整棵子树重算样式，
      // 而 ResizeObserver 在展开/收起动画里是逐帧回调的（变更视图条目最多，逐帧重算
      // 就是肉眼可见的卡顿）。max-width 封顶延后后面板滑动途中宽度恒定，也就恒定不写。
      const write = (name: string, value: string) => {
        if (el.style.getPropertyValue(name) !== value) el.style.setProperty(name, value)
        // 同时写到槽上：收起/展开时槽的 flex-basis 也要用同一组变量做同步过渡
        const slot = el.parentElement
        if (slot && slot.style.getPropertyValue(name) !== value) slot.style.setProperty(name, value)
      }
      write('--agent-right-collapse-offset', `${w}px`)
      // 左栏位移 = collapser 宽度（width 已含 16px 外边距，见 agent-code.css），margin 滑出不改 offsetWidth
      const lw = leftEl && leftEl.offsetWidth > 0 ? leftEl.offsetWidth : 216
      // 时长下限 0.4s、上限 1.1s：面板开合是整块大面积移动，0.2s 级别会被感知成“闪出来”。
      // 仍按位移等比换算（宽面板滑得更久，px/s 观感一致），只是整体放慢。
      const dur = Math.min(1.1, Math.max(0.4, 0.45 * (w + 16) / lw))
      write('--agent-right-collapse-dur', `${dur.toFixed(3)}s`)
    }
    measureRef.current = measure
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    if (leftEl) ro.observe(leftEl)
    return () => {
      ro.disconnect()
      measureRef.current = null
    }
  }, [])
  useEffect(() => {
    if (!rightResizing) measureRef.current?.()
  }, [rightResizing])

  // 面板最小宽度 = 工作区标签条完整排开的宽度 + 头部左右内边距。同时把
  // 「侧栏 + 聊天区最小宽 + 面板所需宽」上抛给主进程作为窗口 minWidth——
  // 只改 CSS 管不住窗口：窗口 minWidth 固定 900，展开多标签后内容需要 1200+，
  // 窗口照样能缩到 900，超出部分被裁。两条下限必须同步，这就是「逻辑冲突」的根源。
  // 用 useLayoutEffect 而不是 useEffect：展开动画从「collapsed 类被移除」那一帧就开始，
  // 而 --agent-panel-min-w 必须在那之前就位。放在 useEffect（绘制后）会晚一帧——
  // 动画已经跑起来了才把下限写进去，面板中途被撑宽，就是「展开到一半腾一下」。
  useLayoutEffect(() => {
    const el = collapserRef.current
    const tabs = panelTabsRef.current
    const sync = (force = false) => {
      // 开合动画期间不做测量：下面全是 getComputedStyle / getBoundingClientRect 这类
      // 强制同步布局的调用，而 ResizeObserver 在动画里逐帧回调 —— 每帧一次重排，
      // 动画就被拖成「走一段、卡一下、再走完」。动画结束后由 animatingRef 的定时器
      // 补调一次（force），把窗口下限更新到位。
      if (!force && animatingRef.current) return
      // 只区分「真的没有内容」（通用模式 / 没开任何工作区）：这两种情况清掉下限变量，
      // 否则槽会一直占着标签总宽、面板滑出后右侧剩一块空白。
      // 注意这里**不再**把 collapsed 当成「没内容」——收起态也要把下限算出来并留住：
      // 展开动画从第一帧起就需要正确的 min-width，若等到展开后才算，面板会在动画途中
      // 被突然撑宽（「第一次打开面板抖一下」就是这个）。
      const noContent = !el || !tabs || plainChat || openPanels.length === 0
      if (noContent) {
        // 面板收起 / 无标签 / 通用模式：恢复窗口基础 minWidth，并清掉槽的下限变量
        void window.api.windowSetMinWidth(520)
        const host = el?.parentElement
        if (host?.style.getPropertyValue('--agent-panel-min-w')) {
          host.style.removeProperty('--agent-panel-min-w')
        }
        return
      }
      const collapsed = el.classList.contains('collapsed')
      // 逐个累加标签自然宽度 + 列间距（不能用 scrollWidth：容器比内容宽时它 == clientWidth）。
      let content = 0
      for (const child of Array.from(tabs.children)) content += (child as HTMLElement).offsetWidth
      const gap = parseFloat(getComputedStyle(tabs).columnGap || '0') || 0
      content += gap * Math.max(0, tabs.children.length - 1)
      if (content <= 0) return
      // 变更面板头部（.agent-git-header）的「还有位置」极限：图标按钮已不收缩（实测即自然宽），
      // 带省略号文字的按钮（作用域/统计）各按 36px 保底，spacer（flex-grow）按 0。
      // 面板下限取「标签栏需求」与「头部需求」的较大者——两个都放得下才允许继续缩。
      const header = document.querySelector('.agent-git-header') as HTMLElement | null
      let headerNeed = 0
      if (header && header.offsetWidth > 0) {
        const cs = getComputedStyle(header)
        const hGap = parseFloat(cs.columnGap || cs.gap) || 0
        let natural = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0)
        const kids = [...header.children] as HTMLElement[]
        kids.forEach((k, i) => {
          const grow = parseFloat(getComputedStyle(k).flexGrow) || 0
          const shrinkableText = !!k.querySelector('.agent-git-menu-text, .agent-git-summary')
          const w = grow > 0 ? 0 : shrinkableText ? 36 : Math.max(k.getBoundingClientRect().width, k.scrollWidth)
          natural += w
          if (i < kids.length - 1) natural += hGap
        })
        headerNeed = Math.ceil(natural)
      }
      // 终端：cwd 输入框 minWidth + 其左外边距 + tabbar 预留区（右侧按钮组绝对定位，由 padding-right 覆盖）
      let terminalNeed = 0
      const tabbar = document.querySelector('.agent-terminal-tabbar') as HTMLElement | null
      if (tabbar && tabbar.offsetWidth > 0) {
        const wrap = tabbar.querySelector('.agent-terminal-auto-input') as HTMLElement | null
        if (wrap) {
          const wcs = getComputedStyle(wrap)
          const bcs = getComputedStyle(tabbar)
          const w = Math.ceil((parseFloat(wcs.minWidth) || 0) + (parseFloat(wcs.marginLeft) || 0) + (parseFloat(bcs.paddingRight) || 0))
          terminalNeed = w > 0 ? w + 6 : 0
        }
      }
      // 浏览器：工具栏中间行（导航按钮 + URL 栏除输入框外的部分；输入框可缩为 0）
      let browserNeed = 0
      const toolbar = document.querySelector('.agent-browser-toolbar') as HTMLElement | null
      if (toolbar && toolbar.offsetWidth > 0) {
        const tcs = getComputedStyle(toolbar)
        const tGap = parseFloat(tcs.columnGap || tcs.gap) || 0
        const kids = [...toolbar.children].filter(el => !el.classList.contains('agent-browser-toolbar-right')) as HTMLElement[]
        let mid = 0
        kids.forEach((k, i) => {
          if (i > 0) mid += tGap
          if (k.classList.contains('agent-browser-urlbar')) {
            const ucs = getComputedStyle(k)
            const uGap = parseFloat(ucs.columnGap || ucs.gap) || 0
            let u = (parseFloat(ucs.paddingLeft) || 0) + (parseFloat(ucs.paddingRight) || 0) + (parseFloat(ucs.borderLeftWidth) || 0) + (parseFloat(ucs.borderRightWidth) || 0)
            const nonInput = [...k.children].filter(c => !(c as HTMLElement).classList.contains('agent-browser-urlbar-input'))
            nonInput.forEach((c, j) => {
              if (j > 0) u += uGap
              u += (c as HTMLElement).getBoundingClientRect().width
            })
            mid += u
          } else {
            mid += k.getBoundingClientRect().width
          }
        })
        const w = Math.ceil((parseFloat(tcs.paddingLeft) || 0) + mid + (parseFloat(tcs.paddingRight) || 0))
        browserNeed = w > 0 ? w + 4 : 0
      }
      // 文件树/预览视图：列表项与标签条均可省略或内部滚动，无硬性最小宽，标签栏下限兜底。
      const need = Math.ceil(Math.max(content + 20, headerNeed, terminalNeed, browserNeed))
      // 写在槽（面板父级）上：槽和面板都要用这个下限。
      const host = el.parentElement ?? el
      const value = `${need}px`
      if (host.style.getPropertyValue('--agent-panel-min-w') !== value) {
        host.style.setProperty('--agent-panel-min-w', value)
      }
      if (collapsed) {
        // 面板已滑出：窗口下限回到基础值（不收窄的话窗口永远跨不过自动收起阈值），
        // 但 --agent-panel-min-w 保留——展开动画的第一帧就要用它。
        void window.api.windowSetMinWidth(520)
        return
      }
      const hostEl = host.closest('.agent-code-host') as HTMLElement | null
      const hostLeft = hostEl ? Math.max(0, Math.ceil(hostEl.getBoundingClientRect().left)) : 60
      const sidebar = document.querySelector('.agent-code-sidebar-collapser') as HTMLElement | null
      const sidebarW = sidebar && sidebar.offsetWidth > 0 ? sidebar.offsetWidth : 0
      // 窗口 minWidth 只按会话区下限算，不再把右栏内容宽度算进去：
      // 否则「变更」这类头部较宽的视图会把窗口下限抬到 1200+，窗口根本缩不到
      // 自动收起阈值，表现就是“只有变更不会自动收起”。右栏宽度交给自动收起处理。
      void window.api.windowSetMinWidth(hostLeft + sidebarW + 320 + 16 + 24)
    }
    // 首次同步必须 force：此刻如果正处于展开动画（animatingRef 已置位），
    // --agent-panel-min-w 仍然要在绘制前算好，否则动画第一帧没有正确下限。
    sync(true)
    syncRef.current = () => sync(true)
    const ro = new ResizeObserver(() => sync())
    if (tabs) ro.observe(tabs)
    // 同时观察外壳与侧栏：导航栏「窄窗自动收起」、会话侧栏拖拽都会改变占用宽度。
    // 不跟着重算的话，窗口 minWidth 会卡在侧栏展开时算出的旧值——侧栏收起了
    // 窗口却缩不下去，永远跨不过 matchMedia 阈值，自动收起功能就失效了。
    const hostOuter = document.querySelector('.agent-code-host')
    if (hostOuter) ro.observe(hostOuter)
    const sidebarEl = document.querySelector('.agent-code-sidebar-collapser')
    if (sidebarEl) ro.observe(sidebarEl)
    return () => {
      ro.disconnect()
      syncRef.current = null
      // 组件卸载（切换到其他视图）恢复窗口基础 minWidth
      void window.api.windowSetMinWidth(520)
    }
    // treeOpen：面板收起/展开切换时强制重算（collapsed 类变化不在 effect 依赖里）
    // rightPanelMode：切换视图时各视图头部显隐变化，重算取当前可见视图的下限
  }, [plainChat, openPanels, treeOpen, rightPanelMode])

  // 工作区标签条的右键菜单（与文件标签的右键菜单同款：fixed 定位于光标处 + 点外/Esc 关闭）。
  // 只存视图级交互状态（屏幕坐标 + 被右键的标签），动作仍由上层 ui 域的三个回调承担。
  const [panelTabMenu, setPanelTabMenu] = useState<{ x: number; y: number; view: PanelView } | null>(null)
  const panelTabMenuRef = useRef<HTMLDivElement>(null)
  const closePanelTabMenu = useCallback(() => setPanelTabMenu(null), [])
  usePopoverDismiss(!!panelTabMenu, closePanelTabMenu, undefined, undefined, panelTabMenuRef)

  // 工作区动态图标的句柄：整个容器 hover 即驱动图标动画（不必精确移到图标上）。
  // @animateicons 仅在「未传 ref」时自己监听图标自身 hover；一旦传了 ref 就交给外部控制
  // ——与 TopbarBtn / AniIconButton 同款做法。三处各自一份 ref 表：同一 PanelView 可能在
  // 标签条与选择卡片里同时挂载（menu 模式下两者共存），共用一份会互相覆盖。
  const tabIconRefs = useRef<Partial<Record<PanelView, AniIconHandle | null>>>({})
  const addMenuIconRefs = useRef<Partial<Record<PanelView, AniIconHandle | null>>>({})
  const pickerIconRefs = useRef<Partial<Record<PanelView, AniIconHandle | null>>>({})
  const addBtnIconRef = useRef<AniIconHandle | null>(null)

  // 「+」按钮的下拉菜单状态
  const addBtnRef = useRef<HTMLButtonElement>(null)
  // 原生 title 换自定义气泡（与导航栏同款，见 useBubbleTip；return 里放一次 {tipNode}）
  const { tipHandlers: tip, tipNode } = useBubbleTip()
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const addMenuRef = useRef<HTMLDivElement>(null)
  // 下拉菜单位置（相对于 agent-code-panel-head）
  const [addMenuPos, setAddMenuPos] = useState<{ left: number } | null>(null)
  // 点击外部关闭下拉菜单
  useEffect(() => {
    if (!addMenuOpen) return
    const onPointerDown = (e: PointerEvent) => {
      const t = e.target as Node
      if (addMenuRef.current?.contains(t) || addBtnRef.current?.contains(t)) return
      setAddMenuOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [addMenuOpen])
  const toggleAddMenu = useCallback(() => {
    setAddMenuOpen(prev => {
      const next = !prev
      if (next && addBtnRef.current) {
        const btnRect = addBtnRef.current.getBoundingClientRect()
        const headEl = addBtnRef.current.closest('.agent-code-panel-head')
        if (headEl) {
          const headRect = headEl.getBoundingClientRect()
          setAddMenuPos({ left: btnRect.left - headRect.left })
        }
      }
      return next
    })
  }, [])
  const handleAddWorkspace = useCallback((v: PanelView) => {
    setAddMenuOpen(false)
    showRightTab(v)
  }, [showRightTab])

  // ── 预览文件标签条的溢出提示（与顶栏同款：读真实溢出 + 滚动位置，样式见 agent-code.css 的
  //    .agent-code-preview-tabs.ovf-*）──
  // 该条是 overflow-x: auto + 细滚动条，开满标签后被滚出视野的标签没有任何迹象。
  const previewTabsRef = useRef<HTMLDivElement>(null)
  const [tabsOvf, setTabsOvf] = useState({ left: false, right: false })
  useEffect(() => {
    const el = previewTabsRef.current
    if (!el) return
    const sync = () => {
      const max = el.scrollWidth - el.clientWidth
      const left = el.scrollLeft > 1
      const right = max > 1 && el.scrollLeft < max - 1
      // 滚动时每帧都会跑，只在「进入/离开溢出状态」时才值得重渲染
      setTabsOvf(prev => (prev.left === left && prev.right === right ? prev : { left, right }))
    }
    sync()
    el.addEventListener('scroll', sync, { passive: true })
    // 纵向滚轮转横向滚动：标签溢出后不必去按那条细滚动条，悬停在标签上滚滚轮即可左右滑。
    // 仅在确实溢出时接管；触控板 / Shift+滚轮的横向分量（deltaX）交给浏览器原生处理。
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY === 0 || el.scrollWidth <= el.clientWidth) return
      e.preventDefault()
      el.scrollLeft += e.deltaY
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    // 标签增删但容器尺寸不变（如关掉一个、再开一个）时 ResizeObserver 不触发
    const mo = new MutationObserver(sync)
    mo.observe(el, { childList: true })
    return () => {
      el.removeEventListener('scroll', sync)
      el.removeEventListener('wheel', onWheel)
      ro.disconnect()
      mo.disconnect()
    }
  }, [])

  // 从文件树打开的标签可能落在可视区之外：切到它时滚进视野（最近距离，不居中）
  useEffect(() => {
    if (!activeTabPath) return
    previewTabsRef.current
      ?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeTabPath, openTabs.length])

  // 文件标签的键盘导航：不用 rovingKeyNav——它对「项本身不可聚焦」的情况会退而聚焦项内
  // 第一个控件，而这里的非活动标签是 tabIndex=-1，会被它的 FOCUSABLE 排除，焦点就会落到
  // 内层「关闭」按钮上，方向键移过去按 Enter 就误关标签了。
  // 采用「自动激活」模型（文件标签类应用惯例）：方向键移动焦点的同时切换内容，
  // 只移焦点不激活会变成「标题在动、正文不动」。焦点在内层「关闭」按钮上时按键不接管。
  const handlePreviewTabKeyDown = useCallback((e: React.KeyboardEvent<HTMLElement>) => {
    const self = e.currentTarget
    if (e.target !== self) return
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); self.click(); return }
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    e.preventDefault()
    const idx = openTabs.findIndex(t => t.path === activeTabPath) + (e.key === 'ArrowRight' ? 1 : -1)
    const next = openTabs[idx]
    if (!next) return
    setActiveTabPath(next.path)
    // 焦点跟到目标标签（tabIndex=-1 也可被 .focus() 聚焦）；容器子元素顺序与 openTabs 一致
    const el = previewTabsRef.current?.children[idx] as HTMLElement | undefined
    el?.focus()
  }, [openTabs, activeTabPath, setActiveTabPath])

  return (
    <div className={`agent-code-right-slot${!treeOnly || slotEmpty ? ' panel-resizable' : ''}`}>
      {tipNode}
      {/* 面板左缘调宽手柄：四个视图共用这一根，拖它改整块面板宽度（--agent-right-width）。
          原先「只开文件树」时这里换的是另一根调 --agent-preview-width 的手柄，但面板已是
          定宽、预览组又 flex-grow:1 填满剩余，那根手柄拖动不产生任何位移，故合并掉。 */}
      <div
        className={`agent-code-right-edge-handle${rightResizing ? ' agent-code-resize-handle--active' : ''}${treeOpen ? '' : ' hidden'}`}
        onPointerDown={startRightResize}
        onMouseEnter={() => previewHandleIconRef.current?.startAnimation()}
        onMouseLeave={() => previewHandleIconRef.current?.stopAnimation()}
      >
        <EllipsisVerticalIcon ref={previewHandleIconRef} size={16} className="nav-animate-icon agent-resize-handle-icon" />
      </div>
      <div ref={collapserRef} className={`agent-code-right-collapser ${!treeOnly ? 'panel-resizable' : ''} ${treeOpen && !slotEmpty ? '' : 'collapsed'}${pickerOnly ? ' picker-only' : ''}`}>
        {/* 面板顶部：已打开工作区的标签条（可并存、点标签切换、× 单独关闭）+「+」开选择界面。
            聊天模式与编辑模式共用，只是可选项收窄为浏览器 / 预览 / 上下文三个。 */}
        {openPanels.length > 0 && (
          <div className="agent-code-panel-head">
            <div ref={panelTabsRef} className="agent-code-panel-tabs" role="tablist" aria-label="右侧面板工作区">
              {openPanels.map(v => {
                const Icon = PANEL_ICON[v]
                const active = rightPanelMode === v
                return (
                  <div
                    key={v}
                    // 标签条是横向的，方向键走 ←/→；标签本身不可聚焦（焦点只能落在内层按钮上），
                    // 所以放开 arrowsFromDescendants。与会话栏列表共用同一套 rovingKeyNav。
                    data-row
                    onKeyDown={e => rovingKeyNav(e, { horizontal: true, arrowsFromDescendants: true })}
                    className={`agent-code-panel-tab${active ? ' active' : ''}`}
                    onMouseEnter={() => tabIconRefs.current[v]?.startAnimation?.()}
                    onMouseLeave={() => tabIconRefs.current[v]?.stopAnimation?.()}
                    onContextMenu={(e) => {
                      // 右键标签条 → 弹出关闭菜单（复用文件标签菜单的样式与定位范式：
                      // fixed + 光标坐标，并按窗口边界收进可视区）
                      e.preventDefault()
                      e.stopPropagation()
                      const MENU_W = 168, MENU_H = 148
                      setPanelTabMenu({
                        x: Math.max(8, Math.min(e.clientX, window.innerWidth - MENU_W - 8)),
                        y: Math.max(8, Math.min(e.clientY, window.innerHeight - MENU_H - 8)),
                        view: v,
                      })
                    }}
                  >
                    <button
                      className="agent-code-panel-tab-btn"
                      role="tab"
                      aria-selected={active}
                      onClick={() => showRightTab(v)}
                      {...tip(PANEL_LABEL[v])}
                    >
                      <Icon ref={el => { tabIconRefs.current[v] = el as AniIconHandle | null }} size={12} className="nav-animate-icon" />
                      <span>{PANEL_LABEL[v]}</span>
                    </button>
                    <button
                      className="agent-code-panel-tab-close"
                      onClick={() => closePanel(v)}
                      aria-label={`关闭${PANEL_LABEL[v]}`}
                      {...tip(`关闭${PANEL_LABEL[v]}`)}
                    >
                      <XIcon size={10} />
                    </button>
                  </div>
                )
              })}
              {openPanels.length > 0 && !allPanelsOpen && (
                <button
                  ref={addBtnRef}
                  className={`agent-code-panel-tab-add${addMenuOpen ? ' active' : ''}`}
                  onClick={toggleAddMenu}
                  aria-label="添加工作区"
                  {...tip('添加工作区')}
                  onMouseEnter={() => addBtnIconRef.current?.startAnimation?.()}
                  onMouseLeave={() => addBtnIconRef.current?.stopAnimation?.()}
                >
                  <PlusIcon ref={addBtnIconRef as never} size={12} className="nav-animate-icon" />
                </button>
              )}
            </div>
            {/* 下拉菜单渲染在 .agent-code-panel-tabs 外部，避免被 overflow-x: auto 裁剪 */}
            {addMenuOpen && addMenuPos && !allPanelsOpen && (
              <div ref={addMenuRef} className="agent-code-add-workspace-menu" style={{ left: addMenuPos.left }}>
                {panelOrder.filter(v => !openPanels.includes(v)).map(v => {
                  const Icon = PANEL_ICON[v]
                  return (
                    <button
                      key={v}
                      className="agent-code-add-workspace-item"
                      onClick={() => handleAddWorkspace(v)}
                      onMouseEnter={() => addMenuIconRefs.current[v]?.startAnimation?.()}
                      onMouseLeave={() => addMenuIconRefs.current[v]?.stopAnimation?.()}
                    >
                      <Icon ref={el => { addMenuIconRefs.current[v] = el as AniIconHandle | null }} size={14} className="nav-animate-icon" />
                      <span>{PANEL_LABEL[v]}</span>
                    </button>
                  )
                })}
              </div>
            )}
            {/* 标签条右键菜单：与文件标签菜单同款（fixed 定位、点外/Esc 关闭）。
                渲染在 .agent-code-panel-tabs 外部，避免被其 overflow-x: auto 裁剪 */}
            {panelTabMenu && (
              <div
                ref={panelTabMenuRef}
                className="file-tree-ctx-menu"
                style={{ left: panelTabMenu.x, top: panelTabMenu.y }}
                onContextMenu={(e) => e.preventDefault()}
              >
                <button className="file-tree-ctx-item" onClick={() => { closePanelTabMenu(); closePanel(panelTabMenu.view) }}>
                  <XIcon size={13} /> 关闭标签
                </button>
                <button className="file-tree-ctx-item" onClick={() => { closePanelTabMenu(); closeOtherPanels(panelTabMenu.view) }}>
                  <XIcon size={13} /> 关闭其他标签
                </button>
                <button className="file-tree-ctx-item" onClick={() => { closePanelTabMenu(); closePanelsRight(panelTabMenu.view) }}>
                  <ChevronRightIcon size={13} /> 关闭右侧标签
                </button>
                <button className="file-tree-ctx-item" onClick={() => { closePanelTabMenu(); closeAllPanels() }}>
                  <Trash2Icon size={13} /> 关闭全部标签
                </button>
              </div>
            )}
          </div>
        )}
        <div className={`agent-code-right-body${treeHidden ? ' tree-collapsed' : ''}${rightPanelMode === 'menu' ? ' picker-host' : ''}`}>
          {rightPanelMode !== 'menu' && (
            <>
              <div className={`agent-code-tree${treeHidden ? ' hidden' : ''}`}>
                <AgentFileTree workspaceDir={activeProject.workspaceDir} onPreviewFile={openPreview} onSendFileName={insertAtCursor} onFilesChanged={onWorkspaceFilesChanged} />
              </div>
              <div className={`agent-browser-wrap ${rightPanelMode === 'browser' ? '' : 'hidden'}`}>
                <AgentBrowser visible={rightPanelMode === 'browser' && treeOpen} onSendToAgent={sendAnnotationsToAgent} onQuoteToInput={onQuoteToInput} />
              </div>
              {terminalMounted && currentView === 'agent-code' && (
                <div className={`agent-browser-wrap${rightPanelMode === 'terminal' ? '' : ' hidden'}`}>
                  <div className="agent-terminal">
                    <Suspense fallback={<div className="file-tree-loading">加载终端…</div>}>
                      <TerminalView store={useAgentTerminalStore} workspaceDir={plainChat ? '' : activeProject.workspaceDir} />
                    </Suspense>
                  </div>
                </div>
              )}
              <div className={`agent-code-diff-wrap${rightPanelMode === 'diff' ? '' : ' hidden'}`}>
                <AgentGitDiff data={gitChanges} loading={gitLoading} onRefresh={refreshGitChanges} onOpenFile={openFileAtLine} workspaceDir={activeProject.workspaceDir} focusPath={gitFocusPath} onFocusHandled={onGitFocusHandled} currentBranch={currentBranch} branches={branches} checkoutBranch={checkoutBranch} />
              </div>
              {/* F6 上下文监视：只在当前工作区是它时挂载（不像浏览器/终端需要保状态），
                  切到别的工作区即卸载，避免后台继续订阅 metrics / 每秒刷新运行时间。 */}
              {rightPanelMode === 'context' && (
                <div className="agent-code-ctx-wrap">
                  <AgentContextMonitor {...contextPanel} project={activeProject} />
                </div>
              )}
              {/* 预览列：文件树模式下与树并排；独立的「预览」工作区里它独占整列（此时树不出现）。
                  没标签时收起——但 preview 模式要留着空态提示，否则点开附件只见一条空槽。 */}
              <div className={`agent-code-preview-group ${openTabs.length === 0 && rightPanelMode !== 'files' && rightPanelMode !== 'preview' ? 'collapsed' : ''} ${rightPanelMode === 'browser' || rightPanelMode === 'terminal' || rightPanelMode === 'diff' || rightPanelMode === 'context' ? 'hidden' : ''}`}>
                <div className={`agent-code-preview${openTabs.length === 0 ? ' agent-code-preview--empty' : ''}`}>
                  <div className="agent-code-preview-header">
                    <div
                      ref={previewTabsRef}
                      className={`agent-code-preview-tabs${tabsOvf.left ? ' ovf-left' : ''}${tabsOvf.right ? ' ovf-right' : ''}`}
                      role="tablist"
                      aria-label="已打开的文件"
                    >
                      {openTabs.map((t, tabIdx) => (
                        <div
                          key={t.path}
                          data-row
                          role="tab"
                          aria-selected={t.path === activeTabPath}
                          // roving tabindex：只有活动标签进 Tab 序列，方向键在标签间移动
                          tabIndex={t.path === activeTabPath ? 0 : -1}
                          onKeyDown={handlePreviewTabKeyDown}
                          className={`agent-code-preview-tab ac-icon-btn ${t.path === activeTabPath ? 'active' : ''}`}
                          // 非活动标签名称被省略：悬停用完整路径气泡兜底，便于确认是哪个文件
                          {...tip(t.path)}
                          onClick={() => setActiveTabPath(t.path)}
                          onContextMenu={(e) => { e.preventDefault(); setTabMenu({ x: e.clientX, y: e.clientY, path: t.path }) }}
                          onMouseDown={(e) => {
                            const el = e.currentTarget
                            el.setAttribute('draggable', 'true')
                            const cleanup = () => { el.removeAttribute('draggable'); document.removeEventListener('mouseup', cleanup) }
                            document.addEventListener('mouseup', cleanup)
                          }}
                          onDragStart={(e) => { e.dataTransfer.setData('text/x-tab-idx', String(tabIdx)); e.dataTransfer.effectAllowed = 'move' }}
                          onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move' }}
                          onDrop={(e) => {
                            e.preventDefault()
                            const fromIdx = Number(e.dataTransfer.getData('text/x-tab-idx'))
                            if (isNaN(fromIdx) || fromIdx === tabIdx) return
                            setOpenTabs(prev => {
                              const next = [...prev]
                              const [moved] = next.splice(fromIdx, 1)
                              next.splice(tabIdx, 0, moved)
                              return next
                            })
                          }}
                          onDragEnd={(e) => { (e.currentTarget as HTMLElement).removeAttribute('draggable') }}
                        >
                          <span className="agent-code-preview-tab-name">{t.name}</span>
                          <button
                            className="agent-code-preview-tab-close"
                            onClick={(e) => { e.stopPropagation(); closeTab(t.path) }}
                          >
                            <XIcon size={10} />
                          </button>
                        </div>
                      ))}
                    </div>
                    <span className="agent-code-preview-actions">
                      {isPreviewHtml && (
                        <button
                          className="btn btn-xs ac-icon-btn agent-code-preview-htmltoggle"
                          onClick={() => setHtmlViewMode(m => m === 'preview' ? 'source' : 'preview')}
                          aria-label={htmlViewMode === 'preview' ? '查看源码' : '渲染预览'}
                          {...tip(htmlViewMode === 'preview' ? '查看源码' : '渲染预览')}
                        >
                          {htmlViewMode === 'preview' ? <CodeIcon size={12} /> : <EyeIcon size={12} />}
                        </button>
                      )}
                      {isPreviewMarkdown && (
                        <button
                          className="btn btn-xs ac-icon-btn agent-code-preview-mdtoggle"
                          onClick={() => setMdViewMode(m => m === 'preview' ? 'source' : 'preview')}
                          aria-label={mdViewMode === 'preview' ? '查看源码' : '渲染预览'}
                          {...tip(mdViewMode === 'preview' ? '查看源码' : '渲染预览')}
                        >
                          {mdViewMode === 'preview' ? <CodeIcon size={12} /> : <EyeIcon size={12} />}
                        </button>
                      )}
                      {/* 自动换行开关：长行折到下一行，而不是横向滚动去拖下方的滚动条。
                          只对文本类预览有意义（图片 / PDF / DOCX 没有行结构）；Markdown 渲染态
                          由外层 is-wrap 类控制代码块折行。选择记在 localStorage，重开仍是上次的值。 */}
                      {activeTab && !activeTab.isImage && !activeTab.isBinaryDoc && !isSentinelTabPath(activeTabPath) && (
                        <button
                          className={`btn btn-xs ac-icon-btn agent-code-preview-wrap${previewWordWrap ? ' active' : ''}`}
                          onClick={() => setPreviewWordWrap(!previewWordWrap)}
                          aria-pressed={previewWordWrap}
                          aria-label={previewWordWrap ? '关闭自动换行' : '开启自动换行'}
                          {...tip(previewWordWrap ? '关闭自动换行' : '开启自动换行')}
                        >
                          <WrapTextIcon size={12} />
                        </button>
                      )}
                      {/* HTML 预览的 UI 注释：点击预览元素添加注释（发送给 Agent 自动定位修改） */}
                      {isPreviewHtml && htmlViewMode === 'preview' && (
                        <button
                          className={`btn btn-xs ac-icon-btn agent-code-preview-annotate${htmlAnnotateActive ? ' active' : ''}`}
                          onClick={toggleHtmlAnnotate}
                        >
                          <MessageSquarePlusIcon size={12} />
                          {htmlAnnotations.length > 0 && <span className="agent-code-preview-annotate-count">{htmlAnnotations.length}</span>}
                        </button>
                      )}
                      {/* 源码预览编辑：进入/退出编辑态；保存写回文件。
                    Markdown 在「源码」模式下同样允许编辑（渲染态不可直接编辑）。
                    PDF / DOCX 不给编辑：预览的是抽取文本，写回会毁掉原文件（保存处另有兜底）。 */}
                      {!isPreviewHtml && (!isPreviewMarkdown || mdViewMode === 'source') && activeTab && !activeTab.isBinaryDoc && !activeTab.truncated && !isSentinelTabPath(activeTabPath) && (
                        previewEditing ? (
                          <>
                            <button className="btn btn-xs ac-icon-btn agent-code-preview-save" onClick={() => { if (previewDraft !== null) savePreviewFile(previewDraft) }} disabled={previewDraft === null || previewDraft === activeTab.content}>
                              <SaveIcon size={12} /> 保存
                            </button>
                            <button className="btn btn-xs ac-icon-btn" onClick={() => { setPreviewDraft(null); setPreviewEditing(false) }}>
                              <XIcon size={12} /> 取消
                            </button>
                          </>
                        ) : (
                          <button className="btn btn-xs ac-icon-btn" onClick={() => setPreviewEditing(true)} aria-label="编辑此文件" {...tip('编辑此文件')}>
                            <PencilIcon size={12} />
                          </button>
                        )
                      )}
                      {activeTab?.truncated && !activeTab.isBinaryDoc && !isPreviewHtml && (
                        <span className="agent-code-preview-trunc-lock" {...tip('文件未完整加载，编辑保存会丢失未读入的部分；先加载完整内容再编辑')}>
                          <PencilIcon size={12} className="agent-code-preview-trunc-lock-icon" />
                        </span>
                      )}
                      <button className="btn btn-xs agent-code-preview-close ac-icon-btn" onClick={() => activeTab && closeTab(activeTab.path)} disabled={!activeTab}>
                        <XIcon size={12} />
                      </button>
                    </span>
                  </div>
                  {tabMenu && (() => {
                    const MENU_W = 160, MENU_H = 140
                    const x = Math.min(tabMenu.x, window.innerWidth - MENU_W - 8)
                    const y = Math.min(tabMenu.y, window.innerHeight - MENU_H - 8)
                    return (
                      <div ref={tabMenuRef} className="file-tree-ctx-menu" style={{ left: Math.max(8, x), top: Math.max(8, y) }} onContextMenu={(e) => e.preventDefault()}>
                        <button className="file-tree-ctx-item" onClick={() => { closeTab(tabMenu.path); setTabMenu(null) }}><XIcon size={13} /> 关闭</button>
                        <button className="file-tree-ctx-item" onClick={() => { closeOtherTabs(tabMenu.path); setTabMenu(null) }}><XIcon size={13} /> 关闭其他</button>
                        <button className="file-tree-ctx-item" onClick={() => { closeAllTabs(); setTabMenu(null) }}><Trash2Icon size={13} /> 关闭全部</button>
                        {/* 哨兵标签（Git 变更面板 / 内存图片 / pi 撤销备份）没有磁盘路径可复制 */}
                        {!isSentinelTabPath(tabMenu.path) && (
                          <button className="file-tree-ctx-item" onClick={() => { navigator.clipboard.writeText(tabMenu.path).catch(() => { }); setTabMenu(null) }}><CopyIcon size={13} /> 复制路径</button>
                        )}
                      </div>
                    )
                  })()}
                  {/* 编辑期间文件被外部改过：不自动重读（会打断输入），但要让人知道保存会被拦下 */}
                  {activeTab?.stale && (
                    <div className="agent-code-preview-trunc">
                      <span className="agent-code-preview-trunc-text">文件已被外部修改 · 保存会被拦下，请重新打开该文件后再合并</span>
                    </div>
                  )}
                  {/* 大文件截断告知 + 分段续读（7.1 + 7.9）。truncated 字段早已存在，此前零消费方。
                      截断时编辑按钮一并隐藏（用部分内容写回会删掉未读入的部分），加载完整后恢复。 */}
                  {activeTab?.truncated && (
                    <div className="agent-code-preview-trunc">
                      {(activeTab.loadedBytes ?? 0) >= PREVIEW_LIMITS.HARD ? (
                        <span className="agent-code-preview-trunc-text">已达预览上限（{fmtBytes(PREVIEW_LIMITS.HARD)}），更后面的内容请用外部编辑器查看</span>
                      ) : (
                        <>
                          <span className="agent-code-preview-trunc-text">已截断 · 已显示 {fmtBytes(activeTab.loadedBytes)}{activeTab.fileSize != null ? ` / 共 ${fmtBytes(activeTab.fileSize)}` : ''}</span>
                          <button
                            className="btn btn-xs agent-code-preview-trunc-btn"
                            disabled={!!activeTab.loadingMore}
                            onClick={() => activeTabPath && loadMorePreview(activeTabPath, false)}
                          >
                            {activeTab.loadingMore ? '读取中…' : '加载更多'}
                          </button>
                          {(activeTab.fileSize ?? PREVIEW_LIMITS.FULL) <= PREVIEW_LIMITS.FULL && (
                            <button
                              className="btn btn-xs agent-code-preview-trunc-btn"
                              disabled={!!activeTab.loadingMore}
                              onClick={() => activeTabPath && loadMorePreview(activeTabPath, true)}
                            >
                              加载完整内容
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  )}
                  <div className="agent-code-preview-body">
                    {!activeTab ? (
                      <div className="agent-code-preview-empty">
                        <FolderOpenIcon size={36} className="agent-code-preview-empty-icon" />
                        <span className="agent-code-preview-empty-title">选择文件以预览</span>
                        <span className="agent-code-preview-empty-desc">{rightPanelMode === 'preview' ? '点击输入框里的附件，在此查看原文件' : '从左侧文件树中点击文件，在此处查看内容'}</span>
                      </div>
                    )
                      : activeTab.loading ? <div className="file-tree-loading">读取中…</div>
                        : activeTab.error ? <div className="agent-code-preview-error">{activeTab.error}</div>
                          : activeTab.isImage ? (
                            activeTab.imageDataUrl
                              ? <div className="agent-code-preview-image"><img src={activeTab.imageDataUrl} alt={activeTab.name} /></div>
                              : <div className="agent-code-preview-error">无法预览该图片</div>
                          )
                            : activeTab.isPdf ? (
                              // 版面渲染：pdf.js 逐页画 canvas（key 绑 path，切标签即销毁旧文档）
                              // PdfViewer 是 lazy chunk（内含 pdfjs），Suspense 兜首帧加载占位
                              activeTab.pdfData
                                ? (
                                  <Suspense fallback={<div className="file-tree-loading">加载 PDF 渲染器…</div>}>
                                    <PdfViewer key={activeTab.path} data={activeTab.pdfData} />
                                  </Suspense>
                                )
                                : <div className="agent-code-preview-error">无法预览该 PDF</div>
                            )
                              : isPreviewHtml && htmlViewMode === 'preview' ? (
                                <>
                                  <iframe
                                    ref={htmlPreviewRef}
                                    className="agent-code-preview-html"
                                    title={activeTab.name}
                                    // 不设 sandbox：预览页常需 localStorage/字体等同源能力，
                                    // 而 allow-scripts+allow-same-origin 的沙箱可被逃逸（Chromium
                                    // 每次挂载都告警），安全上等价于无沙箱。预览内容为用户
                                    // 本地生成的文件，直接同源运行，避免假沙箱告警与功能破坏。
                                    srcDoc={htmlPreviewSrcDoc}
                                    onLoad={injectHtmlAnnotate}
                                  />
                                  {/* UI 注释面板（复用浏览器注释面板样式） */}
                                  {htmlAnnotations.length > 0 && (
                                    <div className="agent-browser-annotations">
                                      <div className="agent-browser-annotations-head">
                                        <span>UI 注释（{htmlAnnotations.length}）</span>
                                        <button className="agent-browser-annotations-clear" onClick={clearHtmlAnnotations}><Trash2Icon size={11} /> 清空</button>
                                      </div>
                                      <div className="agent-browser-annotations-list">
                                        {htmlAnnotations.map(a => (
                                          <div className="agent-browser-annotations-item" key={a.id}>
                                            <div className="agent-browser-annotations-note">
                                              <span className={`agent-ann-kind kind-${a.kind}`}>{ANNOTATION_KIND_LABEL[a.kind]}</span>{a.note}
                                            </div>
                                            {a.kind === 'area' && a.rect
                                              ? <div className="agent-browser-annotations-sel" {...tip(`${Math.round(a.rect.w)}×${Math.round(a.rect.h)} @ (${Math.round(a.rect.x)}, ${Math.round(a.rect.y)})`)}>区域 {Math.round(a.rect.w)}×{Math.round(a.rect.h)} @ ({Math.round(a.rect.x)},{Math.round(a.rect.y)}) · 覆盖 {a.elements.length} 元素</div>
                                              : a.kind === 'text'
                                                ? <div className="agent-browser-annotations-sel" {...(a.text ? tip(a.text) : {})}>"{a.text}"</div>
                                                : <div className="agent-browser-annotations-sel" {...tip(a.elements.map(e => e.selector).join('\n'))}>{a.elements.length > 1 ? `多选 ${a.elements.length} 个元素` : (a.elements[0]?.selector || '')}</div>}
                                            {a.component && <div className="agent-browser-annotations-comp" {...(a.component ? tip(a.component) : {})}>{a.component}</div>}
                                            <button className="agent-browser-annotations-del" onClick={() => removeHtmlAnnotation(a.id)}><XIcon size={11} /></button>
                                          </div>
                                        ))}
                                      </div>
                                      <button className="agent-browser-annotations-send" onClick={sendHtmlAnnotations}>
                                        <SendIcon size={12} /> 发送给 Agent
                                      </button>
                                    </div>
                                  )}
                                </>
                              )
                                : isPreviewMarkdown && mdViewMode === 'preview' ? (
                                  <div className={`agent-code-preview-md chat-msg-markdown${previewWordWrap ? ' is-wrap' : ''}`}>
                                    <AgentMarkdown content={deferredMdContent} />
                                  </div>
                                ) : (
                                  <div className="agent-code-preview-editor" onMouseDown={previewEditing ? undefined : handlePreviewMouseDown} onMouseUp={previewEditing ? undefined : handlePreviewMouseUp}>
                                    <Suspense fallback={<div className="file-tree-loading">加载编辑器…</div>}>
                                      <MonacoEditor
                                        value={previewEditing && previewDraft !== null ? previewDraft : activeTab?.content ?? ''}
                                        language={extToMonacoLang(activeTabPath || '')}
                                        readOnly={!previewEditing}
                                        wordWrap={previewWordWrap}
                                        highlightRange={previewEditing ? null : previewHighlight}
                                        onChange={v => { if (previewEditing) setPreviewDraft(v) }}
                                        onSave={v => savePreviewFile(v)}
                                        onSelectionAction={previewEditing ? undefined : (text, startLine, endLine) => addCodeSnippet(startLine, endLine, text)}
                                        preserveScrollKey={activeTabPath || ''}
                                      />
                                    </Suspense>
                                  </div>
                                )}
                  </div>
                </div>
              </div>
            </>
          )}
          {/* 「»」展开的工作区选择界面：上下竖排全部入口，点一个是「打开并切过去」 */}
          {rightPanelMode === 'menu' && (
            <div className="agent-code-panel-picker">
              <div className="agent-code-panel-picker-list">
                {panelOrder.map(v => {
                  const Icon = PANEL_ICON[v]
                  return (
                    <button
                      key={v}
                      className={`agent-code-panel-picker-item picker-${v}`}
                      onClick={() => showRightTab(v)}
                      onMouseEnter={() => pickerIconRefs.current[v]?.startAnimation?.()}
                      onMouseLeave={() => pickerIconRefs.current[v]?.stopAnimation?.()}
                    >
                      <Icon ref={el => { pickerIconRefs.current[v] = el as AniIconHandle | null }} size={18} className="nav-animate-icon" />
                      <span className="agent-code-panel-picker-name">{PANEL_LABEL[v]}</span>
                      {openPanels.includes(v) && <span className="agent-code-panel-picker-tag">已打开</span>}
                      <span className="agent-code-panel-picker-key">{PANEL_SHORTCUT[v]}</span>
                      <ChevronRightIcon size={14} className="agent-code-panel-picker-arrow" />
                    </button>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
