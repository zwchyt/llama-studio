export interface ModelFile {
  name: string
  path: string
}
/** 后端引擎类型：llama.cpp 系列 / TensorSharp 系列 / llama.cpp 分支系列 / stable-diffusion.cpp 图像引擎 / audio.cpp 音频引擎 */
export type EngineKind = 'llamacpp' | 'tensorsharp' | 'turboquant' | 'beellama' | 'sdcpp' | 'audiocpp' | 'basalt' | 'unsloth' | 'other'
export interface BackendVersion {
  name: string
  path: string
  hasCommands: boolean
  exe: string | null
  /** 引擎类型（按可执行文件名推断，如 TensorSharp.Server.Host.exe → 'tensorsharp'） */
  kind?: EngineKind
}
export interface CommandParam {
  arg: string
  short?: string
  label: string
  description: string
  type: 'boolean' | 'number' | 'string' | 'select' | 'text'
  default?: string | number | boolean | null
  options?: string[]
  min?: number
  max?: number
  placeholder?: string
  env?: string
  deprecated?: boolean
}
export interface CommandCategory {
  name: string
  icon: string
  commands: CommandParam[]
}
export interface CommandsSchema {
  version: string
  categories: CommandCategory[]
}
export type TemplateArgs = Record<string, string | number | boolean | null>
export interface Template {
  id: string
  name: string
  description?: string
  backendVersion?: string
  modelPath?: string
  serverPort: number
  args: TemplateArgs
  launchMode?: 'chat' | 'api'
  /** 参数集选择（参数设置里手动切换）：'llamacpp' → commands-llamacpp.json，'tensorsharp' → commands-tensorsharp.json；缺省 = llama.cpp */
  paramSet?: EngineKind
  /** 各引擎/参数集独立保存的启动参数（切换引擎时保留各自的自定义值）；args 始终等于当前 paramSet 的那一套 */
  argsByParamSet?: Partial<Record<Exclude<EngineKind, 'other'>, TemplateArgs>>
  /** 接管卡：服务/端点不由本应用启动（不在本应用进程表里），运行态由探测驱动而非 spawn。
   *  带这个标记的卡永远不走 run-model / stop-model 的杀进程路径。 */
  external?: boolean
  /** 指向「外部端点」表（APP_ROOT/endpoints.json）里的一条：地址、协议、API key、上下文窗口
   *  都存在那张表上，卡片只带引用。同一个端点的多个模型 = 多张卡共用一个 endpointId。 */
  endpointId?: string
  /** 这张卡用该端点的哪个模型名（远程服务通常严格校验；端点只有一个模型时可省） */
  endpointModelId?: string
  createdAt: string
  updatedAt: string
  _file?: string
}
export interface ReleaseInfo {
  tagName: string
  name: string
  url: string
  publishedAt: string
  isNewer?: boolean
  assets: { name: string; downloadUrl: string; size: number; digest?: string }[]
  /** stable-diffusion.cpp 专用的 CUDA 运行时包（cudart/cublas），需额外下载合并进引擎目录（仅 Windows） */
  cudartAsset?: { name: string; downloadUrl: string; size: number; digest?: string }
  error?: string
  /** GitHub 未返回发布信息（可能官方暂未发布或接口返回为空） */
  noRelease?: boolean
  /** 有发布但不存在匹配当前平台 / 架构的官方包 */
  noPackage?: boolean
}

/** stable-diffusion.cpp CUDA 运行时（cudart / cublas）包的上游最新状态 */
export interface SdCudartUpstream {
  repo: string
  /** 上游最近的 CUDA 运行时资产名；上游未提供时为 null */
  assetName: string | null
  downloadUrl: string | null
  size: number
  /** 资产 sha256（GitHub 提供时才有）；内容变了它必然变，是最可靠的过期判据 */
  digest: string
  /** 该资产所属 release 的 tag */
  releaseTag: string | null
  /** release 发布时间（过期判定的主时间信号，只在真正发新版时变化） */
  publishedAt: string | null
  /** release 更新时间（仅供参考，改发布说明也会变，不单独作为过期判据） */
  updatedAt: string | null
  /** 仓库默认分支最新提交时间（辅助信号） */
  commitAt: string | null
  error?: string
}

/** 本地 CUDA 运行时的安装记录（写在引擎目录 .cudart-install.json） */
export interface SdCudartMarker {
  repo?: string
  assetName?: string
  digest?: string
  installedAt?: number
  /** 安装时上游 release 的发布时间；无网络时为 null */
  upstreamPublishedAt?: string | null
  /** 安装时仓库默认分支最新提交时间；仅作参考 */
  upstreamCommitAt?: string | null
}

/** check-sd-cudart-installed 的返回：本地状态 + 上游状态 + 是否需要（重新）下载 */
export interface SdCudartStatus {
  /** 关键 dll 是否齐全 */
  installed: boolean
  found: string[]
  missing: string[]
  /** 本地副本相对上游是否过期（dll 缺失时同样为 true） */
  stale: boolean
  /** 是否需要（重新）下载：!installed || stale */
  needsUpdate: boolean
  /** 判定为过期的具体原因，用于界面提示 */
  reasons: string[]
  local: SdCudartMarker | null
  /** 上游查询失败时为 null（此时不判定过期，避免误触发重新下载） */
  upstream: SdCudartUpstream | null
}

/** 应用自身更新的信息 */
export interface AppUpdateInfo {
  available: boolean
  latestVersion: string
  currentVersion: string
  tagName: string
  releaseName: string
  releaseUrl: string
  publishedAt: string
  /** Windows 平台的 asset（NSIS 安装器） */
  assetName: string
  assetUrl: string
  assetSize: number
  /** GitHub 发布资产携带的 sha256（已去掉 sha256: 前缀）；为空时不强制校验 */
  assetDigest: string
  error?: string
}
export interface IntervalSample {
  t: number  // unix timestamp ms
  v: number  // value
}
export interface ModelMetrics {
  id: string
  templateName: string
  pid?: number
  decodeTokS: number[]          // ring-buffer [0..79] of decode tok/s snapshots（250ms 一档，约 20s）
  decodeTokSAvg: number | null  // 进程平均 decode 速率 = tokens_predicted_total / tokens_predicted_seconds_total
  decodeWave: number[]          // 瞬时速率波浪（250ms counter 差分，过滤空闲 0），累积不裁剪，供 KPI 曲线用
  decodeTokensTotal: number[]   // 累计 decode token（进程级计数器，单调递增；进程重启归零）
  ttftMs: number | null         // time-to-first-token (ms), null until first token arrives
  ttftWave: number[]            // TTFT 历史序列，供 KPI 折线图用（每轮对话的首 token 耗时）
  prefillTokS: number | null    // prompt-eval tok/s read from timing log
  prefillWave: number[]         // Prefill 历史序列，供 KPI 折线图用
  reqPerSec: number[]           // rolling window of req/s samples
  requestsTotal: number[]       // 累计请求数（进程级计数器，单调递增；进程重启归零）
  cpuUsage: number | null        // process CPU usage (%)
  nPromptTokens: number         // current request prompt tokens from /slots
  nPromptTokensCache: number    // cached prompt tokens from /slots (computed: n_prompt_tokens - n_prompt_tokens_processed)
  nPromptTokensProcessed: number // processed prompt tokens from /slots (n_prompt_tokens_processed)
  nCtx: number                  // total context window size from /slots
  nDecoded: number              // tokens decoded so far from /slots (n_decoded)
  isProcessing: boolean         // whether slot is actively generating
  prefillProgress: number | null // prefill progress 0..1 from stderr log, null when not in prefill
  nPredict: number              // max tokens to predict from /slots (-1 = unlimited)
  lastUpdated: number           // timestamp of last update ms
}

/** 系统级资源指标（「运行状态」面板常驻区：GPU/CPU/内存/显存，与模型是否运行无关） */
export interface SystemMetrics {
  gpuTemperature: number | null // GPU temperature (°C)
  gpuUtilization: number | null // GPU utilization (%)
  vramUsedMb: number | null     // GPU 显存已用 (MB)
  vramTotalMb: number | null    // GPU 显存总量 (MB)
  gpuName: string               // GPU name (e.g. NVIDIA RTX 4090)
  gpuPowerDraw: number | null   // GPU power draw (W)
  gpuPowerLimit: number | null  // GPU 功耗上限 (W)：功耗进度条的分母
  /* ── 以下为「设备面板」用的细项：nvidia-smi 扩展查询，老驱动不支持时统一为 null ── */
  gpuFanPct: number | null        // 风扇转速 (%)
  gpuClockCoreMhz: number | null  // 核心时钟 (MHz)
  gpuClockMemMhz: number | null   // 显存时钟 (MHz)
  gpuMemBusPct: number | null     // 显存总线利用率 (%)：面板上的「内存通道」
  gpuMemTempC: number | null      // 显存温度 (°C)：与核心温度分开读
  pcieGen: number | null          // PCIe 代数（4 → PCIe4）
  pcieWidth: number | null        // PCIe 链路宽度（16 → x16）
  cpuUsage: number | null       // 系统整体 CPU 利用率（%，os.cpus 增量）
  cpuSpeedMhz: number | null    // CPU 主频 (MHz)：os.cpus().speed，标称值
  ramUsedMb: number | null      // 系统内存已用 (MB)
  ramTotalMb: number | null     // 系统内存总量 (MB)
  lastUpdated: number           // unix timestamp ms
}
export type RunningStatus = 'idle' | 'running' | 'error'
export interface HubResultItem {
  id: string
  author: string
  name: string
  downloads: number
  likes: number
  tags: string[]
  lastModified: string
}
export interface CardState {
  template: Template
  status: RunningStatus
  pid?: number
  startedAt?: number
  expanded: boolean
  monitorExpanded?: boolean
  ready?: boolean // 已监听到 llama_server 监听日志（服务就绪可对外提供服务）
}

/** pi 认的三种「自建/第三方端点」协议（KnownApi 的子集，界面下拉只给这几个） */
export type EndpointApi = 'openai-completions' | 'openai-responses' | 'anthropic-messages'

/** 远程模型端点：把 Agent 指到任意 OpenAI/Anthropic 兼容服务上。
 *  baseUrl 按 pi 的习惯填到版本路径为止，例如 http://127.0.0.1:8080/v1 或 https://api.x.com/v1。
 *  这是「解析后的运行态形状」（渲染层从 ModelEndpoint 表 + 卡片选定的模型名拼出来），
 *  持久化的是下面的 ModelEndpoint。 */
export interface RemoteEndpoint {
  baseUrl: string
  api: EndpointApi
  /** 明文存在 endpoints.json 里（本机应用，无系统密钥链）；界面要如实标出来 */
  apiKey?: string
  /** 远程服务通常严格校验模型名，本机 llama-server 可留空 */
  modelId?: string
  /** 端点没有 /props，上下文窗口只能手填；缺省 128000 */
  contextWindow?: number
  /** 同样只能手勾：勾了截图工具才会把 PNG 回灌给模型 */
  vision?: boolean
}

/** 「外部端点」表里的一条记录（APP_ROOT/endpoints.json）。
 *  一个端点可以挂多个模型名（modelIds），每个模型名对应一张模型卡片。 */
export interface ModelEndpoint {
  id: string
  /** 用户起的名字，如「本机 8080」「公司网关」 */
  name: string
  /** local-port = 本机某端口上已被别处启动的服务；remote = 任意 base URL */
  kind: 'local-port' | 'remote'
  /** kind=local-port：llama-server 监听端口 */
  port?: number
  /** kind=remote：填到版本路径为止（…/v1） */
  baseUrl?: string
  /** kind=remote：请求协议 */
  api?: EndpointApi
  apiKey?: string
  /** 该端点可用的模型名；探测到列表后可直接选一个建卡 */
  modelIds: string[]
  contextWindow?: number
  vision?: boolean
  createdAt: string
  updatedAt: string
}

/** 探测目标：本机端口 或 远程 URL（二选一，port 优先） */
export interface ProbeTarget {
  port?: number
  baseUrl?: string
  api?: EndpointApi
  apiKey?: string
}

/** 探测结果（本机＝/props + /v1/models 合并；远程＝models 列表） */
export interface EndpointProbe {
  ok: boolean
  port?: number
  baseUrl?: string
  /** llamacpp = /props 有应答（llama.cpp 及各 fork）；other = 只有 models 列表应答的兼容端点；null = 没有服务 */
  engine: 'llamacpp' | 'other' | null
  /** /v1/models 的 data[0].id，llama-server 那里就是实际加载的模型路径 */
  modelId?: string
  /** 端点上报的全部模型名，面板据此让用户挑 */
  modelIds?: string[]
  modelAlias?: string
  nCtx?: number
  modalities?: { vision?: boolean; audio?: boolean }
  error?: string
}

/** /props 探测结果：判断服务端能力与并行槽位数（实时语音按槽数决定开不开第二条转写会话） */
export interface ServerPropsResult {
  ok: boolean
  modalities?: { vision?: boolean; audio?: boolean }
  /** 服务端并行槽位数（/props 的 total_slots）；读不到时缺省 */
  slots?: number
  error?: string
}

/** attach-endpoint 的返回：登记成功时带回探测结果供界面回显 */
export interface EndpointAttachResult {
  success: boolean
  error?: string
  engine?: EndpointProbe['engine']
  modelId?: string
  modelAlias?: string
  nCtx?: number
  modalities?: { vision?: boolean; audio?: boolean }
}

// ── 原生聊天 ───────────────────────────────────────────────
export interface Attachment {
  name: string       // 文件名（如 "pasted_text.txt"）
  type: 'image' | 'file'
  content?: string   // 文本内容（用于提示注入，图片时为 undefined）
  dataUrl?: string   // 图片缩略图 base64（仅图片类型，用于气泡展示）
  fullDataUrl?: string // 图片原图 base64（仅图片类型，持久化后用于多轮重发/重新生成）
  /** 图片在正文里的行内标记（见 agent-code/utils/imageMarker）：只有旧会话还会带，
      气泡据此把胶囊排回用户当初插入的位置。新消息不再产生标记——输入框里图片胶囊
      自成一整行、正文里没有占位文字，气泡把未认领的图片接着正文排成胶囊。 */
  marker?: string
  /** 原文件在磁盘上的位置（拖入 / 工作区选择而来）；点胶囊据此在右侧预览打开原图 */
  path?: string
}
export interface ToolCallInfo {
  id: string
  function: { name: string; arguments: string }
  result?: string  // 工具执行结果（执行后填充）
}
export interface ChatMessage {
  id: string
  role: 'user' | 'assistant' | 'system'
  content: string
  createdAt: string
  attachments?: Attachment[]  // 用户消息的附件
  // 仅 assistant 消息的推理统计（可选，流式结束后填充）
  tokensDecoded?: number
  msFirstToken?: number
  decodeTokS?: number  // 解码速度
  error?: boolean
  stopped?: boolean  // 用户手动停止生成，消息内容不完整
  toolCalls?: ToolCallInfo[]  // 模型发起的工具调用
  preToolContentLen?: number  // 工具调用前的内容长度
  thinkDurations?: number[]   // 各思考链（<think>）的耗时（ms），按出现顺序，流结束后填充
}
export interface ChatParams {
  temperature?: number
  top_p?: number
  top_k?: number
  max_tokens?: number
  repeat_penalty?: number
  stream?: boolean
}
export interface ChatSession {
  id: string
  title: string
  templateId: string   // 关联的模板（模型）
  port: number         // llama-server 端口
  systemPrompt?: string
  knowledgeBaseId?: string  // 附加的本地知识库 ID（空则不启用 RAG）
  params: ChatParams
  messages: ChatMessage[]
  starred?: boolean  // 会话星标
  createdAt: string
  updatedAt: string
}
// 主进程 Token 记账簿条目（与聊天记录解耦，删除会话不影响）
export interface TokenUsageEntry {
  ts: number          // 请求结束时间戳
  port: number        // llama-server 端口
  templateId?: string // 发起请求的模板卡 id
  modelPath?: string | null  // 当时该端口加载的模型文件路径
  promptTokens: number       // 本次请求完整输入（含历史）
  promptDelta?: number       // 新增输入：与同端口上一次请求相比的增长量
  completionTokens: number
}

/**
 * Token 记账「聚合结果」：按「本地日期 × 小时 × 模型」预聚合。
 *
 * 只覆盖**已封存（归档）的月份**——明细分片只保留最近两个月，更早的月份在月末
 * 被折算成本结构写进 `_rollup.json`，从而让读取成本与历史总量无关（O(天数×模型数)，
 * 而不是 O(请求数)）。小时粒度保证「一天中的时段」和全历史时段分布仍能还原。
 */
export interface TokenUsageRollupRow {
  date: string             // 本地日期 YYYY-MM-DD
  hour: number             // 本地小时 0-23
  port: number
  templateId?: string
  modelPath: string | null
  requests: number
  promptTokens: number     // 已按「新增输入（promptDelta）」口径折算
  completionTokens: number
}

/** 记账簿读取结果：明细流水（近两个月）+ 聚合结果（已封存月份） */
export interface TokenUsageLedger {
  entries: TokenUsageEntry[]
  rollup: TokenUsageRollupRow[]
}

// 主进程流式代理推送到渲染层的 chunk
export interface ChatStreamChunk {
  streamId: string
  delta?: string        // 增量文本（生成中）
  done: boolean         // 是否结束
  error?: string        // 出错时的错误信息
  // 流结束时的统计信息（仅 done=true 时存在）
  usage?: {
    promptTokens: number
    completionTokens: number
  }
  msFirstToken?: number // 首 token 延迟（ms）
  decodeTokS?: number   // 解码速度（与监控面板同源）
  // 工具调用（模型在响应中发起 tool_calls 时）
  toolCalls?: Array<{ id: string; function: { name: string; arguments: string } }>
  finishReason?: string // 停止原因（'stop' | 'tool_calls'）
  // /metrics 补充事件：done 已先行发送（不再阻塞工具调用展示），
  // 待 /metrics 请求返回后再以该事件补充解码速度，不触发二次 finalize
  metrics?: { decodeTokS?: number; completionTokens?: number }
}

// ── 下载状态 Phase 联合类型 ──

/** 模型文件下载阶段（modelDownloads） */
export type ModelDownloadPhase = 'downloading' | 'paused' | 'done' | 'error' | 'cancelled'

/** HuggingFace 模型下载阶段（hfDownloads），含额外的保存/模板创建阶段 */
export type HfDownloadPhase = ModelDownloadPhase | 'saving' | 'creating_template' | 'starting'

/** 所有下载阶段的超集 */
export type DownloadPhase = HfDownloadPhase

// ── Agent Code 工作台 ──
export interface AgentMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  toolCalls?: { id: string; name: string; args: string; /** 参数是否已完整：false/缺省 = 仍在逐 token 生成（渲染层走流式态），true = toolcall_end 已给出完整参数 */ argsComplete?: boolean; status?: 'pending' | 'await_approval' | 'executing' | 'done'; result?: string; truncated?: boolean; resultTotal?: number; failed?: boolean; durationMs?: number; restored?: boolean; backupPath?: string; streamStat?: { added: number; removed: number } }[]
  attachments?: Attachment[]  // 用户消息的附件（图片 / 文件）
  /** 用户消息里内联胶囊在 content 中的字符区间：气泡里显示成可点开的折叠块，
      不改变发给模型的正文（content 仍是展开后的完整文本）。旧消息无此字段。 */
  chipRanges?: { start: number; end: number; label: string; kind: string }[]
  stopped?: boolean           // 用户手动停止生成，消息内容不完整
  /** 「继续生成」注入的接续指令：需要发给模型，但不作为用户消息显示在界面上。
      与 ChatView 的做法一致（那里是临时拼进 API 消息、不落会话）。 */
  continuation?: boolean
  // 按流式时间线切分的有序片段：思考段 / 正文段 / 工具批段交错排列，
  // 用于「工具栏 → 思考链 → 工具栏 → 思考链 → …」的交错渲染。
  // 旧消息（无此字段）回退到「工具卡片在顶部 + 思考链在下方」的传统布局。
  segments?: AgentSegment[]
  modelLabel?: string  // 生成该消息的模型名（流式开始固化；持久化供刷新后徽标还原）
  lastTps?: number     // 流式结束瞬间的最后采样速率（t/s），持久化后完成态徽标常驻
  /** 本轮思考链头部的总耗时（ms）：从发出请求到输出结束的整段墙钟，在结束那一刻定格。
      流式期间头部走的是同一根连续时钟，定格后完成态显示同一个数，不会因为
      「分段时长之和」与「墙钟」两套口径不同而在结束瞬间跳变。 */
  thinkTotalMs?: number
  decodedTokens?: number  // 服务端 /slots n_decoded 差值（真实解码 token 数；流式中定时同步、完成时持久化，无此字段/旧消息回退估算）
  // 用户消息发送时含「超长打包 chip」的那段内容（输入框超限自动打包的部分，已 trim）。
  // 气泡渲染时该段显示为折叠 chip，其余部分（用户后输入的文字）照常显示为文本气泡；
  // 无此字段的旧消息不受影响。
  packedText?: string
}

// 助手消息的有序片段：严格按模型产生的先后顺序记录，
// 工具批之后接什么（思考链 or 下一批工具）完全由模型真实行为决定。
export type AgentSegment =
  | { kind: 'think'; content: string; durationMs?: number }
  | { kind: 'text'; content: string; final?: boolean }
  | { kind: 'tools'; toolCalls: NonNullable<AgentMessage['toolCalls']>; durationMs?: number }

/** 纯聊天模式允许启用的工具：就是原生聊天界面那四个（与 ChatView 的 TOOL_ORDER 一致）。
    只作用于纯聊天模式；工作台模式仍走主进程里写死的那套白名单，两边互不干扰。 */
export const PLAIN_CHAT_TOOL_NAMES = ['get_datetime', 'web_search', 'fetch_webpage', 'knowledge_search'] as const

/** ── 工作区模式（通用 / 编码）──
    模式归属「工作区」（AgentProject），不归属会话：会话永远跟着自己所属的工作区走。
    因此不存在「同一个会话在两种模式间来回变」——切模式 = 切工作区 + 切会话列表，
    已有会话的上下文不受任何影响。
      · 'code' = 编码工作台：真实目录、文件树、终端、变更、审计、轨迹…
      · 'chat' = 通用聊天：没有工作区概念，只有一份扁平的聊天历史。 */
export type AgentMode = 'code' | 'chat'

/** 通用模式的唯一工作区哨兵 id。它是一条「伪项目」——workspaceDir 恒为空、不参与
    git / 文件树 / 工作区同步，存在的唯一目的是把普通聊天会话挂进现有的
    project → sessions 结构里，避免为通用模式另起一套平行的数据结构。 */
export const CHAT_WORKSPACE_ID = '__agent_chat_workspace__'

/** 是否为通用工作区（伪项目） */
export function isChatWorkspace(p: Pick<AgentProject, 'id'>): boolean {
  return p.id === CHAT_WORKSPACE_ID
}

/** 取工作区模式。两道判定，缺一不可：
    ① 显式的 mode 字段（内存态、以及未来可能落盘的形态）；
    ② 哨兵 id 兜底 —— 磁盘上的会话文件只存 projectId/workspaceDir，不带 mode，
       重启后通用工作区只能靠 id 认出来，否则它会被当成编码项目、聊天会话跑进编码列表。
    缺省视为 'code'，兼容没有 mode 字段的旧存档。 */
export function projectMode(p: { id?: string; mode?: AgentMode } | null | undefined): AgentMode {
  if (!p) return 'code'
  if (p.mode === 'chat') return 'chat'
  return p.id === CHAT_WORKSPACE_ID ? 'chat' : 'code'
}

/** 新建一个空的通用工作区（无目录、无会话） */
export function freshChatWorkspace(): AgentProject {
  return { id: CHAT_WORKSPACE_ID, title: '通用聊天', workspaceDir: '', expanded: true, sessions: [], mode: 'chat' }
}

/** 清掉会话上的 plainChat 残留（模式已由所属工作区承载） */
function stripPlainChat(s: AgentSession): AgentSession {
  if (s.plainChat === undefined) return s
  const next: AgentSession = { ...s }
  delete next.plainChat
  return next
}

/** 旧存档的 memory.coveredMsgIds（消息 id 列表）→ coveredCount（前缀长度），并清除旧字段。
    幂等：没有 coveredMsgIds 的会话原样返回。折算按「最早的连续前缀」原语义进行，
    与旧代码的前缀扫描结果一致，因此迁移本身不会改变任何一次发送的历史内容。 */
function migrateMemoryCursor(s: AgentSession): AgentSession {
  const mem = s.memory
  if (!mem?.coveredMsgIds) return s
  const covered = new Set(mem.coveredMsgIds)
  let n = 0
  while (n < s.messages.length && covered.has(s.messages[n]!.id)) n++
  const { coveredMsgIds: _legacy, ...rest } = mem
  return { ...s, memory: { ...rest, coveredCount: n } }
}

/** ── 旧存档迁移（幂等）──
    1. 为每个项目补 mode：带 workspaceDir 的真实项目 → 'code'；
    2. 把编码项目里 plainChat === true 的会话摘出来，统一迁进通用工作区；
    3. 通用工作区里的会话清掉 plainChat 残留；
    4. 压缩记忆的 coveredMsgIds 折算成 coveredCount 边界。
    迁移后「模式」只有工作区一个来源，会话层面不再有模式字段。 */
export function normalizeProjects(list: AgentProject[]): AgentProject[] {
  const out: AgentProject[] = []
  const moved: AgentSession[] = []
  const fix = (s: AgentSession): AgentSession => migrateMemoryCursor(stripPlainChat(s))
  for (const p of list) {
    if (isChatWorkspace(p)) {
      out.push({ ...p, mode: 'chat', workspaceDir: '', sessions: p.sessions.map(fix) })
      continue
    }
    const keep: AgentSession[] = []
    for (const s of p.sessions) {
      if (s.plainChat === true) moved.push(fix(s))
      else keep.push(fix(s))
    }
    out.push({ ...p, mode: 'code', sessions: keep })
  }
  if (moved.length > 0) {
    const idx = out.findIndex(isChatWorkspace)
    if (idx >= 0) out[idx] = { ...out[idx]!, sessions: [...moved, ...out[idx]!.sessions] }
    else out.push({ ...freshChatWorkspace(), sessions: moved })
  }
  return out
}

export interface AgentSession {
  id: string
  title: string
  messages: AgentMessage[]
  /** @deprecated 模式已改由所属工作区承载（见 AgentProject.mode / projectMode）。
      本字段仅用于读取旧存档，normalizeProjects 迁移后一律被清除，新代码不要再读写它。 */
  plainChat?: boolean
  /** 通用模式下启用的工具名（只允许原生聊天那四个：get_datetime / web_search /
      fetch_webpage / knowledge_search）。缺省 = 一个都不启用，即纯对话。
      注意这只影响通用模式；编码模式仍走主进程写死的那套工具白名单，两者互不干扰。 */
  chatTools?: string[]
  /** 上下文摘要/压缩记忆：超过预算高水位时，最早若干轮对话被模型压缩为摘要。
      发送时以摘要替代被覆盖的最早连续前缀消息，无此字段的旧会话不受影响。 */
  memory?: AgentSessionMemory
  /** F6 上下文面板的累计统计（请求数 / 累计 tokens），跨切换会话与重启保留 */
  stats?: { requests?: number; tokens?: number }
}

/** 单次压缩的元数据记录（append-only 日志，最新在后）。
    为什么只记元数据、不记每次的摘要全文：pi 是滚动压缩 —— 每次把上一次的摘要一起喂给模型，
    产出的是「合并后的总摘要」，所以第 N 份摘要必然包含第 1~N-1 份的全部内容，
    存成列表就是一堆层层包含的长文，读不出「分次」的信息。
    摘要全文只保留最新一份（见 AgentSessionMemory.summary）；
    这里留下的价值是「压了几次 / 什么时候 / 什么触发 / 压掉多少 / 哪次失败了」——
    失败信息原先只出现在一个瞬时弹层里，关掉就查不到。 */
export interface AgentCompactionRecord {
  /** 触发来源：pi 的 compaction_end.reason（manual / threshold / overflow） */
  reason: string
  /** 本次被摘要替代的渲染层消息条数（主进程把 pi 的 firstKeptEntryId 换算而来） */
  coveredCount: number
  /** 压缩前后的上下文 token（pi 的 tokensBefore / estimatedTokensAfter；失败时缺省） */
  tokensBefore?: number
  tokensAfter?: number
  /** 成功 / 失败；失败时 errorMessage 是 pi 给出的原因 */
  ok: boolean
  errorMessage?: string
  at: number
}

export interface AgentSessionMemory {
  summary: string          // 累积的历史摘要文本
  /** 压缩边界：会话开头有多少条消息已被摘要替代（发送时省略）。
      早期版本用的是消息 id 列表（见下方 coveredMsgIds），那条不变量很脆——只要在
      中间插删一次（「重新生成」就会），前缀扫描断在半路，断裂点之后的旧消息就永久
      留在模型上下文里，而压缩看起来仍在正常工作。单个计数不受 id 变化影响。 */
  coveredCount: number
  updatedAt: number
  // 结构化事实附录：压缩时机械提取的「不可转写」事实（文件操作清单 + 用户原话），
  // 逐字保留、不经 LLM 精炼；无此字段的旧会话不受影响。
  facts?: string
  /** 压缩记录日志（append-only，最新在后）。只记元数据，摘要全文见上面的 summary。 */
  compactions?: AgentCompactionRecord[]
  /** @deprecated 旧存档字段，仅 normalizeProjects 读取（折算成 coveredCount 后清除）。
      新代码一律写 coveredCount，不要再读它。 */
  coveredMsgIds?: string[]
}

export interface AgentProject {
  id: string
  title: string
  workspaceDir: string
  expanded: boolean
  sessions: AgentSession[]
  /** 工作区模式（通用 / 编码）。缺省 = 'code'，兼容旧存档；
      通用工作区（CHAT_WORKSPACE_ID）恒为 'chat'。经 normalizeProjects 后一定被写死。 */
  mode?: AgentMode
  systemPrompt?: string      // 自定义系统提示词（按项目）；为空则用默认工具指引
  knowledgeBaseId?: string   // 项目绑定的知识库（Agent 获得 knowledge_search 工具检索库内文档）
}

// ── Agent Code 任务清单（Todo / Task 工具）──
export type AgentTaskStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'cancelled'
  | 'deleted'

export interface AgentTask {
  id: string
  subject: string
  description: string
  status: AgentTaskStatus
  activeForm?: string
  priority?: 'high' | 'medium' | 'low'
  notes?: string
  createdAt: number
  updatedAt: number
}

export interface TodoItem {
  id?: string
  content: string
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled'
  priority?: 'high' | 'medium' | 'low'
  activeForm?: string
}

export interface TodoUpdate {
  id?: string
  content?: string
  description?: string
  status?: 'pending' | 'in_progress' | 'completed' | 'cancelled'
  priority?: 'high' | 'medium' | 'low'
  activeForm?: string
  notes?: string
}

// ── Agent Code 认知地图（codeMapService，主进程 ↔ 渲染层 IPC 载荷）──
// 轻量级代码库认知地图：每文件只存「骨架」（符号签名 + import 清单），不存文件体。

/** 地图中单个符号（函数/类/接口等声明，仅签名级信息） */
export interface CodeMapSymbol {
  name: string
  kind: 'function' | 'class' | 'interface' | 'type' | 'enum' | 'const' | 'var' | 'section'
  line: number          // 1-based 行号
  exported: boolean
  signature?: string    // 声明行原文（截断），供预览定位
}

/** 单文件骨架记录：路径 + 指纹（mtime/size/hash）+ 符号清单 + import 清单 */
export interface CodeMapFileSkeleton {
  relPath: string       // 相对工作区根，统一 '/' 分隔
  lang: string          // 扩展名小写（如 '.ts'）
  size: number
  mtimeMs: number
  hash: string          // 内容 sha1，失效判定以此为准
  symbols: CodeMapSymbol[]
  imports: string[]     // 相对导入解析为地图内 relPath；解析不到则保留原始说明符
}

/** 地图构建状态（codemap-status 查询返回） */
export interface CodeMapStatus {
  workspaceDir: string
  state: 'idle' | 'building' | 'ready' | 'error'
  filesIndexed: number
  totalFiles: number
  symbolCount: number
  builtAt?: number
  fromSnapshot?: boolean  // 本次构建是否命中落盘快照（增量校验而非全量解析）
  error?: string
}

/** 符号查询命中项 */
export interface CodeMapSymbolHit {
  name: string
  kind: CodeMapSymbol['kind']
  relPath: string
  line: number
  signature?: string
}

/** 依赖邻居查询结果（影响域扩散的一跳数据） */
export interface CodeMapNeighbors {
  relPath: string
  dependsOn: string[]   // 正向：该文件 import 的地图内文件
  dependedBy: string[]  // 反向：import 了该文件的地图内文件
}

// ── 代码混合检索（retrievalService，BM25 词法 + 符号精确）──

/** 检索命中的代码块（逻辑单元分块：函数/类方法/模块段） */
export interface CodeSearchHit {
  relPath: string
  startLine: number     // 1-based，含
  endLine: number       // 1-based，含
  symbol: string        // 所属逻辑单元面包屑（符号名 / 模块头 / 分片标记）
  kind: string
  score: number
  snippet: string       // 块首部摘要（截断）
}

/** codesearch-query 返回：status 非 ready 时 results 为空，调用方按降级策略处理 */
export interface CodeSearchResponse {
  status: 'ready' | 'building' | 'no-map'
  results: CodeSearchHit[]
  lowConfidence: boolean   // 置信度低：建议降级到精确通道（Grep）或结构导航
  indexedChunks: number
}

// ── 模型工具（GGUF 检查器 / Token 可视化 / 显存计算器）──

/** GGUF 头部单个 KV 条目；数组类型只保留前若干项预览 + 总长度 */
export interface GgufKvEntry {
  key: string
  type: string
  value: string | number | boolean | null
  arrayLength?: number
  arrayPreview?: (string | number | boolean)[]
}

/** GGUF 头部元数据（便捷字段 + 完整 KV 表 + tensor 类型分布） */
export interface GgufMetadata {
  path: string
  fileSize: number
  version: number
  tensorCount: number
  kvCount: number
  paramCount: number        // 全部 tensor 元素数之和（≈ 参数量）
  architecture?: string
  modelName?: string
  fileTypeName?: string     // 量化类型（如 Q4_K_M）
  contextLength?: number
  blockCount?: number
  headCount?: number
  headCountKv?: number
  embeddingLength?: number
  expertCount?: number
  vocabSize?: number
  chatTemplate?: string
  kv: GgufKvEntry[]
  tensorTypes: { type: string; count: number; params: number }[]
}

/** tokenize-text 返回：服务模式（/tokenize）与二进制模式（llama-tokenize）统一结构 */
export interface TokenizeResult {
  success: boolean
  error?: string
  tokens: { id: number; piece: string }[]
}

/** fit-params 返回：拟合参数 + GPU 显存信息（nvidia-smi 不可用时 gpus 为 null） */
export interface FitParamsResult {
  success: boolean
  error?: string
  fittedArgs?: string       // stdout 末行原文，如 "-c 72448 -ngl -1"
  ctxSize?: number          // 从 fittedArgs 解析的 -c
  gpuLayers?: number        // 从 fittedArgs 解析的 -ngl
  log?: string              // 完整 stderr 日志
}

// ── 本地知识库 RAG（knowledgeService，BM25 关键词检索）──

/** 知识库元信息（列表展示，不含分块正文） */
export interface KnowledgeBaseMeta {
  id: string
  name: string
  createdAt: string
  docCount: number
  chunkCount: number
  /** 用户手写的知识库概括：注入检索工具指引，供模型构造关键词（旧库可能没有） */
  summary?: string
}

/** 知识库内单个文档（knowledge-get 返回） */
export interface KnowledgeDoc {
  id: string
  name: string
  chunkCount: number
  /** 清洗后原文字符数（旧文档导入时可能缺失） */
  chars?: number
  /** 该文档导入时使用的分块方式中文标签（自动分段/标题分块/分隔符/单块/手动划块；旧文档缺失） */
  chunkMode?: string
  /** 用户手写的一句定位（≤60字），供工具二文档卡使用；旧文档缺失 */
  summaryOneLine?: string
  /** 用户手写的 3–8 个查询关键词，供工具二文档卡使用；旧文档缺失 */
  keywords?: string[]
  /** 用户手写的完整概括，工具二按 docId 可选展开，常路径不读；旧文档缺失 */
  fullSummary?: string
}

/** knowledge-doc-content 返回：按块序拼接还原的全文 + 分块结构 */
export interface KnowledgeDocContent {
  name: string
  text: string
  chunkCount: number
  chars: number
  chunks: { ordinal: number; text: string }[]
}

/** knowledge-query 命中的文档段落 */
export interface KnowledgeHit {
  docName: string
  ordinal: number      // 知识库中该块的块号（从 1 开始）
  text: string
  /** 最小匹配（BM25 时从块内容取；向量检索时由相似度取得），用于排序展示 */
  title?: string
  score: number
  /** 命中来源知识库名（跨库合并检索时区分条目归属） */
  kbName?: string
  /** 目录里的块编号（C1、C2…）：工具四按它取全文 */
  chunkId?: string
  /** 来源知识库的固定编号（改名不变） */
  kbId?: string
  /** 库类型，由现有信息派生：项目绑定 / 本机 */
  kbType?: string
  /** 本条实际命中的查询词（tokenize 后），按 idf 降序。
      检索走的是词/二元组匹配，块可能只命中其中一两个词——
      界面据此做高亮与「为什么这条会被搜出来」的解释。 */
  matched?: string[]
  /** 词序吻合度（0-1）：查询里相邻的词在块里也相邻出现的比例。
      BM25 是词袋模型，只看词不看词序，「git commit --amend」和「commit ... commit」
      在它眼里一样；这个值补回词序信息，>0 时界面标「短语命中」。 */
  adjacent?: number
  /** 跨库融合权重（0-1）：命中查询词的 idf 占「全部查询词 idf」的比例，
      再按本库最高分做软衰减。库内 BM25 分依赖本库的 N/df，跨库不可比，
      合并排序时改用它给排名分加权。单库检索时无意义，可缺省。 */
  fusionWeight?: number
  /** 跨库融合后的最终得分（RRF × fusionWeight），由 mergeKbHits 写入。
      原始分保留在 score 里供展示，但跨库排序只看这个——两者不可混用。 */
  fusionScore?: number
}

/** Pi SDK 会话级「思考程度」（与 @earendil-works/pi-agent-core 的 ThinkingLevel 完全一致）。
 * 在主进程 setThinkingLevel 时按模型能力自动 clamp，UI 直接展示全部档位即可。 */
export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export const THINKING_LEVELS: ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

// ── 自定义 /命令（Slash Commands / Prompt Templates）──
// 用户输入以 `/name args` 开头时，会被展开为 template 中的提示词再发送给 Agent。
// template 支持占位符 $ARGUMENTS（替换为命令后的全部参数）；缺省时参数直接追加到模板末尾。
export interface SlashCommand {
  /** 命令名（不含前导 /），如 "commit" */
  name: string
  /** 自动补全与说明中展示的简介 */
  description: string
  /**
   * 命令种类：
   * - 'prompt'（默认）：把模板展开为提示词后发给模型（用户自定义命令均为此类）；
   * - 'action'：renderer 侧直接处理的 UI 动作/状态查询，不发给模型。
   */
  kind?: 'prompt' | 'action'
  /** 展开后的提示词模板（prompt 类使用）；可含 $ARGUMENTS 占位符。action 类留空。 */
  template: string
  /** 内建命令不可被删除/重命名（action 类内建只读，prompt 类内建可被同名自定义覆盖显示） */
  builtin?: boolean
}
