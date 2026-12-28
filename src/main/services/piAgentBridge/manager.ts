// pi-agent 会话管理器：管理多个 pi bridge 会话的生命周期 + 事件分发。
// 不依赖 Electron（可独立测试）；IPC 注册层（piAgentIpc.ts）只是薄包装。
import { get as httpGet } from 'node:http'
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent'
import type { Message } from '@earendil-works/pi-ai'
import { createPiAgentBridge, type PiAgentBridge } from './index'
import { createMainTools, type MainToolExecutors } from './tools/mainTools'
import { PLAIN_CHAT_TOOL_NAMES as CHAT_TOOL_NAMES } from '../../../shared/types'
import { appendSessionEvent, writeTrajectoryHeader, appendLlmRequest, summarizeLlmRequest, appendUserEntry, appendLlmSystemMessages } from './trajectory'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { ThinkingLevel, TokenUsageEntry, RemoteEndpoint } from '../../../shared/types'
import { PI_TOOL_GUIDANCE, PI_CHART_ROUTING, PI_BOB_ROUTING, PI_FILE_REF_GUIDANCE, PLAIN_CHAT_SYSTEM_PROMPT } from '../../../shared/agentGuidance'

/** llama-studio 会话历史消息（pi 模式注入用，与 shared/types 的 AgentMessage 结构对应） */
export interface PiHistoryMessage {
  role: 'user' | 'assistant'
  content: string
  toolCalls?: Array<{ id: string; name: string; args: string; result?: string }>
  attachments?: Array<{ type: string; dataUrl?: string; content?: string }>
}

export interface PiAgentSessionOptions {
  sessionId: string
  /** 模型端口（llama-server 监听端口；IPC 不能传函数，会话创建时固定）。远程端点卡传 0 */
  port: number
  /** 远程端点：填了就取代 port（见 piAgentBridge/index.ts 的 provider 注册） */
  endpoint?: RemoteEndpoint
  /** agent 工作目录（会同步给 ipc.ts 的 agentWorkspaceRoot，供 Read/Bash 相对路径解析） */
  cwd: string
  /** 模型上下文窗口 token 数（供 pi 的 auto-compaction 阈值计算；默认 128000） */
  contextWindow?: number
  /** 额外自定义工具（pi ToolDefinition 格式） */
  customTools?: ToolDefinition[]
  /** pi 配置目录（默认 <userData>/pi-agent，避免污染用户 ~/.pi） */
  agentDir?: string
  /** 已有会话历史（首次创建时注入 pi session，避免历史丢失） */
  history?: PiHistoryMessage[]
  /** 项目绑定的知识库 id（提供时注册 knowledge_search 工具） */
  knowledgeBaseId?: string
  /** 网络搜索开关（默认开启）。关闭后两个搜索工具都不激活。 */
  searchEnabled?: boolean
  /** 当前模型支持图像输入：声明给 pi 的 input 模态，截图工具才会把 PNG 回灌进上下文 */
  vision?: boolean
  /** 纯聊天模式：不注册任何工具，也不注入任何编码 agent 的提示词，只保留对话本身。
      缺省 = 原来的 agent 模式。要关的提示词有三处，缺一处模型就会以为自己能调工具：
        ① appendSystemPrompt —— 本文件注入的工具 / 图表 / 文件引用指引（约 4.6k tokens）
        ② systemPrompt —— pi 自带的默认提示词，里面写着「你是 pi 里的编码助手」和
           「你还可能有其它自定义工具」；必须整段替换，光清 ① 清不掉它
        ③ contextFiles —— AGENTS.md 等逐级发现的项目规则，普通对话用不上
      工具侧则是 toolNames 传空数组。 */
  plainChat?: boolean
  /** 纯聊天模式下启用的工具名（只认 CHAT_TOOL_NAMES 里那四个，其余一律忽略）。
      与 plainChat 配套：只影响纯聊天模式，工作台模式的工具白名单不受影响。 */
  chatTools?: string[]
  /** 搜索引擎：'bing'（国内版，默认）| 'ddg'（DuckDuckGo）。互斥，同时只激活一个。 */
  searchProvider?: 'ddg' | 'bing'
  /** 项目自定义系统提示词（渲染层「提示词」卡片保存的内容，用户手写） */
  projectSystemPrompt?: string
  /** 本次请求可用的 prompt token 预算（渲染层按 n_ctx 扣掉输出预留与安全余量后算好）。
      >0 时启用发请求前的机械兜底裁剪，见 shared/contextGuard.ts；缺省/<=0 = 不裁剪。
      渲染层来算而不是这里推：n_ctx 的来源（llama-server /props、远程端点手填值）只有
      渲染层拿得全，主进程这边只有创建会话时传下来的那一份。 */
  contextBudget?: number
  /** 兜底裁剪是否折叠「同文件重复读取」的旧结果（渲染层的 ctxImportanceEnabled） */
  contextImportanceFold?: boolean
  /** pi 原生压缩阈值（渲染层按真实 n_ctx 算好；见 piAgentBridge/index.ts 的 settingsManager） */
  compactionReserveTokens?: number
  compactionKeepRecentTokens?: number
  /** 模型输出上限（token）。必须与「实际发出的 max_tokens」同口径 —— pi 用它判断
      「回复是不是被上下文挤断了」，见 piAgentBridge/index.ts 的 getMaxOutputTokens。 */
  maxOutputTokens?: number
  /** 会话事件回调（由 IPC 层转推 renderer） */
  onEvent: (sessionId: string, event: AgentSessionEvent) => void
}

/**
 * 把「用户可编辑的项目级提示词」拼成 appendSystemPrompt 的尾部段落。
 * 内容来自渲染层，主进程只做拼装。与 PI_TOOL_GUIDANCE 那批静态常量分开，
 * 是因为纯聊天模式要清掉编码 agent 指引、但不该连用户自己写的指令一起清掉 ——
 * 用户手写的提示词被静默忽略，正是当初要修的问题之一。
 */
function buildUserPromptSections(opts: PiAgentSessionOptions): string[] {
  const out: string[] = []
  const sys = (opts.projectSystemPrompt || '').trim()
  if (sys) out.push(`## 项目自定义指令\n${sys}`)
  return out
}

export class PiAgentManager {
  private readonly bridges = new Map<string, PiAgentBridge>()
  private readonly executors: MainToolExecutors
  /** 撤销备份存储：toolCallId → 原文件内容（null = 原文件不存在，撤销时删除） */
  private readonly undoStore = new Map<string, { path: string; content: string | null }>()
  /** 会话 → 模型端口（Token 记账用） */
  private readonly ports = new Map<string, number>()
  /** 会话 → 远程端点：没有本机端口可依据时，记账按 baseUrl + 模型名归属 */
  private readonly endpoints = new Map<string, RemoteEndpoint>()
  /** 会话 → 注入历史的条目映射：pi 条目 id ⇒ 它来自第几条 llama-studio 历史消息（+ 注入总条数）。
      pi 的压缩边界 firstKeptEntryId 是条目 id，只有经这张表才能换算成渲染层认得的
      coveredCount（渲染层的消息数组没有 pi 条目概念）。 */
  private readonly seeds = new Map<string, { byEntryId: Map<string, number>; total: number }>()
  /** 工具白名单（pi 只激活这些工具） */
  private readonly toolNames: string[]

  constructor(
    executors: MainToolExecutors,
    toolNames: string[] = [
      'get_datetime', 'Read', 'Bash', 'Write', 'Edit', 'Glob', 'Grep', 'Ripgrep', 'ListDir', 'Delete',
      'TodoWrite', 'TaskGet', 'TaskList',
      'AskUserQuestion', 'Reflect', 'CodeSearch', 'AnalyzeDir', 'web_search', 'fetch_webpage',
      // 浏览器预览：只显示页面与截图，不做网页操作
      'browser_show', 'browser_screenshot',
      // 查看工作区里的图片文件（与 browser_screenshot 同一条图片回灌通道）
      'view_image',
      // 知识库两工具：pi 的 tools 参数是「激活名单」——customTools 只进定义池，
      // 名字不在名单里的自定义工具不会出现在发给模型的请求里（实测 llm_request 验证）
      'knowledge_list', 'knowledge_overview', 'knowledge_search', 'knowledge_read',
      // Bob 3D 建模工具（主进程执行，路径限制在工作区内）
      'bob_spec', 'bob_eval', 'bob_render', 'bob_live'
    ]
  ) {
    // 撤销备份由 manager 统一管理（注入 recordUndo/undo 到工具执行器）
    this.executors = {
      ...executors,
      recordUndo: (toolCallId, filePath, content) => {
        // 上限 200 条（FIFO，Map 首键即最旧）：条目含原文件全文，防长期会话无界累积
        if (this.undoStore.size >= 200) {
          const oldest = this.undoStore.keys().next().value
          if (oldest !== undefined) this.undoStore.delete(oldest)
        }
        this.undoStore.set(toolCallId, { path: filePath, content })
      },
      removeUndo: (toolCallId) => {
        this.undoStore.delete(toolCallId)
      },
      undo: async (toolCallId) => {
        const entry = this.undoStore.get(toolCallId)
        if (!entry) return { success: false, error: '备份不存在（可能已撤销或会话已重建）' }
        try {
          if (entry.content === null) {
            const del = await executors.deletePath(entry.path, true)
            if (!del.success) return { success: false, error: `删除失败：${del.error}` }
          } else {
            const wr = await executors.writeFile(entry.path, entry.content)
            if (!wr.success) return { success: false, error: `写回失败：${wr.error}` }
          }
          this.undoStore.delete(toolCallId)
          return { success: true, path: entry.path }
        } catch (e) {
          return { success: false, error: e instanceof Error ? e.message : String(e) }
        }
      }
    }
    this.toolNames = toolNames
  }

  /** 撤销一次工具修改（pi 模式工具卡片的"撤销"按钮） */
  async undo(toolCallId: string): Promise<{ success: boolean; path?: string; error?: string }> {
    return this.executors.undo(toolCallId)
  }

  get sessionIds(): string[] {
    return [...this.bridges.keys()]
  }

  async createSession(opts: PiAgentSessionOptions): Promise<void> {
    if (this.bridges.has(opts.sessionId)) this.disposeSession(opts.sessionId)
    this.ports.set(opts.sessionId, opts.port)
    if (opts.endpoint) this.endpoints.set(opts.sessionId, opts.endpoint)
    else this.endpoints.delete(opts.sessionId)
    // 纯聊天：默认工具与提示词一起关（见 PiAgentSessionOptions.plainChat 的说明）。
    // chatTools 允许按需开启原生聊天那四个工具，但默认是空 = 纯对话。
    // 关掉工具时 web_search 那套互斥白名单、知识库工具、自定义工具都不会被激活，
    // 所以下面仍照常创建 customTools——pi 的 tools 是「激活名单」，
    // 名字不在名单里的工具只进定义池、不会出现在发给模型的请求里。
    const plainChat = opts.plainChat === true
    // 网络搜索：互斥白名单（同时只激活一个引擎；关闭则都不激活）
    const baseToolNames = this.toolNames.filter(
      n => n !== 'web_search' && n !== 'web_search_bing'
    )
    const searchEnabled = opts.searchEnabled !== false
    const searchProvider = opts.searchProvider || 'bing'
    const searchToolNames = searchEnabled
      ? [searchProvider === 'bing' ? 'web_search_bing' : 'web_search']
      : []
    const effectiveToolNames = plainChat
      // 纯聊天模式：只认原生聊天那四个工具，且默认全关（chatTools 缺省 = 空）。
      // 搜索工具名要按 provider 映射成实际注册名（web_search_bing / web_search），
      // 与下面 agent 模式的处理保持一致；其余三个直接按名字取。
      ? (() => {
        const want = new Set(opts.chatTools ?? [])
        const out = this.toolNames.filter(n => (CHAT_TOOL_NAMES as readonly string[]).includes(n) && n !== 'web_search' && want.has(n))
        // 知识库是「列表 → 概括 → 检索 → 读块」一条链：检索的返回会指引模型用读块工具取
        // 其它条目正文，而列表与概括是检索前的两步，四个必须一起激活，链路才不会断在半路。
        if (want.has('knowledge_search')) out.push('knowledge_list', 'knowledge_overview', 'knowledge_read')
        // 搜索工具只看全局搜索开关（searchEnabled），**不**看 chatTools。
        // 原因：界面上「联网搜索」那一项的开关状态与点击行为都接在全局 searchEnabled 上
        // （见 useAgentUiState.toggleChatTool 的 web_search 分支：它只翻转全局开关，
        // 从不写进 chatTools）。所以 chatTools 里永远不会有 'web_search' —— 一旦这里
        // 要求 want.has('web_search')，通用模式下的搜索工具就永远激活不了，而顶栏
        // 「工具」菜单却显示它是「已开启」，属于 UI 与行为不一致。
        // 打开/关闭搜索时 toggleChatTool 会 dispose 当前 pi 会话，下一轮按新的
        // searchEnabled 重建，所以这里读实时值即可、不需要额外的重建信号。
        if (searchEnabled) out.push(searchProvider === 'bing' ? 'web_search_bing' : 'web_search')
        return out
      })()
      : [...baseToolNames, ...searchToolNames]

    const mainTools = await createMainTools(this.executors, {
      sessionId: opts.sessionId.replace(/^pi-/, ''),
      workspaceDir: opts.cwd,
      knowledgeBaseId: opts.knowledgeBaseId,
      knowledgeBases: await this.executors.listKb(),
      vision: opts.vision === true
    })
    // 纯聊天模式不走「列表→概括」：由代码层预置默认检索范围，模型直接检索也不会被拒绝。
    // 有项目绑定库时只查它，没绑定时查本机全部库；编码模式仍由模型按四步选库。
    if (plainChat && (opts.chatTools ?? []).includes('knowledge_search')) {
      // 预置只是兜底：进程间调用失败时会话仍要照常建起来，模型还能走四步选库。
      await this.executors.knowledgeToolCall('_knowledge_init', {
        _sessionId: opts.sessionId.replace(/^pi-/, ''),
        kbIds: opts.knowledgeBaseId ? [opts.knowledgeBaseId] : []
      }).catch(() => '')
    }
    // 追加进 system prompt 的两批内容分开算：
    //   codingGuidance —— 静态的编码 agent 指引，纯聊天模式必须清掉（见 plainChat 说明）
    //   userPromptSections —— 用户可编辑的项目指令，两种模式都追加。它不是「编码 agent
    //     指引」，纯聊天模式没有理由吞掉用户自己写的东西；此前这段没有送达模型，
    //     用户在界面上编辑保存后毫无效果。
    const codingGuidance = plainChat
      ? []
      : [...PI_TOOL_GUIDANCE, ...PI_CHART_ROUTING, ...PI_BOB_ROUTING, ...PI_FILE_REF_GUIDANCE]
    const userPromptSections = buildUserPromptSections(opts)
    const bridge = await createPiAgentBridge({
      getPort: () => opts.port,
      endpoint: opts.endpoint,
      getContextWindow: () => opts.contextWindow ?? 128000,
      getContextBudget: () => opts.contextBudget ?? 0,
      contextImportanceFold: opts.contextImportanceFold,
      getCompactionTokens: () => ({
        reserveTokens: opts.compactionReserveTokens ?? 1024,
        keepRecentTokens: opts.compactionKeepRecentTokens ?? 1500
      }),
      getMaxOutputTokens: () => opts.maxOutputTokens ?? 4096,
      cwd: opts.cwd,
      agentDir: opts.agentDir,
      systemPrompt: plainChat ? PLAIN_CHAT_SYSTEM_PROMPT : undefined,
      noContextFiles: plainChat,
      appendSystemPrompt: [...codingGuidance, ...userPromptSections],
      toolNames: effectiveToolNames,
      vision: opts.vision === true,
      customTools: [...mainTools, ...(opts.customTools ?? [])]
    })
    // 注入已有会话历史（llama-studio AgentMessage → pi Message）
    // 必须走 SessionManager 追加条目，不能直接赋 agent.state.messages：pi 在构造会话时
    // 无条件装了 prepareRequest 包装（agent-session.js:193 → 427-433），每次请求都用
    // SessionManager 的投影覆盖 request.context.messages —— 只写进 state 的历史压根发不出去，
    // 且 _refreshFinalizedContext()（:564）会在压缩 / 边界提交等多个时机把 state 重置回投影。
    // 同一份条目分支还是压缩的唯一数据源（prepareCompaction 只读 getBranch()，:2434），
    // 所以这里改的既是「切回旧会话失忆」的修复，也是启用 pi 原生压缩的前提。
    // appendMessage 不发 message_start/end 事件，不会惊动 UI；顺序即 parent 链，
    // id / timestamp 由 SessionManager 生成，inMemory 会话也不需要 header。
    if (opts.history && opts.history.length > 0) {
      const sm = bridge.session.sessionManager
      const byEntryId = new Map<string, number>()
      for (const { message, index } of convertHistory(opts.history)) byEntryId.set(sm.appendMessage(message), index)
      this.seeds.set(opts.sessionId, { byEntryId, total: opts.history.length })
      bridge.session.refreshContext()
    } else {
      this.seeds.delete(opts.sessionId)
    }
    bridge.session.subscribe((event) => {
      // 轨迹台账：全量事件流落盘（旁路观测，失败静默，不影响主流程）
      appendSessionEvent(opts.sessionId, event)
      // Token 记账：pi 每轮 LLM 响应结束（turn_end 携带 message.usage）时入账。
      // pi 模式不经过 chat-completion-stream（原入账点在 ipc.ts 聊天流 handler），
      // 必须在此补记，否则导航栏 Token 统计永远只有旧模型（legacy/ChatView）的记录。
      if (event.type === 'turn_end' && event.message?.role === 'assistant') {
        void this.recordUsage(opts.sessionId, event.message.usage)
        // 远程端点（Strata 等）没有 /slots + /metrics 可轮询：用本轮 usage 换算上下文占用，
        // 让上下文统计面板能显示已用 prompt tokens（input + cacheRead + cacheWrite）
        if (opts.endpoint) {
          const u = event.message.usage as { input?: number; cacheRead?: number; cacheWrite?: number; output?: number } | undefined
          const cacheTok = (u?.cacheRead ?? 0) + (u?.cacheWrite ?? 0)
          const promptTok = (u?.input ?? 0) + cacheTok
          const m: Record<string, number> = {}
          if (promptTok > 0) m.nPromptTokens = promptTok
          if (cacheTok > 0) m.nPromptTokensCache = cacheTok
          if (typeof u?.output === 'number' && u.output > 0) m.nDecoded = u.output
          if (Object.keys(m).length > 0) emitProviderMetrics(m)
        }
      }
      // pi 压缩结果镜像：把 firstKeptEntryId 换算成渲染层的 coveredCount 一并转发下去。
      // 为什么非要镜像：pi 侧用的是 SessionManager.inMemory（不落盘），而渲染层在切会话、
      // 重新生成、续写这些流程里都会重建 pi 会话并重放历史；没有这份镜像，每次重建都得
      // 从头把整段历史重新压一遍，压缩成果等于永远只在单个会话生命周期内有效。
      if (event.type === 'compaction_end') {
        const rec = this.seeds.get(opts.sessionId)
        const firstKept = (event as { result?: { firstKeptEntryId?: string } }).result?.firstKeptEntryId
        // 边界落在注入历史之外（= 本轮新产生的条目）⇒ 注入的那些全被压进摘要了
        const lsCoveredCount = rec ? (firstKept ? rec.byEntryId.get(firstKept) ?? rec.total : rec.total) : 0
        opts.onEvent(opts.sessionId, { ...event, lsCoveredCount } as unknown as AgentSessionEvent)
        return
      }
      opts.onEvent(opts.sessionId, event)
    })
    // Provider 流事件观测：Strata 等非 llama-server 引擎没有 /metrics 可轮询，
    // 生成速度随 SSE chunk 的 timings.predicted_per_second 返回。若引擎只在末帧带
    // timings，流式期间先用输出字符数估算实时速度，末帧到达后用引擎实测值覆盖。
    const est = { start: 0, ascii: 0, cjk: 0, lastEmit: 0, gotTimings: false }
    const emitProviderMetrics = (m: Record<string, number>): void => {
      try {
        opts.onEvent(opts.sessionId, { type: 'provider_metrics', ...m } as unknown as AgentSessionEvent)
      } catch { /* 旁路观测失败不影响请求 */ }
    }
    const countDelta = (s: unknown): void => {
      if (typeof s !== 'string' || !s) return
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i)
        if (c < 0x80) est.ascii++
        else if (c >= 0x4e00 && c <= 0x9fff) est.cjk++
        else est.ascii += 0.5
      }
    }
    // 轨迹台账（阶段 2）：LLM 请求快照 —— 包装而非覆盖 Agent.onPayload，
    // 保留 pi 内部可能已注册的钩子；每次发往模型的完整请求体被瘦身后落盘。
    const prevOnPayload = bridge.session.agent.onPayload
    bridge.session.agent.onPayload = (payload, model) => {
      // 每次 LLM 请求重置流式估算状态（一轮 agent 可能连打多次模型）
      est.start = 0; est.ascii = 0; est.cjk = 0; est.lastEmit = 0; est.gotTimings = false
      try {
        if (payload && typeof payload === 'object') {
          appendLlmRequest(opts.sessionId, summarizeLlmRequest(payload))
          // 台账补记「系统信息」：pi 不为 system/developer 消息发事件，从首次请求体
          // 提取落盘（内部防重，每会话仅一次），否则轨迹里看不到系统提示词来源。
          appendLlmSystemMessages(opts.sessionId, (payload as { messages?: unknown }).messages)
        }
      } catch {
        /* 快照失败静默：旁路观测不影响请求 */
      }
      return prevOnPayload?.(payload, model)
    }
    const prevStreamEvent = bridge.session.agent.onProviderStreamEvent
    bridge.session.agent.onProviderStreamEvent = async (data, model) => {
      try {
        const chunk = data as {
          timings?: Record<string, unknown>
          choices?: Array<{ delta?: Record<string, unknown>; finish_reason?: string | null }>
        }
        const now = Date.now()
        const finished = chunk?.choices?.some(c => !!c.finish_reason) ?? false
        const t = chunk?.timings
        if (t && typeof t === 'object') {
          const out: Record<string, number> = {}
          const tps = Number(t.predicted_per_second)
          const pps = Number(t.prompt_per_second)
          const predN = Number(t.predicted_n)
          const promptN = Number(t.prompt_n)
          const cacheN = Number(t.cache_n)
          if (Number.isFinite(tps) && tps > 0) out.decodeTokS = tps
          if (Number.isFinite(pps) && pps > 0) out.prefillTokS = pps
          if (Number.isFinite(predN) && predN >= 0) out.nDecoded = Math.floor(predN)
          // Strata 的 prompt_n 只是本次实际读取的 token（不含缓存命中 cache_n），上下文总量要相加
          if (Number.isFinite(promptN) && promptN >= 0) out.nPromptTokens = Math.floor(promptN) + (Number.isFinite(cacheN) && cacheN > 0 ? Math.floor(cacheN) : 0)
          if (Number.isFinite(cacheN) && cacheN >= 0) out.nPromptTokensCache = Math.floor(cacheN)
          // 引擎实测值必须送达：末帧 / 首次到达时无条件发，中间帧才做节流。
          // 只有拿到真正的 decode 速度才停掉字符数估算，避免估算值盖掉引擎实测。
          if (Object.keys(out).length && (finished || !est.gotTimings || now - est.lastEmit >= 150)) {
            if (typeof out.decodeTokS === 'number') est.gotTimings = true
            est.lastEmit = now
            emitProviderMetrics(out)
          }
        }
        const delta = chunk?.choices?.[0]?.delta
        if (delta) {
          countDelta(delta.content)
          countDelta(delta.reasoning_content)
          countDelta(delta.reasoning)
          countDelta(delta.reasoning_text)
          if (!est.start && (est.ascii || est.cjk)) est.start = now
          // 引擎末帧才给 timings 时，流式期间用字符数估算 t/s；实测值到达后停估。
          // 仅远程端点需要：本机 llama-server 已有 /metrics 轮询提供准确速率。
          if (opts.endpoint && !est.gotTimings && est.start && now - est.lastEmit >= 250) {
            const elapsed = (now - est.start) / 1000
            const tokens = Math.ceil(est.ascii * 0.3 + est.cjk * 1.6)
            if (elapsed > 0.3 && tokens > 0) {
              est.lastEmit = now
              emitProviderMetrics({ decodeTokS: tokens / elapsed })
            }
          }
        }
      } catch { /* 观测失败不影响推理 */ }
      return prevStreamEvent?.(data, model)
    }
    this.bridges.set(opts.sessionId, bridge)
    // 会话创建头信息（轨迹台账元数据：复现问题时的环境上下文）
    writeTrajectoryHeader(opts.sessionId, {
      cwd: opts.cwd,
      port: opts.port,
      contextWindow: opts.contextWindow ?? 128000,
      // 记录模型实际可见的全部工具名：pi 内置白名单 + 自研 customTools（诊断「模型
      // 为什么不用某工具」时的第一手证据）
      tools: [...effectiveToolNames, ...mainTools.map(t => t.name)],
      // 必须与实际下发的内容一致（含用户三段），否则轨迹台账里的字符数会低报，
      // 排查「提示词为什么这么长」时给出错误线索
      systemPromptChars: [...codingGuidance, ...userPromptSections].join('\n\n').length,
      historyCount: opts.history?.length ?? 0
    })
  }

  /** pi 请求结束入账：usage（pi 格式 input/output）→ tokenLedger（llama-studio 记账簿） */
  private async recordUsage(sessionId: string, usage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } | undefined): Promise<void> {
    if (!usage || typeof usage.input !== 'number' || typeof usage.output !== 'number') return
    if (usage.input < 0 || usage.output < 0) return
    const port = this.ports.get(sessionId)
    const ep = this.endpoints.get(sessionId)
    // 远程端点没有端口可依据，但账必须记（归属用 baseUrl + 模型名）。在这里早退一次，
    // 就是静默断账 —— 与当初 pi 搬进 utilityProcess 那次同症状。
    if (!port && !ep) return
    const info = port ? await this.executors.getPortModelInfo(port) : undefined
    const base: TokenUsageEntry = {
      ts: Date.now(),
      port: port ?? 0,
      templateId: info?.templateId,
      modelPath: ep ? `${ep.baseUrl}${ep.modelId ? ` · ${ep.modelId}` : ''}` : (info?.modelPath ?? null),
      // pi-ai 的 input 已扣掉缓存命中的 cacheRead/cacheWrite：入账要加回来才是完整 prompt 用量
      promptTokens: (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0),
      completionTokens: usage.output
    }
    if (ep) {
      void this.executors.appendTokenUsage(base).catch(() => { /* 入账失败不阻断请求 */ })
      return
    }
    // 模型名优先从 llama.cpp 的 /props 接口实时获取（返回实际加载的 model_path，
    // 用户切换模型/进程残留/端口复用时依然准确），失败回退启动参数登记值。
    // 异步入账，不阻塞事件流。
    void fetchModelPathFromProps(port as number).then((p) => {
      // 入账动作本身回主进程做：tokenLedger 的目录注入与 promptDelta 累计表只在主进程有，
      // worker 内 ledgerDir 为空，本地 append 会被直接丢弃（曾导致 pi 模式 token 统计全丢）。
      void this.executors.appendTokenUsage(p ? { ...base, modelPath: p } : base).catch(() => { /* 入账失败不阻断请求 */ })
    })
  }

  async prompt(sessionId: string, text: string, images?: Array<{ type: 'image'; data: string; mimeType: string }>): Promise<void> {
    const bridge = this.getBridge(sessionId)
    const cwd = bridge.session.sessionManager.getCwd()
    await this.executors.setAgentWorkspace(cwd)
    appendUserEntry(sessionId, text, images?.length)
    await bridge.session.prompt(text, images && images.length > 0 ? { images } : undefined)
  }

  /** 流式中途插话：当前 assistant turn 结束后、下一 LLM 调用前注入。 */
  async steer(sessionId: string, text: string, images?: Array<{ type: 'image'; data: string; mimeType: string }>): Promise<void> {
    const bridge = this.getBridge(sessionId)
    appendUserEntry(sessionId, text, images?.length)
    await bridge.session.steer(text, images && images.length > 0 ? images : undefined)
  }

  /** 追加：仅当 agent 本应停止（idle）时再运行。 */
  async followUp(sessionId: string, text: string, images?: Array<{ type: 'image'; data: string; mimeType: string }>): Promise<void> {
    const bridge = this.getBridge(sessionId)
    appendUserEntry(sessionId, text, images?.length)
    await bridge.session.followUp(text, images && images.length > 0 ? images : undefined)
  }

  /** 清空 steer/followUp 队列（停止时调用，避免 abort 后自动续跑）。 */
  async clearQueue(sessionId: string): Promise<void> {
    const bridge = this.getBridge(sessionId)
    await bridge.session.clearQueue()
  }

  async abort(sessionId: string): Promise<void> {
    const bridge = this.getBridge(sessionId)
    await bridge.session.abort()
  }

  /** 动态设置会话级思考程度（发送前调用；会按当前模型能力自动 clamp）。
      返回 clamp 后的实际生效档，供渲染层纠正 UI（如 max/xhigh 无映射时会被降成 high）。 */
  setThinkingLevel(sessionId: string, level: ThinkingLevel): ThinkingLevel {
    const bridge = this.getBridge(sessionId)
    bridge.session.setThinkingLevel(level)
    return bridge.session.thinkingLevel
  }

  /** 手动压缩：直连 pi 的 session.compact()。
      它在没有可压缩内容时会抛错（"Already compacted" / "Nothing to compact (session too small)"），
      这里转成 { success:false, error } 回给渲染层，别让它变成未捕获拒绝。
      压缩成功时 pi 会照常发 compaction_end，上面的订阅会把边界换算成 lsCoveredCount 一并带下去，
      所以渲染层的 session.memory 由那条事件更新，不依赖本方法的返回值。 */
  async compactSession(sessionId: string, customInstructions?: string): Promise<{ success: boolean; summary?: string; error?: string }> {
    try {
      const res = await this.getBridge(sessionId).session.compact(customInstructions)
      return { success: true, summary: res.summary }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  }

  disposeSession(sessionId: string): void {
    const bridge = this.bridges.get(sessionId)
    if (!bridge) return
    bridge.dispose()
    this.bridges.delete(sessionId)
    this.ports.delete(sessionId)
    this.endpoints.delete(sessionId)
    this.seeds.delete(sessionId)
  }

  disposeAll(): void {
    for (const id of [...this.bridges.keys()]) this.disposeSession(id)
  }

  private getBridge(sessionId: string): PiAgentBridge {
    const bridge = this.bridges.get(sessionId)
    if (!bridge) throw new Error(`pi-agent 会话不存在: ${sessionId}`)
    return bridge
  }
}

// ── 历史消息转换：llama-studio AgentMessage → pi Message ──
// pi 的 AgentMessage 即 pi-ai 的 Message（UserMessage | AssistantMessage | ToolResultMessage）
import { LLAMA_STUDIO_MODEL_ID, LLAMA_STUDIO_PROVIDER_ID } from './index'

const ZERO_USAGE = {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
}

/** 转换后的历史消息 + 它来自第几条 llama-studio 消息（下标用于把 pi 的压缩边界换算回渲染层） */
interface SeededMessage { message: Message; index: number }

function convertHistory(history: PiHistoryMessage[]): SeededMessage[] {
  const out: SeededMessage[] = []
  // 历史回流前剥离思考链：持久化的 content 含 <think>…</think> 原文（UI 渲染依赖），
  // 但回注给模型会让它重复看到自己旧的思考过程，污染上下文（与 legacy stripThinkForApi 一致）。
  // 长标签 <thinking> 同样要剥（部分模型模板用它）：只认 <think> 会让这类模型的历史每轮白占上下文。
  // 规则与渲染层 utils/text.ts 保持一致；两处不能互相 import（主进程/渲染层分属不同 tsconfig 工程）。
  const stripThink = (s: string): string =>
    s.replace(/<think(?:ing)?(?:\s[^>]*)?>[\s\S]*?<\/(?:think(?:ing)?)>/gi, '')
      .replace(/<think(?:ing)?(?:\s[^>]*)?>[\s\S]*$/i, '')
      .trim()
  for (let hi = 0; hi < history.length; hi++) {
    const m = history[hi]!
    const ts = Date.now()
    if (m.role === 'user') {
      const images = (m.attachments ?? [])
        .filter((a) => a.type === 'image' && a.dataUrl)
        .map((a) => {
          const mime = /^data:([^;,]+)/.exec(a.dataUrl!)?.[1] ?? 'image/png'
          const base64 = a.dataUrl!.split(',')[1] ?? ''
          return { type: 'image' as const, data: base64, mimeType: mime }
        })
      out.push({
        index: hi,
        message: {
          role: 'user',
          content: images.length > 0 ? [{ type: 'text', text: m.content }, ...images] : m.content,
          timestamp: ts
        } as Message
      })
    } else {
      const toolCalls = (m.toolCalls ?? []).map((tc) => ({
        type: 'toolCall' as const,
        id: tc.id,
        name: tc.name,
        arguments: safeParseArgs(tc.args)
      }))
      out.push({
        index: hi,
        message: {
          role: 'assistant',
          content: [...(m.content ? [{ type: 'text' as const, text: stripThink(m.content) }] : []), ...toolCalls],
          api: 'openai-completions',
          provider: LLAMA_STUDIO_PROVIDER_ID,
          model: LLAMA_STUDIO_MODEL_ID,
          usage: ZERO_USAGE,
          stopReason: toolCalls.length > 0 ? 'toolUse' : 'stop',
          timestamp: ts
        } as Message
      })
      for (const tc of m.toolCalls ?? []) {
        // 没有结果的调用也必须补一条 toolResult：带 toolCall 的 assistant 后面缺配对结果，
        // OpenAI 兼容端点会直接 400。空串同样不行——对模型零信息量，会被读成「成功但无输出」。
        const missing = tc.result == null
        out.push({
          index: hi,
          message: {
            role: 'toolResult',
            toolCallId: tc.id,
            toolName: tc.name,
            content: [{
              type: 'text',
              text: missing
                ? JSON.stringify({ error: '该工具调用未实际执行（生成被中止或熔断），无结果。' })
                : tc.result
            }],
            isError: missing,
            timestamp: Date.now()
          } as Message
        })
      }
    }
  }
  return out
}

function safeParseArgs(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

// ── 模型名获取：llama.cpp /props 返回实际加载的 model_path ──
// 比 run-model 启动参数登记（portModelInfos）更可靠：用户切换模型、进程残留、
// 端口复用等情况下依然返回 llama.cpp 真正加载的模型文件。
function fetchModelPathFromProps(port: number, timeoutMs = 800): Promise<string | null> {
  return new Promise((resolve) => {
    const req = httpGet(`http://127.0.0.1:${port}/props`, (res) => {
      let body = ''
      res.on('error', () => resolve(null)) // 连接中断时 IncomingMessage 会发 error，无监听器会成未捕获异常
      res.on('data', (c) => { body += c })
      res.on('end', () => {
        try {
          const j = JSON.parse(body)
          resolve(typeof j.model_path === 'string' && j.model_path ? j.model_path : null)
        } catch {
          resolve(null)
        }
      })
    })
    req.setTimeout(timeoutMs, () => { req.destroy(); resolve(null) })
    req.on('error', () => resolve(null))
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// utility process 模式：工具执行器经 RPC 回主进程执行（pi SDK 在 worker 里，
// 文件/搜索/知识库等真正动磁盘与内部服务的逻辑仍在主进程，行为与原先一致）。
// createWorkerExecutors 只组装一个 MainToolExecutors，每个方法把 (方法名, 参数)
// 通过 callTool 发给主进程，等 tool-result 回包后 resolve。
// ─────────────────────────────────────────────────────────────────────────────
export type WorkerToolCaller = <T = unknown>(name: string, args: unknown[]) => Promise<T>
export type WorkerToolEventCaller = <T = unknown>(event: Record<string, unknown>) => Promise<T>

export function createWorkerExecutors(
  callTool: WorkerToolCaller,
  callToolEvent: WorkerToolEventCaller
): MainToolExecutors {
  // callTool 返回 Promise<unknown>；这里按 MainToolExecutors 各方法的返回类型逐个断言。
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const c = callTool as (name: string, args: unknown[]) => any
  return {
    readFile: (filePath, opts) => c('readFile', [filePath, opts]),
    writeFile: (filePath, content) => c('writeFile', [filePath, content]),
    glob: (opts) => c('glob', [opts]),
    listDir: (dirPath) => c('listDir', [dirPath]),
    grep: (opts) => c('grep', [opts]),
    ripgrep: (opts) => c('ripgrep', [opts]),
    deletePath: (path, recursive) => c('deletePath', [path, recursive]),
    todoWrite: (sessionId, input) => c('todoWrite', [sessionId, input]),
    taskGet: (sessionId, taskId) => c('taskGet', [sessionId, taskId]),
    taskList: (sessionId) => c('taskList', [sessionId]),
    codesearchQuery: (dir, query, limit) => c('codesearchQuery', [dir, query, limit]),
    webSearch: (query) => c('webSearch', [query]),
    webSearchBing: (query) => c('webSearchBing', [query]),
    fetchWebpage: (url) => c('fetchWebpage', [url]),
    knowledgeQuery: (kbId, query, limit) => c('knowledgeQuery', [kbId, query, limit]),
    knowledgeRead: (kbId, refs) => c('knowledgeRead', [kbId, refs]),
    describeKb: (kbId) => c('describeKb', [kbId]),
    listKb: () => c('listKb', []),
    knowledgeToolCall: (name, args) => c('knowledgeToolCall', [name, args]),
    getPortModelInfo: (port) => c('getPortModelInfo', [port]),
    appendTokenUsage: (entry) => c('appendTokenUsage', [entry]),
    setAgentWorkspace: (cwd) => c('setAgentWorkspace', [cwd]),
    // 浏览器预览与截图：真正执行在主进程（面板导航 / webview guest 截图）
    browserShow: (input) => c('browserShow', [input]),
    browserCapture: (opts) => c('browserCapture', [opts]),
    // view_image：读工作区图片 → base64。真正实现（magic bytes 校验 / 工作区边界 / 大小上限）
    // 在主进程 ipc.ts 的 handleReadImage 里。此存根必须与 ipcExecutors 的 readImage 成对存在：
    // 少一个，worker 里 exec.readImage 就是 undefined，工具会直接返回「图片读取未启用」。
    readImage: (filePath) => c('readImage', [filePath]),
    // Bob 3D 工具：worker 存根，实际执行在主进程 bobService
    bobSpec: (topic) => c('bobSpec', [topic]),
    bobEval: (workspaceDir, input) => c('bobEval', [workspaceDir, input]),
    bobRender: (workspaceDir, input) => c('bobRender', [workspaceDir, input]),
    bobLive: (workspaceDir, input) => c('bobLive', [workspaceDir, input]),
    // ask/approve 走独立通道：需要主进程弹窗等用户输入，可能长时间挂起
    askUser: (questions) => callToolEvent<string>({ type: 'ask', questions }),
    approve: (toolName, args) => callToolEvent<boolean>({ type: 'approve', toolName, args }),
    // recordUndo/removeUndo/undo 由 PiAgentManager 构造时在 worker 内包装（撤销备份存 worker 本地即可）
    recordUndo: () => { },
    removeUndo: () => { },
    undo: async () => ({ success: false, error: '撤销未启用' })
  }
}
