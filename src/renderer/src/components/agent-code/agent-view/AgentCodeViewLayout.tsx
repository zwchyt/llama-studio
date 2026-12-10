// ╔══════════════════════════════════════════════════════════════════════════════╗
// ║ 区域：AgentCodeViewLayout —— Agent Code 界面骨架（顶栏 / 侧栏 / 聊天区 / 预览区）║
// ╚══════════════════════════════════════════════════════════════════════════════╝
// 搬移自 AgentCodeView.tsx 的 return(...) 整段 JSX（DOM 结构与类名逐字未变）。
// 本组件是纯「受控视图」：不持有任何状态，全部数据与回调由 props 注入。
//
// props 分两类：
//   1) 域对象 —— 直接透传对应 hook 的完整返回值（projects / inputDomain / preview /
//      hints / run / ui / condense / messageActions / scroll / git / mic / loop /
//      panels / modals / sessionActions）。这样主组件调用处只有二十余个字段，不必
//      铺开上百个平铺 props；各域内部增删成员时类型自动跟随。
//   2) 散装值 —— 尚未成域、或仅本视图消费的少量项：模型卡片与其派生量、DOM ref
//      （消息末锚点 / 消息行动作 / 输入区 / 任务卡）、输入区键盘处理。
//
// 组件体内把域对象二次解构为局部名，使下方 JSX 与拆分前的写法逐字一致。

import type { RichValue } from '../agent-input/RichInput'
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Bot, Database, Copy, Check } from 'lucide-react'
// 顶栏四个按钮也用动态图标：@animateicons 没收录 Database/Wrench/FileDown/ImageDown
// 这四个原名，改用包内语义/形状最接近的动态版（包内图标自带 hover 动画，无需 ref）
import { HardDriveIcon, FileImageIcon, DownloadIcon, SettingsIcon } from '@animateicons/react/lucide'
import {
  BrainIcon, CheckIcon, ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon,
  CodeIcon, GitBranchIcon, GlobeIcon, LoaderIcon, MessageSquareIcon, PencilIcon,
  QuoteIcon, RouteIcon, SendIcon, SlidersHorizontalIcon, SparklesIcon, Trash2Icon,
  UserIcon, CopyIcon, XIcon,
} from '@animateicons/react/lucide'
import { notify } from '../../../store/notificationStore'
import { useStore } from '../../../store/useStore'
import { markPanelAnimating } from '../../../utils/useResizablePanel'
import { buildSessionPdfHtml } from '../utils/exportSessionPdf'
import { useAgentMessageHeights } from '../hooks/useAgentMessageHeights'
import { useAgentVirtualMessages } from '../hooks/useAgentVirtualMessages'
import { HistorySummaryBubble, TopbarBtn, UserMessageEntry, AgentMessageRow } from '../agent-message'
import { fmtCompactTok } from '../utils/format'
import { setFileLinkOpener, setFileLinkWorkspace } from '../../../markdown/fileRefs'
import AgentContextPanel from '../../AgentContextPanel'
import AgentMessageSearch from '../../AgentMessageSearch'
import { AgentTrajectoryPanel } from '../../AgentTrajectoryPanel'
import { AgentSessionSidebar, AGENT_SESSION_SLOT_ID } from '../agent-session/AgentSessionSidebar'
import { AgentInputArea } from '../agent-input/AgentInputArea'
import { RealtimeVoicePanel } from '../agent-input/RealtimeVoicePanel'
import { TaskPlanCard } from '../agent-task'
import { AgentPreviewSlot } from '../agent-preview/AgentPreviewSlot'
import { useBubbleTip } from '../../useBubbleTip'
import type { AgentMsgRowActions } from '../types'
import { PANEL_BINDS } from '../utils/panels'
import { maybeRunSendFlight } from '../flight/sendFlight'
import { PLAIN_CHAT_TOOL_NAMES } from '../../../../../shared/types'
import type { CardState, ModelEndpoint } from '../../../../../shared/types'
import type { ModelPickerGroup } from '../../../utils/endpoint'
import type { useAgentProjects } from '../hooks/useAgentProjects'
import type { useAgentInput } from '../hooks/useAgentInput'
import type { useAgentPreviewTabs } from '../hooks/useAgentPreviewTabs'
import type { useAgentInputHints } from '../hooks/useAgentInputHints'
import type { useAgentRunState } from '../hooks/useAgentRunState'
import type { PanelView, useAgentUiState } from '../hooks/useAgentUiState'
import type { useAgentCondense } from '../hooks/useAgentCondense'
import type { useAgentMessageActions } from '../hooks/useAgentMessageActions'
import type { useAgentScroll } from '../hooks/useAgentScroll'
import type { useAgentGit } from '../hooks/useAgentGit'
import type { useAgentMic } from '../hooks/useAgentMic'
import type { useAgentLoop } from '../hooks/useAgentLoop'
import type { useAgentPanels } from '../hooks/useAgentPanels'
import type { useAgentModals } from '../hooks/useAgentModals'
import type { useAgentSessionActions } from '../hooks/useAgentSessionActions'
import type { useRealtimeVoice } from '../hooks/useRealtimeVoice'

/** 通用模式可启用的工具中文名（与 PLAIN_CHAT_TOOL_NAMES 一一对应） */
const PLAIN_CHAT_TOOL_LABELS: Record<string, string> = {
  get_datetime: '获取时间',
  web_search: '网络搜索',
  fetch_webpage: '网页抓取',
  knowledge_search: '知识库检索',
}

export interface AgentCodeViewLayoutProps {
  /** ── 域对象（各 hook 的完整返回值）── */
  projects: ReturnType<typeof useAgentProjects>
  inputDomain: ReturnType<typeof useAgentInput>
  preview: ReturnType<typeof useAgentPreviewTabs>
  hints: ReturnType<typeof useAgentInputHints>
  run: ReturnType<typeof useAgentRunState>
  ui: ReturnType<typeof useAgentUiState>
  condense: ReturnType<typeof useAgentCondense>
  messageActions: ReturnType<typeof useAgentMessageActions>
  scroll: ReturnType<typeof useAgentScroll>
  git: ReturnType<typeof useAgentGit>
  mic: ReturnType<typeof useAgentMic>
  /** 实时语音对话（聊天模式输入框旁的按钮 + 输入框上方的状态条） */
  realtime: ReturnType<typeof useRealtimeVoice>
  loop: ReturnType<typeof useAgentLoop>
  panels: ReturnType<typeof useAgentPanels>
  modals: ReturnType<typeof useAgentModals>
  sessionActions: ReturnType<typeof useAgentSessionActions>

  /** ── 散装值：模型卡片与其派生量 ── */
  // cards 直接取自 store；其 CardState 是 useStore 内的私有接口（monitorExpanded 为必填），
  // 与 shared/types 的同名接口在 exactOptionalPropertyTypes 下不可互换，故按 store 的推导类型标注。
  cards: ReturnType<typeof useStore.getState>['cards']
  modelGroups: ModelPickerGroup[]
  runningCard: CardState | undefined
  apiBaseUrl: string | null
  modelLabel: string
  handleModelAction: (card: CardState) => Promise<void>
  /** 下拉里点「端点上还没建卡的模型名」：就地建卡并启用 */
  pickEndpointModel: (ep: ModelEndpoint, modelId: string) => Promise<void>
  handleStop: () => void
  /** 正在朗读的消息 id（通用模式用；非该模式恒为 null） */
  speakingId: string | null

  /** ── 散装值：DOM ref ── */
  msgEndRef: React.RefObject<HTMLDivElement | null>
  msgRowActionsRef: React.RefObject<AgentMsgRowActions>
  chatInputAreaRef: React.RefObject<HTMLDivElement | null>

  /** ── 散装值：输入区键盘处理 ── */
  handleKeyDown: (e: React.KeyboardEvent<HTMLDivElement>) => void
  handleInputChange: (v: RichValue) => void
}

/** 压缩记录的触发来源文案（取自 pi 的 compaction_end.reason） */
const COMPACT_REASON_LABEL: Record<string, string> = {
  manual: '手动',
  threshold: '自动 · 水位',
  overflow: '自动 · 溢出',
}

/** 压缩记录的时钟：列表里只要「时:分」，秒是噪声 */
function fmtCompactionClock(at: number): string {
  return new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
}

/** 用户消息的内联编辑框：草稿状态自持，敲键只重渲染本组件。
 *  此前草稿提到视图根（editDraft），每敲一键都会重建整个消息列表的 element。 */
const MessageEditBox = React.memo(function MessageEditBox({ initial, onSave, onCancel }: {
  initial: string
  onSave: (text: string) => void
  onCancel: () => void
}) {
  const [draft, setDraft] = useState(initial)
  return (
    <>
      {/* 内联回调 ref 每次渲染重新执行：随内容自动撑高（上限由 CSS max-height 封顶） */}
      <textarea
        className="agent-msg-edit-area"
        value={draft}
        ref={el => { if (el) { el.style.height = 'auto'; el.style.height = el.scrollHeight + 2 + 'px' } }}
        onChange={e => setDraft(e.target.value)}
        autoFocus
        spellCheck={false}
        onKeyDown={e => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) onSave(draft)
          if (e.key === 'Escape') onCancel()
        }}
      />
      <div className="agent-msg-edit-actions">
        <span className="agent-msg-edit-hint">Ctrl+Enter 保存 · Esc 取消</span>
        <button className="btn btn-primary btn-xs" onClick={() => onSave(draft)}>保存</button>
        <button className="btn btn-ghost btn-xs" onClick={onCancel}>取消</button>
      </div>
    </>
  )
})

export function AgentCodeViewLayout({ view }: { view: AgentCodeViewLayoutProps }) {
  const {
    projects: projectsDomain, inputDomain, preview: previewDomain, hints: hintsDomain,
    run, ui, condense, messageActions, scroll, git, mic, realtime, loop, panels, modals, sessionActions,
    cards, modelGroups, runningCard, apiBaseUrl, modelLabel, handleModelAction, pickEndpointModel, handleStop,
    speakingId,
    msgEndRef, msgRowActionsRef, chatInputAreaRef,
    handleKeyDown, handleInputChange,
  } = view

  // 历史压缩中（pi 原生压缩，手动 / 自动都置位）：在会话区底部、输入框上方横一条提示线。
  // 订阅单个 boolean —— 一次压缩只翻两次，不会带来额外渲染。
  const compacting = useStore(s => s.compacting)
  // 原生 title 换自定义气泡（与导航栏同款，见 useBubbleTip；return 里放一次 {tipNode}）
  const { tipHandlers: tip, tipNode } = useBubbleTip()

  const {
    activeProject, activeProjectId, activeSession, activeSessionId,
    setActiveProjectId, setActiveSessionId, createProject, deleteProject,
    exportSession, importSessionToProject, addSessionToProject, deleteSession,
    projectWrapRefs, toggleProjectExpanded,
    // ── 工作区模式（通用 / 编码）──
    mode, switchMode, chatWorkspace, codeProjects,
    createSessionInCurrentMode, forkChatToCode,
  } = projectsDomain
  const {
    insertAtCursor, selectionPopover, selectionPopoverRef, copySelection, quoteSelection,
    handlePreviewMouseDown, handlePreviewMouseUp, handleMessagesMouseUp,
  } = inputDomain
  const {
    htmlAnnotateActive, htmlAnnotations, injectHtmlAnnotate, toggleHtmlAnnotate,
    clearHtmlAnnotations, removeHtmlAnnotation, openFileAtLine, openPreviewAtLine, openPreview, openMemoryImage, openMemoryText, openTabs,
  } = previewDomain
  const {
    loading, streaming, thinkDone,
    modelLabelRef, streamStartAtRef, handleStreamRate, streamingSessionRef,
    queueInfo, setQueueInfo, streamKind, curToolName,
    thinkLevelOpen, setThinkLevelOpen, thinkLevelMenuRef, thinkingLevel, setThinkingLevel,
    followUpQueueRef, piReadyRef, prevQueueRef,
  } = run
  const {
    condenseBtnRef, condenseOpen, setCondenseOpen, contextModalOpen,
    cumTokens, editingMsgId, kbBtnRef, kbCopiedId,
    kbModalOpen, knowledgeBases, promptBtnRef,
    promptDraft, promptModalOpen, reqCount, rightPanelMode,
    setContextModalOpen, setEditingMsgId,
    setKbCopiedId, setPromptDraft, setPromptModalOpen,
    setRightPanelMode, setRightPanelModeAndOpen, setTrajOpen, setTreeOpen,
    openPanels, closePanel, closeOtherPanels, closePanelsRight, closeAllPanels,
    terminalMounted, trajBtnRef, trajOpen, treeOpen,
    allowBtnRef, approvalReq, autoApproveBtnRef, autoApproveRef, attachBtnRef,
    ctxInlineRef, currentPlanItems, logoMenu, logoMenuRef, modelBtnRef,
    modelPickerOpen, modelPickerRef, pickModelLogo, pickSourceLogo, removeSourceLogo,
    planTitle, rejectBtnRef, removeModelLogo, resolveApproval, searchEnabled,
    searchMenuOpen, searchMenuRef, searchProvider, setModelPickerOpen, setSearchMenuOpen,
    plainChat,
    chatTools, chatToolsMenuOpen, setChatToolsMenuOpen, chatToolsMenuRef, toggleChatTool,
    taskDoneCount, taskModalOpen, toggleLogoMenu, applySearchChange,
  } = ui
  const { condensing, condenseMsg, handleManualCondense } = condense
  const { copyMessage, editAt, resendAt, branchAt, confirmEdit, deleteMessage } = messageActions
  const {
    activeRailId, atBottom, chatScrollRef, onChatScroll, onChatWheel, pauseFollow, markUserInput,
    railItems, railOverflowing, railScrolling, scrollToBottom, scrollToRailItem,
    railWaveCenter, onRailPointerMove, onRailPointerLeave,
    historyStartIndex, loadEarlierMessages, registerVirtualApi,
  } = scroll
  const {
    gitChanges, gitLoading, gitFocusPath, onGitFocusHandled, refreshGitChanges,
    onWorkspaceFilesChanged, toggleGitDiff, currentBranch, branches, branchMenuOpen,
    setBranchMenuOpen, branchBtnRef, branchMenuRef, workspaceMenuOpen,
    setWorkspaceMenuOpen, workspaceBtnRef, workspaceMenuRef, checkoutBranch,
  } = git
  const { listening, micTranscribing, toggleListen } = mic
  const { handleSend } = loop
  const {
    previewHandleIconRef,
  } = panels
  const { resizing: rightResizing, startResize: startRightResize } = panels.rightResize
  const {
    openPromptModal, saveSystemPrompt, openKbModal,
    SUGGESTIONS, sendSuggestion, sendAnnotationsToAgent, sendHtmlAnnotations,
  } = modals
  const {
    addCodeSnippet, changeProjectDir, sessRenamingId, setSessRenamingId,
    sessRenameText, setSessRenameText, sessRenameInputRef, projRenamingId,
    setProjRenamingId, projRenameText, setProjRenameText, projRenameInputRef,
    confirmProjRename, startSessRename, confirmSessRename,
  } = sessionActions
  // ── 项目 / 会话列表画在哪：应用左侧导航栏底部那个槽（槽本体由 Sidebar.tsx 渲染）──
  // 列表的状态与回调仍在本视图（useAgentProjects / useAgentSessionActions），只把 DOM 挂过去。
  // 导航栏在同一个 commit 里先于本组件提交，所以 effect 运行时一定取得到那个节点。
  const [sessionSlot, setSessionSlot] = useState<HTMLElement | null>(null)
  useEffect(() => { setSessionSlot(document.getElementById(AGENT_SESSION_SLOT_ID)) }, [])
  // ── 正文文件引用的跳转接线 ──
  // 正文里 `src/foo.ts:42` / [foo.ts](src/foo.ts) / ```ts src/foo.ts:42 的点击，最终都走
  // 这里的 openPreviewAtLine（与工具卡、Git diff 跳转同一个入口）。markstream 的节点覆写
  // 组件是全局注册的、拿不到实例 props，所以把「当前工作区根」和「跳转回调」挂到模块级
  // 快照（见 markdown/fileRefs）。纯聊天模式下 workspaceDir 为空，正文路径不会变成链接。
  useEffect(() => {
    setFileLinkWorkspace(activeProject?.workspaceDir || '')
    return () => setFileLinkWorkspace('')
  }, [activeProject?.workspaceDir])
  useEffect(() => {
    // 面板模式固定 'preview'：'files' 会把左侧文件树一起拉出来，占掉右面板近一半宽度，
    // 而正文引用要看的是文件内容本身。工具卡 / Git diff 仍走 openFileAtLine 的 'files'。
    setFileLinkOpener((abs, line, endLine) => {
      if (line != null) void openPreviewAtLine(abs, line, endLine, 'preview')
      else void openPreview(abs, 'preview')
    })
    return () => setFileLinkOpener(null)
  }, [openPreviewAtLine, openPreview])
  // 知识库卡「已复制」勾选的复位定时器（8.5）：id 存 ref，卸载时清理，避免卸载后 setState
  const kbCopyTimerRef = useRef<number | null>(null)
  useEffect(() => () => {
    if (kbCopyTimerRef.current != null) window.clearTimeout(kbCopyTimerRef.current)
  }, [])
  // 列表挂在导航栏上，任何页面都点得到：点它先回到工作台，否则点了会话人还停在知识库页。
  const backToWorkspace = useCallback(() => {
    const s = useStore.getState()
    if (s.view !== 'agent-code') s.setView('agent-code')
  }, [])
  // 通用模式已启用的工具数（网络搜索沿用全局 searchEnabled，与输入区左侧的搜索开关是同一份状态）
  const chatToolOnCount = PLAIN_CHAT_TOOL_NAMES.filter(
    n => (n === 'web_search' ? searchEnabled : chatTools.includes(n))
  ).length
  // 右侧面板开关：编码模式常驻；通用模式只有在确实打开了预览标签时才需要它
  const showRightToggle = mode === 'code' || openTabs.length > 0
  // 空会话：欢迎页与「hero 输入」同时成立——输入框从底部抬到中间，与欢迎内容组成一个居中块。
  // 一旦有了消息就恢复成贴底的常规输入区（用户要的「运行时就回到下面」）。
  const chatEmpty = !activeSession || activeSession.messages.length === 0
  // ── 消息级屏外卸载 ──
  // 已加载区间（与渲染同源）：虚拟化只在这个区间内做，historyStartIndex 之前的消息本来就不挂载。
  const loadedMessages = useMemo(
    () => activeSession?.messages.slice(historyStartIndex) ?? [],
    [activeSession?.messages, historyStartIndex],
  )
  // 高度持续变化、不参与缓存的那一条：正在流式输出、且属于当前会话的末条助手消息。
  const volatileId = useMemo(() => {
    if (!streaming || streamingSessionRef.current !== activeSession?.id) return null
    const msgs = activeSession?.messages ?? []
    const last = msgs[msgs.length - 1]
    return last && last.role === 'assistant' ? last.id : null
  }, [activeSession, streaming])
  const { heightsRef, version: heightsVersion } = useAgentMessageHeights({
    sessionId: activeSession?.id,
    viewportRef: chatScrollRef,
    messages: loadedMessages,
    volatileId,
  })
  // 必须常驻挂载的原始下标：流式中那条 + 正在编辑那条（窗口滚动时不能被顶掉）。
  const pinnedIndices = useMemo(() => {
    const msgs = activeSession?.messages ?? []
    const out: number[] = []
    if (volatileId) {
      const i = msgs.findIndex(m => m.id === volatileId)
      if (i >= 0) out.push(i)
    }
    if (editingMsgId) {
      const i = msgs.findIndex(m => m.id === editingMsgId)
      if (i >= 0) out.push(i)
    }
    return out
  }, [activeSession?.messages, volatileId, editingMsgId])
  const virtual = useAgentVirtualMessages({
    viewportRef: chatScrollRef,
    messages: loadedMessages,
    startIndex: historyStartIndex,
    heightsRef,
    heightsVersion,
    pinnedIndices,
  })

  // 把虚拟化的「确保挂载」注册给滚动逻辑：点目录点跳向已被屏外卸载的消息时，
  // 由它先把窗口扩到包含该条，等 DOM 就位后再走统一的滚动动画。
  useEffect(() => {
    registerVirtualApi({ ensureMounted: virtual.ensureMounted })
    return () => registerVirtualApi(null)
  }, [registerVirtualApi, virtual.ensureMounted])

  // 导出为图片（仅通用模式）：主进程原生截取消息区 → PNG 落盘。
  // 注意消息区是虚拟滚动的（屏外消息被卸载、用等高占位顶住），所以导出的是
  // 「当前这一屏」而不是整段对话——按钮 title 里写明，免得以为导出了全部。
  const [exporting, setExporting] = useState(false)
  const handleExportImage = useCallback(async () => {
    const el = chatScrollRef.current
    if (!el || exporting) return
    setExporting(true)
    try {
      // 视口坐标即截屏坐标（未开页面缩放，CSS 像素 = DIP），交给主进程 capturePage
      const r = el.getBoundingClientRect()
      const dataUrl = await window.api.captureRegion({
        x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height),
      })
      const filePath = await window.api.savePng(dataUrl)
      notify(`PNG 已保存: ${filePath}`, 'success')
    } catch (e) {
      notify(`导出图片失败：${e instanceof Error ? e.message : String(e)}`, 'error')
    } finally {
      setExporting(false)
    }
  }, [chatScrollRef, exporting])

  // 导出为 PDF（仅通用模式）：遍历全部消息重排成打印 HTML，主进程隐藏窗口 printToPDF。
  // 与上面的「导出图片」互补——那个只截得到当前一屏，长对话要完整记录得用这个。
  const [pdfExporting, setPdfExporting] = useState(false)
  const handleExportPdf = useCallback(async () => {
    if (!activeSession || pdfExporting) return
    setPdfExporting(true)
    try {
      const filePath = await window.api.printToPDF(await buildSessionPdfHtml(activeSession))
      notify(`PDF 已保存: ${filePath}`, 'success')
    } catch {
      notify('导出 PDF 失败', 'error')
    } finally {
      setPdfExporting(false)
    }
  }, [activeSession, pdfExporting])

  // ── 顶栏右侧按钮条的溢出提示（样式见 agent-code.css 的 .ovf-left / .ovf-right）──
  // 该条是 overflow-x: auto + 滚动条隐藏，被滚出视野的按钮此前没有任何迹象。
  // 渐隐不能写成常驻 CSS：容器宽度按内容收缩（flex-shrink: 1 + min-width: 0），
  // 不溢出时渐隐区会正好落在最后一个按钮上，变成假提示。所以这里读真实的
  // scrollWidth / clientWidth / scrollLeft 同步成 class。
  const topbarScrollRef = useRef<HTMLDivElement>(null)
  const [topbarOvf, setTopbarOvf] = useState({ left: false, right: false })
  useEffect(() => {
    const el = topbarScrollRef.current
    if (!el) return
    const sync = () => {
      const max = el.scrollWidth - el.clientWidth
      const left = el.scrollLeft > 1
      const right = max > 1 && el.scrollLeft < max - 1
      // 同值时原样返回：滚动过程中本函数每帧都会跑，只有「进入/离开溢出状态」才值得重渲染
      setTopbarOvf(prev => (prev.left === left && prev.right === right ? prev : { left, right }))
    }
    sync()
    el.addEventListener('scroll', sync, { passive: true })
    // 容器尺寸变化（窗口缩放 / 侧栏拖拽）
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    // 子项增删（模式切换会换掉整组按钮）不改变容器尺寸时 ResizeObserver 不触发，
    // 用 MutationObserver 兜住。本容器的直接子元素就是这排按钮、文案写死，
    // 宽度不会在没有增删的情况下变，所以不需要 subtree。
    const mo = new MutationObserver(sync)
    mo.observe(el, { childList: true })
    return () => {
      el.removeEventListener('scroll', sync)
      ro.disconnect()
      mo.disconnect()
    }
  }, [])

  // ── 顶栏「浏览器 / 终端」开关 ──
  // 两个坑一起修：
  // ①「是否已打开」必须同时看 rightPanelMode 和 treeOpen。只看 mode 的话，面板被右侧
  //    那个开关收起之后（mode 仍是 browser/terminal）按钮依旧显示为选中，用户再点一次
  //    本想关掉，实际却走「打开」分支把面板重新展开。
  // ② 收起时必须连面板一起收（setTreeOpen(false)），并且把 mode 复位成 'files'。
  //    原来只把 mode 切回 'files' 而面板仍展开着，文件树又只在 files 模式下渲染，
  //    于是「关闭」的结果是当面亮出文件树（用户反馈的现象）；而若只收起面板、不复位
  //    mode，右侧开关再展开时会停在 browser/terminal，文件树就彻底没了入口。
  const toggleRightPanel = useCallback((panel: 'browser' | 'terminal') => {
    if (treeOpen && rightPanelMode === panel) {
      setRightPanelMode('files')
      setTreeOpen(false)
    } else {
      setRightPanelMode(panel)
      if (!treeOpen) setTreeOpen(true)
    }
  }, [treeOpen, rightPanelMode, setRightPanelMode, setTreeOpen])

  // ── 顶栏「»」展开按钮：点开不是下拉菜单，而是把右侧面板展开成一个五视图
  // 选择界面（rightPanelMode='menu'，界面本体在 AgentPreviewSlot 里），点哪张
  // 卡片面板就切到哪个视图。菜单态下再点 » 或卡片 X（closeRightMenu）收起面板。 ──
  const openRightMenu = useCallback(() => {
    setRightPanelModeAndOpen('menu', true)
  }, [setRightPanelModeAndOpen])
  const closeRightMenu = useCallback(() => {
    setTreeOpen(false)
  }, [setTreeOpen])
  // » 按钮：面板已展开时再点=收起整块面板；面板收起时点开——
  //   · 有已打开的工作区（openPanels 在收起时原样保留）：恢复它们，并显示收起前
  //     正在显示的那个（mode 停在 menu 的遗留情况退到最后打开的那个）；
  //   · 从未打开过任何工作区：才进入五视图选择界面（rightPanelMode='menu'）。
  // （要在已展开的状态下换工作区，用标签条上的「+」。）
  const toggleRightEntry = useCallback(() => {
    if (treeOpen) { closeRightMenu(); return }
    if (openPanels.length > 0) {
      const target = rightPanelMode !== 'menu' && openPanels.includes(rightPanelMode)
        ? rightPanelMode
        : openPanels[openPanels.length - 1]
      // diff 走 toggleGitDiff：mode='diff' 且面板收起时它正是「展开并刷新」分支
      if (target === 'diff') toggleGitDiff()
      else setRightPanelModeAndOpen(target, true)
    } else {
      openRightMenu()
    }
  }, [treeOpen, rightPanelMode, openPanels, closeRightMenu, openRightMenu, toggleGitDiff, setRightPanelModeAndOpen])
  // 选择界面 / 标签条点某个工作区：只负责「展开并显示」它，不承载收起语义
  // （关掉用标签条上的 ×，收起整块面板用 »）。
  const showRightTab = useCallback((tab: PanelView) => {
    if (tab === 'diff') {
      // toggleGitDiff 自带「切到 diff + 展开 + 拉取变更」，仅在尚未处于 diff 时调用
      if (!(treeOpen && rightPanelMode === 'diff')) toggleGitDiff()
      return
    }
    setRightPanelMode(tab)
    setTreeOpen(true)
  }, [treeOpen, rightPanelMode, toggleGitDiff, setRightPanelMode, setTreeOpen])

  // 输入框附件 chip 点击 → 独立的「预览」工作区：附件不属于当前项目文件树，
  // 走 files 模式会在预览列旁边再亮出一棵树，占掉本来就不宽的预览位。
  const previewAttachment = useCallback((path: string) => { void openPreview(path, 'preview') }, [openPreview])

  // 点图片胶囊：有磁盘路径的按路径打开原文件（预览区读原始字节）；
  // 没有路径的（剪贴板粘贴、从浏览器 / 看图软件拖入——webUtils.getPathForFile 取不到）
  // 用内存里的 dataUrl 直接开一个预览标签。两种图点击都有反应，不再只有「悬停能看」。
  // 点气泡里的「折叠 / 引用 / 代码」胶囊：把那段内容作为内存文本标签开在右侧预览区
  // （与输入框里点胶囊打开编辑弹窗是两回事——这里只是"看"）。
  const previewChipText = useCallback((label: string, text: string) => {
    openMemoryText(label, text, 'preview')
  }, [openMemoryText])

  const previewImageAttachment = useCallback((a: { name: string; path?: string; dataUrl?: string; fullDataUrl?: string }) => {
    const src = a.dataUrl || a.fullDataUrl
    const diskPath = a.path
    if (diskPath) {
      // 磁盘文件可能已被移动 / 删除（ENOENT）：退回内存 dataUrl 预览；两者皆无才走路径打开报错
      void window.api.statFile(diskPath).then((st) => {
        if (st) { void openPreview(diskPath, 'preview'); return }
        if (src) { openMemoryImage(a.name, src, 'preview'); return }
        void openPreview(diskPath, 'preview')
      })
      return
    }
    if (src) openMemoryImage(a.name, src, 'preview')
  }, [openPreview, openMemoryImage])

  // 五个工作区的快捷键 F1~F5：绑定表与卡片上的提示文案同源于 utils/panels 的 PANEL_BINDS。
  // 再按同一个键关闭它自己：走 closePanel（与标签条上的 × 同一条路径），还并开着别的
  // 工作区时切到剩下的那个，全关完才收起整块面板。
  useEffect(() => {
    const binds = PANEL_BINDS
    const onKey = (e: KeyboardEvent) => {
      // 按住不放会连发，一次连发能把面板开关来回抖动十几次
      if (e.repeat) return
      const hit = binds.find(b => b.code === e.code)
      // 通用模式没有文件树/变更/终端那套工作区，只留浏览器与预览（附件预览两档模式都要能用）
      if (!hit || (plainChat && hit.tab !== 'browser' && hit.tab !== 'preview')) return
      // 终端和代码编辑器自己处理键盘，不抢它们的按键（vim 等程序占用 F1~F5）
      const t = e.target as HTMLElement | null
      if (t?.closest('.xterm, .monaco-editor')) return
      e.preventDefault()
      if (treeOpen && rightPanelMode === hit.tab) closePanel(hit.tab)
      else showRightTab(hit.tab)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [showRightTab, closePanel, treeOpen, rightPanelMode, plainChat])

  /**
   * 右侧面板的展开/收起是 CSS 过渡动画（宽度逐帧变化）—— 和手动拖拽是同一类问题：
   * 动画期间聊天区宽度每帧在变，里面的图表（recharts / Mermaid / SVG）跟着每帧重排。
   * 按 F1~F4 或点顶栏按钮走的就是这条路，不是拖拽，所以拖拽那套挂起逻辑覆盖不到。
   *
   * 这里复用同一个「面板动画中」标记：图形在动画期间按容器等比缩放、recharts 挂起，
   * 动画结束后一次性精确重排。CSS 与 ChartView 那边不需要任何改动。
   * 跳过首次执行：挂载时那次没有动画，白挂 700ms。
   */
  const panelAnimSkippedFirst = useRef(false)
  useEffect(() => {
    if (!panelAnimSkippedFirst.current) {
      panelAnimSkippedFirst.current = true
      return
    }
    // 与面板开合动画时长对齐（现在最长约 1.1s）：提前解除钉住会让图表在滑出途中重排
    markPanelAnimating(1300)
  }, [treeOpen])

  // 消息列表元素缓存（useMemo）：目录高亮 / rail 波浪 / 贴底按钮等纯滚动状态变化
  // 不再重建整棵消息树；仅消息数据、流式状态、编辑态或相关回调变化时重建。
  // 依赖均为稳定引用（useCallback 回调 / ref / store 内消息数组），不会击穿缓存。
  const messageListNode = useMemo(() => {
    if (!activeSession || activeSession.messages.length === 0) return null
    // 只渲染虚拟窗口内的消息；窗口外的消息由等高占位（spacerTop / spacerBottom）顶住高度，
    // 滚动条长度与位置保持不变。data-message-index 仍是会话内原始下标，目录与搜索据此对齐。
    return activeSession.messages.slice(historyStartIndex + virtual.windowStart, historyStartIndex + virtual.windowEnd).map((msg, visibleIndex) => {
      const i = historyStartIndex + virtual.windowStart + visibleIndex
      // 「继续生成」注入的接续指令：必须发给模型，但不作为用户消息显示在界面上（直接跳过渲染）。
      // 下标 i 仍按会话内原始位置计算，目录 / 虚拟窗口 / 搜索对齐不受影响。
      if (msg.continuation) return null
      const isLast = i === activeSession.messages.length - 1
      // 流式状态仅归属于发起它的会话：切会话后不校验归属会误判末条助手消息为流式中。
      const streamingHere = streaming && streamingSessionRef.current === activeSession.id
      const streamingMsg = streamingHere && isLast && msg.role === 'assistant'
      return (
        <div key={msg.id} className={`chat-msg chat-msg-${msg.role}`} data-slot="message" data-from={msg.role} data-message-index={i}>
          {msg.role !== 'user' && (
            <div className="chat-msg-avatar"><Bot size={14} /></div>
          )}
          <div className="chat-msg-body">
            {msg.role === 'user' ? (
              editingMsgId === msg.id ? (
                <div className="chat-msg-edit">
                  {/* 编辑框自持草稿：草稿状态留在子组件内，敲键不再重建整条消息列表 */}
                  <MessageEditBox initial={msg.content} onSave={confirmEdit} onCancel={() => setEditingMsgId(null)} />
                </div>
              ) : msg.content || msg.attachments?.length ? (
                <>
                  {/* 附件两种模式都渲染（图片＝正文内联胶囊，文件卡片点击看抽取文本）；
                      只发附件不发文字时也要有这条消息的气泡，否则附件整块消失。
                      超长正文在气泡里只显示前几行，点气泡正中弹窗看全文。 */}
                  <UserMessageEntry content={msg.content} attachments={msg.attachments} chipRanges={msg.chipRanges} onOpenImage={previewImageAttachment} onOpenText={previewChipText} />
                  <div className="chat-msg-actions">
                    <button className="chat-msg-action-btn" aria-label="复制" {...tip('复制')} onClick={() => copyMessage(msg.content)}><CopyIcon size={13} /></button>
                    <span style={{ display: 'inline-flex' }} {...tip('编辑')}>
                      <button className="chat-msg-action-btn" aria-label="编辑" onClick={() => editAt(msg.id)} disabled={loading}><PencilIcon size={13} /></button>
                    </span>
                    <span style={{ display: 'inline-flex' }} {...tip('重新发送')}>
                      <button className="chat-msg-action-btn" aria-label="重新发送" onClick={() => resendAt(msg.id)} disabled={loading}><SendIcon size={13} /></button>
                    </span>
                    <span style={{ display: 'inline-flex' }} {...tip('创建分支')}>
                      <button className="chat-msg-action-btn" aria-label="创建分支" onClick={() => branchAt(msg.id)} disabled={loading}><GitBranchIcon size={13} /></button>
                    </span>
                    {/* 删除消息只在通用模式提供（编码模式的用户消息是工作流的输入，删掉会让上下文断裂） */}
                    {plainChat && (
                      <span style={{ display: 'inline-flex' }} {...tip('删除这条消息')}>
                        <button className="chat-msg-action-btn" aria-label="删除这条消息" onClick={() => deleteMessage(msg.id)} disabled={loading}><Trash2Icon size={13} /></button>
                      </span>
                    )}
                  </div>
                </>
              ) : null
            ) : (
              <>
                {/* 交错渲染：segments 单容器时间线布局（思考链→工具卡→正文→…）；流式行走实时 content 渲染，
                    finalize 仅变化 streaming prop，DOM 不卸载重挂 → 完成瞬间零跳动。 */}
                {streamingMsg ? (
                  <AgentMessageRow
                    msg={msg}
                    isLast={isLast}
                    loading={loading}
                    actionsRef={msgRowActionsRef}
                    streaming
                    modelLabel={modelLabelRef.current}
                    thinkDone={thinkDone}
                    streamStartAt={streamStartAtRef.current ?? undefined}
                    onRate={handleStreamRate}
                    modelTemplateId={runningCard?.template.id}
                    plainChat={plainChat}
                    isSpeaking={speakingId === msg.id}
                  />
                ) : (
                  <AgentMessageRow msg={msg} isLast={isLast} loading={loading} actionsRef={msgRowActionsRef} streaming={streaming} modelLabel={modelLabelRef.current} modelTemplateId={runningCard?.template.id} plainChat={plainChat} isSpeaking={speakingId === msg.id} />
                )}
              </>
            )}
          </div>
          {msg.role === 'user' && (
            <div className="chat-msg-avatar"><UserIcon size={14} /></div>
          )}
        </div>
      )
    })
    // speakingId 必须在依赖里：朗读态是逐条消息的，漏掉它列表会一直用旧的 null 渲染，
    // 按钮永远停在「朗读」、再点一次变成重新朗读而不是停止。
    // 传给行的是布尔（布尔只影响命中那一行），直接传 id 会让窗口内所有行都换 prop 而整屏重渲染。
  // 依赖收敛为 id + messages（test.md 9.5）：整个 activeSession 作依赖时，改标题 /
  // 压缩摘要 / chatTools 等与消息列表无关的字段也会重建整段元素；流式 commit 换的是
  // messages 数组本身，保留该依赖即可穿透。
  }, [activeSession?.id, activeSession?.messages, historyStartIndex, virtual.windowStart, virtual.windowEnd, streaming, loading, thinkDone, editingMsgId, confirmEdit, copyMessage, editAt, resendAt, branchAt, msgRowActionsRef, modelLabelRef, streamStartAtRef, handleStreamRate, runningCard, setEditingMsgId, plainChat, speakingId])

  // 发送飞行：新用户消息上屏后，从输入框盒真伸缩飞入（STAGE 7r2）。
  // 绘制前执行（无闪烁）；锚点对不上（虚拟窗口/删除/减弱动态）就静默放弃，直接显示。
  // 会话归属（test.md 10.10）：anchor 是模块级单例，若在 A 发出、未上屏前切到 B，
  // B 的行数变化会让它拿 A 的 anchor 在 B 里飞一个幽灵气泡。故只认「同一会话内的行数变化」。
  // prev 为 null（还没有会话）时放行 —— 全新会话的第一条消息也要飞。
  const flightSidRef = useRef<string | null | undefined>(undefined)
  useLayoutEffect(() => {
    // 注意：不要给飞行层传 scrollToBottom 之类的回调去贴底 —— 那会在 layout effect 里
    // 触发 React 同步重渲染（setAtBottom），插进飞行层的时序中间，气泡会抖。
    // 详见 sendFlight.ts 里 maybeRunSendFlight 的注释。
    const sid = activeSession?.id ?? null
    const prev = flightSidRef.current
    flightSidRef.current = sid
    if (prev != null && prev !== sid) return
    maybeRunSendFlight()
  }, [activeSession?.id, activeSession?.messages.length])

  // ── 右栏自动收起 / 自动恢复 ──
  // 拖动窗口边框缩窄到「会话区下限（680）+ 右栏默认下限（360）」以下时自动收起右栏，
  // 把宽度整个让给会话区；再放大回来时自动恢复——但只恢复「被自动收起」的那一次。
  // 用户手动开/合后 autoCollapsedRef 会清零，后续开合完全听用户的。
  // 两个阈值留 40px 回差，避免在临界点反复开合。
  const autoCollapsedRef = useRef(false)
  useEffect(() => {
    if (treeOpen) autoCollapsedRef.current = false
  }, [treeOpen])
  useEffect(() => {
    const onResize = () => {
      const body = document.querySelector('.agent-code-body') as HTMLElement | null
      if (!body) return
      const w = body.clientWidth
      if (!treeOpen) {
        if (autoCollapsedRef.current && w >= 1080) {
          autoCollapsedRef.current = false
          setTreeOpen(true)
        }
        return
      }
      if (w < 1040) {
        autoCollapsedRef.current = true
        setTreeOpen(false)
      }
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [treeOpen, setTreeOpen])

  // ── 回到底部按钮定位 ──
  // 直接按「会话区底边 → 输入区顶边」的实时距离定位，不依赖可能滞后/缺失的
  // --chat-input-h。输入区高度会随工具栏、胶囊、窗口宽度变化，窗口收缩时
  // 旧变量若没跟上，按钮就会落进输入框里。这里同时观察输入区与会话区。
  const [jumpBtnBottom, setJumpBtnBottom] = useState(84)
  useLayoutEffect(() => {
    const input = chatInputAreaRef.current
    const chat = chatScrollRef.current?.closest('.agent-code-chat') as HTMLElement | null
    if (!input || !chat) return
    const apply = () => {
      const ir = input.getBoundingClientRect()
      const cr = chat.getBoundingClientRect()
      setJumpBtnBottom(Math.max(14, Math.round(cr.bottom - ir.top + 14)))
    }
    apply()
    const ro = new ResizeObserver(apply)
    ro.observe(input)
    ro.observe(chat)
    return () => ro.disconnect()
  }, [])

  return (
    <div className="agent-code-view">
      {tipNode}

      <div className="agent-code-body">
        {/* 列表 portal 到导航栏底部的槽里，**常驻挂载**（不再有开关）。
            onClickCapture 兜住列表内一切点击（新建 / 重命名 / ⋯ 菜单…），让「回工作台」先于行自身的
            点击逻辑执行 —— 列表挂在导航栏上、任何页面都点得到。backToWorkspace 只做一次 store 读 +
            比较，已处于 agent-code 视图时是空操作，不产生额外开销。 */}
        {sessionSlot && createPortal(
          <div className="agent-code-sidebar-slot" onClickCapture={backToWorkspace}>
            <AgentSessionSidebar
              mode={mode}
              chatSessions={chatWorkspace?.sessions ?? []}
              codeProjects={codeProjects}
              activeProjectId={activeProjectId}
              activeSessionId={activeSessionId}
              setActiveProjectId={setActiveProjectId}
              setActiveSessionId={setActiveSessionId}
              createSessionInCurrentMode={createSessionInCurrentMode}
              forkChatToCode={forkChatToCode}
              projectWrapRefs={projectWrapRefs}
              createProject={createProject}
              toggleProjectExpanded={toggleProjectExpanded}
              changeProjectDir={changeProjectDir}
              deleteProject={deleteProject}
              importSessionToProject={importSessionToProject}
              addSessionToProject={addSessionToProject}
              exportSession={exportSession}
              deleteSession={deleteSession}
              projRenamingId={projRenamingId}
              setProjRenamingId={setProjRenamingId}
              projRenameText={projRenameText}
              setProjRenameText={setProjRenameText}
              projRenameInputRef={projRenameInputRef}
              confirmProjRename={confirmProjRename}
              sessRenamingId={sessRenamingId}
              setSessRenamingId={setSessRenamingId}
              sessRenameText={sessRenameText}
              setSessRenameText={setSessRenameText}
              sessRenameInputRef={sessRenameInputRef}
              startSessRename={startSessRename}
              confirmSessRename={confirmSessRename}
            />
          </div>,
          sessionSlot
        )}

        <div className={`agent-code-chat${chatEmpty ? ' hero-input' : ''}`}>
          {/* 双击顶栏 = 开合右侧面板。原来它还一并开合左侧的会话列表，已去掉：
              会话列表的显隐只由侧栏自己的收起/展开决定，顶栏不再另管一套。 */}
          <div className="agent-code-topbar" onDoubleClick={() => { setTreeOpen(v => !v); setContextModalOpen(false) }}>
            <div className="agent-code-topbar-left">
              {/* 这里原有「收起 / 展开会话列表」按钮（toggle sidebarOpen），已删除：
                  它和侧栏自己的收起按钮管的是两回事，点下去看不出反应。
                  会话列表现在常驻挂载（见下面 portal 的条件）。 */}
              <span className="agent-code-topbar-title">{activeSession?.title || '新会话'}</span>
            </div>

            {/* 顶栏中段留白：鼠标停在这里弹一句提示，点破「双击顶栏可开合右侧面板」这个隐式交互——
                双击本身看不见、没人会去试，靠这句话把它讲出来。这里只做提示载体，不接收点击，
                双击照常冒泡到 .agent-code-topbar 生效。 */}
            <div className="agent-code-topbar-hint" {...tip('双击顶栏开合右侧面板')} />

            <div className="agent-code-topbar-right">
              <div
                ref={topbarScrollRef}
                className={`agent-code-topbar-right-scroll${topbarOvf.left ? ' ovf-left' : ''}${topbarOvf.right ? ' ovf-right' : ''}`}
              >
                {/* ── 顶栏按钮按当前工作区模式动态显示（不需要的直接不渲染，不置灰）──
                    编码模式专属：压缩历史 / 轨迹
                    通用模式专属：导出图片 / 导出 PDF / 工具开关
                    两种模式都有：提示词 / 知识库
                    （变更 / 浏览器 / 终端与文件树在右缘「»」按钮的四视图菜单里；通用模式浏览器仍在顶栏） */}
                {!plainChat && (
                  <TopbarBtn
                    btnRef={condenseBtnRef}
                    active={condenseOpen}
                    onClick={() => setCondenseOpen(v => !v)}
                    icon={condensing ? LoaderIcon : BrainIcon}
                    iconClassName={condensing ? 'spin' : undefined}
                    title="压缩会话历史为摘要，释放上下文空间（可手动提前压缩）"
                  >压缩历史</TopbarBtn>
                )}
                <TopbarBtn btnRef={promptBtnRef} active={promptModalOpen} onClick={openPromptModal} icon={SlidersHorizontalIcon} title="选择与管理提示词模板">提示词</TopbarBtn>
                <TopbarBtn btnRef={kbBtnRef} active={kbModalOpen} onClick={openKbModal} icon={HardDriveIcon} title="知识库列表（智能体可检索全部库）">知识库</TopbarBtn>
                {!plainChat && (
                  <TopbarBtn btnRef={trajBtnRef} active={trajOpen} onClick={() => setTrajOpen(v => !v)} icon={RouteIcon} title="查看本会话的事件轨迹台账（只读）">轨迹</TopbarBtn>
                )}
                {/* 变更 / 浏览器 / 终端与文件树已整合到顶栏右缘「»」展开按钮的四视图菜单 */}
                {/* 导出只在通用模式出现（编码模式的消息带工具卡与文件改动，截图意义不大） */}
                {plainChat && (
                  <>
                    {/* 通用模式没有文件树/变更/终端，浏览器维持顶栏入口即可 */}
                    <TopbarBtn active={treeOpen && rightPanelMode === 'browser'} onClick={() => toggleRightPanel('browser')} icon={GlobeIcon} title="打开内置浏览器面板">浏览器</TopbarBtn>
                    <TopbarBtn active={false} onClick={handleExportImage} icon={FileImageIcon} title="把当前可见的对话导出为 PNG（消息区是虚拟滚动的，只截当前这一屏）">导出图片</TopbarBtn>
                    <TopbarBtn active={false} onClick={handleExportPdf} icon={DownloadIcon} title="把整段对话导出为 PDF（遍历全部消息，不受虚拟滚动限制）">导出 PDF</TopbarBtn>
                  </>
                )}
              </div>
              {/* 通用模式的工具开关（原在输入区，随模式切换一起上移到顶栏）。
                  必须放在 -right-scroll 之外：那个容器 overflow-x:auto 会把向下展开的菜单裁掉。 */}
              {plainChat && (
                <div ref={chatToolsMenuRef} className="agent-code-tools-switch">
                  <TopbarBtn active={chatToolsMenuOpen} onClick={() => setChatToolsMenuOpen(v => !v)} icon={SettingsIcon} title="通用模式下可启用的工具（默认全关）">
                    工具{chatToolOnCount > 0 ? ` ${chatToolOnCount}` : ''}
                  </TopbarBtn>
                  {chatToolsMenuOpen && (
                    <ul className="agent-code-tools-menu">
                      {PLAIN_CHAT_TOOL_NAMES.map(name => {
                        const on = name === 'web_search' ? searchEnabled : chatTools.includes(name)
                        return (
                          <li
                            key={name}
                            className={`agent-code-tools-item${on ? ' active' : ''}`}
                            onClick={() => toggleChatTool(name)}
                          >
                            {on ? <CheckIcon size={12} /> : <XIcon size={12} />}{PLAIN_CHAT_TOOL_LABELS[name] ?? name}
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </div>
              )}
              {/* 右侧面板展开按钮：编码模式下它不再只是「展开文件树」——点开后面板直接
                  展开成四视图选择界面（文件树 / 变更 / 终端 / 浏览器），点哪个侧边面板
                  就切成哪个界面。通用模式没有这四样，维持原来的单按钮开合，
                  且只在确实打开了预览标签时才出现（否则是点了没反应的按钮）。 */}
              {plainChat ? (
                showRightToggle && (
                  <button className="chat-collapse-btn chat-collapse-btn--topbar" onClick={() => { setContextModalOpen(false); setTreeOpen(v => !v) }}>
                    {treeOpen ? <ChevronRightIcon size={14} /> : <ChevronLeftIcon size={14} />}
                  </button>
                )
              ) : (
                <button
                  className="chat-collapse-btn chat-collapse-btn--topbar"
                  onClick={toggleRightEntry}
                  aria-label="展开右侧面板：文件树 / 变更 / 终端 / 浏览器"
                  {...tip('展开右侧面板：文件树 / 变更 / 终端 / 浏览器')}
                >
                  {treeOpen ? <ChevronRightIcon size={14} /> : <ChevronLeftIcon size={14} />}
                </button>
              )}
            </div>
          </div>
          <div className="chat-messages" ref={chatScrollRef} onScroll={onChatScroll} onWheel={onChatWheel} onTouchMove={pauseFollow} onMouseDown={markUserInput} onKeyDown={markUserInput} onMouseUp={handleMessagesMouseUp}>
            {activeSession?.memory?.summary && (
              <HistorySummaryBubble summary={activeSession.memory.summary} count={activeSession.memory.coveredCount} />
            )}
            {historyStartIndex > 0 && (
              <div style={{ padding: '8px 16px', textAlign: 'center' }}>
                <button type="button" className="btn btn-ghost btn-xs" onClick={loadEarlierMessages}>
                  加载更早消息（还有 {historyStartIndex} 条）
                </button>
                <div className="text-muted">目录和搜索仅包含已加载消息</div>
              </div>
            )}
            {chatEmpty ? (
              <div className="agent-welcome">
                <div className="agent-welcome-title">
                  <SparklesIcon size={18} className="agent-welcome-icon" />
                  一个LLM本地智能体
                </div>
                <div className="agent-welcome-desc">
                  {plainChat ? '随便问点什么，我会直接回答。'
                    : codeProjects.length === 0 ? '还没有项目，点左侧「新建项目」选择工作目录后再开始。'
                      : '描述任务，我来改代码。'}
                </div>

                {/* ── 工作区选择（欢迎页是模式的主要入口）──
                    紧凑的分段控件：点一下即切换工作区与列表。会话栏顶部那个分段控件
                    仍然保留——它的用途是「对话过程中随时切」，这里则是「开始前先选」。
                    两段各自的一句话说明（无工作区 · 知识库 · 网页 / 文件树 · 终端 · 变更）
                    在单行胶囊里放不下，改挂到 title 上，悬停仍能看到。 */}
                <div className="agent-welcome-modes">
                  <button
                    type="button"
                    className={`agent-mode-card mode-chat${plainChat ? ' active' : ''}`}
                    aria-pressed={plainChat}
                    {...tip('无工作区 · 知识库 · 网页')}
                    onClick={() => switchMode('chat')}
                  >
                    <span className="agent-mode-card-icon"><MessageSquareIcon size={15} /></span>
                    聊天模式
                  </button>
                  <button
                    type="button"
                    className={`agent-mode-card mode-code${plainChat ? '' : ' active'}`}
                    aria-pressed={!plainChat}
                    {...tip('文件树 · 终端 · 变更')}
                    onClick={() => switchMode('code')}
                  >
                    <span className="agent-mode-card-icon"><CodeIcon size={15} /></span>
                    编码模式
                  </button>
                </div>
              </div>
            ) : (
              <>
                {virtual.spacerTop > 0 && <div data-slot="message-spacer" aria-hidden="true" style={{ height: virtual.spacerTop }} />}
                {messageListNode}
                {virtual.spacerBottom > 0 && <div data-slot="message-spacer" aria-hidden="true" style={{ height: virtual.spacerBottom }} />}
              </>
            )}
            <div ref={msgEndRef} />
          </div>
          <div
            className={`agent-chat-rail${railOverflowing && railItems.length > 1 ? ' agent-chat-rail--visible' : ''}${railScrolling ? ' agent-chat-rail--scrolling' : ''}${railWaveCenter !== null ? ' agent-chat-rail--wave' : ''}`}
            // 指针事件挂在轨道容器上：光标只要落在这条竖带里，长度就跟着光标走（波浪）。
            // 这也意味着容器会吃掉这 52px 宽区域的点击 —— 这是波浪效果的必要代价，
            // 与改造前（圆点时代容器就是 pointer-events:auto）一致。
            onPointerMove={onRailPointerMove}
            onPointerLeave={onRailPointerLeave}
          >
            {(() => {
              const activeIndex = railItems.findIndex(it => it.id === activeRailId)
              // 波浪中心：光标在轨道上时听光标的，否则回落到阅读位置。
              // 用分数下标让相邻两根的长度连续过渡；取整只用来定「哪一根是强调条」。
              const center = railWaveCenter !== null ? railWaveCenter : activeIndex
              const peakIndex = center >= 0 ? Math.round(center) : -1
              return railItems.map((item, index) => {
                const distance = center >= 0 ? Math.abs(index - center) : 0
                // 滚动期间不写波次延迟：此时过渡已被 --scrolling 类禁用，延迟无意义。
                const delay = railScrolling ? 0 : distance * 20
                // 短线长度：**分档**，不是连续渐变（见参考图）——
                //   中心那根最长(1.0) → 紧邻的一根短一档(0.66) → 再往外全部压到下限(0.28)。
                // 用 0.34 的陡斜率 + 0.28 下限实现：距离 ≥2 就落到下限，因此
                // 「除最长那根和它左右两根之外，其余全都一样短」。
                // 斜率保持连续（不写成 if/else 硬台阶），鼠标滑动时波浪才不会一格一格跳。
                const scale = center < 0 ? 0.28 : Math.max(0.28, 1 - distance * 0.34)
                return (
                  <button
                    key={item.id}
                    // 强调条由「中心」决定：光标在轨道上时是光标下那根，否则是阅读位置那根。
                    className={`agent-chat-rail-item${index === peakIndex ? ' agent-chat-rail-item--active' : ''}`}
                    onClick={() => scrollToRailItem(item)}
                    aria-label={item.ariaLabel}
                    type="button"
                    // 与旧的圆点实现不同，这里**始终写 style**：长度要跟着中心逐帧变化
                    // （滚动时跟阅读位置，悬停时跟光标），置空会让所有短线塌回同一长度。
                    // 性能由 CSS 兜底：--scrolling / --wave 两个类各自把过渡改成瞬时，
                    // 且长度走 scaleX，不触发 reflow。
                    style={{ '--rail-wave-delay': `${delay}ms`, '--rail-scale': scale } as React.CSSProperties}
                  >
                    <span className="agent-chat-rail-dot" />
                    <span className="agent-chat-rail-preview">
                      <span className="agent-chat-rail-preview-label">{item.label}</span>
                      {item.description && <span className="agent-chat-rail-preview-desc">{item.description}</span>}
                    </span>
                  </button>
                )
              })
            })()}
          </div>
          {/* 选中模型输出文字后的浮动操作条（引用 / 复制，均不默认选中）。
              onMouseDown 阻止默认行为，避免点击按钮时清除当前选区。 */}
          {selectionPopover && (
            <div
              ref={selectionPopoverRef}
              className="agent-sel-popover"
              style={{ left: selectionPopover.x, top: selectionPopover.y }}
              onMouseDown={e => e.preventDefault()}
            >
              {/* 引用取 Markdown 源（保留原有排版与顺序），复制取排版文本 */}
              <button className="agent-sel-btn" onClick={() => quoteSelection(selectionPopover.md)}>
                <QuoteIcon size={13} /> 引用
              </button>
              <button className="agent-sel-btn" onClick={() => copySelection(selectionPopover.text)}>
                <CopyIcon size={13} /> 复制
              </button>
            </div>
          )}
          {/* 上下文卡片（浮动在聊天区右上角）：卡片外壳与标题由面板自己渲染，含关闭按钮 */}
          {contextModalOpen && (
            <AgentContextPanel
              templateId={runningCard?.template.id ?? null}
              startedAt={runningCard?.startedAt}
              requests={reqCount}
              cumTokens={cumTokens}
              session={activeSession}
              project={activeProject}
              onClose={() => setContextModalOpen(false)}
            />
          )}
          {/* 压缩历史卡片（浮动在聊天区右上角）*/}
          {condenseOpen && (
            <div className="agent-task-card agent-card-condense">
              <div className="agent-task-card-header">
                <span>压缩会话历史</span>
              </div>
              <div className="agent-task-card-body agent-card-condense-body">
                <p className="agent-condense-hint">把较早的对话交给本地模型压缩为结构化摘要（由 pi SDK 执行：按真实 token 用量自动触发，这里可手动提前压）。本会话尚未聊过时没有可压缩的内容。</p>
                <div className="agent-condense-status">
                  {activeSession?.memory?.summary
                    ? `当前已压缩 ${activeSession.memory.coveredCount} 条早期消息。`
                    : '当前会话尚无压缩摘要。'}
                </div>
                {activeSession?.memory?.summary && (
                  <pre className="agent-condense-preview">{activeSession.memory.summary}</pre>
                )}
                {/* 压缩记录：每次一行元数据（时间 / 触发来源 / 覆盖条数 / token 前后 / 成败）。
                    摘要全文只保留上面那一份 —— pi 是滚动压缩，每份摘要都包含它之前的全部内容，
                    逐次列出来只会是一堆层层重复的长文，读不出「分次」的信息。
                    这里真正的价值是「压了几次、什么触发、压掉多少、哪次失败了」：失败信息
                    原先只出现在一个瞬时弹层里，关掉就查不到。 */}
                {(() => {
                  const log = activeSession?.memory?.compactions ?? []
                  if (!log.length) return null
                  return (
                    <div className="agent-condense-log">
                      <div className="agent-condense-log-title">压缩记录（{log.length} 次）</div>
                      <div className="agent-condense-log-list">
                        {log.map((r, i) => (
                          <div className={`agent-condense-log-row${r.ok ? '' : ' is-error'}`} key={`${r.at}-${i}`}>
                            <span className="agent-condense-log-idx">第 {i + 1} 次</span>
                            <span className="agent-condense-log-time">{fmtCompactionClock(r.at)}</span>
                            <span className="agent-condense-log-reason">{COMPACT_REASON_LABEL[r.reason] ?? r.reason}</span>
                            {r.ok ? (
                              <span className="agent-condense-log-num">
                                {r.coveredCount > 0 ? `覆盖 ${r.coveredCount} 条` : '已压缩'}
                                {r.tokensBefore != null && r.tokensAfter != null
                                  ? ` · ${fmtCompactTok(r.tokensBefore)} → ${fmtCompactTok(r.tokensAfter)}`
                                  : ''}
                              </span>
                            ) : (
                              <span className="agent-condense-log-err" {...(r.errorMessage ? tip(r.errorMessage) : {})}>
                                {r.errorMessage || '压缩未完成'}
                              </span>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )
                })()}
                {condenseMsg && <div className="agent-condense-result">{condenseMsg}</div>}
                <div className="agent-condense-actions">
                  <button
                    className="agent-prompt-btn agent-prompt-btn-primary agent-condense-run"
                    onClick={handleManualCondense}
                    disabled={loading || condensing || !runningCard}
                    title={!runningCard ? '需先启动模型才能压缩' : undefined}
                  >
                    {condensing ? <><LoaderIcon size={12} className="spin" /> 正在压缩…</> : '立即压缩历史'}
                  </button>
                </div>
                {!runningCard && <div className="agent-condense-note">需先启动模型才能压缩。</div>}
              </div>
            </div>
          )}
          {/* 轨迹台账卡片（浮动在聊天区右上角）：pi 会话事件流落盘的只读视图 */}
          {trajOpen && (
            <div className="agent-task-card agent-card-traj">
              <div className="agent-task-card-header">
                <span>轨迹台账 · {activeSessionId ? `pi-${activeSessionId}` : '无会话'}</span>
              </div>
              <div className="agent-task-card-body agent-card-traj-body">
                <AgentTrajectoryPanel piSessionId={activeSessionId ? `pi-${activeSessionId}` : null} />
              </div>
            </div>
          )}
          {/* 提示词卡片（浮动在聊天区右上角） */}
          {promptModalOpen && (
            <div className="agent-task-card agent-card-prompt">
              <div className="agent-task-card-header">
                <span>系统提示词 · {activeProject.title}</span>
              </div>
              <div className="agent-task-card-body agent-card-prompt-body">
                <p className="agent-prompt-hint">为该项目的智能体追加自定义指令（如「只用中文回复」「优先最小改动」）。留空则使用默认工具指引。</p>
                <textarea className="agent-prompt-textarea" value={promptDraft} onChange={e => setPromptDraft(e.target.value)} placeholder="例如：你只允许使用中文；修改文件时优先给出最小改动；不要随意运行删除命令。" />
              </div>
              <div className="agent-card-prompt-footer">
                <button className="agent-prompt-btn agent-prompt-btn-ghost" onClick={() => setPromptDraft('')}>重置默认</button>
                <button className="agent-prompt-btn agent-prompt-btn-ghost" onClick={() => setPromptModalOpen(false)}>取消</button>
                <button className="agent-prompt-btn agent-prompt-btn-primary" onClick={saveSystemPrompt}>保存</button>
              </div>
            </div>
          )}
          {/* 知识库卡片（独立按钮；只读展示全部知识库，无绑定/选择操作） */}
          {kbModalOpen && (
            <div className="agent-task-card agent-card-prompt agent-card-kb">
              <div className="agent-task-card-header">
                <span>知识库 · {knowledgeBases.length} 个</span>
              </div>
              <div className="agent-task-card-body agent-card-prompt-body">
                <p className="agent-prompt-hint">智能体先查知识库列表与概括，再全库检索并按需读取正文；概括由你在「知识库」页面维护，无需在此选择库。</p>
                {knowledgeBases.length === 0 ? (
                  <p className="agent-prompt-hint">尚未创建知识库——可在左侧「知识库」页面新建并导入文档。</p>
                ) : (
                  <ul className="agent-kb-list">
                    {knowledgeBases.map(kb => (
                      <li key={kb.id} className="agent-kb-item" {...tip(kb.name)}>
                        <Database size={13} />
                        <span className="agent-kb-item-name">{kb.name}</span>
                        <span className="agent-kb-item-count">{kb.docCount} 文档</span>
                        <button
                          className="agent-kb-copy"
                          aria-label="复制库名"
                          {...tip('复制库名')}
                          onClick={(e) => {
                            e.stopPropagation()
                            navigator.clipboard.writeText(kb.name)
                            setKbCopiedId(kb.id)
                            // 复位定时器只保留在飞的一个；id 存 ref，卸载时统一清理（8.5）
                            if (kbCopyTimerRef.current != null) window.clearTimeout(kbCopyTimerRef.current)
                            kbCopyTimerRef.current = window.setTimeout(() => {
                              setKbCopiedId(null)
                              kbCopyTimerRef.current = null
                            }, 1200)
                          }}
                        >{kbCopiedId === kb.id ? <Check size={12} /> : <Copy size={12} />}</button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}
          {/* 待办清单卡片：会话区右上角浮层，和上面六张卡同一角落（DOM 靠后，叠在它们之上）。
              模型调用 TodoWrite 时出现，本轮执行结束自动消失；无展开/收起、无关闭按钮。 */}
          {taskModalOpen && (
            <TaskPlanCard items={currentPlanItems} planTitle={planTitle} doneCount={taskDoneCount} />
          )}
          {/* 会话内消息搜索（Ctrl/Cmd+F 唤出，浮在对话区右上）。
              传完整 messages：索引要与消息节点的 data-message-index 对齐（该属性是会话内原始下标，
              不是已加载区间的相对下标），这样屏外未加载的消息也能被搜到。*/}
          <AgentMessageSearch key={activeSession?.id} containerRef={chatScrollRef} messages={activeSession?.messages ?? []} onEnsureMessage={virtual.ensureMounted} />
          {/* 滚动到底部浮动按钮：仅当消息列表较长且用户已向上滚动（非贴底）时显示。
              置于 .agent-code-chat（非滚动容器）内，用 --chat-input-h 变量精确浮在输入框上方。 */}
          {!atBottom && (
            <button className="agent-code-scroll-bottom-btn" style={{ bottom: jumpBtnBottom }} onClick={() => scrollToBottom(true, true)} >
              <ChevronDownIcon size={18} />
            </button>
          )}
          {/* 历史压缩提示：压缩中在「会话区底部、输入框上方」横一条线，中间写明状态。
              信号来自 pi 的 compaction_start / compaction_end（手动与自动都发），落在
              store.compacting 上；结束后自动消失。放在这里而不是输入区内部 —— 它属于
              对话区的收尾提示，不是输入框的一部分。 */}
          {compacting && (
            <div className="agent-compacting-bar" role="status" aria-live="polite">
              <span className="agent-compacting-dot" aria-hidden />
              <span className="agent-compacting-text">上下文接近上限，正在压缩历史</span>
            </div>
          )}
          {/* 实时语音状态条：与「上下文压缩中」同位置，贴在输入框上方一条。
              只在会话进行中挂载，未开始时输入区外观与原来完全一致。 */}
          {realtime.active && (
            <RealtimeVoicePanel
              phase={realtime.phase}
              speaking={realtime.speaking}
              slots={realtime.slots}
              singleSlot={realtime.singleSlot}
              error={realtime.error}
              notice={realtime.notice}
              turns={realtime.turns}
              levelRef={realtime.levelRef}
              commit={realtime.commit}
              stop={realtime.stop}
            />
          )}
          <AgentInputArea
            inputDomain={inputDomain}
            hintsDomain={hintsDomain}
            mic={{
              listening, micTranscribing, toggleListen,
            }}
            realtime={{
              active: realtime.active, phase: realtime.phase, toggle: realtime.toggle,
            }}
            models={{
              modelGroups, modelBtnRef, modelLabel,
              modelPickerOpen, modelPickerRef, handleModelAction, pickEndpointModel,
              pickSourceLogo, removeSourceLogo,
              logoMenu, logoMenuRef, toggleLogoMenu, pickModelLogo, removeModelLogo,
              setModelPickerOpen, thinkLevelMenuRef, thinkLevelOpen,
              setThinkLevelOpen, thinkingLevel, setThinkingLevel,
            }}
            search={{
              searchEnabled, searchProvider, searchMenuOpen, searchMenuRef,
              setSearchMenuOpen, applySearchChange,
            }}
            chatMode={{
              plainChat,
            }}
            run={{
              apiBaseUrl, curToolName, followUpQueueRef, handleSend, handleStop,
              loading, piReadyRef, prevQueueRef, queueInfo, setQueueInfo,
              runningCard, streamKind, streaming, thinkDone,
            }}
            approval={{
              allowBtnRef, approvalReq, autoApproveBtnRef, autoApproveRef,
              rejectBtnRef, resolveApproval,
            }}
            shell={{
              activeProject, activeProjectId, activeSessionId, attachBtnRef,
              branchBtnRef, branchMenuOpen, branchMenuRef, branches, cards,
              chatInputAreaRef, checkoutBranch, contextModalOpen, ctxInlineRef,
              currentBranch,
              // 工作区切换菜单只列真实项目：通用工作区（伪项目）不是可选的工作区
              projects: codeProjects,
              setActiveProjectId,
              setActiveSessionId, setBranchMenuOpen, setContextModalOpen,
              setWorkspaceMenuOpen, workspaceBtnRef, workspaceMenuOpen,
              workspaceMenuRef,
            }}
            handleKeyDown={handleKeyDown}
            handleInputChange={handleInputChange}
            onPreviewAttachment={previewAttachment}
            onPreviewImage={previewImageAttachment}
          />
          {/* 建议项放在输入区**之后**：空会话时输入框被抬到中间（.hero-input），
              这样整块的顺序就是「标题 → 模式卡片 → 输入框 → 快捷建议」——
              和主流助手的空状态一致：先给输入口，再给几个可直接点的例子。
              有消息后 chatEmpty 为假，这里整块不渲染，回到常规的贴底输入区。 */}
          {chatEmpty && (
            <div className="agent-welcome-suggestions">
              {SUGGESTIONS[plainChat ? 'chat' : 'code'].map((s) => (
                <button key={s.text} className="agent-suggestion" onClick={() => sendSuggestion(s.text)}>
                  <span className="agent-suggestion-icon">{s.icon}</span>
                  {s.text}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* 手柄与面板同包在槽内：手柄 absolute 以槽为包含块、left:0 锚定面板真实左缘，
              不再从 body 右缘用 --agent-right-width 镜像推算（变量与面板实际宽度脱节时会脱锚漂移） */}
        <AgentPreviewSlot
          preview={previewDomain}
          activeProject={activeProject}
          rightPanelMode={rightPanelMode}
          treeOpen={treeOpen}
          plainChat={plainChat}
          rightResizing={rightResizing}
          startRightResize={startRightResize}
          previewHandleIconRef={previewHandleIconRef}
          terminalMounted={terminalMounted}
          handlePreviewMouseDown={handlePreviewMouseDown}
          handlePreviewMouseUp={handlePreviewMouseUp}
          openFileAtLine={openFileAtLine}
          addCodeSnippet={addCodeSnippet}
          insertAtCursor={insertAtCursor}
          showRightTab={showRightTab}
          openPanels={openPanels}
          closePanel={closePanel}
          closeOtherPanels={closeOtherPanels}
          closePanelsRight={closePanelsRight}
          closeAllPanels={closeAllPanels}
          htmlAnnotateActive={htmlAnnotateActive}
          htmlAnnotations={htmlAnnotations}
          injectHtmlAnnotate={injectHtmlAnnotate}
          toggleHtmlAnnotate={toggleHtmlAnnotate}
          clearHtmlAnnotations={clearHtmlAnnotations}
          removeHtmlAnnotation={removeHtmlAnnotation}
          sendHtmlAnnotations={sendHtmlAnnotations}
          sendAnnotationsToAgent={sendAnnotationsToAgent}
          gitChanges={gitChanges}
          gitLoading={gitLoading}
          gitFocusPath={gitFocusPath}
          onGitFocusHandled={onGitFocusHandled}
          refreshGitChanges={refreshGitChanges}
          currentBranch={currentBranch}
          branches={branches}
          checkoutBranch={checkoutBranch}
          onWorkspaceFilesChanged={onWorkspaceFilesChanged}
        />
      </div>
    </div>
  )

}
