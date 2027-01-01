// pi-agent SDK 桥接层：官方 SDK 设计 —— 用 ModelRuntime.registerProvider 把
// llama-studio 的本地模型端点（OpenAI 兼容）注册为自定义 provider，然后
// createAgentSession({ model, modelRuntime }) 让 pi 内置的 openai-completions
// provider 直连本地端点。不写自定义 provider：推理（thinking_* 事件）、重试、
// 采样参数、max_tokens 兜底等全部由 pi 原生产生。
//
// 注意：pi 系包均为 ESM-only（exports 仅 import 条件），main 构建输出是 CJS，
// 静态 import 会在运行时 require 失败（ERR_PACKAGE_PATH_NOT_EXPORTED），
// 因此运行时依赖全部走动态 import（import() 匹配 import 条件）。
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import type { AgentSession, ModelRuntime, ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { RemoteEndpoint } from '../../../shared/types'
import { guardContext, setTextTokenEstimator, estimateTextTokensTs } from '../../../shared/contextGuard'
import { parseChatTemplateThinking, type EffortMap } from '../../../shared/thinkingLevels'
import { getNativeIndexEngine } from '../../native/indexEngine'
import { recordNativeFallback } from '../nativeContract'

// 上下文守卫 token 估算：pi worker/主进程默认走原生 Rust（UTF-16 直传，算法与 TS 逐位一致），
// 原生不可用或异常时回退 TS；渲染层不加载本模块，仍使用 shared/contextGuard 的 TS 默认实现。
const tokenEstimatorEngine = getNativeIndexEngine()
if (tokenEstimatorEngine?.estimateTextTokens) {
  const nativeEstimate = tokenEstimatorEngine.estimateTextTokens
  setTextTokenEstimator((text: string): number => {
    try {
      return nativeEstimate(text)
    } catch (err) {
      console.warn('[contextGuard] 原生 token 估算异常，回退 TS 实现：', err)
      recordNativeFallback('estimateTextTokens', 'NATIVE_ERROR')
      return estimateTextTokensTs(text)
    }
  }, 'rust')
} else {
  recordNativeFallback('estimateTextTokens', 'ENGINE_UNAVAILABLE')
}

type PiModule = typeof import('@earendil-works/pi-coding-agent')

let piModulePromise: Promise<PiModule> | null = null
function getPi(): Promise<PiModule> {
  if (!piModulePromise) piModulePromise = import('@earendil-works/pi-coding-agent')
  return piModulePromise
}

/** llama-studio 本地模型在 pi ModelRuntime 中的 provider / model id */
export const LLAMA_STUDIO_PROVIDER_ID = 'llama-studio'
export const LLAMA_STUDIO_MODEL_ID = 'local-model'

/** 模型输出上限的兜底值（渲染层未下发时用）。与渲染层 agentConfig.maxOutput 的默认值一致 */
const DEFAULT_MAX_OUTPUT_TOKENS = 4096

export interface PiAgentBridgeOptions {
  /** 返回当前会话绑定的本地模型端口（llama-server 监听端口）；undefined = 无可用模型 */
  getPort: () => number | undefined
  /** 远程端点：填了就取代本机端口，pi 直接按这个 base URL / 协议 / key 发请求 */
  endpoint?: RemoteEndpoint
  /** 会话级采样参数（temperature/top_p 等，作为 model.samplingParams） */
  getExtraBody?: () => Record<string, unknown>
  /** 模型上下文窗口 token 数（供 pi 的 auto-compaction 阈值计算） */
  getContextWindow?: () => number
  /** 本次请求可用的 prompt token 预算（渲染进程按 n_ctx 扣除输出预留与安全余量后算好）。
      <=0 或未提供 = 不启用上下文兜底裁剪。见 shared/contextGuard.ts。 */
  getContextBudget?: () => number
  /** 是否折叠「同文件重复读取」的旧结果（对应渲染层的 ctxImportanceEnabled 开关） */
  contextImportanceFold?: boolean
  /** pi 原生压缩的两个阈值（渲染层按真实 n_ctx 算好传下来）：
      reserveTokens 决定触发线（contextTokens > contextWindow - reserveTokens 时压缩），
      同时是摘要请求的输出上限基数（pi 取 0.8×reserveTokens，再与 model.maxTokens 取小）；
      keepRecentTokens 决定压缩后逐字保留多少。见 shared/types 的 AgentSessionMemory。 */
  getCompactionTokens?: () => { reserveTokens: number; keepRecentTokens: number }
  /** 模型的输出上限（token）。必须与「实际发出的 max_tokens」同口径 —— pi 用它判断
      「回复是不是被上下文挤断了」（isRecoverableLength: output < model.maxTokens），
      命中就压缩 + 重跑该轮。渲染层传项目的 maxOutput（与兜底预算 / chatStream 同一口径）。 */
  getMaxOutputTokens?: () => number
  /** agent 工作目录 */
  cwd: string
  /** pi 配置目录（放 auth.json/models.json；llama-studio 传自己的目录避免污染用户 ~/.pi） */
  agentDir?: string
  /** 要启用的工具名列表（仅列自定义工具，不启用 pi 内置 read/bash/edit/write） */
  toolNames: string[]
  /** 模型支持图像输入时置 true：pi 依据 input 模态决定是否下发工具结果里的图片 */
  vision?: boolean
  /** 追加到 system prompt 的工具使用指导（如计划工具说明） */
  appendSystemPrompt?: string[]
  /** 整段替换 pi 的默认 system prompt（不是追加）。纯聊天模式用它，
      因为 pi 默认提示词里写着「你是 pi 里的编码助手」以及「你还可能有其它自定义工具」——
      不替换的话，即使一个工具都没注册，模型也会以为自己能调工具。 */
  systemPrompt?: string
  /** 不加载 AGENTS.md 等逐级发现的上下文文件（纯聊天模式用，项目规则与普通对话无关） */
  noContextFiles?: boolean
  /** pi 格式的自定义工具定义（由 llama-studio 的工具适配而来） */
  customTools: ToolDefinition[]
  /** 会话创建完成后的回调（注册事件订阅用） */
  onReady?: (session: AgentSession) => void
}

export interface PiAgentBridge {
  session: AgentSession
  dispose: () => void
}

// 全局复用一个 ModelRuntime（认证/模型目录指向 llama-studio 自己的 agentDir，
// 不读用户的 ~/.pi/agent/auth.json、models.json）。端口每次启动变化，
// 每次 createSession 时用 registerProvider 覆盖 baseUrl 即可。
let modelRuntimePromise: Promise<ModelRuntime> | null = null
function getModelRuntime(agentDir: string): Promise<ModelRuntime> {
  if (!modelRuntimePromise) {
    modelRuntimePromise = getPi().then(async (pi) => {
      mkdirSync(agentDir, { recursive: true })
      return pi.ModelRuntime.create({
        authPath: join(agentDir, 'auth.json'),
        modelsPath: join(agentDir, 'models.json'),
        allowModelNetwork: false,
        refreshOnCreate: false
      })
    })
  }
  return modelRuntimePromise
}

/**
 * 预热 pi SDK 运行时：提前加载 pi 系 ESM 模块 + 创建 ModelRuntime，
 * 把首次对话时的一次性初始化成本移出交互路径。全局缓存保证与
 * createPiAgentBridge 共用同一实例；失败静默（后续正常路径会重新初始化）。
 */
export function warmupPiBridge(agentDir: string): Promise<void> {
  return Promise.all([getPi(), getModelRuntime(agentDir)]).then(() => undefined)
}


/**
 * 读取 llama-server 的 /props.chat_template，返回思考档位映射（解析见 shared/thinkingLevels）：
 * 模板支持 reasoning_effort 时给出「档位 → 模板取值」映射；否则 undefined（只发 enable_thinking 开关）。
 * 探测失败/超时一律 undefined，不阻塞会话创建。
 */
async function probeLocalReasoningEffort(port: number): Promise<EffortMap | undefined> {
  try {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 1500)
    let props: { chat_template?: unknown }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/props`, { signal: ctrl.signal })
      if (!res.ok) return undefined
      props = (await res.json()) as { chat_template?: unknown }
    } finally {
      clearTimeout(timer)
    }
    const tpl = typeof props.chat_template === 'string' ? props.chat_template : ''
    return tpl ? parseChatTemplateThinking(tpl).effortMap : undefined
  } catch {
    return undefined
  }
}

export async function createPiAgentBridge(options: PiAgentBridgeOptions): Promise<PiAgentBridge> {
  const { cwd, toolNames, customTools } = options
  const pi = await getPi()
  const agentDir = options.agentDir ?? pi.getAgentDir()
  const port = options.getPort()
  // 远程端点（自定义 base URL + 协议 + key）：给了它就不再看本机端口
  const ep = options.endpoint
  if (!port && !ep) throw new Error('未选择可用模型（既没有运行中的服务，也没有填写端点）')
  const contextWindow = ep?.contextWindow ?? options.getContextWindow?.() ?? 128000
  // 模型输出上限：必须与「实际发出的 max_tokens」同口径。pi 用它判断「回复是不是被
  // 上下文挤断了」—— isRecoverableLength 的条件是 stopReason='length' 且 output 小于
  // model.maxTokens，命中就「压缩 + 重跑该轮」。原先这里硬编码 8192，而实际发出的
  // max_tokens 会被 clampMaxTokensToContext 夹到 ≤8192，于是上下文一过 8192，
  // 任何一次撞上限的回复都被误判成「被上下文挤断」→ 白烧一次摘要请求 + 白跑一轮重试。
  // 与渲染层 maxOutput 对齐后，恢复压缩只在真被夹到时（16k 下 >12288）才触发。
  const maxOutputTokens = Math.max(1, Math.floor(options.getMaxOutputTokens?.() ?? DEFAULT_MAX_OUTPUT_TOKENS))
  const modelId = ep?.modelId?.trim() || LLAMA_STUDIO_MODEL_ID

  const modelRuntime = await getModelRuntime(agentDir)
  // H-11 防御性加固：provider id 带 port 后缀，杜绝未来多会话/多端口时同名覆盖 baseUrl
  // （当前渲染端单活跃会话实际不可达；条目按端口数有界，dispose 不注销可接受）。
  // 远程端点按 base URL 生成后缀，同样只含 [a-z0-9-]，多条远程卡互不覆盖。
  const providerId = ep
    ? `${LLAMA_STUDIO_PROVIDER_ID}-remote-${ep.baseUrl.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase().slice(-48)}`
    : `${LLAMA_STUDIO_PROVIDER_ID}-${port}`
  // supportsUsageInStreaming 是为 llama.cpp / OpenAI 兼容端点特调的（显式发
  // stream_options.include_usage，否则 usage 缺失 → Token 记账失败）。
  // Anthropic 协议的 usage 本来就在 message_start / message_delta 里带回来，不该塞这个开关。
  const openAiStyle = !ep || ep.api !== 'anthropic-messages'
  // 本地模型：探测模板是否支持 reasoning_effort（如 Spark 模板只认 high/low），
  // 支持则把思考档位映射成模板取值随请求下发；不支持则保持只发 enable_thinking 开关。
  const localEffortMap = !ep && port ? await probeLocalReasoningEffort(port) : undefined
  modelRuntime.registerProvider(providerId, {
    name: ep ? ep.baseUrl : 'Llama Studio (Local)',
    baseUrl: ep ? ep.baseUrl : `http://127.0.0.1:${port}/v1`,
    api: ep ? ep.api : 'openai-completions',
    // 本机无鉴权时 'local' 只是让 pi 认为该 provider 已配置
    apiKey: ep?.apiKey?.trim() || 'local',
    models: [
      {
        id: modelId,
        name: ep ? modelId : 'Local Model',
        reasoning: true,
        // 工具结果里的图片（browser_screenshot）只有在该模态被声明时才会发给模型
        input: (ep ? ep.vision === true : options.vision) ? ['text', 'image'] : ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow,
        maxTokens: maxOutputTokens,
        // 本地模型不走顶层 reasoning_effort 字段（llama.cpp 不认，个别严格后端直接 400），
        // 思考控制统一走 chat_template_kwargs：enable_thinking 开关（off → false，其余 → true）；
        // 模板声明了 reasoning_effort 变量时（探测见 probeLocalReasoningEffort），再按
        // thinkingLevelMap 把档位映射成模板取值（thinking.effort）一起下发。
        // 远程端点保留默认 compat，免得误关掉真支持 effort 的服务。
        ...(openAiStyle
          ? {
              compat: {
                supportsUsageInStreaming: true,
                ...(ep
                  ? {}
                  : {
                      supportsReasoningEffort: false,
                      thinkingFormat: 'chat-template' as const,
                      chatTemplateKwargs: {
                        enable_thinking: { $var: 'thinking.enabled' as const },
                        ...(localEffortMap ? { reasoning_effort: { $var: 'thinking.effort' as const } } : {}),
                      },
                    }),
              },
              ...(localEffortMap ? { thinkingLevelMap: localEffortMap } : {}),
            }
          : {}),
        ...(options.getExtraBody ? { samplingParams: options.getExtraBody() } : {})
      }
    ]
  })
  const model = modelRuntime.getModel(providerId, modelId)
  if (!model) throw new Error(`模型注册失败（ModelRuntime 里没有 ${modelId}）`)

  const { DefaultResourceLoader, SessionManager, SettingsManager, createAgentSession } = pi
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    // 注意这两个是不同的东西：systemPrompt 整段替换 pi 的默认提示词，appendSystemPrompt 只追加。
    // 工具描述与「你还可能有其它自定义工具」那句在默认提示词里，只清 appendSystemPrompt 是清不掉的。
    systemPrompt: options.systemPrompt,
    appendSystemPrompt: options.appendSystemPrompt,
    noContextFiles: options.noContextFiles,
    // 不加载任何扩展/技能/提示模板/主题：这些是 pi TUI 的生态（用户 ~/.pi/agent 下的
    // status 等扩展在会话重建后会持有过期 ctx 崩溃，且与 llama-studio 的 UI 无关）。
    // 默认保留 contextFiles（AGENTS.md 逐级发现，对模型理解项目有帮助），
    // 纯聊天模式下由 noContextFiles 关掉。
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true
  })
  await resourceLoader.reload()
  const sessionManager = SessionManager.inMemory(cwd)
  // pi 原生压缩的两个阈值：默认 16384/20000 是按云端大窗口模型定的，本机 GGUF 常见只有
  // 4k-24k 上下文，照默认值要么永不触发、要么一上来把整段历史压成一坨，所以必须按真实
  // n_ctx 显式覆盖（渲染层算好传下来，与 contextGuard 用的预算同一口径）。
  // 取值必须是 ≥0 的整数：SettingsManager 读到非法值会直接抛（settings-manager.js:611/620）。
  const compTokens = options.getCompactionTokens?.()
  const reserveTokens = Math.max(512, Math.floor(compTokens?.reserveTokens ?? 1024))
  const keepRecentTokens = Math.max(600, Math.floor(compTokens?.keepRecentTokens ?? 1500))

  const { session } = await createAgentSession({
    cwd,
    agentDir,
    model,
    modelRuntime,
    // 本地模型：会话初值给 off，之后由渲染层按 UI 档位每轮 setThinkingLevel 覆盖；
    // 请求体里体现为 chat_template_kwargs（enable_thinking 开关 + 模板支持时的 reasoning_effort）。
    thinkingLevel: 'off',
    resourceLoader,
    sessionManager,
    // 打开 pi 的原生 auto-compaction：触发用真实 usage（不是字符估算）、轮末与发 prompt 前
    // 各查一次、溢出还能「省略失败回复 → 压缩 → 重跑该轮」，这些是自研那套没有的。
    // 前提：历史必须走 SessionManager 条目注入（见 manager.ts 的 appendMessage），否则
    // prepareCompaction 只读 getBranch()，对注入的历史完全看不见。
    // 摘要正文与边界由 manager.ts 的 compaction_end 订阅镜像回会话存档（pi 侧是 inMemory，不落盘）。
    // 图片自动缩放仍然是关的：它由 photon（WASM）实现，而 photon_rs_bg.wasm 没随
    // piWorker.mjs 一起打包，loadPhoton 找不到 wasm 只会返回 null，于是 processImage
    // 对任何图片都判 ok:false —— 用户发的图在拼请求体之前就被整体丢弃，模型只看得到
    // 一句「Image omitted」提示。原样透传即可（llama.cpp 官方 webui 也直接发原始字节）。
    settingsManager: SettingsManager.inMemory({
      compaction: { enabled: true, reserveTokens, keepRecentTokens },
      images: { autoResize: false }
    }),
    customTools,
    // 工具白名单：只含 llama-studio 的自研工具名，pi 内置工具
    // （小写 read/bash/edit/write/grep/find/ls）因此不会注册/激活。
    tools: toolNames
  })

  // ── 上下文兜底裁剪（机械、不经 LLM）────────────────────────────────────────
  // 挂 pi 的 transformContext：每次请求都会调，且排在 pi 自己的投影（隐藏声明 /
  // 强制 system prompt）之后、convertToLlm 之前 —— 是「请求体成形前的最后一道门」，
  // 因此这里的判断和实际发出去的字节最接近。
  // 为什么必须在这里而不在渲染进程：一轮 agent 内部可能连打几十个工具结果，那段增长
  // 活在 pi 的会话状态里，渲染进程的历史压缩（condense 只压最近 N 轮之外）够不着；
  // 少了这道门，唯一结局就是 llama-server 400 且本轮丢失。
  const budget = options.getContextBudget?.() ?? 0
  if (budget > 0) {
    const prevTransform = session.agent.transformContext
    session.agent.transformContext = async (messages, signal) => {
      const projected = prevTransform ? await prevTransform(messages, signal) : messages
      return guardContext(projected, budget, options.contextImportanceFold !== false)
    }
  }

  options.onReady?.(session)

  return {
    session,
    dispose: () => {
      try {
        session.dispose()
      } catch {
        /* 忽略重复释放 */
      }
    }
  }
}

export type { AgentSession, ToolDefinition }
