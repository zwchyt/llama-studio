
// ╔══════════════════════════════════════════════════════════════════════════════╗
// ║ 区域：导入声明                                                              ║
// ╚══════════════════════════════════════════════════════════════════════════════╝
import { useEffect, useMemo, useRef } from 'react'
import 'katex/dist/katex.min.css'
// 注：此处原先 import 了 monitoring.css（「运行状态」页的样式文件），
// 但本页一个类都没用到 —— 唯一的 agent-ctx-metric-val 已归位到本页的 agent-code.css。
// 每个导航页只引用自己的样式文件。
import { useStore } from '../store/useStore'
import { paramSetOf, ENGINE_LABELS } from '../utils/engine'
import { addressOfEndpoint, endpointModelEntries, endpointOfCard, isExternalCardListable, pickerNameOf } from '../utils/endpoint'
import type { ModelPickerGroup, ModelPickerRow } from '../utils/endpoint'
import { usePopoverDismiss } from '../utils/usePopoverDismiss'
import { useTts } from '../utils/useTts'
// ── agent-code 拆分模块（批次 4：hooks）──
import { useAgentProjects } from './agent-code/hooks/useAgentProjects'
import { useAgentInput } from './agent-code/hooks/useAgentInput'
import { useAgentRunState } from './agent-code/hooks/useAgentRunState'
import { useAgentMic } from './agent-code/hooks/useAgentMic'
import { useRealtimeVoice } from './agent-code/hooks/useRealtimeVoice'
import { mergeRealtimeTurns } from './agent-code/utils/realtimeTurns'
import { useAgentUiState } from './agent-code/hooks/useAgentUiState'
import { useAgentPanels } from './agent-code/hooks/useAgentPanels'
import { useAgentPreviewTabs } from './agent-code/hooks/useAgentPreviewTabs'
import { useAgentScroll } from './agent-code/hooks/useAgentScroll'
import { useAgentGit } from './agent-code/hooks/useAgentGit'
import { useAgentSessionEffects } from './agent-code/hooks/useAgentSessionEffects'
import { useAgentViewEffects } from './agent-code/hooks/useAgentViewEffects'
import { useAgentSessionActions } from './agent-code/hooks/useAgentSessionActions'
import { useAgentCondense } from './agent-code/hooks/useAgentCondense'
import { useAgentSlashActions } from './agent-code/hooks/useAgentSlashActions'
import { useAgentLoop } from './agent-code/hooks/useAgentLoop'
import { useAgentMessageActions } from './agent-code/hooks/useAgentMessageActions'
import { useAgentModals } from './agent-code/hooks/useAgentModals'
import { useAgentInputHints } from './agent-code/hooks/useAgentInputHints'
import { useAgentInputKeyboard } from './agent-code/hooks/useAgentInputKeyboard'
import { useAgentModelControl } from './agent-code/hooks/useAgentModelControl'
// ── agent-code 拆分模块（批次 5：agent-view 布局）──
import { AgentCodeViewLayout } from './agent-code/agent-view/AgentCodeViewLayout'

import type { AgentMessage, CardState } from '../../../shared/types'
// CodeBlock 的样式已迁到 styles/code-block.css，由 CodeBlock.tsx 自己引入（它是共享组件）。
// 原先靠本页 import chat.css 才生效，属于隐性依赖，已解除；chat.css 随之删除。
import '../styles/agent-code.css'

// ╔══════════════════════════════════════════════════════════════════════════════╗
// ║ 区域：模块级常量与工具函数（已全部下沉，本文件不再保留模块级实现）             ║
// ╚══════════════════════════════════════════════════════════════════════════════╝
// 上下文压缩已由 pi SDK 的原生 compaction 接管（见 piAgentBridge/index.ts 的 settingsManager
// 与 manager.ts 的 compaction_end 订阅），本文件不再有压缩用的常量与提示词。
// 附件「不可信数据」围栏（wrapUntrustedFileContent）住在 agent-code/utils/text.ts。
// 其余纯函数与常量（ID / 路径 / 格式化 / 文本 / KaTeX 公式 / 音频编码 / 扩展名集合 /
// DOM 辅助 / 共享常量 / Token 估算与上下文裁剪 / Diff 计算 / Markdown 渲染）此前已分别
// 下沉，完整对照表见 agent-code/README.md「模块索引」。

// ╔══════════════════════════════════════════════════════════════════════════════╗
// ║ 区域：主组件 AgentCodeView（各功能域 hook 的装配 + 布局渲染）                ║
// ╚══════════════════════════════════════════════════════════════════════════════╝
// 主组件只做两件事：装配各功能域 hook，把域对象与少量散装值注入布局组件。
// 界面骨架、弹层、消息流、预览、输入区等视图全部在 agent-code/ 下，本文件不再持有 JSX。

export default function AgentCodeView() {
  // ── store 订阅与派生量 ──
  const cards = useStore(s => s.cards)
  const backends = useStore(s => s.backends)
  const modelEndpoints = useStore(s => s.modelEndpoints)
  const runningCard = cards.find(c => c.status === 'running')
  // 模型下拉只列可对话/代理的模型：排除生图模型（stable-diffusion.cpp 引擎）与 OCR 模型；
  // 已运行中的除外（保留停止入口）
  const isExcludedModel = (card: CardState): boolean => {
    const kind = paramSetOf(card.template.paramSet ?? backends.find(b => b.name === card.template.backendVersion)?.kind)
    return kind === 'sdcpp' || kind === 'audiocpp' || /ocr/i.test(card.template.name)
  }
  const agentCards = useMemo(
    () => cards.filter(c => (!isExcludedModel(c) || c.status === 'running')
      // 外部卡以端点表为准：端点删了或那个模型名被撤下来就不再列（运行中的留停止入口）
      && (isExternalCardListable(c, modelEndpoints) || c.status === 'running')),
    [cards, backends, modelEndpoints]
  )
  // 模型下拉按来源分组（外部行按端点名，本地卡按引擎名），并把端点上还没建卡的模型名补进行里
  const modelGroups = useMemo<ModelPickerGroup[]>(() => {
    const flat: Array<ModelPickerRow & { group: string }> = [
      ...agentCards.map(c => ({
        key: c.template.id,
        name: pickerNameOf(c, modelEndpoints),
        card: c,
        group: c.template.external
          ? (endpointOfCard(c, modelEndpoints)?.name ?? '外部端点')
          : ENGINE_LABELS[paramSetOf(c.template.paramSet ?? backends.find(b => b.name === c.template.backendVersion)?.kind)]
      })),
      ...endpointModelEntries(modelEndpoints, agentCards).map(e => ({
        key: `${e.endpoint.id}|${e.modelId}`,
        name: e.modelId,
        endpoint: e.endpoint,
        modelId: e.modelId,
        group: e.endpoint.name
      }))
    ]
    // Map 的插入顺序＝分组首次出现的顺序；同组不连续也不会裂成两个标题
    const byTitle = new Map<string, ModelPickerRow[]>()
    for (const { group, ...row } of flat) {
      const bucket = byTitle.get(group)
      if (bucket) bucket.push(row)
      else byTitle.set(group, [row])
    }
    return [...byTitle].map(([title, rows]) => ({ title, rows }))
  }, [agentCards, modelEndpoints, backends])

  // 顶栏 prefill 进度与内联上下文指示器已抽为自订阅小组件（AgentPrefillBar / AgentTopBarCtx），
  // 此处不再订阅 modelMetrics，避免主进程每 2s 广播指标时触发整个工作台全量重渲染。
  // 外部端点卡显示它自己的地址（本机端口型给 127.0.0.1:端口，远程给 base URL）；
  // 这里同时也是「有没有可用模型」的判据
  const apiBaseUrl = runningCard
    ? (addressOfEndpoint(endpointOfCard(runningCard, modelEndpoints)) || `http://127.0.0.1:${runningCard.template.serverPort}`)
    : null
  const modelLabel = runningCard?.template.modelPath?.split(/[\\/]/).pop() || runningCard?.template.name || '模型'
  const storedProjects = useStore(s => s.agentProjects)
  const setAgentProjects = useStore(s => s.setAgentProjects)
  // 自定义 /命令
  const slashCommands = useStore(s => s.slashCommands)

  // ── 模型卡片启停编排（见 agent-code/hooks/useAgentModelControl.ts）──
  const modelControl = useAgentModelControl()

  // ── 项目 / 会话列表（自持 state 与增删改，见 agent-code/hooks/useAgentProjects.ts）──
  let projectsDomain!: ReturnType<typeof useAgentProjects>
  const {
    setProjects, activeProjectId, setActiveSessionId,
    activeSessionId, activeProject, activeSession,
    updateSessionInProject, exportSession,
  } = (projectsDomain = useAgentProjects({ storedProjects }))

  // ── 整个输入域（自持 state / ref / 回调，见 agent-code/hooks/useAgentInput.ts）──
  // 整个域对象同时透传给 AgentInputArea，避免在调用处铺开 20 余个 props。
  // 输入草稿按模式（通用 / 编码）隔离，待发送附件按项目隔离。
  let inputDomain!: ReturnType<typeof useAgentInput>
  const {
    input, setInput, editorRef,
    autoResize, insertAtCursor, replaceRange, setSelectionPopover,
  } = (inputDomain = useAgentInput({ draftScope: projectsDomain.mode, attachScope: activeProjectId }))

  // ── 流式运行态与跨域共享 ref（见 agent-code/hooks/useAgentRunState.ts）──
  let run!: ReturnType<typeof useAgentRunState>
  const {
    loading, setLoading, streaming, setStreaming, setStreamKind, setThinkDone,
    thinkingLevel, setThinkingLevel, thinkingLevelRef, setCurToolName, setQueueInfo,
    sendingRef, streamingSessionRef, abortRef, streamStartAtRef,
    modelLabelRef, lastRateRef, piReadyRef,
    prevQueueRef, appendLiveUserMsgRef, followUpQueueRef,
  } = (run = useAgentRunState())

  // ── 麦克风语音输入（自持 ref / state / 回调，见 agent-code/hooks/useAgentMic.ts）──
  const mic = useAgentMic({ input, setInput })

  // ── 界面状态域（面板 / 弹层 / 模型选择器 / 任务卡 / 审批，见 agent-code/hooks/useAgentUiState.ts）──
  let ui!: ReturnType<typeof useAgentUiState>
  const {
    ctxInlineRef, condenseBtnRef, trajBtnRef,
    modelPickerOpen, setModelPickerOpen, modelPickerRef, modelBtnRef,
    treeOpen, setTreeOpen, rightPanelMode, setRightPanelMode, closePanel,
    contextModalOpen, setContextModalOpen,
    condenseOpen, setCondenseOpen,
    trajOpen, setTrajOpen,
    setTaskModalOpen, planItemsRef,
    setPlanItems, setPlanTitle,
    editingMsgId, setEditingMsgId, editDraft, setEditDraft,
  } = (ui = useAgentUiState({
    loading, piReadyRef,
    // 模式由所属工作区决定（不再挂在会话上），所以这里传的是 projects 域的模式
    mode: projectsDomain.mode,
    activeProjectId, activeSessionId, activeSession, updateSessionInProject,
  }))

  // ── 三块可拖拽面板（预览区 / 侧边栏 / 右侧面板，见 agent-code/hooks/useAgentPanels.ts）──
  const panels = useAgentPanels({ rightPanelMode })

  // ── 预览标签页与内容读取（自持 state 与回调，见 agent-code/hooks/useAgentPreviewTabs.ts）──
  // 整个域对象同时透传给 AgentPreviewSlot，避免在调用处铺开 30 余个 props。
  let previewDomain!: ReturnType<typeof useAgentPreviewTabs>
  previewDomain = useAgentPreviewTabs({ setRightPanelMode, setTreeOpen, closePanel, workspaceDir: activeProject.workspaceDir })

  // 通用弹窗关闭：点击弹窗/触发按钮外部 或 Escape 键时关闭。
  // 实现见 utils/usePopoverDismiss（支持 btnRef / popRef / popSelector 三种判定，
  // popRef 基于 contains 对 portal 安全；并统一处理 Esc 与事件阶段）。
  usePopoverDismiss(modelPickerOpen, setModelPickerOpen, modelBtnRef, undefined, modelPickerRef)

  usePopoverDismiss(contextModalOpen, setContextModalOpen, ctxInlineRef, '.agent-card-ctx')
  usePopoverDismiss(condenseOpen, setCondenseOpen, condenseBtnRef, '.agent-card-condense')
  usePopoverDismiss(trajOpen, setTrajOpen, trajBtnRef, '.agent-card-traj')

  // ── 跨域共享 ref（各动作域共用的备份 / 撤销 / 回滚状态）──
  const backupsRef = useRef<Record<string, { path: string; content: string }>>({})
  // handleUndo 在 runSlashAction 之后定义，用 ref 转发避免声明顺序/闭包报错
  const handleUndoRef = useRef<((msgId: string, tcId: string) => Promise<void>) | null>(null)
  // 本轮是否已作废过旧备份：新一轮对话产生第一个修改备份时清空更早对话的备份，
  // 撤销状态只停留在「当前正在执行的修改」上（旧消息的撤销按钮随之置灰）。
  const regenRollbackRef = useRef<{ sid: string; messages: AgentMessage[] } | null>(null)

  // ── DOM ref（消息末锚点 / 输入区）──
  const msgEndRef = useRef<HTMLDivElement>(null)
  const chatInputAreaRef = useRef<HTMLDivElement>(null)

  // ── 聊天区滚动跟随 + 目录 rail（自持 ref / state / 回调，见 agent-code/hooks/useAgentScroll.ts）──
  let scroll!: ReturnType<typeof useAgentScroll>
  scroll = useAgentScroll({
    activeSession, streaming, setSelectionPopover, streamingSessionRef,
    scrollScope: projectsDomain.mode,
  })

  // ── Git 变更 / 分支（自持 state 与 ref，见 agent-code/hooks/useAgentGit.ts）──
  let git!: ReturnType<typeof useAgentGit>
  git = useAgentGit({
    workspaceDir: activeProject.workspaceDir, rightPanelMode, treeOpen,
    setRightPanelMode, setTreeOpen, setContextModalOpen,
  })

  // ── 会话生命周期 / 工作区同步（见 agent-code/hooks/useAgentSessionEffects.ts）──
  useAgentSessionEffects({ storedProjects, setAgentProjects, projects: projectsDomain, run, ui, scroll })

  // ── 消费「开一个纯聊天会话」的外部请求（模型卡片的「纯聊天」按钮投递）──
  // 不能直接写 store 的 agentProjects：本组件常驻挂载，projects 状态只在首次挂载时读一次
  // store，之后再写也传不进来。所以改成投递一条待处理指令、由这里自己建会话并切过去。
  // 订阅 pendingPlainChat 是为了让写入能触发重渲染，否则 effect 不会重新执行。
  // 注意新会话归属**通用工作区**（不是当前项目）：所以走 openNewChatSession，
  // 它会把模式一并切到通用——普通聊天不会被塞进编码项目里变成编码上下文。
  const pendingPlainChat = useStore(s => s.pendingPlainChat)
  useEffect(() => {
    if (!pendingPlainChat) return
    useStore.getState().setPendingPlainChat(null)
    // 当前已经是「通用模式下还没说过话的会话」就直接复用：否则连点几次按钮会堆出一串空会话
    if (projectsDomain.mode === 'chat' && activeSession && activeSession.messages.length === 0) return
    projectsDomain.openNewChatSession(pendingPlainChat.title)
  }, [pendingPlainChat, projectsDomain, activeSession])

  // ── 视图副作用：预览跳行高亮 / 输入区测高（见 agent-code/hooks/useAgentViewEffects.ts）──
  useAgentViewEffects({ preview: previewDomain, scroll, chatInputAreaRef })

  // ── 会话动作：队列补写 / 片段引用 / 停止 / 目录 / 重命名（见 agent-code/hooks/useAgentSessionActions.ts）──
  const sessionActions = useAgentSessionActions({ projects: projectsDomain, run, ui, preview: previewDomain, inputDomain })

  // ── 手动压缩入口（压缩本身在 pi SDK 里，见 agent-code/hooks/useAgentCondense.ts）──
  let condense!: ReturnType<typeof useAgentCondense>
  const { handleManualCondense } = (condense = useAgentCondense({
    activeSessionId, activeSession, loading,
  }))

  // ── 动作型 /命令 分发域（renderer 侧直接处理，见 agent-code/hooks/useAgentSlashActions.ts）──
  const { runSlashAction } = useAgentSlashActions({
    activeProject, activeProjectId, activeSession, activeSessionId,
    setProjects, setActiveSessionId, updateSessionInProject, exportSession,
    runningCard, cards, modelLabel, slashCommands, thinkingLevel, setThinkingLevel,
    currentPlanItems: ui.currentPlanItems, handleManualCondense, backupsRef, handleUndoRef,
  })

  // ── Agent 循环域（pi SDK 单轮运行 + 发送消息编排，见 agent-code/hooks/useAgentLoop.ts）──
  // 自持循环私有 ref（排队兜底 / 事件客户端 / 互调转发）；共享 ref 与运行态由本组件注入。
  let loop!: ReturnType<typeof useAgentLoop>
  const { runPiTurn, handleSend } = (loop = useAgentLoop({
    projects: projectsDomain,
    inputDomain,
    loading, setLoading, setStreaming, setStreamKind, setThinkDone, setCurToolName, setQueueInfo,
    apiBaseUrl, runningCard, slashCommands,
    setTaskModalOpen, setPlanTitle, setPlanItems, planItemsRef,
    abortRef, sendingRef, piReadyRef, followUpQueueRef, prevQueueRef,
    appendLiveUserMsgRef, streamingSessionRef, streamStartAtRef, lastRateRef,
    modelLabelRef, backupsRef, thinkingLevelRef, setThinkingLevel,
    appendQueuedUserMsg: sessionActions.appendQueuedUserMsg,
    queueRemoved: sessionActions.queueRemoved,
    runSlashAction,
    // 发消息时无条件贴底：恢复被用户上滚关掉的跟随，否则新消息会在视野外生成
    scrollToBottom: scroll.scrollToBottom,
    // view_image 执行完自动在右侧预览列展开这张图（见 useAgentLoop 里的 openPreviewRef）
    openPreview: previewDomain.openPreview,
    setReqCount: ui.setReqCount,
    setCumTokens: ui.setCumTokens,
  }))

  // ── 语音朗读（纯聊天模式的消息行用）──
  const { speakingId, speak, stop: stopSpeak } = useTts()

  // ── 实时语音对话（纯聊天模式输入框旁的按钮）──
  // 语音的收与发都依赖模板里的音频投影（--mmproj）；没挂投影时按钮会给出明确提示，而不是静默无声。
  const realtime = useRealtimeVoice({
    port: runningCard?.template.serverPort ?? 0,
    hasProjector: (() => {
      const v = String(runningCard?.template.args?.['--mmproj'] ?? '').trim()
      return v !== '' && v.toLowerCase() !== 'none'
    })(),
    // 模板里声明的并行槽数：服务端实际报的槽数比它少，说明服务是改参数之前启动的
    expectedSlots: Number(runningCard?.template.args?.['--parallel'] ?? 1) || 1,
  })
  // 本组件常驻挂载（切走只是 display:none），所以离开聊天界面时必须主动收摊，
  // 否则麦克风会在后台一直开着。选择器只返回布尔值，只在「离开/回到」时触发重渲染。
  const awayFromChat = useStore(s => s.view !== 'agent-code')
  const stopRealtime = realtime.stop
  useEffect(() => {
    if (awayFromChat) stopRealtime()
  }, [awayFromChat, stopRealtime])

  // ── 实时语音的每轮文本落进会话，和普通聊天一样留在对话记录里 ──
  // 三个约束：
  //   ① 只写进「按下开始那一刻所在的会话」——中途切到别的历史会话，不能把这段对话再复制过去。
  //   ② 消息 id 带本次语音会话的标识（runId）——同一段聊天里开两次语音，轮次都从 1 开始，
  //      不区分就会把上一次的消息覆盖掉。
  //   ③ 写入时在「最新状态」上合并，而不是拿渲染快照整体覆盖——打字聊天可能同时在往同一个
  //      会话追加消息，整体覆盖会把对方刚写的冲掉。
  const setProjectsRef = useRef(projectsDomain.setProjects)
  setProjectsRef.current = projectsDomain.setProjects
  const rtTurns = realtime.turns
  const plainChat = ui.plainChat
  // 上一次合并的指纹：回合数、最后一条的文字都没变时直接跳过，避免每个 token 都跑一次全量合并
  const rtSigRef = useRef('')
  const rtSessionRef = useRef<{ pid: string; sid: string; run: string } | null>(null)
  useEffect(() => {
    if (!realtime.active || !realtime.runId || !activeProjectId || !activeSessionId) return
    // 每段语音重新锁定一次归属；停止后保留，让最后一句的转写还能落回原会话
    if (rtSessionRef.current?.run === realtime.runId) return
    rtSessionRef.current = { pid: activeProjectId, sid: activeSessionId, run: realtime.runId }
  }, [realtime.active, realtime.runId, activeProjectId, activeSessionId])

  useEffect(() => {
    const target = rtSessionRef.current
    if (!target || target.run !== realtime.runId || !plainChat || rtTurns.length === 0) return
    // 指纹只算「回合数 + 文字总长 + 完成条数」，不拼字符串：晚到的转写会改中间某一条，
    // 所以要看全体，但不必每条都拼一遍文本
    let lenSum = 0
    let doneCount = 0
    for (const t of rtTurns) {
      lenSum += t.text.length
      if (t.done) doneCount++
    }
    const sig = `${target.run}|${rtTurns.length}|${lenSum}|${doneCount}`
    if (sig === rtSigRef.current) return
    rtSigRef.current = sig
    const ordered = [...rtTurns].sort((a, b) => a.round - b.round || (a.role === 'user' ? -1 : 1))
    setProjectsRef.current(prev => {
      let hit = false
      const next = prev.map(p => {
        if (p.id !== target.pid) return p
        return {
          ...p,
          sessions: p.sessions.map(s => {
            if (s.id !== target.sid) return s
            const merged = mergeRealtimeTurns(s.messages, ordered, target.run, modelLabel)
            if (merged === s.messages) return s
            hit = true
            return { ...s, messages: merged }
          }),
        }
      })
      // 没有任何变化时返回原数组，避免无谓的重渲染与落盘
      return hit ? next : prev
    })
  }, [rtTurns, plainChat, modelLabel, realtime.runId])

  // ── 消息级操作（自持逻辑、复用循环域与项目域的共享引用，见 agent-code/hooks/useAgentMessageActions.ts）──
  let messageActions!: ReturnType<typeof useAgentMessageActions>
  const { msgRowActionsRef } = (messageActions = useAgentMessageActions({
    activeSession, activeProject, activeProjectId, activeSessionId,
    loading, runningCard, updateSessionInProject, setProjects, setActiveSessionId,
    runPiTurn, backupsRef, piReadyRef, regenRollbackRef, handleUndoRef,
    editingMsgId, setEditingMsgId, editDraft, setEditDraft,
    openFileAtLine: previewDomain.openFileAtLine, openGitDiffAt: git.openGitDiffAt,
    speak, stopSpeak,
  }))

  // ── 提示词 / 知识库弹层、欢迎页建议与注释发送（见 agent-code/hooks/useAgentModals.tsx）──
  const modals = useAgentModals({
    projects: projectsDomain, ui, preview: previewDomain, inputDomain,
    loading, apiBaseUrl, runningCard, handleSend,
  })

  // ── 输入框补全浮层（@ 提及 / 斜杠命令，自持 state 与回调，见 agent-code/hooks/useAgentInputHints.ts）──
  // 整个域对象同时透传给 AgentInputArea。
  let hintsDomain!: ReturnType<typeof useAgentInputHints>
  hintsDomain = useAgentInputHints({
    input, setInput, insertAtCursor, replaceRange, editorRef, autoResize,
    workspaceDir: activeProject.workspaceDir,
    // 通用模式不启用斜杠命令（编码工作台能力），@ 文件补全不受影响
    plainChat: ui.plainChat,
  })

  // ── 输入框键盘处理与 onChange 补全检测（见 agent-code/hooks/useAgentInputKeyboard.ts）──
  const { handleKeyDown, handleInputChange } = useAgentInputKeyboard({
    inputDomain, hintsDomain, handleSend, workspaceDir: activeProject.workspaceDir,
  })

  // ── 区域：布局渲染（顶栏、侧边栏、聊天区、预览区、弹层） ──
  // 各功能域的完整返回值（域对象）与少量散装值一并注入布局组件；
  // 布局是纯受控视图，不持有状态，全部数据与回调来自此处。
  return (
    <AgentCodeViewLayout
      view={{
        // ── 域对象（各 hook 的完整返回值）──
        projects: projectsDomain,
        inputDomain,
        preview: previewDomain,
        hints: hintsDomain,
        run,
        ui,
        condense,
        messageActions,
        scroll,
        git,
        mic,
        realtime,
        loop,
        panels,
        modals,
        sessionActions,
        // ── 散装值：模型卡片与其派生量 ──
        cards,
        modelGroups,
        runningCard,
        apiBaseUrl,
        modelLabel,
        handleModelAction: modelControl.handleModelAction,
        pickEndpointModel: modelControl.pickEndpointModel,
        handleStop: sessionActions.handleStop,
        // 正在朗读的消息 id（纯聊天模式用；plainChat 本身由 ui 域提供，不重复传）
        speakingId,
        // ── 散装值：DOM ref 与输入区键盘处理 ──
        msgEndRef,
        msgRowActionsRef,
        chatInputAreaRef,
        handleKeyDown,
        handleInputChange,
      }}
    />
  )
}
