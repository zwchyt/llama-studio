// ╔══════════════════════════════════════════════════════════════════════════════╗
// ║ 区域：useAgentUiState —— 界面状态域（面板 / 弹层 / 模型选择器 / 任务卡 / 审批） ║
// ╚══════════════════════════════════════════════════════════════════════════════╝
// 搬移自 AgentCodeView.tsx 的界面状态声明与其配套回调 / effect，逻辑与注释均未改动：
//   · 顶栏卡片按钮 ref（上下文 / 压缩 / 轨迹 / 提示词 / 知识库）
//   · 模型选择器（打开态、能力徽标、Logo 菜单与设置/移除）
//   · 联网搜索开关（searchEnabled / searchProvider 与其变更回调 applySearchChange）
//   · 通用模式派生量（plainChat 由当前工作区模式推导；不再有「把当前会话改成通用」的路径）
//   · 文件树 / 右侧面板模式（**按模式分槽**：切模式恢复该模式上次的面板布局，互不污染）
//   · 侧栏可见性 / 终端挂载 / 各功能面板开关
//   · 任务清单卡（Todo 面板）：打开态、关闭过渡态、计划项与标题、派生计数
//   · 破坏性审批弹窗（approvalReq / resolveApproval / 键盘导航）
//   · 提示词卡与知识库卡的草稿态
//   · 用户消息内联编辑态（editingMsgId / editDraft）
//
// 外部输入：modelGroups（模型下拉的分组列表，只为估算面板宽度）、loading 与 piReadyRef（联网搜索变更需作废 pi 会话）、
//           mode（当前工作区模式）。
// 对外输出：上述全部 state（值 + setter）与 ref、以及若干派生值 / 回调。
//
// 注意：各浮层的 usePopoverDismiss 调用与 handleModelAction 仍留在主组件
// （五张用户卡的互斥态已收敛到本 hook 的 activeCard，主组件持 setter 与 ref 只做接线）。

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useStore } from '../../../store/useStore'
import { notify } from '../../../store/notificationStore'
import { safeCall } from '../../../utils/safeCall'
import { detectModelCapabilities } from '../../../utils/modelCapabilities'
import { usePopoverDismiss } from '../../../utils/usePopoverDismiss'
import { askUserQuestionRegistry } from '../../../utils/askUserQuestionRegistry'
import { runBrowserNavigate, toBrowserShowResult } from '../utils/browserController'
import type { AgentMode, AgentSession, CardState, KnowledgeBaseMeta, TodoUpdate } from '../../../../../shared/types'

/** 右侧面板模式：files=文件树+预览 / preview=独立预览列 / browser=内嵌浏览器 / terminal=内嵌终端 / diff=Git变更 / context=上下文监视 / menu=顶栏「»」展开的工作区选择界面 */
export type RightPanelMode = 'files' | 'preview' | 'browser' | 'terminal' | 'diff' | 'context' | 'menu'
/** 可常驻在标签条上的六个工作区（menu 只是选择界面，不进标签条） */
export type PanelView = 'files' | 'preview' | 'diff' | 'terminal' | 'browser' | 'context'
/** 按模式分槽的面板状态（切模式时各恢复各的）；openPanels=已打开的工作区标签，rightPanelMode=当前显示的那个 */
type ModePanelState = { treeOpen: boolean; rightPanelMode: RightPanelMode; openPanels: PanelView[] }
/** 浮动卡片区的五张用户卡（互斥，见下方 activeCard）：上下文窗口 / 压缩历史 / 轨迹 / 提示词 / 知识库 */
type CardKey = 'ctx' | 'condense' | 'traj' | 'prompt' | 'kb'

/** 浮动卡片的兼容 setter：入参保持 React setState 的两种写法（布尔 / v => !v）。
 *  开 = 切到该卡（顶掉其他卡，即互斥本意）；关 = 仅当该卡正开时清空（不动其他卡）。 */
function cardSetter(k: CardKey, setActiveCard: React.Dispatch<React.SetStateAction<CardKey | null>>) {
  return (v: boolean | ((p: boolean) => boolean)) => {
    setActiveCard(prev => {
      const open = typeof v === 'function' ? v(prev === k) : v
      if (open) return k
      return prev === k ? null : prev
    })
  }
}

export function useAgentUiState({
  loading, piReadyRef, mode,
  activeProjectId, activeSessionId, activeSession, updateSessionInProject,
}: {
  loading: boolean
  piReadyRef: React.RefObject<{ sid: string | null; ready: boolean }>
  /** 当前工作区模式：通用模式（'chat'）下顶栏与输入区收掉编码专属控件 */
  mode: AgentMode
  activeProjectId: string
  activeSessionId: string
  activeSession: AgentSession | null
  updateSessionInProject: (projId: string, sessId: string, upd: Partial<AgentSession>) => void
}) {

  const ctxInlineRef = useRef<HTMLButtonElement>(null)
  const condenseBtnRef = useRef<HTMLButtonElement>(null)
  const trajBtnRef = useRef<HTMLButtonElement>(null)
  const promptBtnRef = useRef<HTMLButtonElement>(null)
  const kbBtnRef = useRef<HTMLButtonElement>(null)
  const [modelPickerOpen, setModelPickerOpen] = useState(false)
  const modelPickerRef = useRef<HTMLDivElement>(null)
  const searchEnabled = useStore(s => s.searchEnabled)
  const searchProvider = useStore(s => s.searchProvider)
  const [searchMenuOpen, setSearchMenuOpen] = useState(false)
  const searchMenuRef = useRef<HTMLDivElement>(null)
  const closeSearchMenu = useCallback(() => setSearchMenuOpen(false), [setSearchMenuOpen])
  usePopoverDismiss(!!searchMenuOpen, closeSearchMenu, undefined, undefined, searchMenuRef)
  const applySearchChange = (enabled: boolean, provider: 'ddg' | 'bing') => {
    setSearchMenuOpen(false)
    const st = useStore.getState()
    if (enabled === st.searchEnabled && provider === st.searchProvider) return
    st.setSearchEnabled(enabled)
    st.setSearchProvider(provider)
    const cur = piReadyRef.current
    const sid = cur.sid
    if (cur.ready && sid && !loading) {
      window.api.piAgent.dispose(`pi-${sid}`).catch(() => { })
      piReadyRef.current = { sid: null, ready: false }
    }
  }
  // ── 通用模式派生量（不再是「可切换的会话开关」，而是工作区自带的属性）──
  // 模式归属工作区（AgentProject.mode），因此这里只做推导，没有任何写入口——
  // 也就不存在「把一条编码会话原地改成通用会话」这条路径（见 useAgentProjects.forkChatToCode
  // 提供的单向转换：复制上下文新建编码会话，原会话不动）。
  // 主进程侧的表现不变：通用模式既不注册编码工具、也不注入编码 agent 的工具 / 图表指引，
  // 顶栏与输入区同时收掉编码专属控件。
  const plainChat = mode === 'chat'

  // ── 通用模式的工具开关（只认那四个，见 PLAIN_CHAT_TOOL_NAMES；入口在界面顶栏的「工具」下拉）──
  // 默认全关 = 纯对话。开关某个工具同样要重建 pi 会话（工具集在会话创建那一刻就固定了）。
  // 网络搜索不单独存：它沿用全局 searchEnabled，与输入区的搜索开关是同一份状态，避免两处打架。
  const chatTools = activeSession?.chatTools ?? []
  const [chatToolsMenuOpen, setChatToolsMenuOpen] = useState(false)
  const chatToolsMenuRef = useRef<HTMLDivElement>(null)
  const closeChatToolsMenu = useCallback(() => setChatToolsMenuOpen(false), [])
  usePopoverDismiss(!!chatToolsMenuOpen, closeChatToolsMenu, undefined, undefined, chatToolsMenuRef)
  const toggleChatTool = useCallback((name: string) => {
    if (!activeProjectId || !activeSessionId) return
    if (name === 'web_search') {
      const st = useStore.getState()
      st.setSearchEnabled(!st.searchEnabled)
    } else {
      const next = chatTools.includes(name) ? chatTools.filter(n => n !== name) : [...chatTools, name]
      updateSessionInProject(activeProjectId, activeSessionId, { chatTools: next })
    }
    // 工具集变了必须重建会话（与纯聊天开关、联网搜索开关同一套做法）
    const cur = piReadyRef.current
    if (cur.ready && cur.sid && !loading) {
      window.api.piAgent.dispose(`pi-${cur.sid}`).catch(() => { })
      piReadyRef.current = { sid: null, ready: false }
    }
  }, [activeProjectId, activeSessionId, chatTools, updateSessionInProject, loading, piReadyRef])

  // 各模型的能力徽标（key = template.id；null = 读取失败/非 GGUF，不显示图标）：
  // 全局 store 共享 + model-capabilities.json 持久化，检测结果不重复读盘。
  // 注意（test.md 9.2）：此处不再整表订阅 modelCapabilities / modelLogos——任一 key
  // 写入都会让 AgentCodeView 整棵树重渲染，而真正的渲染消费方只有输入区的模型下拉。
  // 本 hook 内的两处调用点（toggleLogoMenu / GGUF 补读 effect）改走 useStore.getState()
  // 读快照；渲染消费由 AgentInputArea 自行订阅（见该文件 modelEndpoints 订阅处的注释）。
  const loadModelCapabilities = useStore(s => s.loadModelCapabilities)
  // 各模型的自定义 Logo（key = template.id；data URL 或 null=无）：全局 store 共享，
  // 与「模型管理 」卡片同一份数据，任一处设置/移除后两处立即同步
  const setModelLogoEntry = useStore(s => s.setModelLogoEntry)
  const loadModelLogos = useStore(s => s.loadModelLogos)
  // 打开下拉时兜底补读（App 启动已全局加载；此处幂等，只读缺失项）
  useEffect(() => {
    if (modelPickerOpen) void loadModelLogos().catch(() => { })
  }, [modelPickerOpen, loadModelLogos])
  // 已有 Logo 时点击弹出的菜单（更换/移除）：固定定位坐标来自点击处
  const [logoMenu, setLogoMenu] = useState<{ id: string; x: number; y: number } | null>(null)
  const logoMenuRef = useRef<HTMLDivElement>(null)

  // 无 Logo → 直接选图；有 Logo → 弹出更换/移除菜单（菜单 fixed 定位，避开 picker 滚动裁切）
  const toggleLogoMenu = useCallback((e: React.MouseEvent, card: CardState) => {
    // 经 store 快照读「有没有 Logo」：比渲染期订阅整表更新，也不随无关 key 写入重渲染
    if (!useStore.getState().modelLogos[card.template.id]) { void pickModelLogo(card); return }
    if (logoMenu?.id === card.template.id) { setLogoMenu(null); return }
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
    setLogoMenu({ id: card.template.id, x: rect.right, y: rect.bottom })
  }, [logoMenu])
  // 选图：主进程弹选择框、复制进 logos/ 并更新映射 → 立即刷新图片
  const pickModelLogo = useCallback(async (card: CardState) => {
    const res = await window.api.setModelLogo(card.template.id)
    if (!res.success) {
      if (res.error !== '已取消') notify(`设置 Logo 失败：${res.error}`, 'error')
      return
    }
    const img = await window.api.getModelLogoImage(res.fileName!)
    setModelLogoEntry(card.template.id, img.success && img.dataUrl ? img.dataUrl : null)
    setLogoMenu(null)
  }, [])
  // 移除：删文件 + 清映射记录 + 还原占位图标
  const removeModelLogo = useCallback(async (card: CardState) => {
    const res = await safeCall(() => window.api.removeModelLogo(card.template.id), '移除 Logo 失败')
    if (!res) return
    if (!res.success) { notify(`移除 Logo 失败：${res.error}`, 'error'); return }
    setModelLogoEntry(card.template.id, null)
    setLogoMenu(null)
  }, [])
  // 模型下拉左栏「来源」的图标：与模型 Logo 共用同一份映射，key 加 src: 前缀区分。
  // 主进程那边 id 只影响落盘文件名，任意 key 都能用，所以直接复用同一套选图/删图逻辑。
  const pickSourceLogo = useCallback(async (id: string) => {
    const res = await window.api.setModelLogo(id)
    if (!res.success) {
      if (res.error !== '已取消') notify(`设置图标失败：${res.error}`, 'error')
      return
    }
    const img = await window.api.getModelLogoImage(res.fileName!)
    setModelLogoEntry(id, img.success && img.dataUrl ? img.dataUrl : null)
  }, [])
  const removeSourceLogo = useCallback(async (id: string) => {
    const res = await safeCall(() => window.api.removeModelLogo(id), '移除图标失败')
    if (!res) return
    if (!res.success) { notify(`移除图标失败：${res.error}`, 'error'); return }
    setModelLogoEntry(id, null)
  }, [])
  // Logo 菜单外部点击收起
  const closeLogoMenu = useCallback(() => setLogoMenu(null), [setLogoMenu])
  usePopoverDismiss(!!logoMenu, closeLogoMenu, undefined, undefined, logoMenuRef)

  // 打开下拉时对未缓存的模型读取 GGUF 元数据并判定能力（只读头部，毫秒级）；
  // 检测成功即持久化到 model-capabilities.json，下次启动直接载入不再读盘
  // 世代号（test.md 9.13）：快速开关面板会叠加多轮读盘（Promise.allSettled 无取消），
  // 每轮开面板自增一代，读盘返回后世代已变就丢弃结果，避免过期轮次写回。
  const capsGenRef = useRef(0)
  useEffect(() => {
    if (!modelPickerOpen) return
    const gen = ++capsGenRef.current
    void loadModelCapabilities().catch(() => { })
    const store = useStore.getState()
    const missing = store.cards.filter(c => !(c.template.id in store.modelCapabilities) && !!c.template.modelPath)
    if (missing.length === 0) return
      ; (async () => {
        await Promise.allSettled(missing.map(async (card) => {
          const res = await window.api.readGgufMeta(card.template.modelPath!)
          if ('error' in res || !card.template.modelPath) return
          if (gen !== capsGenRef.current) return  // 面板已关闭/重开：本轮结果作废
          const caps = detectModelCapabilities({ architecture: res.architecture, chatTemplate: res.chatTemplate, kv: res.kv })
          useStore.getState().setModelCapabilitiesEntry(card.template.id, caps)
          void window.api.saveModelCapabilities(card.template.id, caps).catch(() => { })
        }))
      })()
    // 能力表不参与依赖：经 store 快照读取（getState），避免打开一次列表触发两轮读取
  }, [modelPickerOpen])
  const modelBtnRef = useRef<HTMLButtonElement>(null)
  const attachBtnRef = useRef<HTMLButtonElement>(null)
  // 模型下拉的关闭逻辑与搜索菜单同款：点面板外或 Esc 关闭，点触发按钮交给按钮自己 toggle。
  // 行内 Logo 的「更换/移除」浮层挂在面板之外，点它不能算点外部，故一并列为内部区域
  const closeModelPicker = useCallback(() => setModelPickerOpen(false), [setModelPickerOpen])
  usePopoverDismiss(modelPickerOpen, closeModelPicker, modelBtnRef, '.chat-model-logo-menu', modelPickerRef)
  // ── 右侧面板状态按模式分槽 ──
  // 要求：切模式恢复该模式上次的面板布局，且不污染另一个模式的会话状态。
  // 两种模式的文件树都默认收起：首屏把横向空间全留给对话区，需要看文件时由顶栏
  // 右上角的开关（或双击顶栏 / 打开文件 / 浏览器 / 终端 / 变更）再展开。
  // 注意这里是「每个模式各自的默认值」，切模式后仍会回到该模式上次的开合状态。
  const [panelByMode, setPanelByMode] = useState<Record<AgentMode, ModePanelState>>(() => ({
    code: { treeOpen: false, rightPanelMode: 'menu', openPanels: [] },
    chat: { treeOpen: false, rightPanelMode: 'menu', openPanels: [] },
  }))
  const treeOpen = panelByMode[mode].treeOpen
  const rightPanelMode = panelByMode[mode].rightPanelMode
  const openPanels = panelByMode[mode].openPanels
  // 用 ref 持有当前模式：两个 setter 的身份因此恒定，下游 hook（useAgentPanels / useAgentGit /
  // 布局层）的依赖数组不必跟着模式变；同时它们永远写入「调用时刻」的模式槽，
  // 不会因为某个闭包创建于切换之前而把状态写进另一个模式的槽里。
  const modeRef = useRef(mode)
  modeRef.current = mode
  // 两个 setter 都保持 useState setter 的完整签名（值 / 更新函数皆可），
  // 这样 useAgentPanels / useAgentGit / 布局层的调用点一行都不用改。
  const setTreeOpen = useCallback((v: React.SetStateAction<boolean>) => {
    setPanelByMode(prev => {
      const cur = prev[modeRef.current]
      const nextVal = typeof v === 'function' ? v(cur.treeOpen) : v
      return nextVal === cur.treeOpen ? prev : { ...prev, [modeRef.current]: { ...cur, treeOpen: nextVal } }
    })
  }, [])
  const setRightPanelMode = useCallback((v: React.SetStateAction<RightPanelMode>) => {
    setPanelByMode(prev => {
      const cur = prev[modeRef.current]
      const nextVal = typeof v === 'function' ? v(cur.rightPanelMode) : v
      return nextVal === cur.rightPanelMode ? prev : { ...prev, [modeRef.current]: { ...cur, rightPanelMode: nextVal } }
    })
  }, [])
  // 同时设置 rightPanelMode 和 treeOpen，确保只触发一次 setPanelByMode，渲染节奏与左侧栏一致
  const setRightPanelModeAndOpen = useCallback((panelMode: RightPanelMode, open: boolean) => {
    setPanelByMode(prev => {
      const cur = prev[modeRef.current]
      if (cur.rightPanelMode === panelMode && cur.treeOpen === open) return prev
      return { ...prev, [modeRef.current]: { ...cur, rightPanelMode: panelMode, treeOpen: open } }
    })
  }, [])
  // 面板展开时把「当前显示的工作区」补进已打开标签集：变更跳转、消息里点文件、
  // 浏览器/终端开关等都只改 rightPanelMode，不登记的话标签条会漏掉这些进来的视图。
  useEffect(() => {
    if (!treeOpen || rightPanelMode === 'menu' || openPanels.includes(rightPanelMode)) return
    setPanelByMode(prev => {
      const cur = prev[modeRef.current]
      if (cur.openPanels.includes(rightPanelMode)) return prev
      return { ...prev, [modeRef.current]: { ...cur, openPanels: [...cur.openPanels, rightPanelMode] } }
    })
  }, [treeOpen, rightPanelMode, openPanels])
  // 关掉某个标签：它正在显示就切到剩下的最后一个；标签全关完就收起面板。
  const closePanel = useCallback((view: PanelView) => {
    setPanelByMode(prev => {
      const cur = prev[modeRef.current]
      if (!cur.openPanels.includes(view)) return prev
      const rest = cur.openPanels.filter(v => v !== view)
      if (rest.length === 0) {
        return { ...prev, [modeRef.current]: { treeOpen: false, rightPanelMode: 'files', openPanels: [] } }
      }
      const wasActive = cur.rightPanelMode === view
      return {
        ...prev,
        [modeRef.current]: {
          ...cur,
          openPanels: rest,
          rightPanelMode: wasActive ? rest[rest.length - 1] : cur.rightPanelMode,
        },
      }
    })
  }, [])
  // ── 标签条右键菜单：关闭其他 / 关闭右侧 / 关闭全部 ──
  // 语义与 closePanel 对齐：被关掉的标签若正在显示，改显示保留集里的最后一个；
  // 全部关完则整块面板收起、rightPanelMode 复位 files（与逐个 × 关到空一致）。
  const closeOtherPanels = useCallback((keep: PanelView) => {
    setPanelByMode(prev => {
      const cur = prev[modeRef.current]
      if (!cur.openPanels.includes(keep) || cur.openPanels.length <= 1) return prev
      return { ...prev, [modeRef.current]: { ...cur, openPanels: [keep], rightPanelMode: keep } }
    })
  }, [])
  // 「右侧」= 打开顺序里排在 view 之后的所有标签（标签条按 openPanels 顺序渲染）
  const closePanelsRight = useCallback((view: PanelView) => {
    setPanelByMode(prev => {
      const cur = prev[modeRef.current]
      const idx = cur.openPanels.indexOf(view)
      if (idx < 0 || idx === cur.openPanels.length - 1) return prev
      const rest = cur.openPanels.slice(0, idx + 1)
      // 当前显示的工作区被关掉了（或停在 menu 选择界面）就切到被右键的这个
      const keepActive = cur.rightPanelMode !== 'menu' && rest.includes(cur.rightPanelMode)
      return {
        ...prev,
        [modeRef.current]: {
          ...cur,
          openPanels: rest,
          rightPanelMode: keepActive ? cur.rightPanelMode : view,
        },
      }
    })
  }, [])
  const closeAllPanels = useCallback(() => {
    setPanelByMode(prev => {
      const cur = prev[modeRef.current]
      if (cur.openPanels.length === 0 && !cur.treeOpen) return prev
      return { ...prev, [modeRef.current]: { treeOpen: false, rightPanelMode: 'files', openPanels: [] } }
    })
  }, [])
  // 终端挂载保持全局（不按模式分槽）：xterm 实例任意时刻只能 attach 到一个 DOM 容器，
  // 若随模式卸掉容器会导致实例重挂并回放整段 backlog（界面卡顿）。
  const [terminalMounted, setTerminalMounted] = useState(false)
  useEffect(() => {
    if (rightPanelMode === 'terminal') setTerminalMounted(true)
  }, [rightPanelMode])
  // 会话列表（portal 到导航栏底部那个槽）**常驻挂载**，不再有开关。
  // 顶栏左上角原来有一颗「收起会话列表」按钮，已删除：侧栏内容的显隐只该由侧栏自己的
  // 收起/展开决定，不该让顶栏另管一套（两处状态并存时，点顶栏那颗按钮看着就像没反应）。
  // ── 浮动卡片区互斥（test.md 8.1）：五张用户卡同锚聊天区右上角，只允许同时开一张 ──
  // 单值 activeCard 替代五个独立布尔：打开第二张卡时第一张自动收起，
  // 不再出现「卡叠卡」与被盖住的卡点不动。待办卡（taskModalOpen）由模型触发、
  // 无手动关闭入口，不参与互斥，保持独立。
  const [activeCard, setActiveCard] = useState<CardKey | null>(null)
  const contextModalOpen = activeCard === 'ctx'
  const condenseOpen = activeCard === 'condense'  // 压缩历史卡片开关
  const trajOpen = activeCard === 'traj'  // 轨迹台账面板开关
  const promptModalOpen = activeCard === 'prompt'
  const kbModalOpen = activeCard === 'kb'
  // 兼容 setter：身份必须恒定（usePopoverDismiss 的 effect 以 setter 为依赖，
  // 每次渲染换新函数会让监听器反复摘挂）
  const setContextModalOpen = useMemo(() => cardSetter('ctx', setActiveCard), [])
  const setCondenseOpen = useMemo(() => cardSetter('condense', setActiveCard), [])
  const setTrajOpen = useMemo(() => cardSetter('traj', setActiveCard), [])
  const setPromptModalOpen = useMemo(() => cardSetter('prompt', setActiveCard), [])
  const setKbModalOpen = useMemo(() => cardSetter('kb', setActiveCard), [])
  const treeOpenRef = useRef(treeOpen)
  treeOpenRef.current = treeOpen
  // 任务清单卡片（Todo / Task 工具的可视化）：浮在会话区右上角。
  // 模型调用 TodoWrite 时打开；关闭条件是「本轮结束且清单已全部收束」，由 useAgentLoop 判定
  // ——没有手动收起/关闭入口。
  const [taskModalOpen, setTaskModalOpen] = useState(false)
  // 当前 TodoWrite 计划项（每次新调用替换，不累加）
  const [currentPlanItems, setCurrentPlanItems] = useState<TodoUpdate[]>([])
  // 计划项的最新值镜像：runPiTurn 的 finally 排在多层 await 之后，直接读 state 会拿到过期
  // 闭包值，判「本轮结束时清单是否已收束」必须靠它。所有写入一律走下面的 setPlanItems。
  const planItemsRef = useRef<TodoUpdate[]>([])
  const setPlanItems = useCallback((next: React.SetStateAction<TodoUpdate[]>): void => {
    setCurrentPlanItems(prev => {
      const resolved = typeof next === 'function' ? (next as (p: TodoUpdate[]) => TodoUpdate[])(prev) : next
      planItemsRef.current = resolved
      return resolved
    })
  }, [])
  // 待办卡片派生计数（头部饼图/滚动计数用）
  const taskDoneCount = currentPlanItems.filter(i => i.status === 'completed').length
  // 计划总标题（plan 级别，区别于每条待办 content）：仅用于卡片展示，不持久化
  const [planTitle, setPlanTitle] = useState('')

  const [reqCount, setReqCount] = useState(0)
  const [cumTokens, setCumTokens] = useState(0)
  const [approvalReq, setApprovalReq] = useState<{ id: string; name: string; args: string } | null>(null)
  // 渲染期同步的镜像：resolveApproval 的依赖数组为空（身份必须恒定，否则审批面板的
  // 键盘 effect 每次渲染都要重挂），直接读 approvalReq 会拿到过期值 —— 拒绝时沉淀
  // 「用户拒绝过哪类操作」需要当次的工具名与参数。（与下方 modeRef 同款写法）
  const approvalReqRef = useRef<{ id: string; name: string; args: string } | null>(null)
  approvalReqRef.current = approvalReq
  const approvalResolveRef = useRef<((approved: boolean) => void) | null>(null)
  const autoApproveRef = useRef(false)
  const rejectBtnRef = useRef<HTMLButtonElement>(null)
  const autoApproveBtnRef = useRef<HTMLButtonElement>(null)
  const allowBtnRef = useRef<HTMLButtonElement>(null)
  const [promptDraft, setPromptDraft] = useState('')
  const [knowledgeBases, setKnowledgeBases] = useState<KnowledgeBaseMeta[]>([])
  const [kbCopiedId, setKbCopiedId] = useState<string | null>(null)

  usePopoverDismiss(promptModalOpen, setPromptModalOpen, promptBtnRef, '.agent-card-prompt')
  usePopoverDismiss(kbModalOpen, setKbModalOpen, kbBtnRef, '.agent-card-kb, .agent-card-kb-panel')

  // 用户消息内联编辑中的消息 id（null = 无）
  const [editingMsgId, setEditingMsgId] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState('')
  // 依赖必须为空（test.md 9.7）：函数体只读 ref 与 setState，不碰项目/会话 id。
  // 原先 deps 带着两个未使用的 id，与上方「身份必须恒定」的注释自相矛盾——每次切项目 /
  // 会话都重建，连带下面的 keydown effect 重挂并重新聚焦「允许」按钮。
  const resolveApproval = useCallback((approved: boolean) => {
    const r = approvalResolveRef.current
    approvalResolveRef.current = null
    setApprovalReq(null)
    if (r) r(approved)
  }, [])
  // 审批面板键盘导航：方向键切换按钮，Enter 确认允许，Escape 拒绝
  useEffect(() => {
    if (!approvalReq) return
    const btns = [rejectBtnRef.current, autoApproveBtnRef.current, allowBtnRef.current].filter(Boolean) as HTMLButtonElement[]
    let idx = 2 // 默认聚焦「允许」按钮
    const focusIdx = (i: number) => {
      idx = (i + btns.length) % btns.length
      btns[idx]?.focus()
    }
    focusIdx(idx)
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'ArrowRight') { e.preventDefault(); focusIdx(idx + 1) }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); focusIdx(idx - 1) }
      else if (e.key === 'Escape') { e.preventDefault(); resolveApproval(false) }
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [approvalReq, resolveApproval])
  // ── pi 模式：跨进程 AskUserQuestion / 破坏性审批（main 工具执行中等待弹窗结果）──
  useEffect(() => {
    window.api.piAgent.onAsk((id, questions) => {
      askUserQuestionRegistry
        .ask(questions.map(q => ({
          question: q.question,
          options: (q.options ?? []).map(o => ({ label: o, description: '' }))
        })))
        .then((r) => { window.api.piAgent.askResolve(id, r).catch(() => { }) })
        .catch(() => {
          window.api.piAgent.askResolve(id, 'User declined to answer the questions. Continue with the task using your best judgment.').catch(() => { })
        })
    })
    window.api.piAgent.onApprove((id, req) => {
      // 复用现有审批弹窗（approvalReq），确定时回传给 main
      approvalResolveRef.current = (approved) => {
        window.api.piAgent.approveResolve(id, approved).catch(() => { })
      }
      setApprovalReq({ id: String(id), name: req.toolName, args: JSON.stringify(req.args) })
    })
    // ── 浏览器预览：主进程 browser_show 指令 → 展开浏览器面板并导航，结果回传 ──
    // 面板不可见时 webview 是卸载的，所以必须先切视图再导航（AgentBrowser 挂载后才会加载）。
    window.api.piAgent.onBrowser((id, cmd) => {
      setRightPanelModeAndOpen('browser', true)
      runBrowserNavigate(cmd)
        .then((r) => window.api.piAgent.browserResolve(id, toBrowserShowResult(cmd, r)))
        .catch(() => { window.api.piAgent.browserResolve(id, { ok: false, error: '浏览器面板导航失败' }).catch(() => { }) })
    })
  }, [])

  return {
    // 顶栏卡片按钮 ref
    ctxInlineRef, condenseBtnRef, trajBtnRef,
    promptBtnRef, kbBtnRef,
    // 模型选择器 / 联网搜索
    modelPickerOpen, setModelPickerOpen, modelPickerRef,
    searchEnabled, searchProvider, searchMenuOpen, setSearchMenuOpen, searchMenuRef,
    closeSearchMenu, applySearchChange,
    plainChat, mode,
    chatTools, chatToolsMenuOpen, setChatToolsMenuOpen, chatToolsMenuRef, closeChatToolsMenu, toggleChatTool,
    loadModelCapabilities,
    setModelLogoEntry, loadModelLogos,
    logoMenu, setLogoMenu, logoMenuRef, toggleLogoMenu, pickModelLogo, removeModelLogo, closeLogoMenu,
    pickSourceLogo, removeSourceLogo,
    modelBtnRef, attachBtnRef,
    // 侧栏 / 文件树 / 右侧面板 / 终端
    treeOpen, setTreeOpen, rightPanelMode, setRightPanelMode, setRightPanelModeAndOpen,
    openPanels, closePanel, closeOtherPanels, closePanelsRight, closeAllPanels,
    terminalMounted, setTerminalMounted,
    // 功能面板开关（五张用户卡由 activeCard 互斥，待办卡独立）
    contextModalOpen, setContextModalOpen,
    condenseOpen, setCondenseOpen,
    trajOpen, setTrajOpen,
    treeOpenRef,
    // 任务清单卡
    taskModalOpen, setTaskModalOpen,
    currentPlanItems, setPlanItems, planItemsRef, taskDoneCount,
    planTitle, setPlanTitle,
    // 请求计数 / 破坏性审批
    reqCount, setReqCount, cumTokens, setCumTokens,
    approvalReq, setApprovalReq, approvalResolveRef, autoApproveRef,
    rejectBtnRef, autoApproveBtnRef, allowBtnRef, resolveApproval,
    // 提示词卡 / 知识库卡
    promptModalOpen, setPromptModalOpen, promptDraft, setPromptDraft,
    knowledgeBases, setKnowledgeBases, kbModalOpen, setKbModalOpen, kbCopiedId, setKbCopiedId,
    // 用户消息内联编辑
    editingMsgId, setEditingMsgId, editDraft, setEditDraft,
  }
}
