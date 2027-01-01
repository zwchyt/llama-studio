// 原生索引内核（napi-rs）加载器，仅 Windows x64 提供预编译 .node。
// 非 Windows / 原生模块不可用 / ABI 不匹配 / 被环境变量禁用时返回 null，调用方走 TS 回退实现。
// LLAMA_STUDIO_INDEX_BACKEND=ts 强制回退；=rust 强制原生（失败抛错）；LLAMA_STUDIO_NATIVE_INDEX_PATH 指定 .node。
import { createRequire } from 'module'
import { existsSync } from 'fs'
import { join, resolve } from 'path'
import type { CodeMapFileSkeleton, CodeMapNeighbors, CodeMapStatus, CodeMapSymbolHit, CodeSearchHit } from '../../shared/types'

/** 与 native/index-engine/src/lib.rs 的 abi_version() 对齐；不匹配的产物一律拒绝 */
export const NATIVE_INDEX_ABI = 3

export interface NativeKbIndex {
  build(chunks: { docId: string; docName: string; ordinal: number; text: string; title: string }[]): number
  search(query: string, limit: number, docId?: string | null): {
    hits: {
      docName: string
      ordinal: number
      text: string
      title: string
      score: number
      matched: string[]
      adjacent?: number
      fusionWeight: number
    }[]
    lowConfidence: boolean
    suggestedQuery: string
  }
  hasDoc(docId: string): boolean
  chunkCount(): number
  clear(): void
}

export type NativeCodeMapStatus = Omit<CodeMapStatus, 'workspaceDir'>

export interface NativeWorkspaceIndex {
  build(cancelId?: number, onProgress?: NativeProgressCallback): Promise<NativeCodeMapStatus>
  status(): NativeCodeMapStatus
  symbol(name: string, limit?: number): CodeMapSymbolHit[]
  skeleton(relPath: string): CodeMapFileSkeleton | null
  neighbors(relPath: string): CodeMapNeighbors
  invalidate(absPaths: string[]): boolean
  applyChanges(relPaths: string[]): boolean
  persistSnapshot(): void
  removeSnapshot(): void
  searchState(): { built: boolean; building: boolean; indexedChunks: number }
  startSearchBuild(cancelId?: number, onProgress?: NativeProgressCallback): Promise<number>
  resyncSearch(): boolean
  search(query: string, limit: number): { results: CodeSearchHit[]; lowConfidence: boolean }
}
export interface NativeGrepOptions {
  root: string
  pattern: string
  glob?: string
  outputMode?: string
  headLimit?: number
  ignoreCase?: boolean
  context?: number
  showLineNumbers?: boolean
  maxBytes?: number
  timeoutMs?: number
  cancelId?: number
}

export interface NativeGrepResult {
  success: boolean
  content?: string | null
  numFiles?: number | null
  truncated?: boolean | null
  timedOut?: boolean | null
  error?: string | null
  fallback?: boolean | null
  cancelled?: boolean | null
  errorCode?: string | null
}

export interface NativeLogMatch {
  kind: string
  ttftMs?: number | null
  progress?: number | null
  url?: string | null
  json?: string | null
}

export interface NativeLogLineParser {
  push(chunk: string): NativeLogMatch[]
  reset(): void
}

export interface NativeLogEntry { stream: string; text: string }

export interface NativeModelLogStore {
  push(id: string, stream: string, text: string): void
  takePending(id: string): NativeLogEntry[]
  get(id: string): NativeLogEntry[]
  delete(id: string): void
  pendingBytes(id: string): number
  droppedCount?(id: string): number
}

export interface NativeGlobOptions { root: string; pattern: string; limit: number; timeoutMs: number; cancelId?: number }
export interface NativeGlobResult {
  success: boolean
  filenames?: string[] | null
  numFiles?: number | null
  truncated?: boolean | null
  timedOut?: boolean | null
  error?: string | null
  fallback?: boolean | null
  cancelled?: boolean | null
  errorCode?: string | null
}
export interface NativeListDirEntry { name: string; isDir: boolean; fileCount: number; size?: number | null }
export interface NativeListDirResult { success: boolean; entries?: NativeListDirEntry[] | null; error?: string | null; fallback?: boolean | null; errorCode?: string | null }
export interface NativeFlatFileEntry { name: string; path: string; relPath: string }
export interface NativeFlatFilesResult {
  success: boolean
  files?: NativeFlatFileEntry[] | null
  truncated?: boolean | null
  total?: number | null
  error?: string | null
  fallback?: boolean | null
  timedOut?: boolean | null
  cancelled?: boolean | null
  errorCode?: string | null
}
export interface NativePromMetric { name: string; value: number }
export interface NativeFileAnalyze { binary: boolean; encoding: string }
export interface NativeReadContentResult {
  content: string
  encoding: string
  fileExists: boolean
  binary: boolean
  fallback: boolean
  error?: string | null
}
export interface NativeReadHeadResult {
  encoding: string
  fileExists: boolean
  binary: boolean
  fallback: boolean
  error?: string | null
}
export interface NativeWriteFileResult { success: boolean; error?: string | null; errorCode?: string | null }
export interface NativeDeleteResult { success: boolean; message?: string | null; error?: string | null; errorCode?: string | null }
export interface NativeLedgerEntry {
  ts: number
  port?: number | null
  templateId?: string | null
  modelPath?: string | null
  promptTokens?: number | null
  promptDelta?: number | null
  completionTokens?: number | null
}
export interface NativeLedgerRollupRow {
  date: string
  hour: number
  port: number
  templateId?: string | null
  modelPath?: string | null
  requests: number
  promptTokens: number
  completionTokens: number
}
export interface NativeMonthOffset { month: string; offsetMin: number }
export interface NativeLedgerSealResult { changed: boolean; sealed: string[]; rows: number; cleanedShards: number }
export interface NativeLedgerReadResult { entries: NativeLedgerEntry[]; rollup: NativeLedgerRollupRow[] }
export interface NativeLedgerRestoreItem { port: number; modelPath?: string | null; promptTokens: number }
export interface NativeCoalescedFrame { kind: string; text: string }
export interface NativeCoalesceStats { droppedToolArgs: number; droppedToolStats: number; flushes: number }
export interface NativeEventCoalescer {
  pushText(delta: string): void
  pushThinking(delta: string): void
  setToolArgs(payload: string): void
  setToolStat(payload: string): void
  drain(): NativeCoalescedFrame[]
  pendingBytes(): number
  stats(): NativeCoalesceStats
  reset(): void
}
export interface NativeSseEvent {
  kind: string
  text?: string | null
  names?: string[] | null
  promptTokens?: number | null
  completionTokens?: number | null
  decodeTps?: number | null
  finishReason?: string | null
}
export interface NativeSseToolCall { id: string; name: string; arguments: string }
export interface NativeSseFinish { events: NativeSseEvent[]; toolCalls: NativeSseToolCall[] }
export interface NativeChatSseParser {
  push(chunk: string): NativeSseEvent[]
  finish(): NativeSseFinish
  pushSession(chunk: string, now: number): NativeSseEvent[]
  takePendingDelta(): string | null
  pendingLen(): number
  poll(now: number): string
  abort(): void
  isAborted(): boolean
  finishSession(now: number): NativeSseFinish
}
export interface NativeProgressEvent { phase: string; processed: number; total?: number | null }
export type NativeProgressCallback = (e: NativeProgressEvent) => void

export interface NativeIndexEngine {
  abiVersion(): number
  tokenize(text: string): string[]
  chunkText(text: string, optsJson?: string): string[]
  deriveChunkTitle(text: string): string
  /** UTF-16 码元直传版本（避免 UTF-8 转码开销）；旧产物可能没有此导出 */
  chunkTextUtf16?(text: string, optsJson?: string): string[]
  deriveChunkTitleUtf16?(text: string): string
  createKbIndex(): NativeKbIndex
  createWorkspaceIndex(root: string, snapshotDir: string): NativeWorkspaceIndex
  /** Agent Grep 原生内核（libuv 线程池异步执行）；旧产物可能没有此导出 */
  grepSearch?(opts: NativeGrepOptions, onProgress?: NativeProgressCallback): Promise<NativeGrepResult>
  /** 子进程托管（Windows Job Object）与端口探测；旧产物可能没有这些导出 */
  manageProcess?(pid: number): boolean
  terminateProcessTree?(pid: number): boolean
  releaseProcess?(pid: number): void
  terminateAllManaged?(): number
  probePortBindable?(port: number): boolean
  findFreePort?(start: number, maxTries?: number): number
  /** 日志增量行解析 / 模型日志有界存储 / 轨迹异步写入；旧产物可能没有这些导出 */
  LogLineParser?: new (maxLineBytes?: number) => NativeLogLineParser
  ModelLogStore?: new () => NativeModelLogStore
  trajAppend?(root: string, sessionId: string, line: string, maxBytes: number): void
  /** 文件扫描与指标解析；旧产物可能没有这些导出 */
  globSearch?(opts: NativeGlobOptions, onProgress?: NativeProgressCallback): Promise<NativeGlobResult>
  listDir?(root: string, cancelId?: number, onProgress?: NativeProgressCallback): Promise<NativeListDirResult>
  listFlatFiles?(opts: { root: string; maxDepth: number; maxFiles: number; timeoutMs?: number; cancelId?: number }, onProgress?: NativeProgressCallback): Promise<NativeFlatFilesResult>
  parsePrometheusMetrics?(text: string): NativePromMetric[]
  cancelNativeOp?(id: number): boolean
  estimateTextTokens?(text: string): number
  EventCoalescer?: new () => NativeEventCoalescer
  ChatSseParser?: new (idleTimeoutMs?: number, totalTimeoutMs?: number) => NativeChatSseParser
  /** Token 记账聚合内核；旧产物可能没有这些导出 */
  ledgerSeal?(dir: string, keepMonths: string[], monthOffsets: NativeMonthOffset[]): NativeLedgerSealResult
  ledgerRead?(dir: string, keepMonths: string[]): NativeLedgerReadResult
  ledgerRestore?(dir: string): NativeLedgerRestoreItem[]
  ledgerClear?(dir: string): boolean
  /** Agent 文件工具原语；旧产物可能没有这些导出 */
  analyzeBuffer?(buf: Uint8Array): NativeFileAnalyze
  readFileContent?(path: string): NativeReadContentResult
  readFileHead?(path: string, bytes: number): NativeReadHeadResult
  writeFileAtomic?(path: string, content: string): NativeWriteFileResult
  deletePath?(path: string, recursive: boolean): NativeDeleteResult
}

let cached: NativeIndexEngine | null | undefined
let loadError: string | null = null

function nodeRequire(): NodeRequire {
  const base = typeof __filename === 'string' && __filename ? __filename : join(process.cwd(), 'index.js')
  return createRequire(base)
}

function candidatePaths(): string[] {
  const out: string[] = []
  const push = (p: string): void => {
    const abs = resolve(p)
    if (!out.includes(abs)) out.push(abs)
  }
  const envPath = process.env.LLAMA_STUDIO_NATIVE_INDEX_PATH
  if (envPath) push(envPath)

  // 打包态：electron-builder extraResources（from: resources → to: resources）
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (resourcesPath) {
    push(join(resourcesPath, 'resources', 'native', 'llama-studio-index.node'))
    push(join(resourcesPath, 'native', 'llama-studio-index.node'))
  }

  // 开发/测试态：仓库根下的 native/index-engine/
  const dirs = new Set<string>([process.cwd()])
  if (typeof __dirname === 'string' && __dirname) {
    dirs.add(__dirname)
    dirs.add(join(__dirname, '..'))
    dirs.add(join(__dirname, '..', '..'))
    dirs.add(join(__dirname, '..', '..', '..'))
  }
  for (const d of dirs) push(join(d, 'native', 'index-engine', 'llama-studio-index.node'))
  return out
}

function tryLoad(candidate: string): NativeIndexEngine {
  // 动态 require：路径在运行时拼出，避免打包器把 .node 当静态依赖内联
  const mod = nodeRequire()(candidate) as Partial<NativeIndexEngine> | null
  if (!mod || typeof mod.abiVersion !== 'function') throw new Error('产物缺少 napi 导出')
  const abi = mod.abiVersion()
  if (abi !== NATIVE_INDEX_ABI) throw new Error(`ABI 不匹配：产物=${abi}，期望=${NATIVE_INDEX_ABI}`)
  if (
    typeof mod.tokenize !== 'function' ||
    typeof mod.chunkText !== 'function' ||
    typeof mod.deriveChunkTitle !== 'function' ||
    typeof mod.createKbIndex !== 'function' ||
    typeof mod.createWorkspaceIndex !== 'function'
  ) {
    throw new Error('产物导出函数不完整')
  }
  return mod as NativeIndexEngine
}

/** 取原生内核；不可用返回 null（auto/ts 模式）或抛错（rust 强制模式） */
let loggedStatus = false
function logBackendOnce(backend: 'rust' | 'ts', reason: string | null): void {
  if (loggedStatus) return
  loggedStatus = true
  if (backend === 'rust') console.log('[native-index] 后端：rust（生产默认；TS 仅在异常/降级时回退）')
  else console.warn(`[native-index] 后端：ts（降级回退；原因：${reason ?? 'unknown'}）`)
}

/** 当前原生后端状态（供诊断/健康看板；生产默认应为 rust） */
export function getNativeIndexStatus(): { backend: 'rust' | 'ts'; abi: number | null; reason: string | null; env: { backend: string; nativeText: string } } {
  const engine = getNativeIndexEngine()
  return {
    backend: engine ? 'rust' : 'ts',
    abi: engine ? engine.abiVersion() : null,
    reason: engine ? null : loadError,
    env: {
      backend: process.env.LLAMA_STUDIO_INDEX_BACKEND || 'auto',
      nativeText: process.env.LLAMA_STUDIO_NATIVE_TEXT || '',
    },
  }
}

export function getNativeIndexEngine(): NativeIndexEngine | null {
  if (cached !== undefined) return cached
  const backend = (process.env.LLAMA_STUDIO_INDEX_BACKEND || 'auto').toLowerCase()
  if (backend === 'ts') {
    cached = null
    loadError = 'disabled by LLAMA_STUDIO_INDEX_BACKEND=ts'
    logBackendOnce('ts', loadError)
    return null
  }
  if (process.platform !== 'win32') {
    cached = null
    loadError = 'native index is Windows x64 only'
    logBackendOnce('ts', loadError)
    if (backend === 'rust') throw new Error(`[native-index] ${loadError}`)
    return null
  }
  const errors: string[] = []
  for (const candidate of candidatePaths()) {
    if (!existsSync(candidate)) continue
    try {
      const mod = tryLoad(candidate)
      cached = mod
      loadError = null
      logBackendOnce('rust', null)
      return mod
    } catch (err) {
      errors.push(`${candidate}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  if (errors.length === 0) errors.push('未找到 llama-studio-index.node（先运行 node scripts/build-native.mjs）')
  loadError = errors.join(' | ')
  cached = null
  logBackendOnce('ts', loadError)
  if (backend === 'rust') throw new Error(`[native-index] 强制原生模式加载失败：${loadError}`)
  return null
}

export function getNativeIndexLoadError(): string | null {
  return loadError
}

/** 测试/基准用：清掉缓存后按当前环境变量重新加载 */
export function resetNativeIndexEngineForTest(): void {
  cached = undefined
  loadError = null
}
