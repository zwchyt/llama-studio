import { createWithEqualityFn } from 'zustand/traditional'
import type { AgentMessage, AgentMode, AgentProject } from '../../../shared/types'
import { shallow } from 'zustand/shallow'
import type { EngineKind, Template, BackendVersion, CommandsSchema, ReleaseInfo, AppUpdateInfo, RunningStatus, ModelMetrics, SystemMetrics, ModelDownloadPhase, HfDownloadPhase, ModelEndpoint } from '../../../shared/types'
import { applySilkTheme, defaultSilkValue, NO_BACKGROUND_VALUE, SILK_VALUE_PREFIX, silkThemeOf } from '../themes/silkThemes'
import { loadEngineVisibleParams, saveEngineVisibleParams, visibleArgsForEngine, type EngineVisibleParams } from '../utils/visibleParams'
import { ALL_BACKEND_KINDS, engineKindOf } from '../utils/engine'

// 按引擎记住的当前版本名（跨重启持久化；后端列表加载后由 setBackends 按名字还原）
const ACTIVE_BACKEND_BY_KIND_KEY = 'activeBackendByKind'
function loadActiveBackendNames(): Partial<Record<EngineKind, string>> {
  try {
    const raw = localStorage.getItem(ACTIVE_BACKEND_BY_KIND_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch { return {} }
}
function saveActiveBackendNames(map: Partial<Record<EngineKind, BackendVersion>>) {
  try {
    const names: Partial<Record<EngineKind, string>> = {}
    for (const kind of ALL_BACKEND_KINDS) {
      const b = map[kind]
      if (b) names[kind] = b.name
    }
    localStorage.setItem(ACTIVE_BACKEND_BY_KIND_KEY, JSON.stringify(names))
  } catch { /* ignore */ }
}
interface CardState {
  template: Template
  status: RunningStatus
  pid?: number
  startedAt?: number
  expanded: boolean
  monitorExpanded: boolean
  ready?: boolean // 已监听到 llama_server 监听日志（服务就绪可对外提供服务）
}
export interface ModelFileInfo {
  name: string; path: string; size: number; folder: string; external?: boolean; tts?: boolean; ocr?: boolean; asr?: boolean
  /** stable-diffusion.cpp 图像生成组件角色：model=扩散模型 / vae / llm=LLM 文本编码器 */
  sdRole?: 'model' | 'vae' | 'llm'
}
export interface ModelDownloadInfo {
  id: string; url: string; filename: string; destPath: string
  receivedBytes: number; totalBytes: number
  phase: ModelDownloadPhase
  percent: number; repoId?: string; speed?: number
}
export interface AgentStatus {
  name: string
  pkg: string
  cmd: string
  installed: boolean
  version: string | null
  logo?: string
  website?: string
}
export const MAX_LOG_LINES = 5000
const ERROR_RE = /\berror\b/i
const WARN_RE = /\bwarn(ing)?\b/i
function logClass(text: string): string {
  if (ERROR_RE.test(text)) return 'log-error'
  if (WARN_RE.test(text)) return 'log-warn'
  return 'log-stdout'
}

// 日志写入批处理：模型高频吐日志时，把同一渲染帧内的多次 append 合并为一次 set，
// 避免每次 chunk 都触发 5000 元素数组拷贝 + 整树重渲染（曾导致主线程周期性阻塞 ~750ms）。
// 仅缓冲、延迟落盘；落盘后行为与原先一致（保留 MAX_LOG_LINES 上限截取）。
const logWriteBuf = new Map<string, { stream: string; text: string }[]>()
let logFlushHandle: ReturnType<typeof setTimeout> | null = null
function flushModelLogs(): void {
  logFlushHandle = null
  if (logWriteBuf.size === 0) return
  // 必须先做快照再清空：logWriteBuf 是 const，只能用 clear() 原地清空，
  // 若 batch 直接引用它，clear() 之后 batch 也变空，日志会一条都写不进 store。
  const batch = new Map(logWriteBuf)
  logWriteBuf.clear()
  useStore.setState((s) => {
    const nextLogs = { ...s.modelLogs }
    batch.forEach((entries, id) => {
      const existing = nextLogs[id]
      const newEntries = entries.map(e => ({ stream: e.stream, text: e.text, className: logClass(e.text) }))
      const existingLen = existing?.length || 0
      const newLen = newEntries.length
      const total = existingLen + newLen
      if (total <= MAX_LOG_LINES) {
        nextLogs[id] = existing ? existing.concat(newEntries) : newEntries
      } else {
        const overflow = total - MAX_LOG_LINES
        const start = existingLen - overflow
        const keep = start > 0 ? existing.slice(start) : []
        nextLogs[id] = keep.concat(newEntries)
      }
    })
    return { modelLogs: nextLogs }
  })
}
function scheduleLogFlush(): void {
  if (logFlushHandle !== null) return
  const run = () => flushModelLogs()
  if (typeof requestAnimationFrame === 'function') {
    // 优先按帧合并；标签页隐藏时 rAF 不触发，用 setTimeout 兜底保证日志落盘
    requestAnimationFrame(() => { if (logFlushHandle !== null) { logFlushHandle = null; flushModelLogs() } })
    logFlushHandle = setTimeout(() => { if (logFlushHandle !== null) { logFlushHandle = null; flushModelLogs() } }, 1000)
  } else {
    logFlushHandle = setTimeout(run, 0)
  }
}
// ── Agent Code 工作台：项目（含会话）落盘持久化（防抖，避免流式过程中频繁写盘）──
let saveAgentProjectsTimer: ReturnType<typeof setTimeout> | null = null
// 流式期间（agentPhase 非 null）不落盘：先记 pending，等流式结束（setAgentPhase(null)）再补存一次。
let pendingProjects: AgentProject[] | null = null
// 增量落盘：记录上次实际落盘的项目快照，仅在项目真正变更时才把该项目纳入待写集合，
// 避免每次都把全部会话历史（可能数十 MB）在渲染线程做结构化克隆 + IPC 序列化而卡死界面
// （原全量落盘是「短暂冻结」主因之一）。首次落盘仍是全量，之后只写变更项目。
let lastSavedProjects: AgentProject[] | null = null
const dirtyProjectIds = new Set<string>()
function projectChanged(prev: AgentProject | undefined, cur: AgentProject): boolean {
  if (!prev) return true
  if (prev.title !== cur.title || prev.systemPrompt !== cur.systemPrompt ||
    prev.knowledgeBaseId !== cur.knowledgeBaseId || prev.workspaceDir !== cur.workspaceDir) return true
  if (prev.sessions.length !== cur.sessions.length) return true
  const prevSess = new Map(prev.sessions.map(s => [s.id, s]))
  for (const s of cur.sessions) {
    const ps = prevSess.get(s.id)
    if (!ps || ps.messages.length !== s.messages.length || ps.title !== s.title) return true
  }
  return false
}
function markDirty(projects: AgentProject[]): void {
  if (!lastSavedProjects) { for (const p of projects) dirtyProjectIds.add(p.id); return }
  const prevMap = new Map(lastSavedProjects.map(p => [p.id, p]))
  const curIds = new Set(projects.map(p => p.id))
  for (const p of projects) if (projectChanged(prevMap.get(p.id), p)) dirtyProjectIds.add(p.id)
  // 整个项目被删除也要在其范围内 GC 残留会话文件
  for (const p of lastSavedProjects) if (!curIds.has(p.id)) dirtyProjectIds.add(p.id)
}
function scheduleSaveAgentProjects(p: AgentProject[]): void {
  if (saveAgentProjectsTimer) clearTimeout(saveAgentProjectsTimer)
  // 空壳项目（无工作目录、会话里没有任何消息）不落盘，但空数组需要落盘以触发 GC 清理已删除项目的残留文件。
  // 通用工作区是本地合成的容器（可能只带一条自动创建的空会话），同样不算「有内容」——
  // 否则全新安装时会在磁盘存档尚未加载完成前就把占位数据写盘，把用户的真实项目覆盖掉。
  // 判据看「有无消息」而不是会话条数：占位项目被补一条空白会话后若落盘，读档就还原出个无路径的残留项目。
  const isEmptyShell = (proj: AgentProject): boolean =>
    !proj.workspaceDir && proj.sessions.every(s => s.messages.length === 0)
  if (p.length > 0 && p.every(isEmptyShell)) return
  if (useStore.getState().agentPhase != null) {
    // 生成中：只记最新 pending，不写盘（等流式结束统一补存）
    pendingProjects = p
    return
  }
  pendingProjects = null
  markDirty(p)
  saveAgentProjectsTimer = setTimeout(() => {
    const candidates = dirtyProjectIds.size ? p.filter(proj => dirtyProjectIds.has(proj.id)) : p
    // 与真实项目混在一起时也要剔掉空壳项目，否则整列表全量落盘会把占位项目写进去
    const toSave = candidates.filter(proj => !isEmptyShell(proj))
    const gcScope = [...dirtyProjectIds]
    dirtyProjectIds.clear()
    lastSavedProjects = p
    window.api?.saveAgentProjects(toSave, gcScope.length ? { gcScope } : undefined).catch(() => { })
  }, 800)
}

/**
 * 后端列表状态机：
 * 'loading' — 尚未拿到任何权威结果（首次启动时主进程立即返回空数组并后台扫描），
 *             UI 必须显示加载态而不是"还没有后端"空态；
 * 'ready'   — 已拿到非空结果，或收到过 'backends-updated' 广播（哪怕确认为空）；
 * 'error'   — 拉取失败。
 */
export type BackendListStatus = 'loading' | 'ready' | 'error'

interface AppStore {
  cards: CardState[]
  /** 外部端点表（APP_ROOT/endpoints.json）：模型卡片按 endpointId 引用 */
  modelEndpoints: ModelEndpoint[]
  backends: BackendVersion[]
  backendsStatus: BackendListStatus
  backendsReady: boolean
  models: ModelFileInfo[]
  imageModels: ModelFileInfo[]
  chatTemplates: ModelFileInfo[]
  activeBackend: BackendVersion | null
  /** 每个引擎各自记住的当前后端版本（按真实引擎身份分组，other 独立槽位） */
  activeBackendByKind: Partial<Record<EngineKind, BackendVersion>>
  commandsSchema: CommandsSchema | null
  /** 每个引擎在参数设置中显示的参数（null = 全部显示）；由「添加/取消参数」面板维护并持久化 */
  engineVisibleParams: EngineVisibleParams
  releaseInfo: ReleaseInfo | null
  /** 四引擎自动检测结果：repo → ReleaseInfo（启动 10s 后并行检测写入） */
  engineReleases: Record<string, ReleaseInfo | null>
  paths: { models: string; templates: string; backend: string; chats: string; chatImages: string; chatPdfExports: string; chatTemplates: string } | null
  view: 'welcome' | 'cards' | 'settings' | 'hub' | 'models' | 'about' | 'monitoring' | 'llama' | 'agents' | 'chat' | 'ocr' | 'benchmark' | 'agent-code' | 'model-tools' | 'knowledge' | 'tts' | 'stt' | 'imagegen' | 'engines' | 'endpoints' | 'folders' | 'token-stats' | 'audiocpp' | 'mermaid-test' | 'recharts-test' | 'svg-test' | 'infographic-test' | 'd2-test' | 'echarts-test' | 'vegalite-test'
  showCreateModal: boolean
  editingTemplate: Template | null
  updateDismissed: boolean
  checkingUpdate: boolean
  downloadProgress: { percent: number; phase: string; received?: number; total?: number; engine?: 'tensorsharp' | 'llamacpp' | 'turboquant' | 'beellama' | 'sdcpp' | 'audiocpp' | 'basalt' | 'unsloth'; name?: string; speed?: number; note?: string; chunks?: Array<'idle' | 'active' | 'done'> } | null
  // ── 应用自身更新 ──
  appReleaseInfo: AppUpdateInfo | null
  appUpdateDismissed: boolean
  appDownloadProgress: { percent: number; phase: string; received?: number; total?: number } | null
  appCheckingUpdate: boolean
  templateSearch: string
  modelDownloads: Record<string, ModelDownloadInfo>
  hfDownloads: { repoId: string; filename: string; percent: number; phase: HfDownloadPhase; speed?: number; receivedBytes?: number; totalBytes?: number }[]
  hubQuery: string
  hubResults: import('../../../shared/types').HubResultItem[]
  hubSelectedModelId: string | null
  hubSource: 'huggingface' | 'modelscope'
  modelLogs: Record<string, { stream: string; text: string; className: string }[]>
  modelDiagnostics: Record<string, { code: number | null; severity: 'info' | 'warning' | 'critical'; title: string; cause: string; recommendations: string[]; evidence: string; logExcerpt?: { lines: string[]; start: number; errorLine: number } }>
  setModelDiagnosis: (id: string, d: { code: number | null; severity: 'info' | 'warning' | 'critical'; title: string; cause: string; recommendations: string[]; evidence: string; logExcerpt?: { lines: string[]; start: number; errorLine: number } }) => void
  dismissModelDiagnosis: (id: string) => void
  modelMetrics: Record<string, ModelMetrics>
  /** 上下文窗口按会话留存的最后读数：停机后各会话显示各自的数据，重启应用即清空 */
  lastContextSnapshots: Record<string, { metrics: ModelMetrics; startedAt?: number; lastSeenAt: number }>
  saveContextSnapshot: (sessionId: string, snapshot: { metrics: ModelMetrics; startedAt?: number; lastSeenAt: number }) => void
  /** 系统级资源指标（GPU/CPU/内存/显存）：常驻采集广播，与模型是否运行无关 */
  systemMetrics: SystemMetrics | null
  setSystemMetrics: (partial: Partial<SystemMetrics>) => void
  // 模型自定义 Logo（key = template.id；data URL 或 null=无/读取失败）：
  // 「模型管理 」卡片与 Agent Code 模型列表共用同一份，设置/移除后立即同步
  modelLogos: Record<string, string | null>
  loadModelLogos: () => Promise<void>
  setModelLogoEntry: (id: string, url: string | null) => void
  // 模型能力检测缓存（key = template.id；null=本次读取失败/非 GGUF）：持久化于
  // model-capabilities.json，启动时全量载入，避免每次打开项目重读 GGUF 元数据
  modelCapabilities: Record<string, import('../utils/modelCapabilities').ModelCapabilities | null>
  loadModelCapabilities: () => Promise<void>
  setModelCapabilitiesEntry: (id: string, caps: import('../utils/modelCapabilities').ModelCapabilities | null) => void
  appendModelLog: (id: string, stream: string, text: string) => void
  clearModelLogs: (id: string) => void
  updateModelMetric: (id: string, partial: Partial<ModelMetrics>) => void
  clearModelMetrics: (id: string) => void
  setView: (v: AppStore['view']) => void
  setShowCreateModal: (show: boolean, template?: Template | null) => void
  setActiveBackend: (b: BackendVersion) => void
  setCommandsSchema: (s: CommandsSchema) => void
  /** 更新某引擎显示的参数；args=null 表示显示全部 */
  setEngineVisibleParams: (engine: Exclude<EngineKind, 'other'>, args: string[] | null) => void
  /** 切换单个参数在某引擎下的显示状态 */
  toggleEngineVisibleParam: (engine: Exclude<EngineKind, 'other'>, arg: string) => void
  setBackends: (b: BackendVersion[]) => void
  setBackendsStatus: (s: BackendListStatus) => void
  setBackendsReady: (v: boolean) => void
  setModels: (m: ModelFileInfo[]) => void
  setImageModels: (m: ModelFileInfo[]) => void
  setChatTemplates: (m: ModelFileInfo[]) => void
  setCards: (c: CardState[]) => void
  setModelEndpoints: (e: ModelEndpoint[]) => void
  setReleaseInfo: (r: ReleaseInfo | null) => void
  setEngineRelease: (repo: string, info: ReleaseInfo | null) => void
  setPaths: (p: { models: string; templates: string; backend: string; chats: string; chatImages: string; chatPdfExports: string; chatTemplates: string }) => void
  setUpdateDismissed: (v: boolean) => void
  setCheckingUpdate: (v: boolean) => void
  setDownloadProgress: (data: { percent: number; phase: string; received?: number; total?: number } | null) => void
  setAppReleaseInfo: (r: AppUpdateInfo | null) => void
  setAppUpdateDismissed: (v: boolean) => void
  setAppDownloadProgress: (data: { percent: number; phase: string; received?: number; total?: number } | null) => void
  setAppCheckingUpdate: (v: boolean) => void
  setTemplateSearch: (q: string) => void
  upsertModelDownload: (d: ModelDownloadInfo) => void
  removeModelDownload: (id: string) => void
  setHfDownload: (d: { repoId: string; filename: string; percent: number; phase: HfDownloadPhase; speed?: number; receivedBytes?: number; totalBytes?: number }) => void
  removeHfDownload: (filename: string) => void
  setHubQuery: (q: string) => void
  setHubResults: (r: import('../../../shared/types').HubResultItem[]) => void
  setHubSelectedModelId: (id: string | null) => void
  setHubSource: (s: 'huggingface' | 'modelscope') => void
  addCard: (template: Template) => void
  updateCard: (id: string, template: Partial<Template>) => void
  removeCard: (id: string) => void
  setCardStatus: (id: string, status: RunningStatus, pid?: number) => void
  setCardReady: (id: string, ready: boolean) => void
  toggleCardExpanded: (id: string) => void
  toggleMonitorExpanded: (id: string) => void
  collapseAllCards: () => void
  activeChatUrl: string | null
  activeChatPort: number | null
  setActiveChat: (url: string, port: number) => void
  clearActiveChat: () => void
  agentStatuses: AgentStatus[]
  agentsLoading: boolean
  agentCwd: string | null
  agentUpdates: Record<string, { latest: string }>
  agentUpdatesLoading: boolean
  setAgentStatuses: (a: AgentStatus[]) => void
  setAgentsLoading: (v: boolean) => void
  setAgentCwd: (cwd: string | null) => void
  setAgentUpdates: (u: Record<string, { latest: string }>) => void
  setAgentUpdatesLoading: (v: boolean) => void
  // ── 工具调用开关 ──
  toolConfig: { enabled: boolean; tools: Record<string, boolean> }
  setToolConfig: (config: { enabled: boolean; tools: Record<string, boolean> }) => void
  // ── 网络搜索引擎（Agent Code）──
  searchEnabled: boolean
  setSearchEnabled: (v: boolean) => void
  searchProvider: 'ddg' | 'bing'
  setSearchProvider: (v: 'ddg' | 'bing') => void
  // ── 提示音 ──
  soundEnabled: boolean
  setSoundEnabled: (v: boolean) => void
  notificationSound: string
  setNotificationSound: (v: string) => void
  // ── 聊天朗读（TTS）──
  /** 朗读引擎：'edge' = Edge 在线神经网络语音（默认，音质好、约 1.5s 出音）；
      'system' = 浏览器/系统内置语音（离线可用，但机械感强）。Edge 失败会自动回退到 system。 */
  ttsEngine: 'system' | 'edge'
  setTtsEngine: (v: 'system' | 'edge') => void
  /** Edge 音色全名，如 zh-CN-XiaoxiaoNeural */
  ttsEdgeVoice: string
  setTtsEdgeVoice: (v: string) => void
  /** 朗读语速倍率，1 = 原速（两种引擎共用） */
  ttsRate: number
  setTtsRate: (v: number) => void
  // ── 聊天界面 ──
  chatSidebarCollapsed: boolean
  setChatSidebarCollapsed: (v: boolean) => void
  chatSidebarCurrentCollapsed: boolean
  // ── 开屏动画 ──
  splashEnabled: boolean
  setSplashEnabled: (v: boolean) => void
  /** 聊天中链接的打开方式：system = 系统默认浏览器，inapp = 应用内置浏览器面板 */
  linkOpenMode: 'system' | 'inapp'
  setLinkOpenMode: (v: 'system' | 'inapp') => void
  // ── Agent Code 工具调用卡片默认展开 ──
  // 已移除：工具卡始终默认收起，由用户逐卡手动展开（无全局批量开关）
  // ── 参数弹窗悬停提示框 ──
  paramTooltipEnabled: boolean
  setParamTooltipEnabled: (v: boolean) => void
  // ── 界面背景 ──
  // 两种来源：内置 Tender Silk 主题（值为 silk:<id>）与图片目录里的文件名。
  // 图片库是项目里的 src/renderer/public/backgrounds 目录（目录入库、图片 .gitignore 排除），
  // 原图字节按需找主进程回读成 data URL。未选过时默认走内置 Glacier Rose 主题。
  /** 当前选择：silk:<id> 内置主题 / 图片文件名 / null = 明确选择无背景 */
  backgroundImage: string | null
  /** 图片背景的原图 data URL（只在内存，不持久化），铺在 .app 根节点上；内置主题为 null */
  backgroundUrl: string | null
  /** 面板透出程度 0–100：0 = 面板实心（等于看不出背景），100 = 面板最透 */
  backgroundStrength: number
  setBackgroundImage: (name: string | null) => void
  setBackgroundStrength: (v: number) => void
  /** 按当前文件名拉原图；文件不在或读失败都清掉 backgroundUrl，让界面回落纯色 */
  loadBackgroundImage: () => Promise<void>
  initUiSettings: () => Promise<void>
  setChatSidebarCurrentCollapsed: (v: boolean) => void
  // ── 基准测试持久结果 ──
  benchmarkResult: {
    mode: 'quick' | 'stress' | 'ppl'
    parsed: {
      prompt: Record<string, unknown> | null
      generation: Record<string, unknown> | null
      modelInfo: Record<string, unknown>
    } | null
    summary: string[]
    showResults: boolean
    selectedBackend: string
    selectedModel: string
    ppl?: { value: number; err: number | null; chunks: number[] } | null
  } | null
  setBenchmarkResult: (r: AppStore['benchmarkResult']) => void
  // ── 模型工具视图：外部跳转预选（模型列表「检查」按钮）──
  modelToolsTarget: { tab: 'inspector' | 'tokenizer' | 'fit'; modelPath: string } | null
  setModelToolsTarget: (t: AppStore['modelToolsTarget']) => void
  // ── 本地 TTS 模型配置（供「语音合成」视图使用）──
  ttsModelPath: string
  setTtsModelPath: (v: string) => void
  ttsVocoderPath: string
  setTtsVocoderPath: (v: string) => void
  /** TTS 生成模式：qwen3 = 新版单模型（Qwen3-TTS），outetts = 经典双模型（OuteTTS + WavTokenizer） */
  ttsMode: 'qwen3' | 'outetts'
  setTtsMode: (v: AppStore['ttsMode']) => void
  /** Qwen3-TTS 语言（zh/en/de/it/pt/es/ja/ko/fr/ru） */
  ttsLang: string
  setTtsLang: (v: string) => void
  /** Qwen3-TTS 音频投影（mmproj GGUF，内含说话人编码器，必选） */
  ttsMmprojPath: string
  setTtsMmprojPath: (v: string) => void
  /** Qwen3-TTS 参考音频（wav/mp3，用于克隆音色，可选） */
  ttsSpeakerFile: string
  setTtsSpeakerFile: (v: string) => void
  /** 最近一次语音合成结果（data URL，切换界面后保留；体积大，仅内存不写磁盘） */
  ttsWavDataUrl: string
  setTtsWavDataUrl: (v: string) => void
  /** 合成 wav 字节数（用于展示） */
  ttsWavSize: number
  setTtsWavSize: (v: number) => void
  /** 合成耗时 ms（用于展示） */
  ttsGenMs: number
  setTtsGenMs: (v: number) => void
  // ── 本地语音转写模型配置（供「语音转写」视图使用）──
  sttModelPath: string
  setSttModelPath: (v: string) => void
  /** 语音转写音频投影（mmproj GGUF，音频编码器，必选） */
  sttMmprojPath: string
  setSttMmprojPath: (v: string) => void
  /** 语音转写提示词（llama-mtmd-cli -p，默认英文转写指令，可自定义） */
  sttPrompt: string
  setSttPrompt: (v: string) => void
  /** 最近一次语音转写结果（切换界面后保留，供复制/查看） */
  sttResult: string
  setSttResult: (v: string) => void
  // ── Agent Code ──
  agentProjects: AgentProject[]
  setAgentProjects: (p: AgentProject[]) => void
  /** 外部（模型卡片的「纯聊天」按钮）请求开一个纯聊天会话。
      写入后由 AgentCodeView 消费并清空。之所以走这条投递而不是直接写 agentProjects：
      AgentCodeView 是常驻挂载的，它的 projects 状态只在首次挂载时读一次 store，
      之后再写 agentProjects 也传不进组件，必须让组件自己建会话。 */
  pendingPlainChat: { title: string } | null
  setPendingPlainChat: (v: { title: string } | null) => void
  /** Agent Code 的工作区模式（侧栏「对话 / 工作台」两项）。放在全局是因为导航栏在
      AgentCodeView 之外，既要点亮当前项，也要能直接切过去。 */
  agentMode: AgentMode
  setAgentMode: (m: AgentMode) => void
  // ── Agent Code 工具执行阶段（pi-web 风格状态机，驱动前端状态栏）──
  agentPhase: { kind: 'running_tools'; tools: { name: string; verb: string }[] } | { kind: 'waiting_model' } | null
  setAgentPhase: (phase: AppStore['agentPhase']) => void
  // ── Agent Code 历史压缩中（pi 原生压缩，手动与自动都置位）──
  // 放在 store 而不是某个 hook 的局部 state：置位方在 useAgentLoop 的事件回调里，
  // 消费方在输入区（AgentInputArea），中间隔着好几层 props；store 是这条链上最省的通道。
  compacting: boolean
  setCompacting: (v: boolean) => void
  // ── Agent Code 流式实时消息（独立切片）──
  // 流式期间每个 text_delta（~26ms）都经 IPC 到达；若直接写 agentProjects，整页（侧边栏、
  // 文件树、面板…）每次 commit 都重渲染（实测 15-30ms × 20次/秒 = 卡顿主因）。
  // 实时内容只进这个切片：仅流式消息组件订阅它，整页以 ~500ms 节流同步 projects。
  liveAgentMsg: AgentMessage | null
  setLiveAgentMsg: (msg: AgentMessage | null) => void
  /** 模板（模型卡片）列表是否已从主进程加载完成（未完成时 CardsView 显示加载占位，避免空态闪现） */
  templatesReady: boolean
  setTemplatesReady: (v: boolean) => void
  // ── 自定义 /命令（Slash Commands）──
  // 仅存用户自定义命令；内建命令在 slashCommands.ts 中硬编码。持久化于 settings.json（经 setUiSetting）。
  slashCommands: import('../../../shared/types').SlashCommand[]
  setSlashCommands: (cmds: import('../../../shared/types').SlashCommand[]) => void
}
// createWithEqualityFn + shallow 作为默认相等函数：消除 useStore(selector, shallow) 的弃用警告，
// 且所有现有 useStore(s => ({...}), shallow) 调用处无需改动。
export const useStore = createWithEqualityFn<AppStore>((set, get) => ({
  cards: [], modelEndpoints: [] as ModelEndpoint[], backends: [], backendsStatus: 'loading' as BackendListStatus, backendsReady: false, models: [], imageModels: [], chatTemplates: [], activeBackend: null, activeBackendByKind: {},
  commandsSchema: null, engineVisibleParams: loadEngineVisibleParams(), releaseInfo: null, engineReleases: {}, paths: null,
  view: 'cards', showCreateModal: false, editingTemplate: null,
  updateDismissed: false, checkingUpdate: false, downloadProgress: null,
  appReleaseInfo: null, appUpdateDismissed: false, appDownloadProgress: null, appCheckingUpdate: false,
  templateSearch: '', modelDownloads: {}, hfDownloads: [],
  templatesReady: false,
  setTemplatesReady: (v) => set({ templatesReady: v }),
  hubQuery: '', hubResults: [], hubSelectedModelId: null, hubSource: 'huggingface',
  modelLogs: {},
  modelDiagnostics: {},
  modelMetrics: {},
  lastContextSnapshots: {},
  saveContextSnapshot: (sessionId, snapshot) => set((s) => ({
    lastContextSnapshots: { ...s.lastContextSnapshots, [sessionId]: snapshot },
  })),
  systemMetrics: null,
  setSystemMetrics: (partial) => set((s) => ({
    systemMetrics: { ...(s.systemMetrics ?? { gpuTemperature: null, gpuUtilization: null, vramUsedMb: null, vramTotalMb: null, gpuName: '', gpuPowerDraw: null, gpuPowerLimit: null, gpuFanPct: null, gpuClockCoreMhz: null, gpuClockMemMhz: null, gpuMemBusPct: null, gpuMemTempC: null, pcieGen: null, pcieWidth: null, cpuUsage: null, cpuSpeedMhz: null, ramUsedMb: null, ramTotalMb: null }), ...partial, lastUpdated: Date.now() } as SystemMetrics
  })),
  modelLogos: {},
  modelCapabilities: {},
  // 幂等加载：只补读缺失项的能力检测结果（含持久化文件里没有的），已缓存不重复
  loadModelCapabilities: async () => {
    const map = await window.api.getModelCapabilities()
    const cached = get().modelCapabilities
    const missing = Object.keys(map).filter(id => !(id in cached))
    if (missing.length === 0) return
    set((st) => {
      const next = { ...st.modelCapabilities }
      for (const id of missing) next[id] = map[id]
      return { modelCapabilities: next }
    })
  },
  setModelCapabilitiesEntry: (id, caps) => set((st) => ({ modelCapabilities: { ...st.modelCapabilities, [id]: caps } })),
  // 幂等加载：按 logos/logos.json 映射只补读缺失项的图片，已缓存（含 null）不重复读盘
  loadModelLogos: async () => {
    const map = await window.api.getModelLogos()
    const cached = get().modelLogos
    const missing = Object.keys(map).filter(id => map[id] && !(id in cached))
    if (missing.length === 0) return
    const pending: Record<string, string | null> = {}
    await Promise.allSettled(missing.map(async (id) => {
      try {
        const res = await window.api.getModelLogoImage(map[id]!)
        pending[id] = res.success && res.dataUrl ? res.dataUrl : null
      } catch {
        pending[id] = null
      }
    }))
    set((st) => ({ modelLogos: { ...st.modelLogos, ...pending } }))
  },
  setModelLogoEntry: (id, url) => set((st) => ({ modelLogos: { ...st.modelLogos, [id]: url } })),
  activeChatUrl: null,
  activeChatPort: null,
  agentStatuses: [],
  agentsLoading: false,
  agentCwd: null,
  agentUpdates: {},
  agentUpdatesLoading: false,
  setView: (v) => set({ view: v }),
  setAgentStatuses: (a) => set({ agentStatuses: a }),
  setAgentsLoading: (v) => set({ agentsLoading: v }),
  setAgentCwd: (cwd) => set({ agentCwd: cwd }),
  setAgentUpdates: (u) => set({ agentUpdates: u }),
  setAgentUpdatesLoading: (v) => set({ agentUpdatesLoading: v }),
  setShowCreateModal: (show, template = null) => set({ showCreateModal: show, editingTemplate: template }),
  // 设为当前后端时，同时更新该引擎的独立当前版本；全局 activeBackend 仍指向最近一次选择的后端
  setActiveBackend: (b) => set(s => {
    const activeBackendByKind = { ...s.activeBackendByKind, [engineKindOf(b.kind)]: b }
    saveActiveBackendNames(activeBackendByKind)
    return { activeBackend: b, activeBackendByKind }
  }),
  setCommandsSchema: (s) => set({ commandsSchema: s }),
  setEngineVisibleParams: (engine, args) => {
    const next = { ...get().engineVisibleParams, [engine]: args }
    saveEngineVisibleParams(next)
    set({ engineVisibleParams: next })
  },
  toggleEngineVisibleParam: (engine, arg) => {
    const map = get().engineVisibleParams
    const current = visibleArgsForEngine(map, engine) ?? []
    const nextArgs = current.includes(arg) ? current.filter(a => a !== arg) : [...current, arg]
    const next = { ...map, [engine]: nextArgs }
    saveEngineVisibleParams(next)
    set({ engineVisibleParams: next })
  },
  // 后端列表刷新时，按引擎校正各自的当前版本（保留用户已选且仍存在的版本，否则取该引擎第一个）
  setBackends: (list) => set(s => {
    const byName = new Map(list.map(b => [b.name, b]))
    const savedNames = loadActiveBackendNames()
    const nextByKind: Partial<Record<EngineKind, BackendVersion>> = {}
    for (const kind of ALL_BACKEND_KINDS) {
      const sameKind = list.filter(b => engineKindOf(b.kind) === kind)
      if (!sameKind.length) continue
      const prev = s.activeBackendByKind[kind]
      const rememberedName = prev && engineKindOf(prev.kind) === kind ? prev.name : savedNames[kind]
      const remembered = rememberedName ? byName.get(rememberedName) : undefined
      nextByKind[kind] = remembered && engineKindOf(remembered.kind) === kind ? remembered : sameKind[0]
    }
    saveActiveBackendNames(nextByKind)
    const preserved = s.activeBackend && byName.has(s.activeBackend.name) ? byName.get(s.activeBackend.name)! : null
    const preferredKind = preserved
      ? engineKindOf(preserved.kind)
      : (s.activeBackend ? engineKindOf(s.activeBackend.kind) : 'llamacpp')
    const activeBackend = (preserved && (nextByKind[engineKindOf(preserved.kind)] ?? preserved).name === preserved.name)
      ? preserved
      : (nextByKind[preferredKind] ?? list[0] ?? null)
    return { backends: list, activeBackendByKind: nextByKind, activeBackend }
  }),
  setBackendsStatus: (s) => set({ backendsStatus: s }),
  setBackendsReady: (v) => set({ backendsReady: v }),
  setModels: (m) => set({ models: m }),
  setImageModels: (m) => set({ imageModels: m }),
  setChatTemplates: (m) => set({ chatTemplates: m }),
  setCards: (c) => set({ cards: c }),
  setModelEndpoints: (e) => set({ modelEndpoints: e }),
  setReleaseInfo: (r) => set({ releaseInfo: r }),
  setEngineRelease: (repo, info) => set(s => ({ engineReleases: { ...s.engineReleases, [repo]: info } })),
  setPaths: (p) => set({ paths: p }),
  setUpdateDismissed: (v) => set({ updateDismissed: v }),
  setCheckingUpdate: (v) => set({ checkingUpdate: v }),
  setDownloadProgress: (data) => set({ downloadProgress: data }),
  setAppReleaseInfo: (r) => set({ appReleaseInfo: r }),
  setAppUpdateDismissed: (v) => set({ appUpdateDismissed: v }),
  setAppDownloadProgress: (data) => set({ appDownloadProgress: data }),
  setAppCheckingUpdate: (v) => set({ appCheckingUpdate: v }),
  setTemplateSearch: (q) => set({ templateSearch: q }),
  upsertModelDownload: (d) => set((s) => {
    const existing = s.modelDownloads[d.id]
    if (existing && existing.percent === d.percent && existing.phase === d.phase) return s
    return { modelDownloads: { ...s.modelDownloads, [d.id]: d } }
  }),
  removeModelDownload: (id) => set((s) => {
    if (!(id in s.modelDownloads)) return s
    const next = { ...s.modelDownloads }; delete next[id]; return { modelDownloads: next }
  }),
  setHfDownload: (d) => set((s) => {
    const idx = s.hfDownloads.findIndex(x => x.filename === d.filename)
    if (idx >= 0 && s.hfDownloads[idx].percent === d.percent && s.hfDownloads[idx].phase === d.phase) return s
    const arr = [...s.hfDownloads]
    if (idx >= 0) arr[idx] = d; else arr.push(d)
    return { hfDownloads: arr }
  }),
  removeHfDownload: (filename) => set((s) => {
    if (!s.hfDownloads.some(x => x.filename === filename)) return s
    return { hfDownloads: s.hfDownloads.filter(x => x.filename !== filename) }
  }),
  setHubQuery: (q) => set({ hubQuery: q }),
  setHubResults: (r) => set({ hubResults: r }),
  setHubSelectedModelId: (id) => set({ hubSelectedModelId: id }),
  setHubSource: (s) => set({ hubSource: s }),
  appendModelLog: (id, stream, text) => {
    const arr = logWriteBuf.get(id)
    if (arr) arr.push({ stream, text })
    else logWriteBuf.set(id, [{ stream, text }])
    scheduleLogFlush()
  },
  clearModelLogs: (id) => {
    logWriteBuf.delete(id)
    set((s) => {
      const next = { ...s.modelLogs }
      delete next[id]
      return { modelLogs: next }
    })
  },
  setModelDiagnosis: (id, d) => set((s) => ({
    modelDiagnostics: { ...s.modelDiagnostics, [id]: d },
  })),
  dismissModelDiagnosis: (id) => set((s) => {
    const next = { ...s.modelDiagnostics }
    delete next[id]
    return { modelDiagnostics: next }
  }),
  updateModelMetric: (id, partial) => set((s) => {
    const existing = s.modelMetrics[id]
    // decodeTokS 统一归一化成数组。主进程有两条通道给这个字段：250ms 快通道和
    // getMetrics() 批量拉取——两者都可能给「单值」，而所有读方都按 number[] 用
    // （.filter / .slice）。不在这里收口，单值会原样落进 store，打开 F6 面板时
    // 直接崩在 `((intermediate value) ?? []).filter is not a function`。
    const tokS: number[] | undefined = Array.isArray(partial.decodeTokS)
      ? partial.decodeTokS.filter((v): v is number => typeof v === 'number')
      : typeof partial.decodeTokS === 'number' && Number.isFinite(partial.decodeTokS)
        ? [partial.decodeTokS]
        : undefined
    if (!existing) {
      return {
        modelMetrics: {
          ...s.modelMetrics, [id]: {
            id,
            templateName: partial.templateName || id,
            pid: partial.pid,
            decodeTokS: tokS ?? [],
            decodeTokSAvg: partial.decodeTokSAvg ?? null,
            decodeWave: partial.decodeWave ?? [],
            decodeTokensTotal: partial.decodeTokensTotal ?? [],
            ttftMs: partial.ttftMs ?? null,
            ttftWave: partial.ttftWave ?? [],
            prefillTokS: partial.prefillTokS ?? null,
            prefillWave: partial.prefillWave ?? [],
            reqPerSec: partial.reqPerSec ?? [],
            requestsTotal: partial.requestsTotal ?? [],
            cpuUsage: partial.cpuUsage ?? null,
            nPromptTokens: partial.nPromptTokens ?? 0,
            nPromptTokensCache: partial.nPromptTokensCache ?? 0,
            nPromptTokensProcessed: partial.nPromptTokensProcessed ?? 0,
            nDecoded: partial.nDecoded ?? 0,
            isProcessing: partial.isProcessing ?? false,
            prefillProgress: partial.prefillProgress ?? null,
            nPredict: partial.nPredict ?? -1,
            nCtx: partial.nCtx ?? 0,
            lastUpdated: Date.now(),
          }
        }
      }
    }

    let changed = false
    for (const k in partial) {
      const key = k as keyof ModelMetrics
      const pv = partial[key]
      const ev = existing[key]
      const next = (key === 'nPromptTokensCache' || key === 'nPromptTokensProcessed') ? (pv ?? ev) : pv
      if (next !== ev) {
        changed = true
        break
      }
    }
    if (!changed) return s

    return {
      modelMetrics: {
        ...s.modelMetrics, [id]: {
          ...existing,
          ...partial,
          // 覆盖掉 ...partial 里可能是单值的 decodeTokS（见上面 tokS 的说明）
          decodeTokS: tokS ?? existing.decodeTokS,
          nPromptTokensCache: partial.nPromptTokensCache ?? existing.nPromptTokensCache,
          nPromptTokensProcessed: partial.nPromptTokensProcessed ?? existing.nPromptTokensProcessed,
          lastUpdated: Date.now(),
        }
      }
    }
  }),
  clearModelMetrics: (id) => set((s) => {
    const next = { ...s.modelMetrics }
    delete next[id]
    return { modelMetrics: next }
  }),
  addCard: (template) => set((s) => ({ cards: [...s.cards, { template, status: 'idle', expanded: false, monitorExpanded: true }] })),
  updateCard: (id, partial) => set((s) => ({
    cards: s.cards.map(c => c.template.id === id ? { ...c, template: { ...c.template, ...partial, updatedAt: new Date().toISOString() } } : c)
  })),
  removeCard: (id) => set((s) => ({ cards: s.cards.filter(c => c.template.id !== id) })),
  setCardStatus: (id, status, pid) => set((s) => ({
    cards: s.cards.map(c => c.template.id === id ? {
      ...c, status,
      // 仅在停止/出错时清除就绪标记；保持 running 时保留（避免聊天流式调用 setCardStatus 时清掉绿灯）
      ready: status === 'running' ? c.ready : false,
      pid: pid ?? (status === 'idle' || status === 'error' ? undefined : c.pid),
      startedAt: status === 'running' ? (c.startedAt ?? Date.now()) : undefined
    } : c)
  })),
  setCardReady: (id, ready) => set((s) => ({
    cards: s.cards.map(c => c.template.id === id ? { ...c, ready } : c)
  })),
  toggleCardExpanded: (id) => set((s) => ({
    cards: s.cards.map(c => c.template.id === id ? { ...c, expanded: !c.expanded } : c)
  })),
  toggleMonitorExpanded: (id) => set((s) => ({
    cards: s.cards.map(c => c.template.id === id ? { ...c, monitorExpanded: !c.monitorExpanded } : c)
  })),
  collapseAllCards: () => set((s) => ({ cards: s.cards.map(c => ({ ...c, expanded: false })) })),
  setActiveChat: (url, port) => set({ activeChatUrl: url, activeChatPort: port }),
  clearActiveChat: () => set({ activeChatUrl: null, activeChatPort: null }),
  // ── 工具调用开关 ──
  toolConfig: { enabled: false, tools: { get_datetime: true, web_search: true, fetch_webpage: true, knowledge_search: true } },
  setToolConfig: (config) => set({ toolConfig: config }),
  // ── 网络搜索引擎（Agent Code）──
  searchEnabled: (() => { try { return localStorage.getItem('searchEnabled') !== 'false' } catch { return true } })(),
  setSearchEnabled: (v) => { set({ searchEnabled: v }); try { localStorage.setItem('searchEnabled', String(v)); window.api?.setUiSetting('searchEnabled', v) } catch { /* ignore */ } },
  searchProvider: (() => { try { return (localStorage.getItem('searchProvider') as 'ddg' | 'bing') || 'bing' } catch { return 'bing' } })(),
  setSearchProvider: (v) => { set({ searchProvider: v }); try { localStorage.setItem('searchProvider', v); window.api?.setUiSetting('searchProvider', v) } catch { /* ignore */ } },
  // ── 提示音 ──
  soundEnabled: true,
  setSoundEnabled: (v: boolean) => {
    set({ soundEnabled: v })
    try { localStorage.setItem('soundEnabled', String(v)) } catch { /* ignore */ }
    window.api?.setUiSetting('soundEnabled', v)
  },
  notificationSound: (() => {
    try { return localStorage.getItem('notificationSound') || 'minimal' } catch { return 'minimal' }
  })(),
  setNotificationSound: (v: string) => {
    set({ notificationSound: v })
    try { localStorage.setItem('notificationSound', v) } catch { /* ignore */ }
    window.api?.setUiSetting('notificationSound', v)
  },
  // 朗读默认走 Edge：音质明显好于系统语音，实测约 1.5s 出音
  // （本地 TTS 模型要 10s+，所以聊天朗读不走本地模型）。失败时 useTts 会回退到系统语音。
  ttsEngine: (() => {
    try { return localStorage.getItem('ttsEngine') === 'system' ? 'system' : 'edge' } catch { return 'edge' }
  })(),
  setTtsEngine: (v) => {
    set({ ttsEngine: v })
    try { localStorage.setItem('ttsEngine', v) } catch { /* ignore */ }
  },
  ttsEdgeVoice: (() => {
    try { return localStorage.getItem('ttsEdgeVoice') || 'zh-CN-XiaoxiaoNeural' } catch { return 'zh-CN-XiaoxiaoNeural' }
  })(),
  setTtsEdgeVoice: (v) => {
    set({ ttsEdgeVoice: v })
    try { localStorage.setItem('ttsEdgeVoice', v) } catch { /* ignore */ }
  },
  // 原代码把语速硬编码成 2.0（双倍速），是听感差的另一大来源；这里放开并默认 1.1
  ttsRate: (() => {
    try { const v = parseFloat(localStorage.getItem('ttsRate') || ''); return Number.isFinite(v) ? v : 1.1 } catch { return 1.1 }
  })(),
  setTtsRate: (v) => {
    set({ ttsRate: v })
    try { localStorage.setItem('ttsRate', String(v)) } catch { /* ignore */ }
  },
  // ── 基准测试持久结果（localStorage 持久化，刷新/重启后恢复最近一次结果卡片）──
  benchmarkResult: (() => {
    try {
      const raw = localStorage.getItem('llama-studio-last-bench-result')
      return raw ? (JSON.parse(raw) as AppStore['benchmarkResult']) : null
    } catch { return null }
  })(),
  setBenchmarkResult: (r) => {
    set({ benchmarkResult: r })
    try {
      if (r) localStorage.setItem('llama-studio-last-bench-result', JSON.stringify(r))
      else localStorage.removeItem('llama-studio-last-bench-result')
    } catch { /* ignore */ }
  },
  // ── 模型工具视图跳转预选 ──
  modelToolsTarget: null,
  setModelToolsTarget: (t) => set({ modelToolsTarget: t }),
  // ── 本地 TTS 模型配置（供「语音合成」视图使用）──
  ttsModelPath: '',
  setTtsModelPath: (v) => {
    set({ ttsModelPath: v })
    window.api?.setUiSetting('ttsModelPath', v)
  },
  ttsVocoderPath: '',
  setTtsVocoderPath: (v) => {
    set({ ttsVocoderPath: v })
    window.api?.setUiSetting('ttsVocoderPath', v)
  },
  ttsMode: 'qwen3',
  setTtsMode: (v) => {
    set({ ttsMode: v })
    window.api?.setUiSetting('ttsMode', v)
  },
  ttsLang: 'zh',
  setTtsLang: (v) => {
    set({ ttsLang: v })
    window.api?.setUiSetting('ttsLang', v)
  },
  ttsMmprojPath: '',
  setTtsMmprojPath: (v) => {
    set({ ttsMmprojPath: v })
    window.api?.setUiSetting('ttsMmprojPath', v)
  },
  ttsSpeakerFile: '',
  setTtsSpeakerFile: (v) => {
    set({ ttsSpeakerFile: v })
    window.api?.setUiSetting('ttsSpeakerFile', v)
  },
  ttsWavDataUrl: '',
  setTtsWavDataUrl: (v) => set({ ttsWavDataUrl: v }),
  ttsWavSize: 0,
  setTtsWavSize: (v) => set({ ttsWavSize: v }),
  ttsGenMs: 0,
  setTtsGenMs: (v) => set({ ttsGenMs: v }),
  // ── 本地语音转写模型配置（供「语音转写」视图使用）──
  sttModelPath: '',
  setSttModelPath: (v) => {
    set({ sttModelPath: v })
    window.api?.setUiSetting('sttModelPath', v)
  },
  sttMmprojPath: '',
  setSttMmprojPath: (v) => {
    set({ sttMmprojPath: v })
    window.api?.setUiSetting('sttMmprojPath', v)
  },
  sttPrompt: 'Transcribe the following audio to text.',
  setSttPrompt: (v) => {
    set({ sttPrompt: v })
    window.api?.setUiSetting('sttPrompt', v)
  },
  sttResult: '',
  setSttResult: (v) => {
    set({ sttResult: v })
    window.api?.setUiSetting('sttResult', v)
  },
  agentProjects: [],
  setAgentProjects: (p) => {
    set({ agentProjects: p })
    scheduleSaveAgentProjects(p)
  },
  pendingPlainChat: null,
  setPendingPlainChat: (v) => set({ pendingPlainChat: v }),
  // 默认进「聊天」模式：刷新后首屏的会话列表与模式开关都按聊天来，不再默认编码。
  agentMode: 'chat',
  setAgentMode: (m) => set({ agentMode: m }),
  compacting: false,
  setCompacting: (v) => set({ compacting: v }),
  agentPhase: null,
  setAgentPhase: (phase) => {
    const prev = useStore.getState().agentPhase
    set({ agentPhase: phase })
    // 流式结束（非 null → null）：补存流式中累积的 pending 变更（此时已非流式中，走正常防抖）
    if (prev != null && phase == null && pendingProjects) {
      scheduleSaveAgentProjects(pendingProjects)
    }
  },
  liveAgentMsg: null,
  setLiveAgentMsg: (msg) => set({ liveAgentMsg: msg }),
  // ── 自定义 /命令：从 settings.json 读取（initUiSettings 注入），默认空（仅内建命令）──
  slashCommands: [],
  setSlashCommands: (cmds) => {
    set({ slashCommands: cmds })
    try {
      window.api?.setUiSetting('slashCommands', JSON.stringify(cmds))
    } catch { /* ignore */ }
  },
  // ── 聊天界面 ──
  chatSidebarCollapsed: (() => {
    try { return localStorage.getItem('chatSidebarCollapsed') === 'true' } catch { return false }
  })(),
  setChatSidebarCollapsed: (v: boolean) => {
    set({ chatSidebarCollapsed: v })
    try { localStorage.setItem('chatSidebarCollapsed', String(v)) } catch { /* ignore */ }
    window.api?.setUiSetting('chatSidebarCollapsed', v)
  },
  // ── 开屏动画 ──
  splashEnabled: (() => {
    try { return localStorage.getItem('splashEnabled') !== 'false' } catch { return true }
  })(),
  setSplashEnabled: (v: boolean) => {
    set({ splashEnabled: v })
    try { localStorage.setItem('splashEnabled', String(v)) } catch { /* ignore */ }
    window.api?.setUiSetting('splashEnabled', v)
  },
  // ── 聊天链接打开方式（默认系统浏览器）──
  linkOpenMode: (() => {
    try { return localStorage.getItem('linkOpenMode') === 'inapp' ? 'inapp' : 'system' } catch { return 'system' }
  })(),
  setLinkOpenMode: (v: 'system' | 'inapp') => {
    set({ linkOpenMode: v })
    try { localStorage.setItem('linkOpenMode', v) } catch { /* ignore */ }
    window.api?.setUiSetting('linkOpenMode', v)
  },
  // ── Agent Code 工具调用卡片默认展开 ──
  // 已移除：工具卡始终默认收起，由用户逐卡手动展开（无全局批量开关）
  // ── 参数弹窗悬停提示框（默认关闭）──
  paramTooltipEnabled: (() => {
    try { return localStorage.getItem('paramTooltipEnabled') === 'true' } catch { return false }
  })(),
  setParamTooltipEnabled: (v: boolean) => {
    set({ paramTooltipEnabled: v })
    try { localStorage.setItem('paramTooltipEnabled', String(v)) } catch { /* ignore */ }
    window.api?.setUiSetting('paramTooltipEnabled', v)
  },
  // ── 界面背景（localStorage 持久化，与 ttsRate / ttsEdgeVoice 同一套）──
  backgroundImage: (() => {
    try {
      const raw = localStorage.getItem('backgroundImage')
      // 没写过这个键＝从未选过：给默认内置主题；写了哨兵或空串＝明确无背景
      if (raw === null) return defaultSilkValue()
      if (raw === NO_BACKGROUND_VALUE || raw === '') return null
      // 旧版本存下的内置主题标识若已失效，回落到默认主题而不是空白
      if (raw.startsWith(SILK_VALUE_PREFIX)) return silkThemeOf(raw) ? raw : defaultSilkValue()
      return raw
    } catch { return defaultSilkValue() }
  })(),
  backgroundUrl: null,
  // 默认 45：面板透出约七成实、图看得见又不压字（0 = 面板全实心，等于没开）
  backgroundStrength: (() => {
    try { const v = parseFloat(localStorage.getItem('backgroundStrength') || ''); return Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : 45 } catch { return 45 }
  })(),
  setBackgroundImage: (name) => {
    // 同一张图/同一套主题重复点不再回读：原图是整张 data URL，白跑一次是几 MB 的 IPC
    if (name === get().backgroundImage) return
    set({ backgroundImage: name })
    // 根节点主题类与四色变量同步切换，避免界面先按旧配色或默认灰底闪一帧
    applySilkTheme(silkThemeOf(name))
    try {
      // null 也要落一个标记，否则下次启动会被当成「从未选过」而套回默认主题
      localStorage.setItem('backgroundImage', name ?? NO_BACKGROUND_VALUE)
    } catch { /* ignore */ }
    void get().loadBackgroundImage()
  },
  setBackgroundStrength: (v) => {
    const n = Math.min(100, Math.max(0, Math.round(v)))
    set({ backgroundStrength: n })
    try { localStorage.setItem('backgroundStrength', String(n)) } catch { /* ignore */ }
  },
  loadBackgroundImage: async () => {
    const name = get().backgroundImage
    // 无背景或内置渐变主题都不需要回读图片字节，顺手清掉上一张图的 data URL
    if (!name || silkThemeOf(name)) { set({ backgroundUrl: null }); return }
    try {
      const r = await window.api?.getBackgroundImage(name)
      // 回读期间又切走了（换成别的图或内置主题）：旧结果不能覆盖新选择
      if (get().backgroundImage !== name) return
      set({ backgroundUrl: r?.success && r.dataUrl ? r.dataUrl : null })
    } catch {
      // IPC 失败留纯色：原来这里 void 掉一个没 catch 的 async，读图一断就静默什么都不发生
      if (get().backgroundImage === name) set({ backgroundUrl: null })
    }
  },
  // ── 从主进程同步 UI 设置（覆盖 localStorage 的陈旧值）──
  initUiSettings: async () => {
    try {
      const s = await window.api?.getUiSettings()
      if (!s) return
      if (s.linkOpenMode === 'system' || s.linkOpenMode === 'inapp') {
        try { localStorage.setItem('linkOpenMode', s.linkOpenMode) } catch { /* ignore */ }
        set({ linkOpenMode: s.linkOpenMode })
      }
      if (s.splashEnabled !== undefined) {
        try { localStorage.setItem('splashEnabled', String(s.splashEnabled)) } catch { /* ignore */ }
        set({ splashEnabled: s.splashEnabled })
      }
      if (s.soundEnabled !== undefined) {
        try { localStorage.setItem('soundEnabled', String(s.soundEnabled)) } catch { /* ignore */ }
        set({ soundEnabled: s.soundEnabled })
      }
      if (s.notificationSound !== undefined) {
        try { localStorage.setItem('notificationSound', s.notificationSound) } catch { /* ignore */ }
        set({ notificationSound: s.notificationSound })
      }
      if (s.chatSidebarCollapsed !== undefined) {
        try { localStorage.setItem('chatSidebarCollapsed', String(s.chatSidebarCollapsed)) } catch { /* ignore */ }
        set({ chatSidebarCollapsed: s.chatSidebarCollapsed })
      }
      if (typeof s.ttsModelPath === 'string') set({ ttsModelPath: s.ttsModelPath })
      if (typeof s.ttsVocoderPath === 'string') set({ ttsVocoderPath: s.ttsVocoderPath })
      if (s.ttsMode === 'qwen3' || s.ttsMode === 'outetts') set({ ttsMode: s.ttsMode })
      if (typeof s.ttsLang === 'string') set({ ttsLang: s.ttsLang })
      if (typeof s.ttsMmprojPath === 'string') set({ ttsMmprojPath: s.ttsMmprojPath })
      if (typeof s.ttsSpeakerFile === 'string') set({ ttsSpeakerFile: s.ttsSpeakerFile })
      if (typeof s.sttModelPath === 'string') set({ sttModelPath: s.sttModelPath })
      if (typeof s.sttMmprojPath === 'string') set({ sttMmprojPath: s.sttMmprojPath })
      if (typeof s.sttPrompt === 'string') set({ sttPrompt: s.sttPrompt })
      if (typeof s.sttResult === 'string') set({ sttResult: s.sttResult })
      if (s.slashCommands !== undefined) {
        try {
          const parsed = typeof s.slashCommands === 'string' ? JSON.parse(s.slashCommands) : s.slashCommands
          if (Array.isArray(parsed)) set({ slashCommands: parsed })
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  },
  chatSidebarCurrentCollapsed: false,
  setChatSidebarCurrentCollapsed: (v) => set({ chatSidebarCurrentCollapsed: v }),
}), shallow)

// 模块加载时就把内置主题同步到根节点：首帧直接是默认配色，不先闪一下中性灰底
applySilkTheme(silkThemeOf(useStore.getState().backgroundImage))
