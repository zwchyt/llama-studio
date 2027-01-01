import { ipcMain, dialog, shell, BrowserWindow, net, nativeImage } from 'electron'
import https from 'https'
import {
  existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync,
  unlinkSync, createWriteStream, statSync, rmdirSync, renameSync, rmSync, cpSync, watch, promises as fsPromises,
  createReadStream, copyFileSync, openSync, readSync, closeSync, realpathSync
} from 'fs'
import * as readline from 'readline'
import { join, extname, basename, dirname, resolve, sep, relative, isAbsolute } from 'path'
import { spawn, execSync, spawnSync, ChildProcess } from 'child_process'
import { tmpdir, freemem, totalmem, cpus } from 'os'
import iconv from 'iconv-lite'
import { rgPath } from '@vscode/ripgrep'
import extractZip from 'extract-zip'
import yauzl from 'yauzl'
import http from 'http'
import { app } from 'electron'
import { randomUUID, createHash } from 'crypto'
import type * as ptyNs from 'node-pty'
import type { AgentProject, AgentSession, AgentMessage, AgentTask, TodoUpdate, AgentTaskStatus, EngineKind, ReleaseInfo, SdCudartMarker, SdCudartStatus, SdCudartUpstream, EndpointProbe, EndpointAttachResult, ProbeTarget, RemoteEndpoint, ModelEndpoint, EndpointApi, ServerPropsResult } from '../shared/types'
import { CHAT_WORKSPACE_ID } from '../shared/types'
import { registerCodeMapIpc, disposeCodeMaps, deleteSnapshotForWorkspace } from './services/codeMapService'
import { registerRetrievalIpc, disposeIndexForWorkspace } from './services/retrievalService'
import { readGgufMeta } from './services/ggufReader'
import { registerKnowledgeIpc } from './services/knowledgeService'
import { synthesizeEdgeTts, listEdgeVoices } from './services/edgeTts'
import { renderD2Svg } from './services/d2Service'
import { bobSpec, bobEval, bobRender, type BobEvalInput, type BobRenderInput } from './services/bobService'
import { initTokenLedger, appendTokenUsage, readTokenUsage, clearTokenUsage, sealOldMonths } from './tokenLedger'
import { diagnoseModelFailure } from './diagnose'
import { confineRead, validateUrlAsync } from './ipc-helpers/security'
import { runPool } from './ipc-helpers/pool'
import { GLOB_GREP_IGNORE_DIRS, loadGitignorePatterns, isGitignored, globToRegExp, TYPE_GLOB_MAP, isSensitiveName, handleGrepCore, SENSITIVE_FILES, DEFAULT_MAX_CHARS_PER_LINE, trimLine } from './services/agentSearch'
import { registerProcess, killProcessTreeAsync, terminateAllProcesses } from './services/processManager'
import { isPortBindable, findBindablePort } from './services/portProbe'
import { createLogParser } from './services/logParser'
import { createModelLogStore } from './services/modelLogStore'
import { getNativeIndexEngine, getNativeIndexStatus } from './native/indexEngine'
import { recordNativeFallback, getNativeFallbackStats } from './services/nativeContract'

let ptyModule: typeof ptyNs | null = null
async function getPty(): Promise<typeof ptyNs> {
  if (!ptyModule) ptyModule = await import('node-pty')
  return ptyModule
}

// ── 内部 handler 导出桥（供 pi-agent bridge 等 main 内部模块直调，
//    避免重复实现路径解析/沙箱/后台任务等安全逻辑）──
export interface IpcInternalHandlers {
  handleReadFile: (
    filePath: string,
    opts?: { maxBytes?: number; offset?: number; limit?: number; raw?: boolean }
  ) => Promise<{
    success: boolean
    content?: string
    lines?: number
    totalLines?: number
    startLine?: number
    truncated?: boolean
    error?: string
    errorType?: string
    fileSize?: number
    suggestedCommand?: string
  }>
  handleSetAgentWorkspace: (dir: string) => { success: boolean }
  /** 查询端口当前加载的模型信息（模板 id + 模型文件路径；Token 记账用） */
  getPortModelInfo: (port: number) => { templateId: string; modelPath: string | null } | undefined
  /** Agent 浏览器截图落盘（PNG 缓冲区 → chatimg:// 引用），供主进程截图服务调用 */
  handleSaveBrowserScreenshot: (png: Buffer) => { ref?: string; error?: string }
  /** 把模型给的路径解析成工作区内的 HTML 文件绝对路径（浏览器预览用；圈死在工作区内） */
  handleResolvePreviewFile: (raw: string) => { path?: string; error?: string }
  /** 工具用：把工作区里的一张图片读成 base64（view_image 工具）。
   *  只放行图片（扩展名 + magic bytes 双重校验），强制工作区边界，并限制单张大小。 */
  handleReadImage?: (raw: string) => { ok: true; base64: string; mimeType: string; bytes: number; path: string } | { ok: false; error: string }
  /** Bob 3D 工具（bob_spec / bob_eval / bob_render）：主进程执行，工作区沙箱 */
  handleBobSpec?: (topic?: string) => Promise<{ ok: boolean; text: string }>
  handleBobEval?: (workspaceDir: string, input: BobEvalInput) => Promise<{ ok: boolean; text: string }>
  handleBobRender?: (workspaceDir: string, input: BobRenderInput) => Promise<{ ok: boolean; text: string; imageBase64?: string }>
  /** Bob 3D：启动/停止 bob-live 实时预览（agent 的 bob_live 工具） */
  handleBobLive?: (workspaceDir: string, input: { path: string; stop?: boolean }) => Promise<{ ok: boolean; url?: string; error?: string }>
  /** 把预览自定义协议（app://）里的路径解析成工作区内的真实文件绝对路径。
   *  预览 iframe 走 about:srcdoc，file:// 会被 Chromium 拦，资源改由主进程经该协议提供；
   *  越界 / 不存在 / 非文件一律返回 null，范围与 Read/Write 工具同一套判定。 */
  resolvePreviewAsset: (urlPath: string) => string | null
  handleWriteFile: (filePath: string, content: string) => Promise<{ success: boolean; error?: string }>
  handleGlob: (opts: { pattern: string; path: string; limit?: number }) => Promise<{
    success: boolean
    filenames?: string[]
    numFiles?: number
    truncated?: boolean
    timedOut?: boolean
    error?: string
  }>
  handleListDir: (dirPath: string) => Promise<{
    success: boolean
    entries?: { name: string; isDir: boolean; fileCount: number; size?: number }[]
    truncated?: boolean
    total?: number
    error?: string
  }>
  handleGrep: (opts: {
    pattern: string
    path: string
    glob?: string
    output_mode?: string
    head_limit?: number
    '-i'?: boolean
    context?: number
    '-n'?: boolean
    type?: string
    timeout_seconds?: number
  }) => Promise<{ success: boolean; content?: string; numFiles?: number; truncated?: boolean; timedOut?: boolean; error?: string }>
  handleRipgrep: (opts: {
    pattern: string
    path: string
    glob?: string
    output_mode?: string
    head_limit?: number
    '-i'?: boolean
    context?: number
    '-n'?: boolean
    type?: string
    timeout_seconds?: number
  }) => Promise<{ success: boolean; content?: string; numFiles?: number; truncated?: boolean; timedOut?: boolean; error?: string }>
  handleDeletePath: (targetPath: string, recursive: boolean) => Promise<{ success: boolean; message?: string; error?: string }>
  handleAgentTodoWrite: (sessionId: string, input: { merge: boolean; todos: TodoUpdate[] }) => Promise<{ success: boolean; tasks?: AgentTask[]; error?: string }>
  handleAgentTaskGet: (sessionId: string, taskId: string) => Promise<{ success: boolean; task?: AgentTask; error?: string }>
  handleAgentTaskList: (sessionId: string) => Promise<{ success: boolean; tasks: AgentTask[] }>
  handleWebSearch: (query: string) => Promise<string>
  handleWebSearchBing: (query: string) => Promise<string>
  handleFetchWebpage: (url: string) => Promise<string>
}
export const ipcInternal: Partial<IpcInternalHandlers> = {}

function countExtractedFiles(dir: string, depth = 0): number {
  if (depth > 64) return 0 // 防恶意 zip 数千层嵌套目录导致栈溢出
  let count = 0
  const entries = readdirSync(dir, { withFileTypes: true })
  for (const e of entries) {
    const p = join(dir, e.name)
    if (e.isDirectory()) count += countExtractedFiles(p, depth + 1)
    else count++
  }
  return count
}

// 若目录中只有一个子目录且没有其他条目（zip 内顶层目录包裹，如 TensorSharp 发布包），
// 把该子目录的内容上移一层，保证可执行文件直接位于后端版本目录下。
// 循环执行直到不再可拍平（处理多层包裹目录），单文件失败跳过继续，已拍平部分不受影响
function flattenSingleRoot(dir: string): void {
  for (let guard = 0; guard < 16; guard++) {
    let entries: string[] = []
    try { entries = readdirSync(dir) } catch { return }
    if (entries.length !== 1) return
    const only = join(dir, entries[0])
    let isDir = false
    try { isDir = statSync(only).isDirectory() } catch { return }
    if (!isDir) return
    let movedAll = true
    for (const e of readdirSync(only)) {
      try { renameSync(join(only, e), join(dir, e)) } catch { movedAll = false }
    }
    try { rmdirSync(only) } catch { }
    if (!movedAll) return
  }
}

// 在目录树内（有限深度）查找任一目标文件名，用于校验解压出的后端主程序是否齐全
function findAnyFile(dir: string, names: string[], maxDepth = 4): boolean {
  const wanted = new Set(names.map(n => n.toLowerCase()))
  const walk = (d: string, depth: number): boolean => {
    if (depth > maxDepth) return false
    let entries: string[] = []
    try { entries = readdirSync(d) } catch { return false }
    for (const e of entries) {
      if (wanted.has(e.toLowerCase())) return true
      const p = join(d, e)
      try { if (statSync(p).isDirectory() && walk(p, depth + 1)) return true } catch { continue }
    }
    return false
  }
  return walk(dir, 0)
}

// 后端主程序候选名（先按已知服务名精确匹配，再兜底取首个 .exe）。
// 提到模块级作用域：注册表构建、后台轻量校验、run-model 兜底三处共用同一套查找策略。
// TensorSharp 发布包内主程序为 TensorSharp.Server.Host(.exe)（.NET 宿主），
// 旧命名 TensorSharp.Server 一并保留，避免历史目录无法识别。
const TENSORSHARP_EXE_NAMES = ['TensorSharp.Server.Host.exe', 'TensorSharp.Server.Host', 'TensorSharp.Server.exe', 'TensorSharp.Server']
const BACKEND_EXE_NAMES = process.platform === 'win32'
  ? ['llama-server.exe', 'llama-server', 'main.exe', 'main', 'server.exe', 'server', 'llama-cli.exe', ...TENSORSHARP_EXE_NAMES, 'sd-server.exe', 'sd-server', 'audiocpp_server.exe', 'audiocpp_server', 'audiocpp_cli.exe', 'audiocpp_cli', 'basalt.exe', 'basalt']
  : ['llama-server', 'main', 'server', ...TENSORSHARP_EXE_NAMES, 'sd-server', 'audiocpp_server', 'audiocpp_cli', 'basalt']
// 解压后完整性校验用的候选名（跨平台全集，含扩展名与无扩展名两种写法），
// 与 BACKEND_EXE_NAMES 共用 TENSORSHARP_EXE_NAMES，防止两处清单再次漂移导致「解压成功却判定包不完整」
const EXTRACT_CHECK_EXE_NAMES = [
  'llama-server.exe', 'llama-server', 'main.exe', 'main', 'server.exe', 'server', 'llama-cli.exe',
  ...TENSORSHARP_EXE_NAMES,
  'sd-server.exe', 'sd-server', 'audiocpp_server.exe', 'audiocpp_server', 'audiocpp_cli.exe', 'audiocpp_cli',
  'basalt.exe', 'basalt',
]
// 在单个后端目录内查找可执行文件（有限深度递归，跳过 createdump.exe）。
// 返回相对 basePath 的路径；未找到返回 null。
async function findBackendExecutable(dir: string, depth = 0): Promise<string | null> {
  if (depth > 2) return null
  type Entry = { name: string; isDirectory(): boolean }
  let files: Entry[] = []
  try { files = (await fsPromises.readdir(dir, { withFileTypes: true })) as unknown as Entry[] } catch { return null }
  for (const n of BACKEND_EXE_NAMES) {
    const found = files.find(f => !f.isDirectory() && f.name.toLowerCase() === n)
    if (found) return found.name
  }
  if (process.platform === 'win32') {
    const exeFiles = files.filter(f => !f.isDirectory() && f.name.toLowerCase().endsWith('.exe') && f.name.toLowerCase() !== 'createdump.exe')
    if (exeFiles.length > 0) return exeFiles[0].name
  }
  const subdirs = files.filter(f => f.isDirectory())
  if (subdirs.length === 0) return null
  const results: (string | null)[] = new Array(subdirs.length)
  // 有界并发池（动态共享队列）：子目录探测是纯 I/O 等待，并发 2 路即可重叠；
  // 宽度刻意压低 —— 该探测发生在启动热路径上，避免与首屏其它 I/O 抢 libuv 线程池。
  await runPool(subdirs, async (sub, idx) => {
    const found = await findBackendExecutable(join(dir, sub.name), depth + 1)
    if (found) results[idx] = join(sub.name, found)
  }, 2)
  return results.find(r => r) ?? null
}

// ── stable-diffusion.cpp CUDA 运行时（cudart / cublas）安装记录 ──
// 主引擎包（sd-master-*-bin-win-cuda12-x64.zip）不含 CUDA 运行库，需把 cudart-*.zip 里的
// dll 合并进引擎目录。该包与主引擎解耦：上游只在发新版时重新上传，
// 因此「本地是否过期」必须看上游，不能只看 dll 是否存在 ——
// 只看存在性的话，一旦装过就永远认为已就绪，上游更新后再也无法触发重新下载。
const SD_REPO = 'leejet/stable-diffusion.cpp'
const SD_CUDART_MARKER = '.cudart-install.json'
// 是否把「仓库默认分支最新提交时间」也当作过期判据。
// 默认 false：cudart 包只在发版时重新上传，按提交时间判断会导致上游每次提交都提示重新下载
// （单次约百 MB 流量）。需要更激进的跟随策略时置为 true。
const SD_CUDART_TRACK_COMMITS = false
function cudartMarkerPath(dir: string): string {
  return join(dir, SD_CUDART_MARKER)
}
function readCudartMarker(dir: string): SdCudartMarker | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(cudartMarkerPath(dir), 'utf-8'))
    return typeof parsed === 'object' && parsed !== null ? parsed as SdCudartMarker : null
  } catch { return null }
}
function writeCudartMarker(dir: string, marker: SdCudartMarker): void {
  try { writeFileSync(cudartMarkerPath(dir), JSON.stringify(marker, null, 2), 'utf-8') }
  catch (e) { console.error('写入 CUDA 运行时安装记录失败', e) }
}
// ISO 时间串 → 毫秒；无法解析返回 null。
// 上游缺字段时必须返回 null 而不是 0/NaN，否则会被误判成「已过期」而触发无谓的重新下载。
function isoToMs(iso?: string | null): number | null {
  if (!iso) return null
  const t = Date.parse(iso)
  return Number.isFinite(t) ? t : null
}

interface TerminalSession {
  id: string
  ownerKey: string | null
  pty: ptyNs.IPty
  cols: number
  rows: number
  cwd: string
  shell: string
  title: string
  pendingData: string[]
  flushTimer: NodeJS.Timeout | null
  paused: boolean
  oscBuf?: string
  replay: string
}
const sessions = new Map<string, TerminalSession>()
const sessionsByOwner = new Map<string, string>()

const terminalSend = (channel: string, payload: unknown): void => {
  BrowserWindow.getAllWindows().forEach(w => { if (!w.isDestroyed()) w.webContents.send(channel, payload) })
}

function flushTerminalData(id: string): void {
  const s = sessions.get(id)
  if (!s) return
  s.flushTimer = null
  if (s.pendingData.length === 0) return
  const merged = s.pendingData.join('')
  s.pendingData = []
  const buf = Buffer.from(merged, 'utf-8')
  const MAX_CHUNK = 128 * 1024
  for (let i = 0; i < buf.length; i += MAX_CHUNK) {
    const chunk = buf.slice(i, i + MAX_CHUNK).toString('utf-8')
    terminalSend('terminal:data', { id, data: chunk })
  }
  if (s.paused) {
    try { s.pty.resume() } catch { }
    s.paused = false
  }
}

interface HfModelRaw {
  id: string
  author?: string
  downloads?: number
  likes?: number
  tags?: string[]
  lastModified?: string
}
interface HfFileRaw { type: string; path: string; size?: number }
type ModelFileInfo = { name: string; path: string; size: number; folder: string; external: boolean; tts?: boolean; ocr?: boolean; asr?: boolean; sdRole?: 'model' | 'vae' | 'llm' }
interface GpuInfo {
  name: string
  temperatureGpu: number | null
  utilizationGpu: number | null
  memoryUsed: number | null
  memoryTotal: number | null
  powerDraw: number | null
  /** 功耗上限（W）——面板上功耗进度条的分母 */
  powerLimit: number | null
  /* 设备面板细项：见 EXT_GPU_QUERY；老驱动不支持时全为 null */
  fanPct: number | null
  clockCoreMhz: number | null
  clockMemMhz: number | null
  memoryBusPct: number | null
  memoryTempC: number | null
  pcieGen: number | null
  pcieWidth: number | null
}
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 30000 })
function hasErrnoCode(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err
}
interface BackendCommand { arg?: string; short?: string; type?: string }
interface BackendCategory { commands?: BackendCommand[] }
interface BackendSchema { categories?: BackendCategory[] }
function isBackendSchema(v: unknown): v is BackendSchema {
  return typeof v === 'object' && v !== null && 'categories' in v
}
const LLAMA_CPP_EXE_NAMES = new Set(['llama-server', 'llama-server.exe', 'main', 'main.exe', 'server', 'server.exe', 'llama-cli', 'llama-cli.exe'])
// stable-diffusion.cpp 的可执行文件（sd-server = HTTP 推理服务，sd-cli = 单次命令行生成）
const SD_CPP_EXE_NAMES = new Set(['sd-server', 'sd-server.exe', 'sd-cli', 'sd-cli.exe', 'sd-convert', 'sd-convert.exe'])
// audio.cpp 的可执行文件（audiocpp_server = HTTP 服务（自带 WebUI），audiocpp_cli = 命令行推理）
const AUDIO_CPP_EXE_NAMES = new Set(['audiocpp_server', 'audiocpp_server.exe', 'audiocpp_cli', 'audiocpp_cli.exe'])
// 安装时写入后端目录的引擎类型标记（如 unsloth）：它的仓库名 / exe 与官方 llama.cpp 相同，
// 版本目录名也不含 unsloth，注册表一旦被重扫或重建就会丢失显式类型，只能靠目录内标记兜底
const ENGINE_KIND_MARKER = '.engine-kind'
const KNOWN_ENGINE_KINDS: ReadonlySet<string> = new Set<string>([
  'llamacpp', 'tensorsharp', 'turboquant', 'beellama', 'sdcpp', 'audiocpp', 'basalt', 'unsloth'
])
function readEngineKindMarker(dirPath: string): EngineKind | undefined {
  try {
    const v = readFileSync(join(dirPath, ENGINE_KIND_MARKER), 'utf-8').trim()
    if (KNOWN_ENGINE_KINDS.has(v)) return v as EngineKind
  } catch { /* 无标记文件 */ }
  return undefined
}
// backend/ 下的目录名统一以引擎名开头，便于直接区分（llamacpp- / tensorsharp- / …）
const ENGINE_DIR_PREFIXES: Record<Exclude<EngineKind, 'other'>, string> = {
  llamacpp: 'llamacpp',
  tensorsharp: 'tensorsharp',
  turboquant: 'turboquant',
  beellama: 'beellama',
  sdcpp: 'sdcpp',
  audiocpp: 'audiocpp',
  basalt: 'basalt',
  unsloth: 'unsloth',
}
/** 新安装时使用的后端目录名：<引擎名>-<版本>，其余（如 Bob）保持原名 */
function backendDirName(version: string, assetName: string, kind?: EngineKind): string {
  if (kind === 'other') return version
  const n = assetName.toLowerCase()
  const k: Exclude<EngineKind, 'other'> = kind ?? (
    n.includes('tensorsharp') ? 'tensorsharp'
    : n.includes('turboquant') ? 'turboquant'
    : n.includes('beellama') ? 'beellama'
    : n.includes('audiocpp') || n.includes('audio.cpp') ? 'audiocpp'
    : n.startsWith('sd-') || n.includes('stable-diffusion') ? 'sdcpp'
    : n.startsWith('basalt-') ? 'basalt'
    : /^b\d{3,6}-.*app-/.test(version) ? 'unsloth'
    : 'llamacpp'
  )
  return `${ENGINE_DIR_PREFIXES[k]}-${version}`
}
// 按可执行文件名 + 后端目录名推断后端引擎类型：
// TensorSharp.Server.Host.exe → 'tensorsharp'；llama.cpp 分支（目录名含 turboquant / beellama）→ 对应分支；
// sd-server/sd-cli → 'sdcpp'；audiocpp_server/cli 或目录名含 audiocpp → 'audiocpp'；llama.cpp 系列 → 'llamacpp'
function detectEngineKind(exe: string | null, dirHint = '', kindHint?: EngineKind, dirPath?: string): EngineKind {
  // 安装时由渲染层按仓库显式指定：unsloth 的仓库名与 exe 都和官方 llama.cpp 相同，
  // 版本目录名也不含 unsloth，只能靠显式类型避免被误判成 llamacpp
  if (kindHint && kindHint !== 'other') return kindHint
  // 目录内标记优先于名字推断（重启 / 重扫 / 注册表损坏后仍能认出 unsloth）
  if (dirPath) {
    const marked = readEngineKindMarker(dirPath)
    if (marked) return marked
  }
  const n = basename(exe ?? '').toLowerCase()
  const dir = dirHint.toLowerCase()
  // 目录名以引擎名开头时优先按前缀识别（兼容无 .engine-kind 标记的旧/重命名目录）
  for (const [prefix, kind] of Object.entries(ENGINE_DIR_PREFIXES)) {
    if (new RegExp(`(^|[\\\\/])${prefix}-`).test(dir)) return kind as EngineKind
  }
  if (n.includes('tensorsharp')) return 'tensorsharp'
  // basalt 主程序在 bin/ 下，名为 basalt（Windows 为 basalt.exe）
  if (n === 'basalt' || n === 'basalt.exe' || dir.includes('basalt')) return 'basalt'
  // llama.cpp 分支的后端目录名来自发布资产（如 turboquant-plus-tqp-v… / beellama-v0.4.2-…）
  if (dir.includes('turboquant')) return 'turboquant'
  if (dir.includes('beellama')) return 'beellama'
  // unsloth 版本目录名 = tag + 资产名：b13729-mix-2232914-app-b13729-...-windows-x64-cuda13-portable
  // （旧资产为 b12588-app-windows-...）；以构建号开头并带 -app- 资产前缀，与官方 llama.cpp 的 b4379-llama-b4379-bin-… 区分
  if (/^b\d{3,6}-.*app-/.test(dir)) return 'unsloth'
  if (SD_CPP_EXE_NAMES.has(n) || n.startsWith('sd-')) return 'sdcpp'
  if (AUDIO_CPP_EXE_NAMES.has(n) || n.includes('audiocpp')) return 'audiocpp'
  if (LLAMA_CPP_EXE_NAMES.has(n)) return 'llamacpp'
  return 'other'
}
// 合并「历史注册表类型」与「当前目录重新推断结果」：
// 更具体的推断（非 other / 非泛化的 llamacpp）优先用于纠正旧误判；
// 推断只得到 llamacpp/other 时保留已有显式类型（如安装时写入但尚无标记文件的 unsloth）
function refineEngineKind(current: EngineKind | undefined, exe: string | null, dirName: string, dirPath: string): EngineKind {
  const detected = detectEngineKind(exe, dirName, undefined, dirPath)
  if (detected !== 'other' && detected !== 'llamacpp') return detected
  if (current && current !== 'other') return current
  return detected
}
const APP_ROOT = app.isPackaged ? join(app.getPath('userData')) : join(process.cwd())
const MODELS_DIR = join(APP_ROOT, 'models')
const TEMPLATES_DIR = join(APP_ROOT, 'templates')
const BACKEND_DIR = join(APP_ROOT, 'backend')
const CHATS_DIR = join(APP_ROOT, 'chats')
// chats/ 按「数据性质」分三层，避免三类数据平铺一层、只能靠命名约定（_ 前缀 / .jsonl 后缀）区分：
//   sessions/  会话实体（每个 <uuid>.json）—— 唯一可枚举的一类数据，listChatSessions 直接全取
//   assets/    会话产出的二进制/文档产物（images/、pdf_exports/），只被「打开」，不被解析
//   state/     跨会话的辅助状态，同样每项一个目录（token-usage/、imagegen-history/），删会话不影响
const CHAT_SESSIONS_DIR = join(CHATS_DIR, 'sessions')
const CHAT_ASSETS_DIR = join(CHATS_DIR, 'assets')
const CHAT_STATE_DIR = join(CHATS_DIR, 'state')
// state/ 下同样「每项一个目录」，避免目录与散文件混在一层：
//   state/token-usage/       记账簿（按月分片 + _rollup.json）
//   state/imagegen-history/  图像生成历史（history.json）
const CHAT_IMAGEGEN_DIR = join(CHAT_STATE_DIR, 'imagegen-history')
const CHAT_TEMPLATES_DIR = join(APP_ROOT, 'chat-templates')
const SETTINGS_PATH = join(APP_ROOT, 'settings.json')
// 图表测试页（Mermaid / Recharts / SVG / Infographic / D2 / ECharts / Vega-Lite）的预设数据：外置到项目根目录的 chart-presets/ 目录，
// 一个预设一个「原生格式」文件，内容即最终渲染内容，不需要任何转义或包装：
//   chart-presets/mermaid/      *.mmd  *.mermaid  *.txt  → Mermaid DSL
//   chart-presets/recharts/     *.json                   → Recharts ChartSpec JSON
//   chart-presets/svg/          *.svg  *.xml             → SVG 源码
//   chart-presets/infographic/  *.txt  *.info            → AntV Infographic DSL
//   chart-presets/d2/           *.d2   *.txt             → D2 源码
//   chart-presets/echarts/      *.json                   → ECharts Option JSON
//   chart-presets/vegalite/     *.json                   → Vega-Lite spec JSON
// 按钮标题 = 文件名（去扩展名；可选的前缀 "01-" / "01_" 只用于排序，不显示）
const CHART_PRESETS_DIR = join(APP_ROOT, 'chart-presets')
const CHART_PRESET_GROUPS = ['mermaid', 'recharts', 'svg', 'infographic', 'd2', 'echarts', 'vegalite'] as const
const CHART_PRESET_EXT: Record<typeof CHART_PRESET_GROUPS[number], readonly string[]> = {
  mermaid: ['.mmd', '.mermaid', '.txt'],
  recharts: ['.json'],
  svg: ['.svg', '.xml'],
  infographic: ['.txt', '.info'],
  d2: ['.d2', '.txt'],
  echarts: ['.json'],
  vegalite: ['.json'],
}
const CHART_PRESET_LABEL: Record<typeof CHART_PRESET_GROUPS[number], string> = {
  mermaid: 'Mermaid DSL',
  recharts: 'Recharts ChartSpec',
  svg: 'SVG',
  infographic: 'Infographic DSL',
  d2: 'D2 DSL',
  echarts: 'ECharts Option',
  vegalite: 'Vega-Lite spec',
}
/** 单项搬移：目标已存在则不动；rename 失败（跨设备/被占用）回退「复制 + 删除」 */
function moveInto(from: string, to: string): void {
  if (!existsSync(from) || existsSync(to)) return
  mkdirSync(dirname(to), { recursive: true })
  try { renameSync(from, to); return } catch { /* 落到下面的回退 */ }
  try { cpSync(from, to, { recursive: true }); rmSync(from, { recursive: true, force: true }) } catch { /* 留给下次启动 */ }
}

/**
 * 目录搬移。目标目录已存在时（上次迁移中途失败、目录已被建出）**逐个搬子项**，
 * 否则旧内容会因「目标已存在」被整体跳过、永远留在原地。
 */
function moveDirContents(from: string, to: string): void {
  if (!existsSync(from)) return
  if (!existsSync(to)) { moveInto(from, to); return }
  mkdirSync(to, { recursive: true })
  for (const child of readdirSync(from)) moveInto(join(from, child), join(to, child))
  try { if (readdirSync(from).length === 0) rmSync(from, { recursive: true, force: true }) } catch { /* 非空则留着 */ }
}

/**
 * 旧版 chats/ 是平铺的：会话 <uuid>.json 与 _token-usage.jsonl、imagegen-history.json、
 * images/、pdf_exports/ 全混在一层，只能靠命名约定区分类型。这里一次性搬到三层结构。
 * 幂等：可重复执行；任一步失败都不阻断启动（旧文件留在原地，下次启动重试）。
 */
function migrateChatsLayout(): void {
  // 产物目录：整目录搬（内容可能已经存在，用 moveDirContents 合并）
  moveDirContents(join(CHATS_DIR, 'images'), join(CHAT_ASSETS_DIR, 'images'))
  moveDirContents(join(CHATS_DIR, 'pdf_exports'), join(CHAT_ASSETS_DIR, 'pdf_exports'))
  // 辅助状态文件：单项搬（imagegen 历史最终要落进 state/imagegen-history/）
  moveInto(join(CHATS_DIR, '_token-usage.jsonl'), join(CHAT_STATE_DIR, 'token-usage.jsonl'))
  moveInto(join(CHATS_DIR, 'imagegen-history.json'), join(CHAT_IMAGEGEN_DIR, 'history.json'))
  // 中间态：上一轮重构曾把它放在 state/ 根下（目录与散文件混层），这里继续收进自己的目录
  moveInto(join(CHAT_STATE_DIR, 'imagegen-history.json'), join(CHAT_IMAGEGEN_DIR, 'history.json'))
  // 会话文件：chats/ 根下剩下的 *.json 全部搬进 sessions/（辅助 JSON 已在上面搬走）
  try {
    if (!existsSync(CHATS_DIR)) return
    for (const f of readdirSync(CHATS_DIR)) {
      if (!f.endsWith('.json')) continue
      const from = join(CHATS_DIR, f)
      try { if (!statSync(from).isFile()) continue } catch { continue }
      moveInto(from, join(CHAT_SESSIONS_DIR, f))
    }
  } catch { /* 迁移失败不阻断启动 */ }
}
// ⚠️ 迁移必须跑在下面的「建目录」之前：否则目标目录会先被创建出来，
// 旧目录会因「目标已存在」被整体跳过，内容永远迁不过去。
migrateChatsLayout()
for (const dir of [
  MODELS_DIR, TEMPLATES_DIR, BACKEND_DIR, CHATS_DIR, CHAT_TEMPLATES_DIR,
  // 图表测试页预设目录：内容完全由用户自行添加（不入库），目录不存在时自动建好，方便直接往里丢文件
  CHART_PRESETS_DIR,
  ...CHART_PRESET_GROUPS.map(g => join(CHART_PRESETS_DIR, g)),
  // chats/ 三层子目录：产物子目录也一并建好，保证「打开 /images」「打开 /pdf_exports」始终有目标
  CHAT_SESSIONS_DIR, CHAT_ASSETS_DIR, CHAT_STATE_DIR, CHAT_IMAGEGEN_DIR,
  join(CHAT_ASSETS_DIR, 'images'), join(CHAT_ASSETS_DIR, 'pdf_exports'),
]) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
}
// Token 记账簿：独立于聊天记录，删除会话不影响累计
initTokenLedger(CHAT_STATE_DIR)
// 启动时封存超出保留窗口的月份（应用可能隔月才被打开，封存必须在读取之前完成）
sealOldMonths()
// 参数集由用户在参数设置里手动切换（paramSet），不自动识别引擎：
// 'llamacpp' → commands-llamacpp.json，'tensorsharp' → commands-tensorsharp.json，'turboquant' → commands-turboquant.json，
// 'beellama' → commands-beellama.json，'sdcpp' → commands-sdcpp.json，
// 'basalt' → commands-basalt.json，'unsloth' → commands-unsloth.json，其余 → commands-llamacpp.json
function commandsFileName(paramSet: EngineKind): string {
  switch (paramSet) {
    case 'tensorsharp': return 'commands-tensorsharp.json'
    case 'turboquant': return 'commands-turboquant.json'
    case 'beellama': return 'commands-beellama.json'
    case 'sdcpp': return 'commands-sdcpp.json'
    case 'audiocpp': return 'commands-audiocpp.json'
    case 'basalt': return 'commands-basalt.json'
    case 'unsloth': return 'commands-unsloth.json'
    default: return 'commands-llamacpp.json'
  }
}
function schemaResourcePaths(paramSet: EngineKind): string[] {
  const name = commandsFileName(paramSet)
  return [
    join(APP_ROOT, 'resources', name),
    ...(app.isPackaged ? [join(process.resourcesPath, 'resources', name)] : [])
  ]
}
function normalizeParamSet(paramSet: unknown): EngineKind {
  return paramSet === 'tensorsharp' || paramSet === 'turboquant' || paramSet === 'beellama' || paramSet === 'sdcpp' || paramSet === 'audiocpp' || paramSet === 'basalt' || paramSet === 'unsloth'
    ? paramSet
    : 'llamacpp'
}
// 活跃的聊天流式请求，按 streamId 索引，支持中止
const activeChatStreams = new Map<string, http.ClientRequest>()
// 活跃聊天流的原生 SSE 会话（看门狗/取消传播/节流缓冲在 Rust 侧维护）
const activeChatParsers = new Map<string, import('./native/indexEngine').NativeChatSseParser>()
// 被用户主动中止的流，用于抑制 destroy 后的 error 事件
const abortedChatStreams = new Set<string>()
// 每个流的「是否正在 reasoning」状态，用于把 reasoning_content 包裹在 <think> 标签中
const chatStreamInReasoning = new Map<string, boolean>()
// 每个流累积的 tool_calls（流式传输时按 index 拼接增量片段）
const chatStreamToolCalls = new Map<string, Array<{ index: number; id: string; type: string; function: { name: string; arguments: string } }>>()
// 每个流已上报给前端的「工具名称签名」（done 之前，tool_calls 的 arguments（如 Write
// 的整份文件内容）会逐 token 到达，前端看不到任何工具信号 → 表现为“一直思考中”。
// 记录已上报的工具名签名，仅当新工具名出现时才推一次 toolCallsProgress 事件（避免逐 token 洪水）。
const chatStreamToolProgress = new Map<string, string>()
// 各端口的托管模型名缓存（/v1/models 查询结果）：llama.cpp 忽略 model 字段，但 TensorSharp
// 会严格校验 model 必须与 --model 托管的 GGUF 匹配；模型停止时由 stop-model 失效对应端口缓存。
const hostedModelCache = new Map<number, { id: string; at: number }>()
// isSafePath 函数用于防止路径遍历攻击（Path Traversal Attack），也称为目录遍历攻击。
function isSafePath(base: string, target: string): boolean {
  const rBase = resolve(base)
  const rTarget = resolve(target)
  return rTarget === rBase || rTarget.startsWith(rBase + sep)
}

// 模型工具类 handler 的模型路径校验：限制在模型目录 / 文本模型文件夹 / 图片模型文件夹内，且扩展名合法
async function isAllowedModelPath(p: string): Promise<boolean> {
  if (!p || typeof p !== 'string' || !existsSync(p)) return false
  const ext = extname(p).toLowerCase()
  if (!['.gguf', '.bin', '.ggml', '.safetensors', '.ckpt', '.pth', '.pt'].includes(ext)) return false
  const s = await loadSettings()
  const roots = [MODELS_DIR, ...s.externalModelFolders, ...s.imageModelFolders, ...s.ttsModelFolders, ...s.asrModelFolders, ...s.ocrModelFolders, ...s.sdModelFolders, ...s.sdVaeFolders, ...s.sdLlmFolders]
  return roots.some(root => isSafePath(root, p))
}
// 音频文件（参考音频 / 转写输入）由用户经系统文件对话框亲自选择，
// 不限制目录，仅校验存在性与扩展名
function isAllowedAudioPath(p: string): boolean {
  if (!p || typeof p !== 'string' || !existsSync(p)) return false
  return /\.(wav|mp3|flac|ogg|m4a)$/i.test(p)
}
// 下面的代码实现了一个简单的命令行参数验证机制，确保只有在 commands-llamacpp.json 中定义的参数才会被传递给后端执行的模型运行命令。这有助于防止恶意用户通过 IPC 传递危险的参数来执行未授权的操作。
const schemaCache = new Map<string, { mtimeMs: number; allowed: Set<string>; boolean: Set<string> }>()
// 加载后端的参数白名单：先读后端目录内用户保存的专属参数文件，再回退到 resources/ 下对应参数集的文件
function loadSchemaArgs(backendPath: string, paramSet: EngineKind = 'llamacpp'): { allowed: Set<string>; boolean: Set<string> } {
  const cached = schemaCache.get(backendPath)
  // 资源白名单源文件的最终路径：用户自定义优先，否则用 resources/ 下的默认文件
  const commandsPath = join(backendPath, commandsFileName(paramSet))
  const schemaPath = existsSync(commandsPath)
    ? commandsPath
    : schemaResourcePaths(paramSet).find(p => existsSync(p))
  if (cached) {
    if (schemaPath) {
      let mtimeMs = 0
      try { mtimeMs = statSync(schemaPath).mtimeMs } catch { mtimeMs = 0 }
      if (cached.mtimeMs === mtimeMs) return cached
    } else if (cached.mtimeMs === -1) {
      return cached
    }
  }
  let schema: BackendSchema | null = null
  const tryLoad = (p: string): BackendSchema | null => {
    try {
      const parsed: unknown = JSON.parse(readFileSync(p, 'utf-8'))
      return isBackendSchema(parsed) ? parsed : null
    } catch { return null }
  }
  // 用户保存的自定义参数集按参数集分文件名（TensorSharp → commands-tensorsharp.json，llama.cpp 分支 → 各自专属文件）
  if (existsSync(commandsPath)) schema = tryLoad(commandsPath)
  if (!schema) {
    for (const p of schemaResourcePaths(paramSet)) {
      if (existsSync(p)) { schema = tryLoad(p); break }
    }
  }
  const allowed = new Set<string>()
  const boolean = new Set<string>()
  if (schema?.categories) {
    for (const cat of schema.categories) {
      for (const cmd of cat.commands || []) {
        if (cmd.arg) allowed.add(cmd.arg)
        if (cmd.short) allowed.add(cmd.short)
        if (cmd.type === 'boolean') {
          if (cmd.arg) boolean.add(cmd.arg)
          if (cmd.short) boolean.add(cmd.short)
        }
      }
    }
  }
  allowed.add('--no-webui')
  if (allowed.size <= 1) {
    for (const a of ['--model', '-m', '--port', '--host', '--ctx-size', '-c', '--gpu-layers', '-ngl', '--threads', '-t', '--batch-size', '-b']) {
      allowed.add(a)
    }
  }
  // 记录源文件的 mtime：文件更新后下次调用自动重新加载（否则新增参数会被旧白名单拦住）
  let mtimeMs = -1
  if (schemaPath) {
    try { mtimeMs = statSync(schemaPath).mtimeMs } catch { mtimeMs = -1 }
  }
  const result = { mtimeMs, allowed, boolean }
  schemaCache.set(backendPath, result)
  return result
}
// validateArgs 函数会检查传入的原始参数列表（raw）中的每个参数是否在允许的参数集合（allowed）中，并且根据参数类型（boolean）来决定是否需要跳过下一个参数值。
// 它会返回一个新的参数列表，只包含经过验证和过滤的参数。这有助于确保后端命令只接收到预期的、安全的参数。
function validateArgs(raw: string[], allowed: Set<string>, boolean: Set<string>): string[] {
  const MAX = 100
  const out: string[] = []
  let i = 0
  while (i < raw.length && out.length < MAX) {
    const t = raw[i]
    if (!t.startsWith('-')) { i++; continue }
    if (!allowed.has(t)) { console.warn('[run-model] blocked arg:', t); i++; continue }
    out.push(t)
    if (boolean.has(t)) { i++ }
    else { if (i + 1 < raw.length) out.push(raw[i + 1]); i += 2 }
  }
  return out
}
interface AppSettings { linkOpenMode?: 'system' | 'inapp'; externalModelFolders: string[]; imageModelFolders: string[]; ttsModelFolders: string[]; asrModelFolders: string[]; ocrModelFolders: string[]; sdModelFolders: string[]; sdVaeFolders: string[]; sdLlmFolders: string[]; metricsPolling?: boolean; splashEnabled?: boolean; soundEnabled?: boolean; notificationSound?: string; chatSidebarCollapsed?: boolean; ttsEngine?: string; ttsModelPath?: string; ttsVocoderPath?: string; sttModelPath?: string; sttMmprojPath?: string; sttPrompt?: string; sttResult?: string; slashCommands?: unknown; engineReleasesCache?: Record<string, ReleaseInfo>; engineReleasesCheckedAt?: number }
const UI_KEYS = new Set(['splashEnabled', 'soundEnabled', 'notificationSound', 'chatSidebarCollapsed', 'ttsEngine', 'ttsModelPath', 'ttsVocoderPath', 'sttModelPath', 'sttMmprojPath', 'sttPrompt', 'sttResult', 'slashCommands', 'linkOpenMode'])
let settingsCache: AppSettings | null = null
// 隔离模式：settings.json 存在但持续读不出来（被占用/损坏）时置真。
// 读仍返回默认值供 UI 显示，但拒绝一切写盘——「设置暂时保存不上」永远好过
// 「用过期的空数据把用户的模型路径整份覆盖」。
let settingsQuarantined = false
const SETTINGS_READ_RETRY = 3
const SETTINGS_READ_RETRY_DELAY = 40
function parseSettingsData(data: Record<string, unknown>): AppSettings {
  // 无损解析：先透传原始 JSON 的全部键（slashCommands 等不在下方白名单里的字段
  // 不再在下次保存时被抹掉），已知键再逐个做类型收敛覆盖
  return {
    ...data,
    externalModelFolders: Array.isArray(data.externalModelFolders) ? data.externalModelFolders as string[] : [],
    imageModelFolders: Array.isArray(data.imageModelFolders) ? data.imageModelFolders as string[] : [],
    ttsModelFolders: Array.isArray(data.ttsModelFolders) ? data.ttsModelFolders as string[] : [],
    asrModelFolders: Array.isArray(data.asrModelFolders) ? data.asrModelFolders as string[] : [],
    ocrModelFolders: Array.isArray(data.ocrModelFolders) ? data.ocrModelFolders as string[] : [],
    sdModelFolders: Array.isArray(data.sdModelFolders) ? data.sdModelFolders as string[] : [],
    sdVaeFolders: Array.isArray(data.sdVaeFolders) ? data.sdVaeFolders as string[] : [],
    sdLlmFolders: Array.isArray(data.sdLlmFolders) ? data.sdLlmFolders as string[] : [],
    metricsPolling: data.metricsPolling !== undefined ? !!data.metricsPolling : true,
    linkOpenMode: data.linkOpenMode === 'inapp' ? 'inapp' : 'system',
    splashEnabled: data.splashEnabled !== undefined ? !!data.splashEnabled : true,
    soundEnabled: data.soundEnabled !== undefined ? !!data.soundEnabled : true,
    notificationSound: typeof data.notificationSound === 'string' ? data.notificationSound : 'minimal',
    chatSidebarCollapsed: data.chatSidebarCollapsed !== undefined ? !!data.chatSidebarCollapsed : false,
    ttsEngine: typeof data.ttsEngine === 'string' ? data.ttsEngine : 'system',
    ttsModelPath: typeof data.ttsModelPath === 'string' ? data.ttsModelPath : '',
    ttsVocoderPath: typeof data.ttsVocoderPath === 'string' ? data.ttsVocoderPath : '',
    sttModelPath: typeof data.sttModelPath === 'string' ? data.sttModelPath : '',
    sttMmprojPath: typeof data.sttMmprojPath === 'string' ? data.sttMmprojPath : '',
    sttPrompt: typeof data.sttPrompt === 'string' ? data.sttPrompt : '',
    sttResult: typeof data.sttResult === 'string' ? data.sttResult : '',
    slashCommands: data.slashCommands ?? [],
    engineReleasesCache: typeof data.engineReleasesCache === 'object' && data.engineReleasesCache !== null ? data.engineReleasesCache as Record<string, ReleaseInfo> : undefined,
    engineReleasesCheckedAt: typeof data.engineReleasesCheckedAt === 'number' ? data.engineReleasesCheckedAt as number : undefined
  } as AppSettings
}
const DEFAULT_SETTINGS: AppSettings = { linkOpenMode: 'system', externalModelFolders: [], imageModelFolders: [], ttsModelFolders: [], asrModelFolders: [], ocrModelFolders: [], sdModelFolders: [], sdVaeFolders: [], sdLlmFolders: [], metricsPolling: true, splashEnabled: true, soundEnabled: true, notificationSound: 'minimal', chatSidebarCollapsed: false }
type SettingsReadResult = { ok: true; settings: AppSettings } | { ok: false; missing: boolean }
async function readSettingsFile(path: string): Promise<SettingsReadResult> {
  try {
    const raw = await fsPromises.readFile(path, 'utf-8')
    return { ok: true, settings: parseSettingsData(JSON.parse(raw)) }
  } catch (e) {
    // ENOENT（文件还没有）与其他错误（被占用/权限/损坏）严格区分：后者绝不当空文件处理
    return { ok: false, missing: (e as NodeJS.ErrnoException)?.code === 'ENOENT' }
  }
}
const settingsReadDelay = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))
async function loadSettings(): Promise<AppSettings> {
  // 隔离期间不信任旧缓存：每次都重读磁盘，文件恢复可读即自动解除隔离
  if (settingsCache && !settingsQuarantined) return settingsCache
  let missing = false
  for (let i = 0; i < SETTINGS_READ_RETRY; i++) {
    const r = await readSettingsFile(SETTINGS_PATH)
    if (r.ok) { settingsCache = r.settings; settingsQuarantined = false; return settingsCache }
    missing = r.missing
    if (missing) break
    await settingsReadDelay(SETTINGS_READ_RETRY_DELAY) // 杀软/同步盘的短暂锁文件：稍候重试
  }
  // 候选兜底：.tmp 是上次未完成的原子写（更新），.bak 是上上次完好内容（更旧）
  const fallbacks = missing ? [SETTINGS_PATH + '.tmp'] : [SETTINGS_PATH + '.tmp', SETTINGS_PATH + '.bak']
  for (const fp of fallbacks) {
    const r = await readSettingsFile(fp)
    if (r.ok) {
      if (fp === SETTINGS_PATH + '.tmp') { try { await fsPromises.copyFile(fp, SETTINGS_PATH) } catch { /* ignore */ } }
      settingsCache = r.settings
      settingsQuarantined = false
      return settingsCache
    }
  }
  if (missing) { settingsCache = { ...DEFAULT_SETTINGS }; settingsQuarantined = false; return settingsCache }
  settingsCache = { ...DEFAULT_SETTINGS }
  settingsQuarantined = true
  return settingsCache
}
// 串行化写入队列：启动时多个 handler（如 set-engine-releases-cache 被连写两次）并发保存时，
// 固定的 settings.json.tmp 会被前一次 rename 消费掉，导致后一次 rename 报 ENOENT
let settingsWriteChain: Promise<void> = Promise.resolve()
// 原子落盘：先写 .tmp 再 rename；rename 前把当前完好文件轮换为 .bak（供主文件损坏时兜底）
function writeSettingsAtomically(s: AppSettings): Promise<void> {
  const write = settingsWriteChain.then(async () => {
    const tmpPath = SETTINGS_PATH + '.tmp'
    await fsPromises.writeFile(tmpPath, JSON.stringify(s, null, 2))
    try { await fsPromises.copyFile(SETTINGS_PATH, SETTINGS_PATH + '.bak') } catch { /* 首次写时主文件尚不存在 */ }
    await fsPromises.rename(tmpPath, SETTINGS_PATH)
  })
  settingsWriteChain = write.then(() => { }, () => { })
  return write
}
// ── 一切设置修改的唯一入口 ──
// 写之前以磁盘实况为真源重读，在最新内容上应用变更后落盘。内存缓存只是读加速：
// 过期缓存（另一实例已写入、或首读失败时的默认值）从机制上无法再整份覆盖磁盘——
// 这正是「启动时模型路径被清空」问题的根治点。
async function updateSettings<T>(mutate: (s: AppSettings) => T): Promise<T> {
  const r = await readSettingsFile(SETTINGS_PATH)
  if (r.ok) {
    settingsCache = r.settings
    settingsQuarantined = false
  } else {
    await loadSettings() // 走重试 / .tmp / .bak / 隔离判定
    if (settingsQuarantined) {
      throw new Error('settings.json 读取失败（可能被杀毒软件/同步盘占用或已损坏），已暂停写入以保护现有数据')
    }
  }
  const result = mutate(settingsCache!)
  await writeSettingsAtomically(settingsCache!)
  return result
}
// 隔离模式抛错 → handler 统一转成可显示的失败结果返回给 renderer
const settingsWriteFailed = (e: unknown): { success: false; error: string } =>
  ({ success: false, error: e instanceof Error ? e.message : String(e) })
function readSettingsFileSync(path: string): SettingsReadResult {
  try {
    return { ok: true, settings: parseSettingsData(JSON.parse(readFileSync(path, 'utf-8'))) }
  } catch (e) {
    return { ok: false, missing: (e as NodeJS.ErrnoException)?.code === 'ENOENT' }
  }
}
function loadSettingsSync(): AppSettings {
  if (settingsCache && !settingsQuarantined) return settingsCache
  const main = readSettingsFileSync(SETTINGS_PATH)
  if (main.ok) { settingsCache = main.settings; settingsQuarantined = false; return settingsCache }
  const fallbacks = main.missing ? [SETTINGS_PATH + '.tmp'] : [SETTINGS_PATH + '.tmp', SETTINGS_PATH + '.bak']
  for (const fp of fallbacks) {
    const r = readSettingsFileSync(fp)
    if (r.ok) {
      if (fp === SETTINGS_PATH + '.tmp') { try { copyFileSync(fp, SETTINGS_PATH) } catch { /* ignore */ } }
      settingsCache = r.settings
      settingsQuarantined = false
      return settingsCache
    }
  }
  // 同步路径（仅启动时一次）不做重试；非「文件不存在」的失败交给隔离模式，
  // 后续任一次异步 loadSettings / updateSettings 读盘成功即自动解除
  settingsCache = { ...DEFAULT_SETTINGS }
  settingsQuarantined = !main.missing
  return settingsCache
}
/** proc = null 表示「接管项」：服务由别处启动，本应用不拥有它的进程，任何路径都不得杀它 */
interface RunningProcess { proc: ChildProcess | null; port: number; kind: EngineKind }
const runningProcesses = new Map<string, RunningProcess>()
// 端口 → 当时加载的模型文件（Token 记账簿用：流结束时按 port 回查模型身份）
const portModelInfos = new Map<number, { templateId: string; modelPath: string | null }>()
// 从启动参数中提取模型文件参数（-m / --model / --model-path / --model-file 等均存在）
function extractModelArg(args: string[]): string | null {
  const keys = ['-m', '--model', '--model-path', '--model-file', '-mf']
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    for (const k of keys) {
      if (a === k) return args[i + 1] ?? null
      if (a.startsWith(`${k}=`)) return a.slice(k.length + 1)
    }
  }
  return null
}
// 模型日志有界存储与广播合帧：原生 Rust ModelLogStore（字节/条数上限 + 待广播按流合并），
// 50ms 批量下发渲染层，替代逐 chunk 直发（降低 IPC 洪水与 JS 堆峰值）
const modelLogStore = createModelLogStore()
const MODEL_LOG_FLUSH_MS = 50
const modelLogFlushTimers = new Map<string, ReturnType<typeof setTimeout>>()
function flushModelLogBroadcast(id: string): void {
  const t = modelLogFlushTimers.get(id)
  if (t) { clearTimeout(t); modelLogFlushTimers.delete(id) }
  const items = modelLogStore.takePending(id)
  if (items.length === 0) return
  const wins = BrowserWindow.getAllWindows().filter(w => !w.isDestroyed())
  if (wins.length === 0) return
  for (const it of items) {
    for (const win of wins) win.webContents.send('model-log', { id, stream: it.stream, text: it.text })
  }
}
function pushModelLog(id: string, stream: string, text: string): void {
  modelLogStore.push(id, stream, text)
  if (!modelLogFlushTimers.has(id)) {
    modelLogFlushTimers.set(id, setTimeout(() => flushModelLogBroadcast(id), MODEL_LOG_FLUSH_MS))
  }
}
interface DownloadTask {
  id: string
  url: string
  filename: string
  destPath: string
  receivedBytes: number
  totalBytes: number
  speed: number
  phase: 'downloading' | 'paused' | 'done' | 'error' | 'cancelled'
  repoId?: string
  cancelFn?: () => void
}
const downloadTasks = new Map<string, DownloadTask>()
const broadcastTimes = new Map<string, number>()
const lastSent = new Map<string, { percent: number; phase: string; speedBucket: number }>()
const BROADCAST_THROTTLE_MS = 200
function canBroadcast(id: string): boolean {
  const now = Date.now()
  const last = broadcastTimes.get(id) || 0
  if (now - last >= BROADCAST_THROTTLE_MS) { broadcastTimes.set(id, now); return true }
  return false
}

// 下载进度广播工厂：统一 throttle + percent/speedBucket 去重 + payload 组装 + isDestroyed 守卫。
// hfDual=true 时 repoId 存在则同时广播 hf-download-progress（HF 下载双通道历史行为）。
function makeDownloadBroadcaster(channels: string[], hfDual = false): (t: DownloadTask, force?: boolean) => void {
  return (t, force = false) => {
    if (!force && !canBroadcast(t.id)) return
    const percent = t.totalBytes > 0 ? Math.round((t.receivedBytes / t.totalBytes) * 100) : 0
    const speedBucket = Math.round(t.speed / (500 * 1024))
    if (!force) {
      const last = lastSent.get(t.id)
      if (last && last.percent === percent && last.phase === t.phase && last.speedBucket === speedBucket) return
    }
    lastSent.set(t.id, { percent, phase: t.phase, speedBucket })
    const payload = {
      id: t.id, filename: t.filename, percent,
      receivedBytes: t.receivedBytes, totalBytes: t.totalBytes,
      speed: t.speed, phase: t.phase, destPath: t.destPath,
      repoId: t.repoId
    }
    BrowserWindow.getAllWindows().forEach(win => {
      if (!win.isDestroyed()) {
        for (const ch of channels) win.webContents.send(ch, payload)
        if (hfDual && t.repoId) win.webContents.send('hf-download-progress', payload)
      }
    })
  }
}
// 启动时从 .env 载入 GITHUB_TOKEN，避免 dev 环境未注入环境变量时 GitHub API 走 60/hr 匿名限额。
// 优先用已存在的 process.env.GITHUB_TOKEN；否则按 项目根/.env、userData/.env 顺序读取。
function loadGitHubTokenFromEnvFile(): void {
  if (process.env.GITHUB_TOKEN) return
  let fsMod: typeof import('fs') | undefined
  let pathMod: typeof import('path') | undefined
  try { fsMod = require('fs'); pathMod = require('path') } catch { return }
  if (!fsMod || !pathMod) return
  const candidates: string[] = [pathMod.resolve(process.cwd(), '.env')]
  try { const { app } = require('electron'); candidates.push(pathMod.join(app.getPath('userData'), '.env')) } catch { /* app 不可用 */ }
  for (const cand of candidates) {
    try {
      const txt = fsMod.readFileSync(cand, 'utf8')
      for (const line of txt.split('\n')) {
        const m = line.match(/^\s*GITHUB_TOKEN\s*=\s*(.+?)\s*$/)
        if (m) { process.env.GITHUB_TOKEN = m[1].replace(/^["']|["']$/g, ''); return }
      }
    } catch { /* 文件不存在，跳过 */ }
  }
}
loadGitHubTokenFromEnvFile()

function fetchJson(url: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36', Accept: 'application/json' }
    // GITHUB_TOKEN 仅随 api.github.com 请求发送，避免凭据外泄到 HF/ModelScope/npm 等第三方主机
    const token = process.env.GITHUB_TOKEN
    let isGithubApi = false
    try { isGithubApi = new URL(url).hostname === 'api.github.com' } catch { /* 非法 URL：不带凭据 */ }
    if (token && isGithubApi) headers.Authorization = `Bearer ${token}`
    const req = net.request({ url, headers })
    const timeout = setTimeout(() => { req.abort(); reject(new Error('请求超时')) }, 10000)
    req.on('response', (res) => {
      clearTimeout(timeout)
      if (res.statusCode && res.statusCode >= 400) {
        let errBody = ''
        res.on('data', (c) => { errBody += c.toString() })
        res.on('end', () => {
          const h = JSON.stringify(res.headers)
          console.error('[fetchJson] HTTP', res.statusCode, 'headers:', h, 'body:', errBody.slice(0, 500))
        })
        return reject(new Error(`HTTP ${res.statusCode} 速率限制剩余:${res.headers['x-ratelimit-remaining'] || '?'}`))
      }
      const MAX = 5 * 1024 * 1024
      let size = 0
      let data = ''
      res.on('data', (c) => {
        size += c.length
        if (size > MAX) {
          (res as any).destroy()
          return reject(new Error('响应数据过大'))
        }
        data += c
      })
      res.on('end', () => { try { resolve(JSON.parse(data)) } catch (e) { reject(e) } })
    })
    req.on('error', (err) => { clearTimeout(timeout); reject(err) })
    req.end()
  })
}
interface GitHubAsset { name: string; browser_download_url: string; size: number; digest?: string }
interface GitHubRelease {
  tag_name: string
  name: string
  html_url: string
  published_at: string
  assets: GitHubAsset[]
}

// ── GitHub API 缓存（防速率限制：未认证 IP 级仅 60 次/小时）──
// releases/latest 类查询结果变化极慢（发版频率天级），30 分钟 TTL 足够新鲜；
// 限额耗尽（HTTP 403）或网络失败时回退旧缓存（stale-on-error），界面照常可用；
// 同 URL 并发去重：应用更新 + 后端版本 + Agents 版本同时触发时只发一次真实请求。
const GH_CACHE_TTL_MS = 30 * 60 * 1000
const ghCache = new Map<string, { data: unknown; ts: number }>()
const ghInflight = new Map<string, Promise<unknown>>()
function fetchGithubJsonCached(url: string): Promise<unknown> {
  const hit = ghCache.get(url)
  if (hit && Date.now() - hit.ts < GH_CACHE_TTL_MS) return Promise.resolve(hit.data)
  const inflight = ghInflight.get(url)
  if (inflight) return inflight
  const p = fetchJson(url)
    .then((data) => {
      ghCache.set(url, { data, ts: Date.now() })
      ghInflight.delete(url)
      return data
    })
    .catch((err) => {
      ghInflight.delete(url)
      if (hit) return hit.data
      throw err
    })
  ghInflight.set(url, p)
  return p
}
/** 带 JSON body 的 HTTP POST/PUT 请求（用于 ModelScope 等 API） */
function fetchJsonWithBody(
  url: string,
  body: unknown,
  method: string = 'PUT'
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const postData = JSON.stringify(body)
    const req = net.request({
      method,
      url,
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
      },
    })
    const timeout = setTimeout(() => { req.abort(); reject(new Error('请求超时')) }, 15000)
    req.on('response', (res) => {
      clearTimeout(timeout)
      let data = ''
      res.on('data', (chunk) => { data += chunk })
      res.on('end', () => {
        try { resolve(JSON.parse(data)) } catch { reject(new Error('无效的 JSON 响应')) }
      })
    })
    req.on('error', (err) => { clearTimeout(timeout); reject(err) })
    req.write(postData)
    req.end()
  })
}
// 计算文件 sha256（用于下载后与 GitHub 发布资产的官方 digest 比对）
function sha256OfFile(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const rs = createReadStream(filePath)
    rs.on('data', (d) => hash.update(d))
    rs.on('end', () => resolve(hash.digest('hex')))
    rs.on('error', reject)
  })
}

function startDownload(
  url: string,
  destPath: string,
  startByte: number,
  onProgress: (received: number, total: number, speed: number) => void,
  onDone: () => void,
  onError: (err: Error) => void
): () => void {
  let destroyed = false
  let currentReq: Electron.ClientRequest | null = null
  const flags = startByte > 0 ? 'a' : 'w'
  const file = createWriteStream(destPath, { flags })

  let speedBytes = 0
  let lastSpeedCheck = Date.now()
  let currentSpeed = 0

  const headers: Record<string, string> = { 'User-Agent': 'llama-studio/1.0' }
  if (startByte > 0) headers['Range'] = `bytes=${startByte}-`
  const req = net.request({ url, headers })
  currentReq = req
  file.on('error', (err) => {
    if (!destroyed) { destroyed = true; req.abort(); onError(err) }
  })
  const timeout = setTimeout(() => { if (!destroyed) { req.abort(); onError(new Error('连接超时')) } }, 120000)
  req.on('response', (res) => {
    clearTimeout(timeout)
    if (destroyed) { (res as any).destroy(); return }
    if (res.statusCode !== 200 && res.statusCode !== 206) {
      if (!destroyed) onError(new Error(`HTTP 错误 ${res.statusCode}`))
      return
    }
    const contentLength = parseInt(String(res.headers['content-length'] || '0'), 10)
    const totalBytes = contentLength + startByte
    let receivedBytes = startByte

    res.on('data', (chunk: Buffer) => {
      if (destroyed) return
      if (!file.write(chunk)) {
        (res as any).pause()
        file.once('drain', () => { if (!destroyed) (res as any).resume() })
      }
      receivedBytes += chunk.length
      speedBytes += chunk.length

      const now = Date.now()
      const elapsed = (now - lastSpeedCheck) / 1000
      if (elapsed >= 0.5) {
        currentSpeed = speedBytes / elapsed
        speedBytes = 0
        lastSpeedCheck = now
      }
      onProgress(receivedBytes, totalBytes, currentSpeed)
    })

    res.on('end', () => {
      if (destroyed) return
      file.end(() => {
        if (!destroyed) onDone()
      })
    })

    res.on('error', (err) => {
      if (!destroyed) { file.destroy(); onError(err) }
    })
  })
  req.on('error', (err) => {
    clearTimeout(timeout)
    if (!destroyed) { file.destroy(); onError(err) }
  })
  req.end()
  return () => {
    if (destroyed) return
    destroyed = true
    currentReq?.abort()
    clearTimeout(timeout)
    file.end()
  }
}

function startParallelDownload(
  url: string,
  destPath: string,
  startByte: number,
  onProgress: (received: number, total: number, speed: number, chunks?: Array<'idle' | 'active' | 'done'>) => void,
  onDone: () => void,
  onError: (err: Error) => void,
  onStatus?: (note: string) => void
): () => void {
  const USER_AGENT = 'llama-studio/1.0'
  const MIN_CHUNK = 4 * 1024 * 1024
  const MAX_CHUNKS = 12
  const CHUNK_RETRIES = 3
  // 断点续传的完整性依据：服务器 ETag 变化说明远端文件已更新，残留分片不可续
  const ETAG_FILE = destPath + '.etag'
  let destroyed = false
  let cancelled = false
  let activeCancel: Array<() => void> = []
  let fallbackCancel: (() => void) | null = null
  let probeReq: Electron.ClientRequest | null = null

  let totalBytes = 0
  let receivedBytes = startByte
  let speedBytes = 0
  let lastSpeedCheck = Date.now()
  // 最近一次 0.5s 采样窗口的平均速度；采样窗口之外上报沿用上次值，
  // 避免 UI 在「有速度 / 0」之间闪烁跳动
  let currentSpeed = 0
  // 进度上报节流：并行分片数据包里逐个上报太频繁，至少间隔 200ms 才同步一次回执
  let lastReportAt = 0
  // 分片状态（供 UI 分片可视化）：与切片数组同序，'idle' 未领取 / 'active' 下载中 / 'done' 完成
  let sliceStates: Array<'idle' | 'active' | 'done'> = []
  // 续传时断点之前的完整前缀（格子数 = 已下载的整切片数），上报时拼在 sliceStates 前面，
  // 让分片网格与进度百分比对齐（否则续传后网格会从全灰开始，与 40% 进度脱节）
  let preDoneChunks: Array<'idle' | 'active' | 'done'> = []

  const note = (msg: string) => { if (!destroyed && !cancelled) onStatus?.(msg) }

  const report = (force = false) => {
    const now = Date.now()
    const elapsed = (now - lastSpeedCheck) / 1000
    if (elapsed >= 0.5) {
      // 指数平滑，避免速度显示大幅抖动
      const s = speedBytes / elapsed
      currentSpeed = currentSpeed === 0 ? s : currentSpeed * 0.6 + s * 0.4
      speedBytes = 0
      lastSpeedCheck = now
    }
    if (!force && now - lastReportAt < 200) return
    lastReportAt = now
    onProgress(Math.min(receivedBytes, totalBytes || receivedBytes), totalBytes, currentSpeed, preDoneChunks.concat(sliceStates))
  }

  const fallback = () => {
    if (destroyed || cancelled) return
    note('服务器不支持多线程下载，已切换为单连接下载')
    // 服务器不支持 Range 时不续传：先清掉残缺文件再整包重下，
    // 避免把完整内容追加到半截文件后面导致压缩包损坏
    if (startByte > 0) {
      try { fsPromises.truncate(destPath, 0) } catch { }
      startByte = 0
    }
    fallbackCancel = startDownload(url, destPath, startByte, onProgress, onDone, onError)
  }

  const readEtag = (): string => {
    try { return readFileSync(ETAG_FILE, 'utf8').trim() } catch { return '' }
  }
  const writeEtag = (etag: string) => {
    try { if (etag) writeFileSync(ETAG_FILE, etag) } catch { }
  }
  const clearEtag = () => { try { unlinkSync(ETAG_FILE) } catch { } }

  // 探测结果统一出口：etag 续传校验 → 能力判定 → 分片或回退
  const handleProbeInfo = (acceptRanges: string, contentLength: string, etag: string) => {
    if (destroyed || cancelled) return
    const total = parseInt(contentLength || '0', 10)
    if (startByte > 0) {
      // 远端文件已更新（ETag 变了）：残留分片对不上新文件，续传只会拼出损坏包，删除重下
      const oldEtag = readEtag()
      if (oldEtag && etag && oldEtag !== etag) {
        note('远端文件已更新，重新开始下载')
        try { unlinkSync(destPath) } catch { }
        clearEtag()
        startByte = 0
      }
    } else {
      // 全新下载：清除可能残留的陈旧 etag 旁路文件
      clearEtag()
    }
    if (etag) writeEtag(etag)
    if (!total || isNaN(total) || acceptRanges !== 'bytes' || total < MIN_CHUNK * 2) return fallback()
    // startByte 是真实已下载字节数：达到 total 说明字节已全部收齐（分片按序领取写入、无空洞），
    // 文件内容完整，交给 startChunks 的空切片分支直接完成，不再删档重下
    startChunks(total)
  }

  // 探测优先用 HEAD（不拉取任何 body）；个别服务器不支持 HEAD 或 HEAD 无 content-length 时退回 GET 探测
  const probeHead = (): void => {
    if (destroyed || cancelled) return
    const req = net.request({ method: 'HEAD', url, headers: { 'User-Agent': USER_AGENT } })
    probeReq = req
    const timeout = setTimeout(() => { if (!destroyed && !cancelled) { req.abort(); onError(new Error('探测连接超时')) } }, 120000)
    req.on('response', (res) => {
      clearTimeout(timeout)
      if (destroyed || cancelled) { (res as any).destroy(); return }
      const headers = res.headers
      if (res.statusCode === 405 || res.statusCode === 501 || !headers['content-length']) {
        ; (res as any).destroy()
        probeGet()
        return
      }
      if (res.statusCode !== 200) { (res as any).destroy(); return fallback() }
      const etag = typeof headers.etag === 'string' ? headers.etag : ''
      handleProbeInfo(String(headers['accept-ranges'] || '').toLowerCase(), String(headers['content-length'] || '0'), etag)
        ; (res as any).destroy()
    })
    req.on('error', () => { clearTimeout(timeout); if (!destroyed && !cancelled) probeGet() })
    req.end()
  }

  const probeGet = (): void => {
    if (destroyed || cancelled) return
    const req = net.request({ url, headers: { 'User-Agent': USER_AGENT } })
    probeReq = req
    const timeout = setTimeout(() => { if (!destroyed && !cancelled) { req.abort(); onError(new Error('探测连接超时')) } }, 120000)
    req.on('response', (res) => {
      clearTimeout(timeout)
      if (destroyed || cancelled) { (res as any).destroy(); return }
      const etag = typeof res.headers.etag === 'string' ? res.headers.etag : ''
      handleProbeInfo(String(res.headers['accept-ranges'] || '').toLowerCase(), String(res.headers['content-length'] || '0'), etag)
        ; (res as any).destroy()
    })
    req.on('error', () => { clearTimeout(timeout); if (!destroyed && !cancelled) fallback() })
    req.end()
  }

  const startChunks = (total: number): void => {
    totalBytes = total
    // 并发上限：不超过 12 路，同时不小于 2MB/片换算出的最少路数
    const numWorkers = Math.min(MAX_CHUNKS, Math.max(2, Math.floor(total / (MIN_CHUNK * 2))))
    // 统一切片粒度 = MIN_CHUNK：完成一片的 worker 立即领取下一片（分片池），
    // 快连接不会在慢连接之后空等，尾部由空闲 worker 接管，总耗时接近带宽最优
    const sliceSize = MIN_CHUNK
    const effectiveStart = Math.min(Math.floor(startByte / sliceSize) * sliceSize, total)
    receivedBytes = effectiveStart
    const slices: Array<{ start: number; end: number }> = []
    for (let s = effectiveStart; s < total; s += sliceSize) {
      slices.push({ start: s, end: Math.min(total - 1, s + sliceSize - 1) })
    }
    sliceStates = slices.map(() => 'idle' as const)
    // 断点之前已完整下载的切片数：网格前缀显示为 done，与进度百分比对齐
    preDoneChunks = Array(Math.floor(effectiveStart / sliceSize)).fill('done' as const)
    // 磁盘空间预检：truncate 抛 ENOSPC 前先拦截，给出明确提示（statfs 不可用则跳过，由 ENOSPC 兜底）
    const checkDisk = async (need: number): Promise<void> => {
      if (need <= 0) return
      try {
        const fst = await (fsPromises as any).statfs(dirname(destPath))
        if (fst && typeof fst.bavail !== 'undefined') {
          const free = Number(fst.bavail) * Number(fst.bsize)
          if (!isNaN(free) && free < need) throw new Error('磁盘空间不足（ENOSPC）')
        }
      } catch (e) {
        if (String((e as Error)?.message).includes('磁盘空间不足')) throw e
      }
    }
    const ensureSize = async () => {
      if (existsSync(destPath)) {
        const cur = (await fsPromises.stat(destPath)).size
        if (cur > total) await fsPromises.truncate(destPath, total)
        else if (cur < total) {
          await checkDisk(total - cur)
          await fsPromises.truncate(destPath, total)
        }
      } else {
        await checkDisk(total)
        await fsPromises.writeFile(destPath, Buffer.alloc(0))
        await fsPromises.truncate(destPath, total)
      }
    }
    ensureSize().then(() => {
      if (destroyed || cancelled) return
      report()
      let doneCount = 0
      let finished = false
      let nextSlice = 0
      const onSliceDone = () => {
        if (finished || destroyed || cancelled) return
        doneCount++
        // 最后一个分片完成时强制回执一次，保证终态进度一定到达界面
        report(doneCount >= slices.length)
        if (doneCount >= slices.length) {
          finished = true
          if (receivedBytes !== totalBytes) {
            onError(new Error(`下载不完整: 已接收 ${receivedBytes} / ${totalBytes} 字节`))
            return
          }
          onDone()
        }
      }
      const onChunkError = (err: Error) => {
        if (finished || destroyed || cancelled) return
        finished = true
        for (const c of activeCancel) { try { c() } catch { } }
        onError(err)
      }
      // 续传边界：临时文件已完整（上次下载完成但解压/替换中断），无需再合并分片，直接结束
      if (slices.length === 0) {
        receivedBytes = total
        report(true)
        onDone()
        return
      }
      const fetchSlice = (range: { start: number; end: number }, sliceIdx: number, onOk: () => void): void => {
        const rStart = range.start
        const rEnd = range.end
        const expectedBytes = rEnd - rStart + 1
        let cancelledOne = false
        let retryTimer: ReturnType<typeof setTimeout> | null = null
        let wsRef: ReturnType<typeof createWriteStream> | null = null
        // 暂停/取消时立即关闭写入流句柄，避免文件被旧句柄持有影响后续续传写入与清理
        activeCancel.push(() => {
          cancelledOne = true
          if (retryTimer) clearTimeout(retryTimer)
          try { wsRef?.destroy() } catch { }
        })
        const attempt = (retries: number) => {
          if (destroyed || cancelled || cancelledOne) return
          let reqRef: Electron.ClientRequest | null = null
          let chunkReceived = 0
          let stall: ReturnType<typeof setInterval> | null = null
          const fail = (err: Error) => {
            if (destroyed || cancelled || cancelledOne || finished) return
            if (retries > 0) {
              receivedBytes -= chunkReceived
              note('连接不稳定，正在重试分片')
              // 随机退避 0.3~1.5s：多路同时失败时避免瞬时重连风暴
              retryTimer = setTimeout(() => attempt(retries - 1), 300 + Math.random() * 1200)
              return
            }
            onChunkError(err)
          }
          const req = net.request({ url, headers: { 'User-Agent': USER_AGENT, Range: `bytes=${rStart}-${rEnd}` } })
          reqRef = req
          const timeout = setTimeout(() => { if (!destroyed && !cancelled && !cancelledOne) { req.abort(); fail(new Error('连接超时')) } }, 120000)
          req.on('response', (res) => {
            clearTimeout(timeout)
            if (destroyed || cancelled || cancelledOne) { (res as any).destroy(); return }
            if (res.statusCode === 200) {
              // 服务器未支持 Range（返回了完整文件），并行分片写入会导致文件损坏。
              // 取消所有分片，改用顺序下载重写整个文件。
              if (finished || destroyed || cancelled) { (res as any).destroy(); return }
              finished = true
              if (stall) clearInterval(stall)
              try { (res as any).destroy() } catch { }
              for (const c of activeCancel) { try { c() } catch { } }
              fallback()
              return
            }
            if (res.statusCode !== 206) { onChunkError(new Error(`HTTP 错误 ${res.statusCode}`)); return }
            const ws = createWriteStream(destPath, { flags: 'r+', start: rStart })
            wsRef = ws
            let paused = false
            ws.on('drain', () => { if (paused && !destroyed && !cancelled && !cancelledOne) { paused = false; (res as any).resume() } })
            let lastDataTime = Date.now()
            stall = setInterval(() => {
              if (destroyed || cancelled || cancelledOne) { if (stall) clearInterval(stall); return }
              if (Date.now() - lastDataTime > 120000) {
                if (stall) clearInterval(stall)
                try { ws.destroy() } catch { }
                try { reqRef?.abort() } catch { }
                fail(new Error('下载停滞'))
              }
            }, 5000)
            res.on('data', (chunk: Buffer) => {
              if (destroyed || cancelled || cancelledOne) return
              lastDataTime = Date.now()
              speedBytes += chunk.length
              receivedBytes += chunk.length
              chunkReceived += chunk.length
              report()
              if (!ws.write(chunk)) { (res as any).pause(); paused = true }
            })
            res.on('end', () => {
              if (stall) clearInterval(stall)
              if (destroyed || cancelled || cancelledOne) return
              if (chunkReceived < expectedBytes) {
                // 服务器提前关闭连接，分片数据不完整（会在文件中留下空洞导致压缩包损坏），重试该分片
                try { ws.destroy() } catch { }
                fail(new Error('分片下载不完整'))
                return
              }
              ws.end(() => { if (!destroyed && !cancelled && !cancelledOne) { sliceStates[sliceIdx] = 'done'; onOk() } })
            })
            res.on('error', (err) => { if (stall) clearInterval(stall); fail(err) })
            ws.on('error', (err) => { if (stall) clearInterval(stall); fail(err) })
          })
          req.on('error', (err) => { clearTimeout(timeout); if (!destroyed && !cancelled && !cancelledOne) fail(err) })
          req.end()
        }
        attempt(CHUNK_RETRIES)
      }
      // worker 池：完成一片立即领取下一片，领不到即自然退出
      const worker = () => {
        if (destroyed || cancelled || finished) return
        const idx = nextSlice++
        if (idx >= slices.length) return
        sliceStates[idx] = 'active'
        fetchSlice(slices[idx], idx, () => { onSliceDone(); worker() })
      }
      for (let i = 0; i < numWorkers; i++) worker()
    }).catch((e) => { if (!destroyed && !cancelled) onError(e as Error) })
  }

  probeHead()
  return () => {
    if (destroyed) return
    destroyed = true
    cancelled = true
    try { probeReq?.abort() } catch { }
    if (fallbackCancel) fallbackCancel()
    for (const c of activeCancel) { try { c() } catch { } }
  }
}

let metricsPollingEnabled = true
let metricsInterval: ReturnType<typeof setInterval> | null = null
// 高频轻量通道：只拉 /slots + /metrics 两个本地端点，用计数差算出瞬时速率。
// 与 2s 全量通道分开，避免把 GPU / CPU 那些秒级采样拖进快节奏。
let fastMetricsInterval: ReturnType<typeof setInterval> | null = null
const FAST_METRICS_MS = 250
const lastFastDecode = new Map<string, { tokens: number; seconds: number; nDecode: number; promptTokens: number; promptSeconds: number; time: number }>()
// 槽级 n_decoded 基线：/slots 的 n_decoded 是逐 token 递增的实时计数，用它做 250ms
// 差分才是真正的瞬时速率。/metrics 的 tokens_predicted_* 在本机构建(b10545)里只在
// 任务结束才刷新（实测整轮生成纹丝不动、结束时一次 +64），拿它差分会让曲线在生成
// 期间恒为 0、只剩一条平线，对话结束后才跳一下。
const lastSlotDecode = new Map<string, { n: number; time: number }>()
/** 聊天流里实测的首 token 耗时，比 2s 轮询的估算更准，优先展示 */
const lastRealTtft = new Map<string, number>()
// 最近一次成功估算的 TTFT（ms）：ttft 仅能在 prefill 进行中的瞬时计算，
// 轮询间隔容易错过窗口，这里记住最后值供后续采集持续携带展示
let lastTtft = new Map<string, number>()
let cachedGpuData: GpuInfo | null = null
let lastGpuFetch = 0
let gpuLoggedFail = false
const GPU_CACHE_TTL = 5000
// GPU 功耗单独一条通道，不并进上面的快查询。原因：功耗只有 `nvidia-smi -q -d POWER`
// 的 Power Samples 段能拿到 —— 那一段底层走 nvmlDeviceGetSamples(TOTAL_POWER_SAMPLES)，
// 而 `--query-gpu=power.draw` 走的 nvmlDeviceGetPowerUsage 在部分卡上返回 NOT_SUPPORTED
// （实测 RTX 4060 / 驱动 610.88 恒为 [N/A]，power.limit 却能正常读）。
// 代价是 nvidia-smi 内部要采 ~2.4s 的窗口，塞进 2s 主轮询会把广播拖慢，
// 所以做成「后台不阻塞刷新 + GPU_POWER_TTL 节流」，主轮询只读缓存值。
// 实测节奏：广播每 2s 问一次，2.4s 采样与 3s TTL 错开后约 4s 出一档。
let cachedGpuPower: number | null = null
/** 上次「尝试」采样的时刻（含失败）——失败也要计一次，否则每轮广播都会重开一次进程 */
let lastGpuPowerAttempt = 0
let gpuPowerInFlight = false
const GPU_POWER_TTL = 3000
/** 本卡 power.draw 直读是否可用（null = 还没探到 / 探测已作废）。只有 false 才走采样通道。 */
let gpuDirectPowerSupported: boolean | null = null
/** 扩展字段（风扇 / 时钟 / 显存总线 / PCIe）是否被本机 nvidia-smi 拒绝过。
 *  --query-gpu 遇到不认识的字段会整条查询失败、退出码非 0，那会连核心读数一起丢掉，
 *  所以先试扩展查询、失败回落到核心查询，并记住结果不再重试。 */
let gpuExtUnsupported = false
let nvidiaSmiPath: string | undefined = undefined

// ── CPU usage (system-wide, typeperf 性能计数器与任务管理器同源) ────
let cachedCpuPct: number | null = null
let lastCpuFetch = 0
const CPU_CACHE_TTL = 3000
let cpuCounterName: string | null = null  // 缓存已发现的计数器名称

// 从注册表发现本地化计数器名称（中文Windows名称与英文不同）
function discoverCpuCounterName(): Promise<string | null> {
  return new Promise((resolve) => {
    const proc = spawn('reg', [
      'query', 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Perflib\\CurrentLanguage',
      '/v', 'Counter'
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    let stdout = ''
    proc.stdout.on('data', (d: Buffer) => { stdout += d.toString() })
    proc.on('error', () => resolve(null))
    proc.on('close', () => {
      // 查找 "Processor Information" 对象和 "% Processor Utility" 计数器
      const lines = stdout.split('\n')
      let objName: string | null = null
      let counterName: string | null = null
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i].trim()
        if (l.toLowerCase() === 'processor information') {
          if (i > 0) objName = lines[i - 1].trim()
        }
        if (l.toLowerCase() === '% processor utility') {
          if (i > 0) counterName = lines[i - 1].trim()
        }
      }
      if (objName && counterName) {
        const name = `\\${objName}(_Total)\\${counterName}`
        resolve(name)
      } else {
        resolve(null)
      }
    })
    setTimeout(() => { try { proc.kill() } catch { } resolve(null) }, 3000)
  })
}

// typeperf 解析：取第二个样本（第一个样本可能不准）
function parseTypeperfOutput(stdout: string): number | null {
  const lines = stdout.split('\n').filter(l => l.startsWith('"'))
  if (lines.length >= 2) {
    const m = lines[1].match(/"[^"]*","([^"]+)"/)
    if (m) {
      const v = parseFloat(m[1])
      if (!isNaN(v) && isFinite(v)) return Math.round(Math.max(0, Math.min(100, v)))
    }
  }
  return null
}

function typeperfQuery(counterName: string): Promise<number | null> {
  return new Promise((resolve) => {
    const proc = spawn('typeperf', [counterName, '-sc', '2', '-si', '1'],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    let stdout = ''
    proc.stdout.on('data', (d: Buffer) => { stdout += d.toString() })
    proc.on('error', () => resolve(null))
    proc.on('close', () => resolve(parseTypeperfOutput(stdout)))
    setTimeout(() => { try { proc.kill() } catch { } resolve(null) }, 5000)
  })
}

function wmiFallback(): Promise<number | null> {
  return new Promise((resolve) => {
    const proc = spawn('powershell.exe', [
      '-NoProfile', '-Command',
      `(Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average`
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    let stdout = ''
    proc.stdout.on('data', (d: Buffer) => { stdout += d.toString() })
    proc.on('error', () => resolve(null))
    proc.on('close', (code) => {
      if (code !== 0) { resolve(null); return }
      const v = parseFloat(stdout.trim())
      resolve(isNaN(v) ? null : Math.round(v))
    })
    setTimeout(() => { try { proc.kill() } catch { } resolve(null) }, 4000)
  })
}

async function getCpuUsage(): Promise<number | null> {
  if (process.platform !== 'win32') return null
  const now = Date.now()
  if (cachedCpuPct !== null && (now - lastCpuFetch) < CPU_CACHE_TTL) return cachedCpuPct
  // 首次调用时从注册表发现本地化计数器名
  if (cpuCounterName === null) {
    cpuCounterName = await discoverCpuCounterName() ?? 'NOT_AVAILABLE'
  }
  // 尝试链：注册表发现名 → 英文 → 中文 → WMI 兑底
  let result: number | null = null
  if (cpuCounterName !== 'NOT_AVAILABLE') {
    result = await typeperfQuery(cpuCounterName!)
  }
  if (result === null) {
    result = await typeperfQuery('\\Processor Information(_Total)\\% Processor Utility')
  }
  if (result === null) {
    result = await typeperfQuery('\\处理器信息(_total)\\% 处理器实用工具')
  }
  if (result === null) {
    result = await wmiFallback()
  }
  if (result !== null) {
    cachedCpuPct = result
    lastCpuFetch = Date.now()
  }
  return cachedCpuPct
}

function findNvidiaSmi(): string | null {
  if (nvidiaSmiPath !== undefined) return nvidiaSmiPath || null
  const candidates = [
    'C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe',
    'C:\\Windows\\System32\\nvidia-smi.exe',
  ]
  for (const p of candidates) {
    if (existsSync(p)) { nvidiaSmiPath = p; return p }
  }
  // fallback: try bare command (relies on PATH)
  nvidiaSmiPath = 'nvidia-smi'
  return 'nvidia-smi'
}
// NVIDIA GPU 探测缓存（会话内一次）：用于 TensorSharp 启动时自动选择 CUDA 后端
let nvidiaGpuCache: boolean | null = null
function hasNvidiaGpu(): boolean {
  if (nvidiaGpuCache !== null) return nvidiaGpuCache
  nvidiaGpuCache = false
  try {
    const smiPath = findNvidiaSmi()
    if (!smiPath) return false
    const isWin = process.platform === 'win32'
    const out = execSync(
      isWin ? `"${smiPath}" --query-gpu=name --format=csv,noheader` : `${smiPath} --query-gpu=name --format=csv,noheader`,
      { timeout: 5000, encoding: 'utf-8' }
    )
    nvidiaGpuCache = String(out).trim().length > 0
  } catch { /* nvidia-smi 不可用则视为无 NVIDIA GPU */ }
  return nvidiaGpuCache
}
let modelsCache: { ts: number; result: ModelFileInfo[] } | null = null
let modelsScanPromise: Promise<ModelFileInfo[]> | null = null
const MODELS_CACHE_TTL = 30000
const MAX_MODELS_FILES = 5000

export function cleanupRunningProcesses(): void {
  if (metricsInterval) { clearInterval(metricsInterval); metricsInterval = null }
  disposeCodeMaps()
  // 接管项（proc = null）只是从表里遗忘，绝不能杀：那是用户在别处自己起的服务
  for (const [, { proc }] of runningProcesses) {
    if (proc) killProcessTreeAsync(proc)
  }
  runningProcesses.clear()
  portModelInfos.clear()
  // 清理所有进行中的聊天流式请求
  for (const [, req] of activeChatStreams) {
    try { req.destroy() } catch { /* ignore */ }
  }
  activeChatStreams.clear()
  for (const [, s] of sessions) {
    if (s.flushTimer) { clearTimeout(s.flushTimer); s.flushTimer = null }
    try { s.pty.kill() } catch { }
  }
  sessions.clear()
  sessionsByOwner.clear()
}

/** 退出前异步收尾：终止并等待所有已登记子进程退出（由 before-quit 调用） */
export async function cleanupProcessesBeforeQuit(): Promise<void> {
  await terminateAllProcesses(2500)
}

export function registerIpcHandlers(): void {
  loadSettingsSync()
  // 后端目录外部变更（用户手动拖入 / 删除 / 解压）由一级目录 watcher 触发后台轻量校验
  startBackendWatcher()
  function invalidateModelsCache(): void {
    modelsCache = null
    modelsScanPromise = null
  }
  async function scanModels(force: boolean): Promise<ModelFileInfo[]> {
    if (!force && modelsCache && (Date.now() - modelsCache.ts) < MODELS_CACHE_TTL) {
      return modelsCache.result
    }
    if (modelsScanPromise) return modelsScanPromise
    modelsScanPromise = (async () => {
      // 含扩散模型权重（.safetensors/.ckpt/.pth/.pt）与 llama.cpp 模型（.gguf/.bin/.ggml）
      const exts = ['.gguf', '.bin', '.ggml', '.safetensors', '.ckpt', '.pth', '.pt']
      const results: ModelFileInfo[] = []
      const seen = new Set<string>()
      const visitedDirs = new Set<string>()
      const scan = async (dir: string, external: boolean, tts = false, ocr = false, asr = false, depth = 0, sdRole: 'model' | 'vae' | 'llm' | '' = ''): Promise<void> => {
        if (depth > 8 || results.length >= MAX_MODELS_FILES) return
        try {
          const realDir = await fsPromises.realpath(dir)
          if (visitedDirs.has(realDir)) return
          visitedDirs.add(realDir)
          const files = await fsPromises.readdir(dir, { withFileTypes: true })
          for (const e of files) {
            if (results.length >= MAX_MODELS_FILES) return
            if (e.isDirectory()) await scan(join(dir, e.name), external, tts, ocr, asr, depth + 1, sdRole)
            else if (exts.includes(extname(e.name).toLowerCase()) && !e.name.endsWith('.tmp')) {
              const fp = join(dir, e.name)
              const key = resolve(fp)
              if (seen.has(key)) continue
              seen.add(key)
              const st = await fsPromises.stat(fp)
              results.push({ name: e.name, path: fp, size: st.size, folder: basename(dir), external, tts: tts || undefined, ocr: ocr || undefined, asr: asr || undefined, sdRole: sdRole || undefined })
            }
          }
        } catch { }
      }
      if (existsSync(MODELS_DIR)) await scan(MODELS_DIR, false)
      const settings = await loadSettings()
      for (const folder of settings.externalModelFolders) {
        if (results.length >= MAX_MODELS_FILES) break
        if (existsSync(folder)) await scan(folder, true)
      }
      for (const folder of settings.ttsModelFolders) {
        if (results.length >= MAX_MODELS_FILES) break
        if (existsSync(folder)) await scan(folder, true, true)
      }
      // 语音转写（ASR）模型文件夹：与 TTS 文件夹同设计，模型（如 Qwen3-ASR / granite-speech 主模型）
      // 打上 asr 标记，供语音转写视图的模型下拉选用
      for (const folder of settings.asrModelFolders) {
        if (results.length >= MAX_MODELS_FILES) break
        if (existsSync(folder)) await scan(folder, true, false, false, true)
      }
      for (const folder of settings.ocrModelFolders) {
        if (results.length >= MAX_MODELS_FILES) break
        if (existsSync(folder)) await scan(folder, true, false, true)
      }
      // stable-diffusion.cpp 图像生成的三类模型文件夹（扩散模型 / VAE / LLM 文本编码器）：
      // 统一扫入模型列表并打上 sdRole 标记，供模板模型下拉与 --vae / --llm 参数选择
      for (const folder of settings.sdModelFolders) {
        if (results.length >= MAX_MODELS_FILES) break
        if (existsSync(folder)) await scan(folder, true, false, false, false, 0, 'model')
      }
      for (const folder of settings.sdVaeFolders) {
        if (results.length >= MAX_MODELS_FILES) break
        if (existsSync(folder)) await scan(folder, true, false, false, false, 0, 'vae')
      }
      for (const folder of settings.sdLlmFolders) {
        if (results.length >= MAX_MODELS_FILES) break
        if (existsSync(folder)) await scan(folder, true, false, false, false, 0, 'llm')
      }
      modelsCache = { ts: Date.now(), result: results }
      return results
    })().finally(() => {
      modelsScanPromise = null
    })
    return modelsScanPromise
  }
  ipcMain.handle('list-models', () => scanModels(false))
  ipcMain.handle('list-models-refresh', () => scanModels(true))
  ipcMain.handle('list-external-model-folders', async () => (await loadSettings()).externalModelFolders)
  ipcMain.handle('add-external-model-folder', async () => {
    const r = await dialog.showOpenDialog({ title: 'Add External Model Folder', properties: ['openDirectory'] })
    if (r.canceled || !r.filePaths.length) return { success: false }
    const folder = r.filePaths[0]
    try {
      const folders = await updateSettings(s => {
        if (!s.externalModelFolders.includes(folder)) s.externalModelFolders.push(folder)
        return s.externalModelFolders
      })
      invalidateModelsCache()
      return { success: true, folders }
    } catch (e) { return settingsWriteFailed(e) }
  })
  ipcMain.handle('remove-external-model-folder', async (_e, folder: string) => {
    try {
      const folders = await updateSettings(s => {
        s.externalModelFolders = s.externalModelFolders.filter(f => f !== folder)
        return s.externalModelFolders
      })
      invalidateModelsCache()
      return { success: true, folders }
    } catch (e) { return settingsWriteFailed(e) }
  })
  // ── 图片模型文件夹 ──
  const IMAGE_MODELS_CACHE_TTL = 30_000
  let imageModelsCache: { ts: number; result: ModelFileInfo[] } | null = null
  let imageModelsScanPromise: Promise<ModelFileInfo[]> | null = null
  function invalidateImageModelsCache(): void {
    imageModelsCache = null
    imageModelsScanPromise = null
  }
  async function scanImageModels(force: boolean): Promise<ModelFileInfo[]> {
    if (!force && imageModelsCache && (Date.now() - imageModelsCache.ts) < IMAGE_MODELS_CACHE_TTL) {
      return imageModelsCache.result
    }
    if (imageModelsScanPromise) return imageModelsScanPromise
    imageModelsScanPromise = (async () => {
      const exts = ['.gguf', '.bin', '.ggml']
      const results: ModelFileInfo[] = []
      const seen = new Set<string>()
      const visitedDirs = new Set<string>()
      const scan = async (dir: string, depth = 0): Promise<void> => {
        if (depth > 8) return
        try {
          const realDir = await fsPromises.realpath(dir)
          if (visitedDirs.has(realDir)) return
          visitedDirs.add(realDir)
          const files = await fsPromises.readdir(dir, { withFileTypes: true })
          for (const e of files) {
            if (e.isDirectory()) await scan(join(dir, e.name), depth + 1)
            else if (exts.includes(extname(e.name).toLowerCase()) && !e.name.endsWith('.tmp')) {
              const fp = join(dir, e.name)
              const key = resolve(fp)
              if (seen.has(key)) continue
              seen.add(key)
              const st = await fsPromises.stat(fp)
              results.push({ name: e.name, path: fp, size: st.size, folder: basename(dir), external: true })
            }
          }
        } catch { }
      }
      const settings = await loadSettings()
      for (const folder of settings.imageModelFolders) {
        if (existsSync(folder)) await scan(folder)
      }
      imageModelsCache = { ts: Date.now(), result: results }
      return results
    })().finally(() => { imageModelsScanPromise = null })
    return imageModelsScanPromise
  }
  ipcMain.handle('list-image-models', () => scanImageModels(false))
  ipcMain.handle('list-image-models-refresh', () => scanImageModels(true))
  ipcMain.handle('list-image-model-folders', async () => (await loadSettings()).imageModelFolders)
  ipcMain.handle('add-image-model-folder', async () => {
    const r = await dialog.showOpenDialog({ title: '添加图片模型文件夹', properties: ['openDirectory'] })
    if (r.canceled || !r.filePaths.length) return { success: false }
    const folder = r.filePaths[0]
    try {
      const folders = await updateSettings(s => {
        if (!s.imageModelFolders.includes(folder)) s.imageModelFolders.push(folder)
        return s.imageModelFolders
      })
      invalidateImageModelsCache()
      return { success: true, folders }
    } catch (e) { return settingsWriteFailed(e) }
  })
  ipcMain.handle('remove-image-model-folder', async (_e, folder: string) => {
    try {
      const folders = await updateSettings(s => {
        s.imageModelFolders = s.imageModelFolders.filter(f => f !== folder)
        return s.imageModelFolders
      })
      invalidateImageModelsCache()
      return { success: true, folders }
    } catch (e) { return settingsWriteFailed(e) }
  })
  // ── 语音合成（TTS）模型文件夹 ──
  // 与文字/图片模型文件夹同设计：目录不复制文件，TTS 模型（OuteTTS / WavTokenizer 的 GGUF）
  // 归入通用模型列表，语音合成视图的模型下拉可直接选用
  ipcMain.handle('list-tts-model-folders', async () => (await loadSettings()).ttsModelFolders)
  ipcMain.handle('add-tts-model-folder', async () => {
    const r = await dialog.showOpenDialog({ title: '添加语音合成模型文件夹', properties: ['openDirectory'] })
    if (r.canceled || !r.filePaths.length) return { success: false }
    const folder = r.filePaths[0]
    try {
      const folders = await updateSettings(s => {
        if (!s.ttsModelFolders.includes(folder)) s.ttsModelFolders.push(folder)
        return s.ttsModelFolders
      })
      invalidateModelsCache()
      return { success: true, folders }
    } catch (e) { return settingsWriteFailed(e) }
  })
  ipcMain.handle('remove-tts-model-folder', async (_e, folder: string) => {
    try {
      const folders = await updateSettings(s => {
        s.ttsModelFolders = s.ttsModelFolders.filter(f => f !== folder)
        return s.ttsModelFolders
      })
      invalidateModelsCache()
      return { success: true, folders }
    } catch (e) { return settingsWriteFailed(e) }
  })
  // ── 语音转写（ASR）模型文件夹 ──
  // 与 TTS 模型文件夹同设计：ASR 模型（Qwen3-ASR / granite-speech 主模型 GGUF）归入通用模型列表，
  // 语音转写视图的模型下拉直接选用
  ipcMain.handle('list-asr-model-folders', async () => (await loadSettings()).asrModelFolders)
  ipcMain.handle('add-asr-model-folder', async () => {
    const r = await dialog.showOpenDialog({ title: '添加语音转写模型文件夹', properties: ['openDirectory'] })
    if (r.canceled || !r.filePaths.length) return { success: false }
    const folder = r.filePaths[0]
    try {
      const folders = await updateSettings(s => {
        if (!s.asrModelFolders.includes(folder)) s.asrModelFolders.push(folder)
        return s.asrModelFolders
      })
      invalidateModelsCache()
      return { success: true, folders }
    } catch (e) { return settingsWriteFailed(e) }
  })
  ipcMain.handle('remove-asr-model-folder', async (_e, folder: string) => {
    try {
      const folders = await updateSettings(s => {
        s.asrModelFolders = s.asrModelFolders.filter(f => f !== folder)
        return s.asrModelFolders
      })
      invalidateModelsCache()
      return { success: true, folders }
    } catch (e) { return settingsWriteFailed(e) }
  })
  // ── OCR 模型文件夹 ──
  ipcMain.handle('list-ocr-model-folders', async () => (await loadSettings()).ocrModelFolders)
  ipcMain.handle('add-ocr-model-folder', async () => {
    const r = await dialog.showOpenDialog({ title: '添加 OCR 模型文件夹', properties: ['openDirectory'] })
    if (r.canceled || !r.filePaths.length) return { success: false }
    const folder = r.filePaths[0]
    try {
      const folders = await updateSettings(s => {
        if (!s.ocrModelFolders.includes(folder)) s.ocrModelFolders.push(folder)
        return s.ocrModelFolders
      })
      invalidateModelsCache()
      return { success: true, folders }
    } catch (e) { return settingsWriteFailed(e) }
  })
  ipcMain.handle('remove-ocr-model-folder', async (_e, folder: string) => {
    try {
      const folders = await updateSettings(s => {
        s.ocrModelFolders = s.ocrModelFolders.filter(f => f !== folder)
        return s.ocrModelFolders
      })
      invalidateModelsCache()
      return { success: true, folders }
    } catch (e) { return settingsWriteFailed(e) }
  })
  // ── stable-diffusion.cpp 模型文件夹（图像生成三合一：扩散模型 / VAE / LLM 文本编码器）──
  // 三种角色共用一套 handler，kind 决定读写 settings 里对应的数组
  type SdFolderKind = 'model' | 'vae' | 'llm'
  const sdFolderKey = (kind: SdFolderKind): 'sdModelFolders' | 'sdVaeFolders' | 'sdLlmFolders' =>
    kind === 'model' ? 'sdModelFolders' : kind === 'vae' ? 'sdVaeFolders' : 'sdLlmFolders'
  const SD_FOLDER_TITLES: Record<SdFolderKind, string> = { model: '扩散模型', vae: 'VAE', llm: 'LLM 文本编码器' }
  ipcMain.handle('list-sd-model-folders', async (): Promise<{ model: string[]; vae: string[]; llm: string[] }> => {
    const s = await loadSettings()
    return { model: s.sdModelFolders, vae: s.sdVaeFolders, llm: s.sdLlmFolders }
  })
  ipcMain.handle('add-sd-model-folder', async (_e, kind: SdFolderKind) => {
    if (kind !== 'model' && kind !== 'vae' && kind !== 'llm') return { success: false }
    const r = await dialog.showOpenDialog({ title: `添加${SD_FOLDER_TITLES[kind]}文件夹`, properties: ['openDirectory'] })
    if (r.canceled || !r.filePaths.length) return { success: false }
    const folder = r.filePaths[0]
    const key = sdFolderKey(kind)
    try {
      const folders = await updateSettings(s => {
        if (!s[key].includes(folder)) s[key].push(folder)
        return s[key]
      })
      invalidateModelsCache()
      return { success: true, folders }
    } catch (e) { return settingsWriteFailed(e) }
  })
  ipcMain.handle('remove-sd-model-folder', async (_e, kind: SdFolderKind, folder: string) => {
    if (kind !== 'model' && kind !== 'vae' && kind !== 'llm') return { success: false }
    const key = sdFolderKey(kind)
    try {
      const folders = await updateSettings(s => {
        s[key] = s[key].filter(f => f !== folder)
        return s[key]
      })
      invalidateModelsCache()
      return { success: true, folders }
    } catch (e) { return settingsWriteFailed(e) }
  })
  // ── 自定义聊天模板 (Jinja) ──
  ipcMain.handle('list-chat-templates', async () => {
    if (!existsSync(CHAT_TEMPLATES_DIR)) return []
    const files = await fsPromises.readdir(CHAT_TEMPLATES_DIR)
    const results: ModelFileInfo[] = []
    for (const f of files) {
      if (!f.endsWith('.jinja')) continue
      const fp = join(CHAT_TEMPLATES_DIR, f)
      try {
        const st = await fsPromises.stat(fp)
        results.push({ name: f, path: fp, size: st.size, folder: 'chat-templates', external: false })
      } catch { /* skip */ }
    }
    return results
  })
  // ── 删除模型 ──
  ipcMain.handle('delete-model', (_e, filePath: string) => {
    try {
      if (!isSafePath(MODELS_DIR, filePath)) return { success: false, error: '访问被拒绝' }
      unlinkSync(filePath)
      const dir = dirname(filePath)
      if (dir !== MODELS_DIR) {
        try { if (readdirSync(dir).length === 0) rmdirSync(dir) } catch { }
      }
      invalidateModelsCache()
      return { success: true }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  })
  ipcMain.handle('rename-model', (_e, oldPath: string, newName: string) => {
    try {
      const settings = loadSettingsSync()
      const allDirs = [MODELS_DIR, ...settings.externalModelFolders, ...settings.imageModelFolders, ...settings.ttsModelFolders, ...settings.asrModelFolders, ...settings.ocrModelFolders]
      const resolvedTarget = resolve(oldPath)
      const matches = allDirs.map(d => ({ dir: d, resolvedDir: resolve(d), match: resolvedTarget.startsWith(resolve(d)) }))
      const isAllowed = matches.some(m => m.match)
      if (!isAllowed) {
        return { success: false, error: `Access denied: 模型路径"${oldPath}"不在允许目录内。MODELS_DIR="${MODELS_DIR}", 外部文件夹=[${settings.externalModelFolders.join('; ')}], 匹配详情=[${matches.map(m => `{dir:${m.dir}, resolved:${m.resolvedDir}, match:${m.match}}`).join(', ')}]` }
      }
      const dir = dirname(oldPath)
      const newPath = join(dir, newName + extname(oldPath))
      const isNewAllowed = allDirs.some(d => isSafePath(d, newPath))
      if (!isNewAllowed) return { success: false, error: `Access denied (newPath): ${newPath}` }
      renameSync(oldPath, newPath)
      invalidateModelsCache()
      return { success: true, newPath }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  })
  ipcMain.handle('start-model-download', (_event, opts: {
    url: string
    filename: string
    repoId?: string
    modelFolder?: string
  }) => {
    const id = opts.filename
    if (downloadTasks.has(id)) {
      const t = downloadTasks.get(id)!
      if (t.phase === 'downloading') return { success: false, error: '已在下载中' }
    }
    const folder = opts.modelFolder || opts.repoId?.split('/').pop() || 'downloads'
    const destDir = join(MODELS_DIR, folder)
    if (!isSafePath(MODELS_DIR, destDir)) return { success: false, error: '访问被拒绝' }
    if (!existsSync(destDir)) mkdirSync(destDir, { recursive: true })
    const finalPath = join(destDir, opts.filename)
    if (!isSafePath(MODELS_DIR, finalPath)) return { success: false, error: '访问被拒绝' }
    const tmpPath = finalPath + '.tmp'
    const task: DownloadTask = {
      id, url: opts.url, filename: opts.filename,
      destPath: finalPath, receivedBytes: 0, totalBytes: 0, speed: 0,
      phase: 'downloading', repoId: opts.repoId
    }
    const broadcastProgress = makeDownloadBroadcaster(['model-download-progress'])
    task.cancelFn = startDownload(
      opts.url, tmpPath, 0,
      (received, total, speed) => { task.receivedBytes = received; task.totalBytes = total; task.speed = speed; broadcastProgress(task) },
      () => {
        try { renameSync(tmpPath, finalPath) } catch { }
        task.phase = 'done'; task.speed = 0; broadcastProgress(task, true)
        invalidateModelsCache()
        setTimeout(() => { downloadTasks.delete(id); broadcastTimes.delete(id); lastSent.delete(id) }, 5000)
      },
      (err) => { task.phase = 'error'; task.speed = 0; broadcastProgress(task, true); console.error('下载错误:', err) }
    )
    downloadTasks.set(id, task)
    broadcastProgress(task, true)
    return { success: true, id }
  })
  ipcMain.handle('pause-model-download', (_e, id: string) => {
    const task = downloadTasks.get(id)
    if (!task || task.phase !== 'downloading') return { success: false, error: '未在下载' }
    task.cancelFn?.()
    task.phase = 'paused'
    task.speed = 0

    broadcastTimes.delete(id)
    lastSent.delete(id)
    const payload = {
      id, filename: task.filename, phase: 'paused', speed: 0,
      percent: task.totalBytes > 0 ? Math.round((task.receivedBytes / task.totalBytes) * 100) : 0,
      receivedBytes: task.receivedBytes, totalBytes: task.totalBytes,
      destPath: task.destPath, repoId: task.repoId
    }
    BrowserWindow.getAllWindows().forEach(win => {
      if (!win.isDestroyed()) {
        win.webContents.send('model-download-progress', payload)
        if (task.repoId) win.webContents.send('hf-download-progress', payload)
      }
    })
    return { success: true }
  })
  ipcMain.handle('resume-model-download', (_e, id: string) => {
    const task = downloadTasks.get(id)
    if (!task || task.phase !== 'paused') return { success: false, error: '未暂停' }
    task.phase = 'downloading'
    const tmpPath = task.destPath + '.tmp'

    try { task.receivedBytes = statSync(tmpPath).size } catch { }
    // 统一工厂（补上旧版缺失的 percent/speedBucket 去重，消除重复广播）
    const broadcastProgress = makeDownloadBroadcaster(['model-download-progress'], true)
    const startByte = task.receivedBytes
    task.cancelFn = startDownload(
      task.url, tmpPath, startByte,
      (received, total, speed) => { task.receivedBytes = received; task.totalBytes = total; task.speed = speed; broadcastProgress(task) },
      () => {
        try { renameSync(tmpPath, task.destPath) } catch { }
        task.phase = 'done'; task.speed = 0; broadcastProgress(task, true)
        invalidateModelsCache()
        setTimeout(() => { downloadTasks.delete(id); broadcastTimes.delete(id); lastSent.delete(id) }, 5000)
      },
      (err) => { task.phase = 'error'; task.speed = 0; broadcastProgress(task, true); console.error('恢复下载错误:', err) }
    )
    broadcastProgress(task, true)
    return { success: true }
  })
  ipcMain.handle('cancel-model-download', (_event, id: string) => {
    const task = downloadTasks.get(id)
    if (!task) return { success: false, error: '未找到' }
    if (task.phase === 'done') return { success: true }
    task.cancelFn?.()
    task.phase = 'cancelled'

    try { unlinkSync(task.destPath + '.tmp') } catch { }
    try { unlinkSync(task.destPath) } catch { }
    const payload = { id, filename: task.filename, phase: 'cancelled', percent: 0, receivedBytes: 0, totalBytes: 0, speed: 0 }
    BrowserWindow.getAllWindows().forEach(win => {
      if (!win.isDestroyed()) {
        win.webContents.send('model-download-progress', payload)
        if (task.repoId) win.webContents.send('hf-download-progress', payload)
      }
    })
    downloadTasks.delete(id)
    return { success: true }
  })
  ipcMain.handle('retry-model-download', (_e, id: string) => {
    const task = downloadTasks.get(id)
    if (!task) return { success: false, error: '未找到下载任务' }
    if (task.phase !== 'error' && task.phase !== 'cancelled') return { success: false, error: '当前状态无需重试' }
    // 清理上次残留的临时/目标文件，从头重新开始
    try { unlinkSync(task.destPath + '.tmp') } catch { }
    try { unlinkSync(task.destPath) } catch { }
    task.receivedBytes = 0
    task.totalBytes = 0
    task.phase = 'downloading'
    const tmpPath = task.destPath + '.tmp'
    const broadcast = makeDownloadBroadcaster(['model-download-progress'], true)
    task.cancelFn = startDownload(
      task.url, tmpPath, 0,
      (r, t, speed) => { task.receivedBytes = r; task.totalBytes = t; task.speed = speed; broadcast(task) },
      () => {
        try { renameSync(tmpPath, task.destPath) } catch { }
        task.phase = 'done'; task.speed = 0; broadcast(task, true)
        invalidateModelsCache()
        setTimeout(() => { downloadTasks.delete(id); broadcastTimes.delete(id); lastSent.delete(id) }, 5000)
      },
      (err) => { task.phase = 'error'; task.speed = 0; broadcast(task, true); console.error('重试下载错误:', err) }
    )
    broadcast(task, true)
    return { success: true }
  })
  ipcMain.handle('list-model-downloads', () => {
    return Array.from(downloadTasks.values()).map(t => ({
      id: t.id, url: t.url, filename: t.filename, destPath: t.destPath,
      receivedBytes: t.receivedBytes, totalBytes: t.totalBytes, phase: t.phase,
      percent: t.totalBytes > 0 ? Math.round((t.receivedBytes / t.totalBytes) * 100) : 0
    }))
  })
  // ── 后端注册表（版本化）──
  // 背景：backend 目录含数百 exe/dll，Windows Defender 首次访问每个文件都会实时扫描；
  // 若启动时同步递归全扫，冷启动可卡死 5-15s。
  // 策略：把「扫描结果」升级为带目录指纹的注册表——list-backends 只读注册表即时返回
  // （正常启动路径 readdir 次数为 0），真正的文件系统访问只有后台 revalidate 对已知后端
  // 做的少量确定性 stat（root/exe/commands）。全量递归扫描退化为「首次构建 / 显式重检 /
  // 局部发现新目录」三条通道。
  const BACKEND_REGISTRY_VERSION = 2
  const BACKEND_REGISTRY_FILE = join(app.getPath('userData'), 'backend-registry-v2.json')
  let backendRegistryCache: BackendRegistry | null = null
  let backendRevalidateInflight: Promise<void> | null = null
  let backendWatchTimer: NodeJS.Timeout | null = null

  interface BackendRegistryEntry {
    id: string
    name: string
    path: string
    exe: string | null
    kind: EngineKind
    hasCommands: boolean
    // 目录指纹：用于启动时轻量校验，避免整树重扫
    rootMtimeMs: number
    exeMtimeMs: number | null
    exeSize: number | null
    commandsMtimeMs: number | null
  }
  interface BackendRegistry {
    version: number
    updatedAt: number
    backends: BackendRegistryEntry[]
  }

  // 后端索引诊断日志：默认静默（启动时注册表命中 / 后台校验正常无需打扰用户）。
  // 排查「启动是否走注册表、是否触发重扫」时，把下面注释块换成原实现即可：
  //   console.info('[backend-index]', { source, at: Date.now(), ...extra })
  function logBackendIndex(_source: 'registry' | 'revalidate' | 'full-scan', _extra?: Record<string, unknown>): void {
    /* noop */
  }
  // 原子写入：先写临时文件再 rename。Windows 下 Defender 可能短暂占用目标文件，做有限重试
  async function writeJsonAtomic(file: string, data: unknown): Promise<void> {
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    await fsPromises.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8')
    for (let i = 0; i < 4; i++) {
      try { await fsPromises.rename(tmp, file); return } catch (e) {
        if (i === 3) throw e
        await new Promise(r => setTimeout(r, 60 * (i + 1)))
      }
    }
  }
  async function saveBackendRegistry(): Promise<void> {
    if (!backendRegistryCache) return
    backendRegistryCache.updatedAt = Date.now()
    await writeJsonAtomic(BACKEND_REGISTRY_FILE, backendRegistryCache)
  }
  function loadBackendRegistryDisk(): BackendRegistry | null {
    try {
      if (!existsSync(BACKEND_REGISTRY_FILE)) return null
      const parsed = JSON.parse(readFileSync(BACKEND_REGISTRY_FILE, 'utf-8')) as BackendRegistry
      if (parsed?.version !== BACKEND_REGISTRY_VERSION || !Array.isArray(parsed.backends)) return null
      const allInScope = parsed.backends.every(b => typeof b.path === 'string' && isSafePath(BACKEND_DIR, resolve(b.path)))
      if (!allInScope) return null
      return {
        ...parsed,
        backends: parsed.backends.map(b => ({ ...b, path: resolve(b.path) })),
      }
    } catch { return null }
  }
  // 注册 / 更新单个后端（安装完成、显式重检批量写回时调用）
  async function registerBackend(input: {
    name: string
    basePath: string
    exe: string | null
    kind?: EngineKind
  }): Promise<void> {
    const kind = input.kind ?? detectEngineKind(input.exe, input.name, undefined, input.basePath)
    const exePath = input.exe ? join(input.basePath, input.exe) : null
    const commandsPath = join(input.basePath, commandsFileName(kind))

    let rootStat: import('fs').Stats | null = null
    let exeStat: import('fs').Stats | null = null
    let commandsStat: import('fs').Stats | null = null
    try { rootStat = await fsPromises.stat(input.basePath) } catch { return }
    if (exePath) { try { exeStat = await fsPromises.stat(exePath) } catch { /* exe 可能真不存在 */ } }
    try { commandsStat = await fsPromises.stat(commandsPath) } catch { /* 可选 */ }

    const entry: BackendRegistryEntry = {
      id: input.name,
      name: input.name,
      path: resolve(input.basePath),
      exe: input.exe,
      kind,
      hasCommands: !!commandsStat,
      rootMtimeMs: rootStat.mtimeMs,
      exeMtimeMs: exeStat?.mtimeMs ?? null,
      exeSize: exeStat?.size ?? null,
      commandsMtimeMs: commandsStat?.mtimeMs ?? null,
    }

    if (!backendRegistryCache) backendRegistryCache = { version: BACKEND_REGISTRY_VERSION, updatedAt: Date.now(), backends: [] }
    const idx = backendRegistryCache.backends.findIndex(b => b.id === entry.id)
    if (idx >= 0) backendRegistryCache.backends[idx] = entry
    else backendRegistryCache.backends.push(entry)
    await saveBackendRegistry()
  }
  async function unregisterBackend(id: string): Promise<void> {
    if (!backendRegistryCache) return
    backendRegistryCache.backends = backendRegistryCache.backends.filter(b => b.id !== id)
    await saveBackendRegistry()
  }
  function broadcastBackends(list: BackendRegistryEntry[]): void {
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send('backends-updated', list)
    }
  }
  function sortBackendEntries(list: BackendRegistryEntry[]): BackendRegistryEntry[] {
    return [...list].sort((a, b) => {
      const n = (s: string) => parseInt((s.match(/(\d{3,6})/) || ['0', '0'])[1], 10)
      return n(b.name) - n(a.name)
    })
  }
  /** 后台轻量校验（单飞）：一级目录 diff + 只 stat 已知路径，不递归整树 */
  function scheduleBackendRevalidate(): void {
    if (backendRevalidateInflight) return
    backendRevalidateInflight = (async () => {
      try {
        const prev = backendRegistryCache
        // 1. 读取一级目录列表（一次 readdir，不递归）
        let roots: string[] = []
        try {
          const entries = await fsPromises.readdir(BACKEND_DIR, { withFileTypes: true })
          roots = entries.filter(e => e.isDirectory()).map(e => e.name)
        } catch { roots = [] }

        const known = new Set((prev?.backends ?? []).map(b => b.name.toLowerCase()))
        const current = new Set(roots.map(n => n.toLowerCase()))

        // 2. 对每个已知后端做轻量校验：只 stat 根目录 + exe + commands
        const changed: BackendRegistryEntry[] = []
        for (const b of prev?.backends ?? []) {
          if (!current.has(b.name.toLowerCase())) continue // 目录已删除，下面统一处理
          try {
            const rootStat = await fsPromises.stat(b.path)
            if (rootStat.mtimeMs === b.rootMtimeMs) { changed.push(b); continue }
            // 根目录 mtime 变了：只校验已知 exe 是否还在，别扫
            if (b.exe) {
              try {
                const exeStat = await fsPromises.stat(join(b.path, b.exe))
                changed.push({ ...b, rootMtimeMs: rootStat.mtimeMs, exeMtimeMs: exeStat.mtimeMs, exeSize: exeStat.size })
                continue
              } catch { /* exe 消失了，走局部重发现 */ }
            }
            // exe 丢了：只扫这一个后端
            const found = await findBackendExecutable(b.path)
            if (found) {
              const exeStat = await fsPromises.stat(join(b.path, found))
              changed.push({ ...b, exe: found, kind: refineEngineKind(b.kind, found, b.name, b.path), rootMtimeMs: rootStat.mtimeMs, exeMtimeMs: exeStat.mtimeMs, exeSize: exeStat.size })
            }
            // 找不到就丢弃这条记录
          } catch { /* 目录不可访问，丢弃 */ }
        }

        // 3. 发现新目录：只扫这些，不扫已登记的
        const newNames = roots.filter(n => !known.has(n.toLowerCase()))
        for (const name of newNames) {
          const basePath = join(BACKEND_DIR, name)
          const exe = await findBackendExecutable(basePath)
          if (!exe) continue
          const kind = detectEngineKind(exe, name, undefined, basePath)
          const commandsPath = join(basePath, commandsFileName(kind))
          let rootStat: import('fs').Stats | null = null
          let exeStat: import('fs').Stats | null = null
          let cmdStat: import('fs').Stats | null = null
          try { rootStat = await fsPromises.stat(basePath) } catch { continue }
          try { exeStat = await fsPromises.stat(join(basePath, exe)) } catch { continue }
          try { cmdStat = await fsPromises.stat(commandsPath) } catch { cmdStat = null }
          changed.push({
            id: name, name, path: basePath, exe, kind,
            hasCommands: !!cmdStat,
            rootMtimeMs: rootStat.mtimeMs,
            exeMtimeMs: exeStat.mtimeMs,
            exeSize: exeStat.size,
            commandsMtimeMs: cmdStat?.mtimeMs ?? null,
          })
        }

        const next: BackendRegistry = { version: BACKEND_REGISTRY_VERSION, updatedAt: Date.now(), backends: sortBackendEntries(changed) }
        const changedJson = JSON.stringify(next.backends)
        const prevJson = JSON.stringify(prev?.backends ?? [])
        backendRegistryCache = next
        await saveBackendRegistry()
        logBackendIndex('revalidate', { total: next.backends.length, newDirs: newNames.length, changed: changedJson !== prevJson })
        if (changedJson !== prevJson) broadcastBackends(next.backends)
      } catch (e) {
        console.warn('[backend-registry] revalidate failed:', e)
      } finally {
        backendRevalidateInflight = null
      }
    })()
  }
  /** 一级目录 watcher：只做失效信号 + debounce，不重建 */
  function startBackendWatcher(): void {
    if (!existsSync(BACKEND_DIR)) return
    try {
      const watcher = watch(BACKEND_DIR, { persistent: false }, (_event, filename) => {
        if (!filename) return
        if (backendWatchTimer) clearTimeout(backendWatchTimer)
        backendWatchTimer = setTimeout(() => {
          backendWatchTimer = null
          void scheduleBackendRevalidate()
        }, 1000) // debounce：批量解压/删除时避免风暴
      })
      watcher.on('error', () => { /* 目录被删等瞬时错误，忽略 */ })
    } catch { /* 平台不支持时降级为纯事件驱动 */ }
  }
  /** 全量扫描通道（保留）：仅在注册表彻底损坏 / 用户显式重检时使用 */
  async function scanBackendsAndCache(): Promise<unknown> {
    if (!existsSync(BACKEND_DIR)) {
      return []
    }
    const entries = await fsPromises.readdir(BACKEND_DIR, { withFileTypes: true })
    const backends = await Promise.all(
      entries.filter(d => d.isDirectory()).map(async (d) => {
        const basePath = join(BACKEND_DIR, d.name)
        const exe = await findBackendExecutable(basePath)
        // llama.cpp 分支（turboquant / beellama）与 llama.cpp 同名 exe，需结合目录名识别；
        // unsloth 靠目录内 .engine-kind 标记 / 目录名兜底，并保留已有注册表类型避免重扫降级
        const prevKind = backendRegistryCache?.backends.find(b => b.name === d.name)?.kind
        const kind = refineEngineKind(prevKind, exe, d.name, basePath)
        // 参数集不同，自定义参数文件名也不同：TensorSharp → commands-tensorsharp.json，
        // llama.cpp 分支 → 各自专属文件，其他 → commands-llamacpp.json
        const commandsPath = join(BACKEND_DIR, d.name, commandsFileName(kind))
        return {
          name: d.name,
          path: basePath,
          hasCommands: existsSync(commandsPath),
          exe,
          kind
        }
      })
    )
    backends.sort((a, b) => {
      const n = (s: string) => parseInt((s.match(/(\d{3,6})/) || ['0', '0'])[1], 10)
      return n(b.name) - n(a.name)
    })
    logBackendIndex('full-scan', { count: backends.length })
    return backends
  }
  /** 重扫：registerBackend 批量写回注册表（显式重检 / 首次构建通道） */
  async function rebuildBackendRegistryFromScan(): Promise<BackendRegistryEntry[]> {
    const scanned = (await scanBackendsAndCache()) as Array<{ name: string; path: string; exe: string | null; kind: EngineKind }>
    if (!backendRegistryCache) backendRegistryCache = { version: BACKEND_REGISTRY_VERSION, updatedAt: Date.now(), backends: [] }
    backendRegistryCache.backends = []
    for (const b of scanned) {
      await registerBackend({ name: b.name, basePath: b.path, exe: b.exe, kind: b.kind })
    }
    backendRegistryCache.backends = sortBackendEntries(backendRegistryCache.backends)
    await saveBackendRegistry()
    return backendRegistryCache.backends
  }
  // 保留：作为极端情况的全量失效手段（不做任何扫描，仅丢弃注册表与旧缓存文件）。
  // 供外部模块/调试通道显式触发重新构建，正常运行路径（安装 / 删除）已改为精确更新注册表。
  function invalidateBackendCache(): void {
    backendRegistryCache = null
    try { unlinkSync(BACKEND_REGISTRY_FILE) } catch { /* ignore */ }
    try { unlinkSync(join(app.getPath('userData'), 'backend-scan-cache.json')) } catch { /* ignore */ }
  }
  // 修正历史注册表里的引擎类型误判（如 unsloth 被记成 llamacpp）：目录内标记 / 目录名可识别时以推断为准
  function repairBackendKinds(reg: BackendRegistry): boolean {
    let changed = false
    for (const b of reg.backends) {
      const kind = refineEngineKind(b.kind, b.exe, b.name, b.path)
      if (kind !== b.kind) { b.kind = kind; changed = true }
    }
    return changed
  }
  ipcMain.handle('list-backends', async () => {
    // 正常启动路径：读注册表即时返回，绝不等待任何文件系统扫描。
    if (!backendRegistryCache) backendRegistryCache = loadBackendRegistryDisk()
    if (backendRegistryCache) {
      if (repairBackendKinds(backendRegistryCache)) void saveBackendRegistry()
      logBackendIndex('registry', { count: backendRegistryCache.backends.length })
      void scheduleBackendRevalidate()
      return backendRegistryCache.backends
    }
    // 无注册表（老用户升级 / 首次启动）：立刻返回空数组，后台构建。
    // 前端保持 loading 态，扫描完成后由 'backends-updated' 广播刷新。
    void scheduleBackendRevalidate()
    return []
  })
  // 显式重检：全量重扫并写回注册表（供 UI「重新检测后端」调用）
  ipcMain.handle('rescan-backends', async () => {
    try {
      const backends = await rebuildBackendRegistryFromScan()
      broadcastBackends(backends)
      return { success: true, backends }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  })
  // 兜底通道：注册表彻底损坏或缓存被上游怀疑陈旧时，调用 invalidateBackendCache()
  // 作废当前注册表（不扫描），下次 list-backends 会自动回到"空数组 + 后台重建"路径。
  void invalidateBackendCache
  ipcMain.handle('delete-backend', async (_e, backendName: string) => {
    try {
      const backendPath = join(BACKEND_DIR, backendName)
      if (!isSafePath(BACKEND_DIR, backendPath)) return { success: false, error: '访问被拒绝' }
      if (!existsSync(backendPath)) {
        // 目录本就不存在：顺手清理可能残留的注册表条目
        await unregisterBackend(backendName)
        return { success: true }
      }
      // 异步删除：避免大量小文件时同步递归阻塞主进程（后端目录可达数千文件）
      await fsPromises.rm(backendPath, { recursive: true, force: true })
      // 顺序很重要：先删文件系统，成功后再删注册表条目。
      // 删失败则保留注册表，避免"注册表丢了但目录还在"的中间态
      await unregisterBackend(backendName)
      return { success: true }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  })
  ipcMain.handle('get-commands', async (_e, backendName: string, paramSet?: EngineKind) => {
    const backendPath = join(BACKEND_DIR, backendName)
    if (!isSafePath(BACKEND_DIR, backendPath)) return null
    // 参数集由参数设置里的切换按钮决定，主进程不自动识别引擎
    const ps = normalizeParamSet(paramSet)
    const fileName = commandsFileName(ps)
    const commandsPath = join(backendPath, fileName)
    try {
      if (existsSync(commandsPath)) return JSON.parse(await fsPromises.readFile(commandsPath, 'utf-8'))
    } catch { }
    for (const defaultPath of schemaResourcePaths(ps)) {
      try {
        if (existsSync(defaultPath)) return JSON.parse(await fsPromises.readFile(defaultPath, 'utf-8'))
      } catch { }
    }
    return null
  })
  ipcMain.handle('save-backend-commands', async (_e, backendName: string, schema: unknown, paramSet?: EngineKind) => {
    try {
      const backendPath = join(BACKEND_DIR, backendName)
      if (!isSafePath(BACKEND_DIR, backendPath)) return { success: false, error: '访问被拒绝' }
      if (!existsSync(backendPath)) mkdirSync(backendPath, { recursive: true })
      // 保存到对应参数集的文件（TensorSharp → commands-tensorsharp.json，llama.cpp 分支 → 各自专属文件）
      const ps = normalizeParamSet(paramSet)
      const fileName = commandsFileName(ps)
      writeFileSync(join(backendPath, fileName), JSON.stringify(schema, null, 2))
      return { success: true }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  })
  ipcMain.handle('list-templates', async () => {
    if (!existsSync(TEMPLATES_DIR)) return []
    const files = await fsPromises.readdir(TEMPLATES_DIR)
    const results = await Promise.all(
      files.filter(f => f.endsWith('.json')).map(async (f) => {
        try {
          const text = await fsPromises.readFile(join(TEMPLATES_DIR, f), 'utf-8')
          return { ...JSON.parse(text), _file: f }
        } catch { return null }
      })
    )
    const items = results.filter(Boolean) as Array<Record<string, unknown>>
    await migrateLegacyExternalTemplates(items)
    return items
  })
  // ── 模板文件以模型卡片名称为文件名（重名自动加序号；重命名时同步改文件名）──
  // 模板内容里的 id 仍是唯一主键，文件名只用于直观展示/管理
  function sanitizeTemplateFilename(name: string): string {
    let s = String(name ?? '').trim().replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
    s = s.replace(/\s+/g, ' ').trim().replace(/[. ]+$/g, '')
    return /^\.\.?$/.test(s) ? '' : s
  }
  // 找到 id 对应的模板文件（读 JSON 内容里的 id，文件名已不再等于 id）
  function templateFileForId(id: string): string | null {
    if (!existsSync(TEMPLATES_DIR)) return null
    for (const f of readdirSync(TEMPLATES_DIR).filter(f => f.endsWith('.json'))) {
      try {
        const data = JSON.parse(readFileSync(join(TEMPLATES_DIR, f), 'utf-8'))
        if (String(data.id) === String(id)) return f
      } catch { /* skip unreadable */ }
    }
    return null
  }
  // 生成不与现有模板文件冲突的文件名：desired 被占用时追加 " (n)"
  // existingFile 是同 id 当前文件名，需排除（否则未改名也会被当作占用）
  function uniqueTemplateFilename(desired: string, existingFile: string | null): string {
    const base = desired || randomUUID()
    const taken = new Set(readdirSync(TEMPLATES_DIR).filter(f => f.endsWith('.json')))
    if (existingFile) taken.delete(existingFile)
    if (!taken.has(`${base}.json`)) return base
    let i = 1
    while (taken.has(`${base} (${i}).json`)) i++
    return `${base} (${i})`
  }
  ipcMain.handle('save-template', async (_e, template: Record<string, unknown>) => {
    try {
      const id = (template.id as string) || randomUUID()
      const content = { ...template, id }
      const desired = sanitizeTemplateFilename(template.name as string) || id
      const existingFile = templateFileForId(id)
      const fileName = uniqueTemplateFilename(desired, existingFile)
      // 若文件名随模型名变化，先删旧文件再写新文件（同一 id 的旧文件改名）
      if (existingFile && existingFile !== `${fileName}.json`) {
        try { unlinkSync(join(TEMPLATES_DIR, existingFile)) } catch { }
      }
      writeFileSync(join(TEMPLATES_DIR, `${fileName}.json`), JSON.stringify(content, null, 2))
      return { success: true, id, _file: `${fileName}.json` }
    } catch (err) { return { success: false, error: String(err) } }
  })
  ipcMain.handle('delete-template', (_e, id: string) => {
    const sid = String(id)
    const fileName = templateFileForId(sid)
    // 顺带摘掉这张卡的接管登记，避免界面删了卡、主进程还在按端口采集那个外部服务
    const attached = runningProcesses.get(sid)
    if (attached && !attached.proc) {
      runningProcesses.delete(sid)
      portModelInfos.delete(attached.port)
      hostedModelCache.delete(attached.port)
      lastTtft.delete(sid)
    }
    if (fileName) {
      const fp = join(TEMPLATES_DIR, fileName)
      if (!isSafePath(TEMPLATES_DIR, fp)) return { success: false, error: '访问被拒绝' }
      try { unlinkSync(fp) } catch { }
    }
    try {
      // 同步清理能力检测缓存，避免删除模型卡片后 model-capabilities.json 残留无效条目
      const caps = readModelCaps()
      if (caps[sid]) { delete caps[sid]; writeModelCaps(caps) }
      // 只摘掉映射记录，不删图片文件。
      // logos/ 是用户自己的图库：选图时可直接复用目录内已有图片，同一个文件可能被多张卡片引用，
      // 删卡片顺手删图会毁掉别处还在用的图，也会弄丢用户攒下的素材。
      const lmap = readLogosMap()
      if (lmap[sid]) {
        delete lmap[sid]
        writeLogosMap(lmap)
      }
    } catch { /* 缓存/资源清理失败不影响模板删除主流程 */ }
    return { success: true }
  })

  // ── 外部端点表（APP_ROOT/endpoints.json）──────────────────────────────
  // 与 templates 分开存：地址、协议、API key 只有一份，多张模型卡片引用同一个端点
  // （一个端点挂多个模型名时，每个模型名一张卡）。
  const MODEL_ENDPOINTS_FILE = join(APP_ROOT, 'endpoints.json')
  function readModelEndpoints(): ModelEndpoint[] {
    try {
      if (!existsSync(MODEL_ENDPOINTS_FILE)) return []
      const parsed = JSON.parse(readFileSync(MODEL_ENDPOINTS_FILE, 'utf-8'))
      return Array.isArray(parsed) ? parsed.filter((e: ModelEndpoint) => typeof e?.id === 'string') : []
    } catch { return [] }
  }
  ipcMain.handle('list-model-endpoints', () => readModelEndpoints())
  ipcMain.handle('save-model-endpoint', async (_e, endpoint: ModelEndpoint) => {
    try {
      const id = String(endpoint?.id || randomUUID())
      const now = new Date().toISOString()
      const list = readModelEndpoints()
      const i = list.findIndex((e) => e.id === id)
      const next: ModelEndpoint = { ...endpoint, id, updatedAt: now }
      if (i >= 0) next.createdAt = list[i]!.createdAt || now
      else next.createdAt = endpoint?.createdAt || now
      if (i >= 0) list[i] = next
      else list.push(next)
      await writeJsonAtomic(MODEL_ENDPOINTS_FILE, list)
      return { success: true, id }
    } catch (err) { return { success: false, error: String(err) } }
  })
  ipcMain.handle('delete-model-endpoint', async (_e, id: string) => {
    const sid = String(id)
    const list = readModelEndpoints()
    const next = list.filter((e) => e.id !== sid)
    if (next.length === list.length) return { success: true }
    try {
      await writeJsonAtomic(MODEL_ENDPOINTS_FILE, next)
      return { success: true }
    } catch (err) { return { success: false, error: String(err) } }
  })

  /** 旧卡片就地迁移（list-templates 时跑）。
   *  前两版把端点信息写在卡片自己身上：第一版只有 external + serverPort（本机端口接管），
   *  第二版多了内嵌的 endpoint 对象（远程 URL/key/模型名）。现在这些都归 endpoints.json，
   *  卡片只留 endpointId + endpointModelId。不迁移的话，渲染层会把这些老卡片报成
   *  「没有关联的端点记录了」——那是数据搬家，不是用户做错了什么。 */
  type LegacyInlineEndpoint = {
    baseUrl?: string; api?: EndpointApi; apiKey?: string; modelId?: string; contextWindow?: number; vision?: boolean
  }
  /** 从老接管卡的「外部 :端口 · <模型文件路径>」里抽模型文件名；认不出这个格式（用户自己改过名）就返回空 */
  function legacyModelNameOf(t: Record<string, unknown>): string {
    if (typeof t.endpointModelId === 'string' && t.endpointModelId) return t.endpointModelId
    const tail = (typeof t.name === 'string' ? t.name : '').split(' · ')[1]
    if (!tail) return ''
    const base = tail.split(/[\\/]/).pop() ?? ''
    return /\.gguf$/i.test(base) ? base : ''
  }
  async function migrateLegacyExternalTemplates(items: Array<Record<string, unknown>>): Promise<void> {
    const legacy = items.filter(t => t.external === true && typeof t.endpointId !== 'string')
    if (legacy.length === 0) return
    const endpoints = readModelEndpoints()
    const now = new Date().toISOString()
    let endpointsChanged = false
    for (const t of legacy) {
      const inline = t.endpoint as LegacyInlineEndpoint | undefined
      const port = Number(t.serverPort) || 0
      let ep: ModelEndpoint | undefined
      if (inline?.baseUrl) {
        const baseUrl = String(inline.baseUrl).replace(/\/+$/, '')
        const host = baseUrl.replace(/^https?:\/\//i, '').split('/')[0]
        ep = endpoints.find(e => e.kind === 'remote' && e.baseUrl === baseUrl)
        if (!ep) {
          ep = {
            id: randomUUID(), name: `端点 ${host}`, kind: 'remote', baseUrl,
            api: inline.api ?? 'openai-completions',
            ...(inline.apiKey ? { apiKey: String(inline.apiKey) } : {}),
            modelIds: inline.modelId ? [String(inline.modelId)] : [],
            ...(inline.contextWindow ? { contextWindow: Number(inline.contextWindow) } : {}),
            ...(inline.vision === true ? { vision: true } : {}),
            createdAt: now, updatedAt: now
          }
          endpoints.push(ep)
          endpointsChanged = true
        } else if (inline.modelId && !ep.modelIds.includes(String(inline.modelId))) {
          ep.modelIds = [...ep.modelIds, String(inline.modelId)]
          endpointsChanged = true
        }
        t.endpointId = ep.id
        if (inline.modelId) t.endpointModelId = String(inline.modelId)
      } else if (port > 0) {
        // 老接管卡的名字是主进程按 /props 拼的「外部 :端口 · <模型文件绝对路径>」，
        // 把里面的模型文件名抽出来当端点的模型名，下拉里就能按「模型名 + 端点名」显示
        const displayName = legacyModelNameOf(t)
        ep = endpoints.find(e => e.kind === 'local-port' && e.port === port)
        if (!ep) {
          ep = {
            id: randomUUID(), name: `本机 :${port}`, kind: 'local-port', port,
            modelIds: displayName ? [displayName] : [], createdAt: now, updatedAt: now
          }
          endpoints.push(ep)
          endpointsChanged = true
        } else if (displayName && !ep.modelIds.includes(displayName)) {
          ep.modelIds = [...ep.modelIds, displayName]
          endpointsChanged = true
        }
        t.endpointId = ep.id
        if (displayName) t.endpointModelId = displayName
      } else {
        // 既没有内嵌端点也没有端口：无从推断，留给用户手动处理（不静默改坏数据）
        continue
      }
      delete t.endpoint
      // 卡片文件回写：_file 只是运行时字段，不写进磁盘
      const file = typeof t._file === 'string' ? t._file : ''
      const fp = file ? join(TEMPLATES_DIR, file) : ''
      if (!fp || !isSafePath(TEMPLATES_DIR, fp)) continue
      try {
        const { _file, ...persist } = t
        await fsPromises.writeFile(fp, JSON.stringify(persist, null, 2), 'utf-8')
      } catch { /* 回写失败：本次会话内仍是迁移后的形态，下次启动重试 */ }
    }
    if (endpointsChanged) {
      try { await writeJsonAtomic(MODEL_ENDPOINTS_FILE, endpoints) } catch { /* 写失败不阻断列表返回 */ }
    }
  }
  // ── 原生聊天会话 CRUD（与 templates 同模式） ──
  // 聊天图片附件存储：原图独立落盘，会话 JSON 仅存引用（chatimg://<文件名>）。
  // 若内嵌数 MB base64，流式期间每 3s 节流落盘的 JSON.stringify + 同步写盘会
  // 阻塞主进程（SSE 转发也在主进程），导致 token 输出周期性卡顿。
  const CHAT_IMAGES_DIR = join(CHAT_ASSETS_DIR, 'images')
  const CHATIMG_PREFIX = 'chatimg://'
  const IMG_MIME_EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/bmp': 'bmp', 'image/svg+xml': 'svg' }
  const IMG_EXT_MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp', svg: 'image/svg+xml' }
  function saveChatImageFromDataUrl(dataUrl: string): string | null {
    if (!dataUrl.startsWith('data:')) return null
    const comma = dataUrl.indexOf(',')
    if (comma < 0) return null
    const meta = dataUrl.slice(5, comma) // 如 image/png;base64
    if (!meta.includes('base64')) return null
    const mime = meta.split(';')[0] || 'image/png'
    const buf = Buffer.from(dataUrl.slice(comma + 1), 'base64')
    if (buf.length === 0) return null
    // 内容哈希作文件名：同图自动去重，重复落盘直接跳过
    const hash = createHash('sha1').update(buf).digest('hex')
    const name = `${hash}.${IMG_MIME_EXT[mime] || 'bin'}`
    if (!existsSync(CHAT_IMAGES_DIR)) mkdirSync(CHAT_IMAGES_DIR, { recursive: true })
    const fp = join(CHAT_IMAGES_DIR, name)
    if (!existsSync(fp)) writeFileSync(fp, buf)
    return CHATIMG_PREFIX + name
  }
  ipcMain.handle('save-chat-image', (_e, dataUrl: string): { ok: boolean; ref?: string; error?: string } => {
    try {
      if (typeof dataUrl !== 'string' || dataUrl.length > 64 * 1024 * 1024) return { ok: false, error: '无效图片数据' }
      const ref = saveChatImageFromDataUrl(dataUrl)
      return ref ? { ok: true, ref } : { ok: false, error: '无效的 dataUrl' }
    } catch (err) { return { ok: false, error: String(err) } }
  })
  ipcMain.handle('read-chat-image', async (_e, ref: string): Promise<string | null> => {
    try {
      if (typeof ref !== 'string' || !ref.startsWith(CHATIMG_PREFIX)) return null
      const name = ref.slice(CHATIMG_PREFIX.length)
      if (/[\\/]/.test(name) || name.includes('..')) return null
      const fp = join(CHAT_IMAGES_DIR, name)
      if (!isSafePath(CHAT_IMAGES_DIR, fp) || !existsSync(fp)) return null
      const buf = await fsPromises.readFile(fp)
      const mime = IMG_EXT_MIME[extname(name).slice(1).toLowerCase()] || 'application/octet-stream'
      return `data:${mime};base64,${buf.toString('base64')}`
    } catch { return null }
  })
  // ── Agent 浏览器截图落盘 ──
  // 与聊天原图同目录（复用 read-chat-image 的读取与校验），但文件名固定 screenshot- 前缀，
  // 便于只对截图做 TTL 清理 —— 聊天附件要长期可重发，不能被同一策略删掉。
  const SCREENSHOT_PREFIX = 'screenshot-'
  const SCREENSHOT_TTL_MS = 24 * 3600 * 1000
  const SCREENSHOT_KEEP = 40
  function cleanupBrowserScreenshots(): void {
    try {
      const entries: { name: string; mtimeMs: number }[] = []
      for (const name of readdirSync(CHAT_IMAGES_DIR)) {
        if (!name.startsWith(SCREENSHOT_PREFIX)) continue
        try {
          const st = statSync(join(CHAT_IMAGES_DIR, name))
          if (st.isFile()) entries.push({ name, mtimeMs: st.mtimeMs })
        } catch { /* 忽略单个文件 */ }
      }
      entries.sort((a, b) => b.mtimeMs - a.mtimeMs)
      for (const [i, entry] of entries.entries()) {
        if (i >= SCREENSHOT_KEEP || Date.now() - entry.mtimeMs > SCREENSHOT_TTL_MS) {
          void fsPromises.unlink(join(CHAT_IMAGES_DIR, entry.name)).catch(() => { /* 已被删除 */ })
        }
      }
    } catch { /* 目录不存在 */ }
  }
  ipcInternal.handleSaveBrowserScreenshot = (png: Buffer): { ref?: string; error?: string } => {
    try {
      if (!Buffer.isBuffer(png) || png.length === 0 || png.length > 64 * 1024 * 1024) return { error: '无效的截图数据' }
      if (!existsSync(CHAT_IMAGES_DIR)) mkdirSync(CHAT_IMAGES_DIR, { recursive: true })
      const name = `${SCREENSHOT_PREFIX}${Date.now()}-${createHash('sha1').update(png).digest('hex').slice(0, 8)}.png`
      writeFileSync(join(CHAT_IMAGES_DIR, name), png)
      cleanupBrowserScreenshots()
      return { ref: CHATIMG_PREFIX + name }
    } catch (err) {
      return { error: `保存截图失败：${err instanceof Error ? err.message : String(err)}` }
    }
  }
  cleanupBrowserScreenshots()

  // ── 图像生成页：自动保存 + 历史持久化 ──
  // 生成图以「带参数的描述性文件名」落到 CHAT_IMAGES_DIR；历史清单存 JSON（仅存文件名与元信息，
  // 不内嵌 base64，避免文件巨大）。图片读取按需从磁盘回读成 dataUrl。
  const SD_HISTORY_FILE = join(CHAT_IMAGEGEN_DIR, 'history.json')
  // 标准 PNG 文本元数据：把生成参数/提示词写入 PNG 底层的 tEXt 块（看图工具可读，不影响文件名）
  const SD_CRC_TABLE: number[] = (() => {
    const t = new Array(256).fill(0)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      t[n] = c >>> 0
    }
    return t
  })()
  function sdCrc32(buf: Buffer): number {
    let c = 0xffffffff
    for (let i = 0; i < buf.length; i++) c = SD_CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  function sdPngWithMeta(raw: Buffer, fields: Record<string, string>): Buffer {
    const endMarker = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44]) // 0长度 + "IEND"
    const endIdx = raw.indexOf(endMarker)
    if (endIdx < 0) return raw
    const chunks: Buffer[] = []
    for (const [key, val] of Object.entries(fields)) {
      if (!val || !key) continue
      const keyword = Buffer.from(key)
      const text = Buffer.from(val)
      if (keyword.length === 0 || keyword.length > 79 || keyword.length + 1 + text.length > 8192) continue
      const data = Buffer.concat([keyword, Buffer.from([0]), text])
      const type = Buffer.from('tEXt')
      const len = Buffer.alloc(4)
      len.writeUInt32BE(data.length)
      const crcBuf = Buffer.alloc(4)
      crcBuf.writeUInt32BE(sdCrc32(Buffer.concat([type, data])))
      chunks.push(len, type, data, crcBuf)
    }
    if (chunks.length === 0) return raw
    return Buffer.concat([raw.subarray(0, endIdx), ...chunks, raw.subarray(endIdx)])
  }
  ipcMain.handle('save-images', (_e, opts: { images: string[]; mode?: string; seed?: number; steps?: number; cfg?: number; width?: number; height?: number; prompt?: string; negativePrompt?: string; sampler?: string; scheduler?: string; model?: string }): Promise<{ ok: boolean; files?: string[]; error?: string }> => {
    try {
      if (!opts || !Array.isArray(opts.images) || opts.images.length === 0) return Promise.resolve({ ok: false, error: '无图片数据' })
      if (opts.images.length > 64) return Promise.resolve({ ok: false, error: '图片数量超过上限（64 张）' })
      if (!existsSync(CHAT_IMAGES_DIR)) mkdirSync(CHAT_IMAGES_DIR, { recursive: true })
      const files = opts.images.map((dataUrl, i) => {
        const comma = String(dataUrl || '').indexOf(',')
        const b64 = comma >= 0 ? String(dataUrl).slice(comma + 1) : String(dataUrl)
        const buf = Buffer.from(b64, 'base64')

        // 写入 PNG 底层元数据（tEXt 块）：完整提示词、负向提示词、实际 seed 与生成参数
        const meta: Record<string, string> = {
          prompt: opts.prompt || '',
          'negative_prompt': opts.negativePrompt || '',
          'seed': opts.seed !== undefined ? String(opts.seed) : '',
          'steps': opts.steps !== undefined ? String(opts.steps) : '',
          'cfg_scale': opts.cfg !== undefined ? String(opts.cfg) : '',
          'sampler_name': opts.sampler || '',
          'scheduler': opts.scheduler || '',
          'width': opts.width !== undefined ? String(opts.width) : '',
          'height': opts.height !== undefined ? String(opts.height) : '',
          'model': opts.model || ''
        }
        const png = sdPngWithMeta(buf, meta)
        if (buf.length === 0) throw new Error('无效图片数据')
        const parts = [
          `sd`,
          opts.mode === 'img2img' ? 'img2img' : 'txt2img'
        ]
        if (typeof opts.seed === 'number') parts.push(`s${opts.seed}`)
        if (typeof opts.steps === 'number') parts.push(`steps${opts.steps}`)
        if (typeof opts.cfg === 'number') parts.push(`cfg${opts.cfg}`)
        if (typeof opts.width === 'number' && typeof opts.height === 'number') parts.push(`${opts.width}x${opts.height}`)
        parts.push(`${Date.now()}_${i}`)
        const name = `${parts.join('_')}.png`
        const fp = join(CHAT_IMAGES_DIR, name)
        if (!existsSync(fp)) writeFileSync(fp, png)
        return name
      })
      return Promise.resolve({ ok: true, files })
    } catch (err) { return Promise.resolve({ ok: false, error: String(err) }) }
  })
  ipcMain.handle('read-imagegen-image', async (_e, name: string): Promise<string | null> => {
    try {
      if (typeof name !== 'string' || !name) return null
      if (/[\\/]/.test(name) || name.includes('..')) return null
      const fp = join(CHAT_IMAGES_DIR, name)
      if (!isSafePath(CHAT_IMAGES_DIR, fp) || !existsSync(fp)) return null
      const buf = await fsPromises.readFile(fp)
      return `data:image/png;base64,${buf.toString('base64')}`
    } catch { return null }
  })
  ipcMain.handle('load-imagegen-history', (): unknown[] => {
    try {
      if (!existsSync(SD_HISTORY_FILE)) return []
      const raw = JSON.parse(readFileSync(SD_HISTORY_FILE, 'utf-8'))
      return Array.isArray(raw) ? raw : []
    } catch { return [] }
  })
  ipcMain.handle('save-imagegen-history', (_e, items: unknown[]): boolean => {
    try {
      if (!existsSync(CHAT_IMAGEGEN_DIR)) mkdirSync(CHAT_IMAGEGEN_DIR, { recursive: true })
      writeFileSync(SD_HISTORY_FILE, JSON.stringify(Array.isArray(items) ? items : [], null, 2), 'utf-8')
      return true
    } catch { return false }
  })
  ipcMain.handle('delete-imagegen-images', (_e, names: string[]): boolean => {
    try {
      for (const name of Array.isArray(names) ? names : []) {
        if (typeof name !== 'string' || !name || /[\\/]/.test(name) || name.includes('..')) continue
        const fp = join(CHAT_IMAGES_DIR, name.trim())
        if (isSafePath(CHAT_IMAGES_DIR, fp) && existsSync(fp)) { try { unlinkSync(fp) } catch { /* ignore */ } }
      }
      return true
    } catch { return false }
  })

  // ── 提示词预设（resources/ 下的 JSON 文件，正向/反向各一份，用户可直接编辑）──
  // 结构与 commands-llamacpp.json 一致：dev 指向项目 resources/ 目录，打包后回退到 process.resourcesPath
  interface ImagePresetItem { id: string; tag: string; cn: string; group: string }
  interface ImagePresetGroupJson { name?: unknown; presets?: unknown }
  function imagePresetFileName(slot: 'pos' | 'neg'): string {
    return slot === 'pos' ? 'imagegen-presets-pos.json' : 'imagegen-presets-neg.json'
  }
  function imagePresetResourcePaths(slot: 'pos' | 'neg'): string[] {
    const name = imagePresetFileName(slot)
    return [
      join(APP_ROOT, 'resources', name),
      ...(app.isPackaged ? [join(process.resourcesPath, 'resources', name)] : [])
    ]
  }
  function readImagePresets(slot: 'pos' | 'neg'): ImagePresetItem[] {
    for (const p of imagePresetResourcePaths(slot)) {
      try {
        if (!existsSync(p)) continue
        const parsed: unknown = JSON.parse(readFileSync(p, 'utf-8'))
        if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { groups?: unknown }).groups)) continue
        const items: ImagePresetItem[] = []
          ; (parsed as { groups: ImagePresetGroupJson[] }).groups.forEach((g, gi) => {
            const group = typeof g?.name === 'string' && g.name ? g.name : '其他'
            if (!Array.isArray(g?.presets)) return
            g.presets.forEach((pr, pi) => {
              const o = (pr && typeof pr === 'object' ? pr : {}) as Record<string, unknown>
              items.push({
                id: `preset-${gi}-${pi}`,
                tag: String(o.tag ?? o.prompt ?? ''),
                cn: String(o.cn ?? ''),
                group
              })
            })
          })
        if (items.length > 0) return items
      } catch { /* 继续尝试下一个候选路径 */ }
    }
    return []
  }
  function writeImagePresets(slot: 'pos' | 'neg', items: ImagePresetItem[]): boolean {
    try {
      const target = join(APP_ROOT, 'resources', imagePresetFileName(slot))
      mkdirSync(join(APP_ROOT, 'resources'), { recursive: true })
      const map: Record<string, { tag: string; cn: string }[]> = {}
      items.forEach(it => {
        const group = it.group && it.group.trim() ? it.group : '其他'
          ; (map[group] ??= []).push({ tag: it.tag, cn: it.cn })
      })
      const groups = Object.keys(map).map(g => ({ name: g, presets: map[g] }))
      writeFileSync(target, JSON.stringify({ groups }, null, 2), 'utf-8')
      return true
    } catch { return false }
  }
  ipcMain.handle('load-imagegen-presets', (): { pos: ImagePresetItem[]; neg: ImagePresetItem[] } => ({
    pos: readImagePresets('pos'),
    neg: readImagePresets('neg')
  }))
  ipcMain.handle('save-imagegen-presets', (_e, data: { pos?: ImagePresetItem[]; neg?: ImagePresetItem[] }): boolean => {
    let ok = true
    if (data?.pos) ok = writeImagePresets('pos', data.pos) && ok
    if (data?.neg) ok = writeImagePresets('neg', data.neg) && ok
    return ok
  })
  ipcMain.handle('list-chat-sessions', async () => {
    // sessions/ 里只有会话文件，直接全取即可 —— 不再需要读全目录再靠 id/messages 猜类型
    if (!existsSync(CHAT_SESSIONS_DIR)) return []
    const files = await fsPromises.readdir(CHAT_SESSIONS_DIR)
    const results = await Promise.all(
      files.filter(f => f.endsWith('.json')).map(async (f) => {
        try {
          const text = await fsPromises.readFile(join(CHAT_SESSIONS_DIR, f), 'utf-8')
          const data = JSON.parse(text)
          // 仅做「文件是否损坏/是否本应用的会话」的最低校验（id 是会话的必备字段）
          if (!data || typeof data.id !== 'string') return null
          return data
        } catch { return null }
      })
    )
    return results.filter(Boolean)
  })
  ipcMain.handle('save-chat-session', async (_e, session: Record<string, unknown>) => {
    try {
      const id = (session.id as string) || String(Date.now())
      if (/[\\/]/.test(id) || id.includes('..')) return { success: false, error: '无效的会话 ID' }
      const fp = join(CHAT_SESSIONS_DIR, `${id}.json`)
      if (!isSafePath(CHAT_SESSIONS_DIR, fp)) return { success: false, error: '访问被拒绝' }
      // 兼容旧数据：附件内嵌的原图（data:）转独立文件引用，保持会话 JSON 小体积
      const msgs = session.messages
      if (Array.isArray(msgs)) {
        for (const m of msgs as Array<Record<string, unknown>>) {
          const atts = m?.attachments
          if (!Array.isArray(atts)) continue
          for (const a of atts as Array<Record<string, unknown>>) {
            if (a && a.type === 'image' && typeof a.fullDataUrl === 'string' && a.fullDataUrl.startsWith('data:')) {
              try { const ref = saveChatImageFromDataUrl(a.fullDataUrl); if (ref) a.fullDataUrl = ref } catch { /* 转换失败保留内嵌 */ }
            }
          }
        }
      }
      writeFileSync(fp, JSON.stringify({ ...session, id }, null, 2))
      return { success: true, id }
    } catch (err) { return { success: false, error: String(err) } }
  })
  ipcMain.handle('delete-chat-session', (_e, id: string) => {
    const fp = join(CHAT_SESSIONS_DIR, `${id}.json`)
    if (!isSafePath(CHAT_SESSIONS_DIR, fp)) return { success: false, error: '访问被拒绝' }
    try { if (existsSync(fp)) unlinkSync(fp) } catch { }
    return { success: true }
  })
  ipcMain.handle('list-token-usage', async () => readTokenUsage())
  ipcMain.handle('clear-token-usage', () => { clearTokenUsage(); return { success: true } })
  ipcMain.handle('import-template', async () => {
    try {
      const r = await dialog.showOpenDialog({ title: 'Import Template', defaultPath: TEMPLATES_DIR, filters: [{ name: 'JSON Template', extensions: ['json'] }], properties: ['openFile'] })
      if (r.canceled || !r.filePaths.length) return null
      const data = JSON.parse(readFileSync(r.filePaths[0], 'utf-8'))
      const id = String(Date.now()); data.id = id
      const desired = sanitizeTemplateFilename(data.name as string) || id
      const fileName = uniqueTemplateFilename(desired, null)
      writeFileSync(join(TEMPLATES_DIR, `${fileName}.json`), JSON.stringify(data, null, 2))
      return data
    } catch { return null }
  })
  ipcMain.handle('export-template', async (_e, template: Record<string, unknown>) => {
    try {
      const r = await dialog.showSaveDialog({ title: 'Export Template', defaultPath: `${template.name ?? 'template'}.json`, filters: [{ name: 'JSON Template', extensions: ['json'] }] })
      if (r.canceled || !r.filePath) return { success: false }
      writeFileSync(r.filePath, JSON.stringify(template, null, 2)); return { success: true }
    } catch (err) { return { success: false, error: String(err) } }
  })
  ipcMain.handle('pick-model-file', async () => {
    const r = await dialog.showOpenDialog({ title: 'Select Model File', filters: [{ name: 'GGUF / GGML Models', extensions: ['gguf', 'bin', 'ggml'] }], properties: ['openFile'] })
    if (r.canceled || !r.filePaths.length) return null
    return { name: basename(r.filePaths[0]), path: r.filePaths[0] }
  })
  ipcMain.handle('get-model-logs', (_e, id: string) => modelLogStore.get(String(id)))
  // 原生后端状态与 TS 回退计数（诊断用；生产默认应为 rust 且回退计数不增长）
  ipcMain.handle('native-index-status', () => ({ status: getNativeIndexStatus(), fallbacks: getNativeFallbackStats() }))
  // ── D2 图表渲染（主进程执行：WASM 运行时含字符串求值，渲染进程 CSP 不放行，
  //    见 services/d2Service.ts 的说明；走 IPC 到 Node 环境渲染，返回自包含 SVG）──
  ipcMain.handle('render-d2', async (_e, code: string): Promise<{ svg?: string; error?: string }> => {
    if (typeof code !== 'string' || !code.trim()) return { error: 'D2 源码为空' }
    try {
      return { svg: await renderD2Svg(code) }
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) }
    }
  })
  // ── 图表测试页预设（Mermaid / Recharts / SVG / Infographic / D2 / ECharts）──
  // 扫描项目根目录 chart-presets/<分组>/ 下的原生文件，内容原样读取（不转义、不包装）。
  // 文件名即按钮标题：去掉扩展名，并去掉可选的 "01-" / "01_" 排序前缀。
  ipcMain.handle('get-chart-presets', (): { path: string; groups: Record<'mermaid' | 'recharts' | 'svg' | 'infographic' | 'd2' | 'echarts' | 'vegalite', { label: string; code: string }[]>; error?: string } => {
    const groups: Record<string, { label: string; code: string }[]> = { mermaid: [], recharts: [], svg: [], infographic: [], d2: [], echarts: [], vegalite: [] }
    let error: string | undefined
    for (const key of CHART_PRESET_GROUPS) {
      const dir = join(CHART_PRESETS_DIR, key)
      try {
        if (!existsSync(dir)) continue
        const exts = CHART_PRESET_EXT[key]
        groups[key] = readdirSync(dir)
          .filter(f => exts.includes(extname(f).toLowerCase()))
          .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN', { numeric: true }))
          .flatMap((f) => {
            try {
              const stem = basename(f, extname(f))
              const label = stem.replace(/^\d+[-_]/, '').trim() || stem
              const code = readFileSync(join(dir, f), 'utf-8')
              return code.trim() ? [{ label, code }] : []
            } catch { return [] }
          })
      } catch (e) {
        error = e instanceof Error ? e.message : String(e)
      }
    }
    return {
      path: CHART_PRESETS_DIR,
      groups: groups as Record<'mermaid' | 'recharts' | 'svg' | 'infographic' | 'd2' | 'echarts' | 'vegalite', { label: string; code: string }[]>,
      error,
    }
  })
  // 直接挑一个磁盘上的图表文件读取内容渲染（不复制进 chart-presets 目录，只读不写）
  // 对话框优先落在项目内的 chart-presets/<分组>/ 目录，其次可自由选择任意位置的任意文件。
  ipcMain.handle('pick-chart-file', async (_e, group: string): Promise<{ canceled: boolean; path?: string; name?: string; code?: string; error?: string }> => {
    const key = (CHART_PRESET_GROUPS as readonly string[]).includes(group)
      ? (group as typeof CHART_PRESET_GROUPS[number])
      : 'mermaid'
    const groupDir = join(CHART_PRESETS_DIR, key)
    // 目录可能被用户删掉：逐级回退，保证对话框总能落在项目里的合理位置
    const defaultPath = existsSync(groupDir)
      ? groupDir
      : (existsSync(CHART_PRESETS_DIR) ? CHART_PRESETS_DIR : undefined)
    const exts = CHART_PRESET_EXT[key].map(x => x.replace(/^\./, ''))
    const r = await dialog.showOpenDialog({
      title: `选择${CHART_PRESET_LABEL[key]}文件`,
      defaultPath,
      // 第一个过滤器是本分组对应的原生格式（默认选中），第二个放开自由选择
      filters: [
        { name: `${CHART_PRESET_LABEL[key]} (${exts.map(e => `.${e}`).join(', ')})`, extensions: exts },
        { name: '所有文件', extensions: ['*'] },
      ],
      properties: ['openFile'],
    })
    if (r.canceled || !r.filePaths.length) return { canceled: true }
    const filePath = r.filePaths[0]
    try {
      return { canceled: false, path: filePath, name: basename(filePath), code: readFileSync(filePath, 'utf-8') }
    } catch (e) {
      return { canceled: false, path: filePath, name: basename(filePath), error: e instanceof Error ? e.message : String(e) }
    }
  })
  ipcMain.handle('run-model', async (_e, opts: { id: string; backendPath: string; exe: string; args: string[]; openBrowser: boolean; port: number; paramSet?: EngineKind; kind?: EngineKind }) => {
    let stderrBuf = ''
    const broadcastDiagnosis = (msg: string) => {
      const diag = diagnoseModelFailure(null, `${stderrBuf}\n${msg}`, '', opts.id)
      BrowserWindow.getAllWindows().forEach(win => {
        if (!win.isDestroyed()) win.webContents.send('model-diagnosis', diag)
      })
    }
    if (runningProcesses.has(opts.id)) return { success: false, error: '已在运行中' }
    let exeName = opts.exe
    let exePath = join(opts.backendPath, exeName)
    if (!isSafePath(BACKEND_DIR, exePath)) return { success: false, error: '访问被拒绝' }
    if (!existsSync(exePath)) {
      // 注册表里的 exe 字段可能失效（用户手动改名 / 旧注册表未写全）：
      // 只扫这一个后端目录兜底重新解析，不做全量扫描
      const found = await findBackendExecutable(opts.backendPath)
      if (found) { exeName = found; exePath = join(opts.backendPath, found) }
    }
    // 兜底扫描的 await 间隙内可能已有同 ID 启动（快速双击）：置位前复查一次封死 TOCTOU
    if (runningProcesses.has(opts.id)) return { success: false, error: '已在运行中' }
    // 端口上已有服务应答 = 你在别处起过一个（或接管卡正指向它）。这里就说清楚，别让
    // llama-server 因端口冲突静默退出后只剩一句 exit code
    if (opts.port && (await probeLocalPort(opts.port)).ok) {
      const msg = `端口 ${opts.port} 上已有服务在响应（很可能你在别处启动过它）。想在 Agent 里直接用它就去「外部端点」页按这个端口建端点；要另起一个服务就给这张卡换一个端口。`
      broadcastDiagnosis(msg)
      return { success: false, error: msg }
    }
    // 非 HTTP 占用者（其他程序/未就绪服务）HTTP 探测发现不了，用 OS 级 bind 探测兜底
    if (opts.port && !(await isPortBindable(opts.port))) {
      const msg = `端口 ${opts.port} 已被其他进程占用（无法绑定）。请关闭占用该端口的程序，或给这张卡换一个端口。`
      broadcastDiagnosis(msg)
      return { success: false, error: msg }
    }
    if (!isSafePath(BACKEND_DIR, exePath) || !existsSync(exePath)) {
      broadcastDiagnosis(`可执行文件未找到: ${exePath}`)
      return { success: false, error: `可执行文件未找到: ${exePath}` }
    }
    try {
      // 参数白名单按参数集加载（参数设置里的切换按钮决定，TensorSharp → commands-tensorsharp.json），
      // 文件本身只含对应参数，无需再按引擎二次过滤
      const paramSet = normalizeParamSet(opts.paramSet)
      const { allowed, boolean } = loadSchemaArgs(opts.backendPath, paramSet)
      const safeArgs = validateArgs(opts.args, allowed, boolean)
      // TensorSharp 引擎（按实际可执行文件判断，与参数集无关）官方默认后端为 ggml_cpu（不自动探测 GPU）；
      // 本机存在 NVIDIA GPU 且用户未显式指定 --backend 时，自动注入 ggml_cuda
      const kind = opts.kind ?? detectEngineKind(exeName, opts.backendPath, undefined, opts.backendPath)
      if (kind === 'tensorsharp' && !safeArgs.includes('--backend') && hasNvidiaGpu()) {
        safeArgs.push('--backend', 'ggml_cuda')
      }
      // 模型监控面板的速度数据（decode tok/s、prefill tok/s 等）依赖 llama.cpp 的 /metrics 端点；
      // 该端点需 --metrics 启动参数才启用。模板参数默认未开启，这里对 llama.cpp 系列引擎强制注入，
      // 保证存量模板无需手动改动即可恢复监控数据（TensorSharp / stable-diffusion.cpp / audio.cpp / basalt 无此参数，跳过）
      if (kind !== 'tensorsharp' && kind !== 'sdcpp' && kind !== 'audiocpp' && kind !== 'basalt' && !safeArgs.includes('--metrics')) {
        safeArgs.push('--metrics')
      }
      // basalt 的 HTTP 服务由 serve 子命令提供，形如 basalt serve --model FILE --port N
      if (kind === 'basalt' && safeArgs[0] !== 'serve') safeArgs.unshift('serve')
      const proc = spawn(exePath, safeArgs, { detached: false, stdio: 'pipe', cwd: dirname(exePath), windowsHide: false })
      registerProcess(proc, { kind: 'model', port: opts.port })
      modelLogStore.delete(opts.id) // 新一轮启动：丢弃上一轮的日志缓存
      let prefillResetTimer: ReturnType<typeof setTimeout> | null = null
      // 就绪事件每次启动只播一次：stderr 按累积缓冲整段重解析，「listening on」那行会随
      // 后续每一块日志被重复命中，不锁的话渲染层每次都当成「刚加载完成」再报一次。
      let readyAnnounced = false

      // llama-server 终端日志美化：仅作用于 console 输出，绝不改动原始 text / IPC / 解析逻辑
      const LS_TTY = !!process.stdout.isTTY
      const lsC = (code: number, s: string) => `\x1b[${code}m${s}\x1b[0m`
      const LS_PREFIX = lsC(36, lsC(1, '[llama-server]'))
      const lsLine = (line: string): string => {
        const m = line.match(/^(\d+\.\d+\.\d+\.\d+)\s+([IWE])\s+(\S+)\s+([\s\S]*)$/)
        if (!m) return lsC(90, line)
        const [, ts, lvl, comp, msg] = m
        const lvlC = lvl === 'E' ? 31 : lvl === 'W' ? 33 : 90
        const compC = comp === 'srv' ? 35 : comp === 'slot' ? 34 : 90
        let body = msg
          // 仅以下字段的数值高亮
          .replace(/(prompt eval time|eval time|total time)\s*=\s*([\s\S]*)$/g,
            (_f, label, rest) => `${label} = ${rest.replace(/[\d.]+/g, (n) => lsC(32, n))}`)
          .replace(/(graphs reused|n_tokens|truncated|is_child|f_sim_best|f_keep)\s*=\s*([\d.]+)/g,
            (_f, label, num) => `${label} = ${lsC(32, num)}`)
          // 生成吞吐速率 tg / tg_3s（单位 t/s）数值标红，醒目提示性能数据
          .replace(/(tg_3s|tg)\s*=\s*([\d.]+)/g,
            (_f, label, num) => `${label} = ${lsC(31, num)}`)
          .replace(/>\s*([\d.]+)\s*thold/g, (_f, num) => `> ${lsC(32, num)} thold`)
          .replace(/(security risk|failed|error|NOTICE)/gi, (f) => lsC(31, f))
          .replace(/(listening on|model loaded|ready)/gi, (f) => lsC(32, f))
        return `${lsC(90, ts)} ${lsC(lvlC, lvl)} ${lsC(compC, comp)} ${body}`
      }
      const styleLlamaLog = (text: string): string =>
        LS_TTY ? text.split('\n').map(lsLine).join('\n') : text
      const errParser = createLogParser()
      const outParser = createLogParser()
      proc.stderr?.on('data', (d) => {
        const text = d.toString()
        console.error(`${LS_PREFIX} ${styleLlamaLog(text)}`)
        pushModelLog(opts.id, 'stderr', text)
        // 增量行解析（Rust）：只处理本块新完成的整行，不再对累积 stderrBuf 全量重扫
        for (const ev of errParser.push(text)) {
          if (ev.kind === 'ttft' && ev.ttftMs) {
            lastTtft.set(opts.id, ev.ttftMs)
            BrowserWindow.getAllWindows().forEach(win => {
              if (!win.isDestroyed()) win.webContents.send('metrics-update', { id: opts.id, ttftMs: ev.ttftMs, lastUpdated: Date.now() })
            })
          } else if (ev.kind === 'progress' && ev.progress !== undefined) {
            const progress = ev.progress
            if (prefillResetTimer) { clearTimeout(prefillResetTimer); prefillResetTimer = null }
            const update: Record<string, unknown> = { id: opts.id, prefillProgress: progress }
            BrowserWindow.getAllWindows().forEach(win => {
              if (!win.isDestroyed()) win.webContents.send('metrics-update', update)
            })
            if (progress >= 1) {
              prefillResetTimer = setTimeout(() => {
                BrowserWindow.getAllWindows().forEach(win => {
                  if (!win.isDestroyed()) win.webContents.send('metrics-update', { id: opts.id, prefillProgress: null })
                })
              }, 2000)
            }
          } else if (ev.kind === 'ready' && ev.url && !readyAnnounced) {
            readyAnnounced = true
            BrowserWindow.getAllWindows().forEach(win => {
              if (!win.isDestroyed()) win.webContents.send('model-ready', { id: opts.id, url: ev.url })
            })
          }
        }
        // 累积 stderr 尾部（上限 256KB）供崩溃诊断摘录；不再在此处 split/正则
        stderrBuf += text
        if (stderrBuf.length > 256 * 1024) stderrBuf = stderrBuf.slice(-256 * 1024)
      })
      proc.stdout?.on('data', (d) => {
        const text = d.toString()
        console.log(`${LS_PREFIX} ${styleLlamaLog(text)}`)
        pushModelLog(opts.id, 'stdout', text)
        for (const ev of outParser.push(text)) {
          if (ev.kind === 'ready' && ev.url && !readyAnnounced) {
            readyAnnounced = true
            BrowserWindow.getAllWindows().forEach(win => {
              if (!win.isDestroyed()) win.webContents.send('model-ready', { id: opts.id, url: ev.url })
            })
          } else if (ev.kind === 'json' && ev.json) {
            try {
              const json = JSON.parse(ev.json)
              if (json && typeof json === 'object') {
                json.id = opts.id
                if (json.ttft_ms !== undefined) { json.ttftMs = json.ttft_ms; delete json.ttft_ms }
                BrowserWindow.getAllWindows().forEach(win => {
                  if (!win.isDestroyed()) win.webContents.send('metrics-update', json)
                })
              }
            } catch { /* ignore */ }
          }
        }
      })
      proc.on('error', (err: unknown) => {
        flushModelLogBroadcast(opts.id)
        let msg = String(err)
        if (hasErrnoCode(err) && err.code === 'UNKNOWN' && opts.backendPath.toLowerCase().includes('arm64') && process.arch !== 'arm64') {
          msg = 'Architecture mismatch: You are trying to run an ARM64 backend on an x64 system. Please delete this backend in Settings and download the x64 version.'
        }
        console.error('[llama-server] spawn error:', msg)
        runningProcesses.delete(opts.id)
        if (!_e.sender.isDestroyed()) _e.sender.send('model-error', { id: opts.id, error: msg })
        const diag = diagnoseModelFailure(null, `${stderrBuf}\n${msg}`, '', opts.id)
        BrowserWindow.getAllWindows().forEach(win => {
          if (!win.isDestroyed()) win.webContents.send('model-diagnosis', diag)
        })
      })
      runningProcesses.set(opts.id, { proc, port: opts.port, kind })
      portModelInfos.set(opts.port, { templateId: opts.id, modelPath: extractModelArg(safeArgs) })
      if (metricsPollingEnabled) startMetricsInterval()
      // send initial pid metric immediately
      if (proc.pid !== undefined) {
        const payload = { id: opts.id, pid: proc.pid, lastUpdated: Date.now() }
        BrowserWindow.getAllWindows().forEach(win => {
          if (!win.isDestroyed()) win.webContents.send('metrics-update', payload)
        })
      }
      proc.on('exit', (code) => {
        flushModelLogBroadcast(opts.id)
        if (code !== 0 && runningProcesses.has(opts.id)) {
          const errorLines = stderrBuf.split('\n').filter(l => l.trim()).slice(-5).join('; ')
          const msg = `Process exited with code ${code}${errorLines ? ': ' + errorLines : ''}`
          BrowserWindow.getAllWindows().forEach(win => {
            if (!win.isDestroyed()) win.webContents.send('model-error', { id: opts.id, error: msg })
          })
          const diag = diagnoseModelFailure(code, stderrBuf, '', opts.id)
          BrowserWindow.getAllWindows().forEach(win => {
            if (!win.isDestroyed()) win.webContents.send('model-diagnosis', diag)
          })
        }
        runningProcesses.delete(opts.id)
        portModelInfos.delete(opts.port)
      })
      if (opts.openBrowser) {
        setTimeout(() => {
          openChatWindow(opts.port)
        }, 2500)
      }
      // 启动确认：短窗口内若进程立即退出/报错（端口竞态、参数非法、缺 DLL 等），同步返回失败，
      // 避免渲染层先显示「运行中」再被异步错误事件打回
      const earlyFailure = await new Promise<string | null>((resolveEarly) => {
        if (proc.exitCode !== null || proc.signalCode !== null) {
          resolveEarly(`进程启动后立即退出（退出码 ${proc.exitCode ?? 'null'}）`)
          return
        }
        let settled = false
        const finish = (msg: string | null): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolveEarly(msg)
        }
        const timer = setTimeout(() => finish(null), 300)
        proc.once('error', (err) => finish(String(err)))
        proc.once('exit', (code) => {
          const tail = stderrBuf.split('\n').filter(l => l.trim()).slice(-3).join('; ')
          finish(`进程启动后立即退出（退出码 ${code}）${tail ? '：' + tail : ''}`)
        })
      })
      if (earlyFailure) {
        runningProcesses.delete(opts.id)
        portModelInfos.delete(opts.port)
        return { success: false, error: earlyFailure }
      }
      return { success: true, pid: proc.pid }
    } catch (err: unknown) {
      if (hasErrnoCode(err) && err.code === 'UNKNOWN' && opts.backendPath.toLowerCase().includes('arm64') && process.arch !== 'arm64') {
        const msg = '架构不匹配：你正在 x64 系统上运行 ARM64 版本的后端。请在设置中删除此后端并下载 x64 版本。'
        broadcastDiagnosis(msg)
        return { success: false, error: msg }
      }
      const msg = String(err)
      broadcastDiagnosis(msg)
      return { success: false, error: msg }
    }
  })

  function openChatWindow(port: number, kind: EngineKind = 'llamacpp') {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return
    // TensorSharp 的网页聊天 UI 在 /html（根路径返回 JSON 状态），llama.cpp 在根路径
    const chatUrl = kind === 'tensorsharp' ? `http://127.0.0.1:${port}/html` : `http://127.0.0.1:${port}`
    const candidates = [
      join(process.cwd(), 'assets', 'llama-studio-icon.png'),
      join(__dirname, '../../assets/llama-studio-icon.png'),
      join(app.getAppPath(), 'assets', 'llama-studio-icon.png'),
      // 打包后 assets 不在应用目录内，图标通过 extraResources 随安装包分发
      join(process.resourcesPath, 'assets', 'llama-studio-icon.png')
    ]
    const icon = candidates.find(existsSync)

    const chatWin = new BrowserWindow({
      width: 1024, height: 768, show: true, autoHideMenuBar: true,
      title: 'llama-studio - Llama-UI',
      backgroundColor: '#ffffff',
      ...(icon ? { icon } : {}),
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        sandbox: false,
        contextIsolation: true,
        nodeIntegration: false,
        additionalArguments: ['--window-mode=chat'],
        // 打包版彻底禁用 DevTools，与主窗口策略一致
        devTools: !app.isPackaged
      }
    })
    const rendererUrl = process.env['ELECTRON_RENDERER_URL']
    if (rendererUrl) {
      chatWin.loadURL(`${rendererUrl}?chat_url=${encodeURIComponent(chatUrl)}`)
    } else {
      chatWin.loadFile(join(__dirname, '../renderer/index.html'), { query: { chat_url: chatUrl } })
    }
  }

  ipcMain.handle('open-chat-window', (_e, port: number, kind?: EngineKind) => {
    openChatWindow(port, kind)
  })
  const killByPortAsync = (port: number): Promise<boolean> => {
    if (process.platform !== 'win32') return Promise.resolve(false)
    return new Promise((resolve) => {
      let done = false
      const finish = (killed: boolean) => { if (!done) { done = true; resolve(killed) } }
      const netstatTimer = setTimeout(() => finish(false), 5000)
      let buf = ''
      try {
        const c = spawn('netstat', ['-ano'], { windowsHide: true })
        c.stdout?.on('data', (chunk: Buffer) => { buf += chunk.toString() })
        c.on('exit', () => {
          clearTimeout(netstatTimer)
          const pids = new Set<string>()
          for (const line of buf.split('\n')) {
            const cols = line.trim().split(/\s+/)
            if (cols.length < 5 || cols[3] !== 'LISTENING') continue
            // 精确匹配本地地址的端口后缀（避免 :80 命中 :8080）
            if (!cols[1].endsWith(`:${port}`)) continue
            const pid = cols[cols.length - 1]
            if (pid && pid !== '0') pids.add(pid)
          }
          if (pids.size === 0) { finish(false); return }
          let remaining = pids.size
          let anyKilled = false
          const killOne = (pid: string) => {
            const killTimer = setTimeout(() => {
              if (--remaining === 0) finish(anyKilled)
            }, 3000)
            try {
              const k = spawn('taskkill', ['/F', '/T', '/PID', pid], { windowsHide: true })
              k.on('exit', () => { clearTimeout(killTimer); anyKilled = true; if (--remaining === 0) finish(anyKilled) })
              k.on('error', () => { clearTimeout(killTimer); if (--remaining === 0) finish(anyKilled) })
            } catch { clearTimeout(killTimer); if (--remaining === 0) finish(anyKilled) }
          }
          for (const pid of pids) killOne(pid)
        })
        c.on('error', () => { clearTimeout(netstatTimer); finish(false) })
      } catch { clearTimeout(netstatTimer); finish(false) }
    })
  }
  ipcMain.handle('stop-model', async (_e, id: string) => {
    const entry = runningProcesses.get(id)
    if (entry) {
      runningProcesses.delete(id)
      portModelInfos.delete(entry.port)
      lastTtft.delete(id)
      // 接管项（proc = null）：断开＝只清登记。既不走 killProcessTreeAsync，也不能落到下面
      // 那条 netstat+taskkill 兜底 —— 那会杀掉端口上的任意占用者，正是外部服务被误杀的路径
      if (!entry.proc) {
        hostedModelCache.delete(entry.port)
        return { success: true, detached: true }
      }
      await killProcessTreeAsync(entry.proc)
      if (entry.port) {
        hostedModelCache.delete(entry.port)
        // 仅当整树终止后进程仍未退出（未托管/异常）才按端口兜底清理
        if (entry.proc.exitCode === null && entry.proc.signalCode === null) await killByPortAsync(entry.port)
      }
      return { success: true }
    }
    let port = 0
    let externalCard = false
    const templatesDir = join(APP_ROOT, 'templates')
    if (existsSync(templatesDir)) {
      for (const f of readdirSync(templatesDir)) {
        if (!f.endsWith('.json')) continue
        try {
          const t = JSON.parse(readFileSync(join(templatesDir, f), 'utf-8'))
          if (t.id === id) {
            // 接管卡（external）即便不在运行表里，也绝不能走下面的 killByPort：那条路是按端口
            // taskkill 占用者，而占用者正是用户自己在别处起的服务
            if (t.external === true) { externalCard = true; break }
            if (t.serverPort) { port = t.serverPort; break }
          }
        } catch { }
      }
    }
    if (externalCard) return { success: true, detached: true }
    const killed = port ? await killByPortAsync(port) : false
    if (port) hostedModelCache.delete(port)
    return { success: killed || !port, error: killed || !port ? undefined : '未在运行' }
  })
  // ── 性能基准测试 ──
  interface RunningBenchmark { proc: ChildProcess }
  const runningBenchmarks = new Map<string, RunningBenchmark>()
  // 困惑度语料的临时副本（Windows 构建的 llama-perplexity 无法 fopen 非 ASCII 路径，见实测）
  const stagedCorpusFiles = new Map<string, string>()
  ipcMain.handle('run-benchmark', (_e, opts: { id: string; backendPath: string; exe: string; args: string[] }) => {
    if (runningBenchmarks.has(opts.id)) return { success: false, error: '已在运行中' }
    const exePath = join(opts.backendPath, opts.exe)
    if (!isSafePath(BACKEND_DIR, exePath)) return { success: false, error: '访问被拒绝' }
    if (!existsSync(exePath)) return { success: false, error: `可执行文件未找到: ${exePath}` }
    let spawnArgs = opts.args
    if (opts.exe === 'llama-perplexity.exe') {
      const fi = opts.args.indexOf('-f')
      const corpusPath = fi >= 0 ? opts.args[fi + 1] : undefined
      if (corpusPath && /[^\x00-\x7F]/.test(corpusPath) && existsSync(corpusPath)) {
        try {
          const staged = join(tmpdir(), `llama-studio-corpus-${randomUUID()}.txt`)
          copyFileSync(corpusPath, staged)
          spawnArgs = [...opts.args]
          spawnArgs[fi + 1] = staged
          stagedCorpusFiles.set(opts.id, staged)
        } catch { /* 复制失败时按原路径运行，让工具自行报错 */ }
      }
    }
    const cleanupStagedCorpus = () => {
      const staged = stagedCorpusFiles.get(opts.id)
      if (staged) { try { unlinkSync(staged) } catch { /* ignore */ } stagedCorpusFiles.delete(opts.id) }
    }
    try {
      const proc = spawn(exePath, spawnArgs, { detached: false, stdio: 'pipe', cwd: dirname(exePath), windowsHide: false })
      registerProcess(proc, { kind: 'benchmark' })
      proc.stdout?.on('data', (d) => {
        const text = d.toString()
        BrowserWindow.getAllWindows().forEach(win => { if (!win.isDestroyed()) win.webContents.send('benchmark-log', { id: opts.id, stream: 'stdout', text }) })
      })
      proc.stderr?.on('data', (d) => {
        const text = d.toString()
        BrowserWindow.getAllWindows().forEach(win => { if (!win.isDestroyed()) win.webContents.send('benchmark-log', { id: opts.id, stream: 'stderr', text }) })
      })
      proc.on('error', (err) => {
        runningBenchmarks.delete(opts.id)
        cleanupStagedCorpus()
        BrowserWindow.getAllWindows().forEach(win => { if (!win.isDestroyed()) win.webContents.send('benchmark-error', { id: opts.id, error: String(err) }) })
      })
      proc.on('exit', (code) => {
        runningBenchmarks.delete(opts.id)
        cleanupStagedCorpus()
        BrowserWindow.getAllWindows().forEach(win => { if (!win.isDestroyed()) win.webContents.send('benchmark-done', { id: opts.id, code }) })
      })
      runningBenchmarks.set(opts.id, { proc })
      return { success: true, pid: proc.pid }
    } catch (err) { return { success: false, error: String(err) } }
  })
  ipcMain.handle('stop-benchmark', async (_e, id: string) => {
    const entry = runningBenchmarks.get(id)
    if (!entry) return { success: false, error: '未在运行' }
    runningBenchmarks.delete(id)
    try {
      // 统一走整树终止（原生 Job Object 优先，回退 taskkill /T /F），避免孙进程残留
      await killProcessTreeAsync(entry.proc)
    } catch { /* ignore */ }
    return { success: true }
  })

  // ── 模型工具（GGUF 检查器 / Token 可视化 / 显存计算器）与本地 TTS ──
  // 通用：校验后端目录内的二进制路径（沿用 run-benchmark 的 isSafePath 模式）
  const resolveBackendExe = (backendPath: string, exe: string): { path?: string; error?: string } => {
    const exePath = join(backendPath, exe)
    if (!isSafePath(BACKEND_DIR, exePath)) return { error: '访问被拒绝' }
    if (!existsSync(exePath)) return { error: `可执行文件未找到: ${exe}（当前后端版本可能未包含该工具）` }
    return { path: exePath }
  }
  // 通用：spawn 二进制并收集全部输出（带超时杀进程），供 tokenize / fit-params 这类一次性工具调用
  const runToolProcess = (exePath: string, args: string[], timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> => {
    return new Promise((resolveRun) => {
      let stdout = '', stderr = '', timedOut = false
      const proc = spawn(exePath, args, { detached: false, stdio: 'pipe', cwd: dirname(exePath), windowsHide: true })
      registerProcess(proc, { kind: 'tool' })
      const timer = setTimeout(() => { timedOut = true; killProcessTreeAsync(proc) }, timeoutMs)
      proc.stdout?.on('data', (d) => { stdout += d.toString() })
      proc.stderr?.on('data', (d) => { if (stderr.length < 256 * 1024) stderr += d.toString() })
      proc.on('error', (err) => { clearTimeout(timer); resolveRun({ code: null, stdout, stderr: stderr + String(err), timedOut }) })
      proc.on('exit', (code) => { clearTimeout(timer); resolveRun({ code, stdout, stderr, timedOut }) })
    })
  }

  ipcMain.handle('read-gguf-meta', async (_e, path: string) => {
    try {
      if (!(await isAllowedModelPath(path))) return { error: '访问被拒绝或文件不存在' }
      return await readGgufMeta(path)
    } catch (err) {
      console.warn('[read-gguf-meta] failed:', path, err)
      return { error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('tokenize-text', async (_e, opts: { port?: number; backendPath?: string; modelPath?: string; text: string }) => {
    const text = typeof opts.text === 'string' ? opts.text : ''
    if (!text) return { success: true, tokens: [] }
    // 模式一：运行中的 llama-server，POST /tokenize（带 piece）
    if (opts.port) {
      if (text.length > 100000) return { success: false, error: '文本过长（上限 100000 字符）', tokens: [] }
      try {
        const result = await new Promise<{ tokens: unknown[] }>((resolveReq, rejectReq) => {
          const body = JSON.stringify({ content: text, with_pieces: true })
          const req = http.request({
            hostname: '127.0.0.1', port: opts.port, path: '/tokenize', method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
            agent: httpAgent, timeout: 30000
          }, (res) => {
            let data = ''
            res.on('data', (c) => { data += c })
            res.on('end', () => {
              try {
                if (res.statusCode !== 200) return rejectReq(new Error(`HTTP ${res.statusCode}`))
                resolveReq(JSON.parse(data))
              } catch (e) { rejectReq(e) }
            })
          })
          req.on('timeout', () => { req.destroy(new Error('请求超时')) })
          req.on('error', rejectReq)
          req.write(body); req.end()
        })
        const tokens = (Array.isArray(result.tokens) ? result.tokens : []).map((t) => {
          if (typeof t === 'number') return { id: t, piece: '' }
          const obj = t as { id?: number; piece?: unknown }
          // piece 在非法 UTF-8 时会以字节数组形式返回
          const piece = typeof obj.piece === 'string' ? obj.piece
            : Array.isArray(obj.piece) ? Buffer.from(obj.piece as number[]).toString('utf-8') : ''
          return { id: obj.id ?? 0, piece }
        })
        return { success: true, tokens }
      } catch (err) {
        return { success: false, error: `调用 /tokenize 失败: ${err instanceof Error ? err.message : String(err)}`, tokens: [] }
      }
    }
    // 模式二：spawn llama-tokenize（仅加载词表）
    if (!opts.backendPath || !opts.modelPath) return { success: false, error: '缺少后端或模型路径', tokens: [] }
    if (text.length > 8000) return { success: false, error: '二进制模式文本上限 8000 字符，请改用运行中模型', tokens: [] }
    if (!(await isAllowedModelPath(opts.modelPath))) return { success: false, error: '模型路径访问被拒绝', tokens: [] }
    const exe = resolveBackendExe(opts.backendPath, 'llama-tokenize.exe')
    if (!exe.path) return { success: false, error: exe.error, tokens: [] }
    const run = await runToolProcess(exe.path, ['-m', opts.modelPath, '-p', text], 120000)
    if (run.timedOut) return { success: false, error: '分词超时', tokens: [] }
    if (run.code !== 0) return { success: false, error: `llama-tokenize 退出码 ${run.code}: ${run.stderr.slice(-500)}`, tokens: [] }
    // 输出行格式：`123456 -> 'piece'`；piece 可能含换行，用前瞻下一条记录的惰性匹配跨行提取
    const tokens: { id: number; piece: string }[] = []
    const re = /^\s*(\d+) -> '([\s\S]*?)'\r?\n(?=\s*\d+ -> '|\s*$)/gm
    let m: RegExpExecArray | null
    while ((m = re.exec(run.stdout)) !== null) tokens.push({ id: parseInt(m[1], 10), piece: m[2] })
    return { success: true, tokens }
  })

  ipcMain.handle('fit-params', async (_e, opts: { backendPath: string; modelPath: string; ctxSize?: number; kvType?: string }) => {
    if (!(await isAllowedModelPath(opts.modelPath))) return { success: false, error: '模型路径访问被拒绝' }
    const exe = resolveBackendExe(opts.backendPath, 'llama-fit-params.exe')
    if (!exe.path) return { success: false, error: exe.error }
    const args = ['-m', opts.modelPath]
    // -c 省略（或 0）时交给工具按实际显存自动拟合最大上下文
    if (opts.ctxSize && opts.ctxSize > 0) args.push('-c', String(Math.floor(opts.ctxSize)))
    // KV 精度：f16 为默认不传，其余透传 -ctk/-ctv
    const kv = typeof opts.kvType === 'string' ? opts.kvType : 'f16'
    if (kv !== 'f16') args.push('-ctk', kv, '-ctv', kv)
    const run = await runToolProcess(exe.path, args, 120000)
    if (run.timedOut) return { success: false, error: '参数拟合超时' }
    if (run.code !== 0) return { success: false, error: `llama-fit-params 退出码 ${run.code}: ${run.stderr.slice(-500)}`, log: run.stderr }
    const lines = run.stdout.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
    // stdout 末行即拟合参数（如 "-c 72448 -ngl -1"，MoE 模型可能附带 -ot 张量卸载规则）
    const fitted = [...lines].reverse().find(l => l.startsWith('-')) || ''
    const ctxMatch = fitted.match(/(?:^|\s)-c\s+(\d+)/)
    const nglMatch = fitted.match(/(?:^|\s)-ngl\s+(-?\d+)/)
    return {
      success: true,
      fittedArgs: fitted || undefined,
      ctxSize: ctxMatch ? parseInt(ctxMatch[1], 10) : undefined,
      gpuLayers: nglMatch ? parseInt(nglMatch[1], 10) : undefined,
      log: run.stderr
    }
  })

  // 显存计算器：轻量返回 GPU 显存（复用 nvidia-smi 缓存；非 N 卡/无缓存时返回 null）
  ipcMain.handle('get-gpu-vram', async (): Promise<{ name: string; totalMiB: number; usedMiB: number } | null> => {
    await refreshGpuData()
    if (!cachedGpuData || cachedGpuData.memoryTotal === null) return null
    return { name: cachedGpuData.name, totalMiB: cachedGpuData.memoryTotal, usedMiB: cachedGpuData.memoryUsed ?? 0 }
  })

  // Chat 模板分析：模板文本写临时 jinja → llama-template-analysis.exe --template-file → 返回原始报告（解析在渲染层）
  ipcMain.handle('analyze-template', async (_e, opts: { backendPath: string; template: string }) => {
    const template = String(opts.template ?? '')
    if (!template.trim()) return { success: false, error: '模板内容为空' }
    if (template.length > 256 * 1024) return { success: false, error: '模板过大（上限 256KB）' }
    const exe = resolveBackendExe(opts.backendPath, 'llama-template-analysis.exe')
    if (!exe.path) return { success: false, error: exe.error }
    const tplPath = join(tmpdir(), `llama-studio-tpl-${randomUUID()}.jinja`)
    try {
      writeFileSync(tplPath, template, 'utf-8')
      const run = await runToolProcess(exe.path, ['--template-file', tplPath], 60000)
      if (run.timedOut) return { success: false, error: '模板分析超时' }
      // 注意：该工具把报告写到 stderr 且带 ANSI 颜色码（实测），合并两路输出并剥离后再判断
      const report = (run.stdout + run.stderr).replace(/\u001b\[[0-9;]*m/g, '').trim()
      if (run.code !== 0 && !report.includes('ANALYSIS COMPLETE')) {
        return { success: false, error: `llama-template-analysis 退出码 ${run.code}: ${report.slice(-500)}` }
      }
      return { success: true, report }
    } catch (err) {
      return { success: false, error: String(err) }
    } finally {
      try { unlinkSync(tplPath) } catch { /* ignore */ }
    }
  })

  // ── 本地 TTS（llama-tts.exe 生成 wav，返回 base64 供渲染层播放）──
  // 两种模式：qwen3 = 新版单模型 TTS（Qwen3-TTS，--tts-lang/--tts-speaker-file/--output），
  // outetts = 经典双模型（OuteTTS + WavTokenizer 声码器，-mv/-o）
  const runningTts = new Map<string, ChildProcess>()
  ipcMain.handle('tts-generate', async (_e, opts: { id: string; backendPath: string; modelPath: string; vocoderPath?: string; text: string; lang?: string; speakerFile?: string; mmprojPath?: string; qwen3?: boolean }) => {
    if (runningTts.has(opts.id)) return { success: false, error: '该朗读任务已在进行中' }
    if (!(await isAllowedModelPath(opts.modelPath))) {
      return { success: false, error: 'TTS 模型路径访问被拒绝，请在设置中重新选择' }
    }
    if (!opts.qwen3 && opts.vocoderPath && !(await isAllowedModelPath(opts.vocoderPath))) {
      return { success: false, error: 'TTS 声码器路径访问被拒绝，请在设置中重新选择' }
    }
    if (opts.qwen3 && opts.mmprojPath && !(await isAllowedModelPath(opts.mmprojPath))) {
      return { success: false, error: 'TTS 音频投影路径访问被拒绝，请重新选择' }
    }
    if (opts.qwen3 && opts.speakerFile && !(await isAllowedAudioPath(opts.speakerFile))) {
      return { success: false, error: 'TTS 参考音频路径访问被拒绝，请重新选择' }
    }
    const exe = resolveBackendExe(opts.backendPath, 'llama-tts.exe')
    if (!exe.path) return { success: false, error: exe.error }
    const text = String(opts.text ?? '').slice(0, 500)
    if (!text.trim()) return { success: false, error: '朗读文本为空' }
    const outPath = join(tmpdir(), `llama-studio-tts-${randomUUID()}.wav`)
    const args = ['-m', opts.modelPath, '-p', text]
    if (opts.qwen3) {
      // Qwen3-TTS 的说话人编码器打包在 mmproj GGUF 中，缺它新版 llama-tts 直接报
      // "no mmproj provided, use --mmproj"
      if (!opts.mmprojPath) return { success: false, error: '缺少 Qwen3-TTS 音频投影（mmproj）路径，请在模型配置中选择' }
      args.push('--mmproj', opts.mmprojPath)
      if (opts.lang) args.push('--tts-lang', opts.lang)
      if (opts.speakerFile) args.push('--tts-speaker-file', opts.speakerFile)
      args.push('--output', outPath)
    } else {
      if (!opts.vocoderPath) return { success: false, error: '缺少声码器模型路径' }
      args.push('-mv', opts.vocoderPath, '-o', outPath)
    }
    try {
      const result = await new Promise<{ code: number | null; stderr: string; timedOut: boolean }>((resolveRun) => {
        let stderr = '', timedOut = false
        const proc = spawn(exe.path!, args, { detached: false, stdio: 'pipe', cwd: dirname(exe.path!), windowsHide: true })
        registerProcess(proc, { kind: 'tts' })
        runningTts.set(opts.id, proc)
        const timer = setTimeout(() => { timedOut = true; killProcessTreeAsync(proc) }, 180000)
        proc.stderr?.on('data', (d) => { if (stderr.length < 128 * 1024) stderr += d.toString() })
        proc.on('error', (err) => { clearTimeout(timer); runningTts.delete(opts.id); resolveRun({ code: null, stderr: stderr + String(err), timedOut }) })
        proc.on('exit', (code) => { clearTimeout(timer); runningTts.delete(opts.id); resolveRun({ code, stderr, timedOut }) })
      })
      if (result.timedOut) return { success: false, error: '语音生成超时' }
      if (result.code !== 0 || !existsSync(outPath)) {
        const tail = result.stderr.slice(-500)
        // 新版 llama-tts（libmtmd 音频支持）才认识 --tts-lang/--tts-speaker-file；
        // 旧版二进制对未知参数报 invalid argument，此时给出升级提示而非晦涩的退出码
        const hint = opts.qwen3 && /invalid argument|unknown argument|unrecognized/i.test(tail)
          ? '。当前 llama-tts 版本过旧不支持 Qwen3-TTS：请在「后端管理」下载新版本 llama.cpp（2025 年底之后、含多模态音频的构建）'
          : ''
        return { success: false, error: result.code === null ? 'llama-tts 被中止' : `llama-tts 退出码 ${result.code}: ${tail}${hint}` }
      }
      const wav = await fsPromises.readFile(outPath)
      // 防残缺产出：验证 RIFF/WAVE 头与最小长度，否则渲染层会拿到解码不了的音频
      if (wav.length <= 44 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
        return { success: false, error: `llama-tts 产出无效 wav（${wav.length} 字节）: ${result.stderr.slice(-300)}` }
      }
      return { success: true, wavBase64: wav.toString('base64') }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    } finally {
      try { if (existsSync(outPath)) unlinkSync(outPath) } catch { /* ignore */ }
    }
  })
  ipcMain.handle('tts-stop', async (_e, id: string) => {
    const proc = runningTts.get(id)
    if (!proc) return { success: false, error: '未在运行' }
    runningTts.delete(id)
    await killProcessTreeAsync(proc)
    return { success: true }
  })

  // ── 本地语音转写（llama-mtmd-cli.exe，libmtmd 多模态 ASR，无需 whisper.cpp）──
  // 用法：-m 主模型 --mmproj 音频投影 --audio 音频文件 -p 转写提示 --jinja --temp 0，
  // 转写文本输出到 stdout。支持 granite-speech / LFM2.5-Audio / Qwen3-Omni 等 mtmd 音频模型
  const runningStt = new Map<string, ChildProcess>()
  ipcMain.handle('stt-transcribe', async (_e, opts: { id: string; backendPath: string; modelPath: string; mmprojPath: string; audioPath: string; prompt?: string }) => {
    if (runningStt.has(opts.id)) return { success: false, error: '该转写任务已在进行中' }
    if (!(await isAllowedModelPath(opts.modelPath))) {
      return { success: false, error: '转写模型路径访问被拒绝，请在设置中重新选择' }
    }
    if (!(await isAllowedModelPath(opts.mmprojPath))) {
      return { success: false, error: '音频投影（mmproj）路径访问被拒绝，请重新选择' }
    }
    if (!(await isAllowedAudioPath(opts.audioPath))) {
      return { success: false, error: '音频文件路径访问被拒绝，请重新选择' }
    }
    const exe = resolveBackendExe(opts.backendPath, 'llama-mtmd-cli.exe')
    if (!exe.path) return { success: false, error: exe.error }
    const prompt = String(opts.prompt ?? '').trim().slice(0, 2000)
    if (!prompt) return { success: false, error: '转写提示词为空' }
    const args = ['-m', opts.modelPath, '--mmproj', opts.mmprojPath, '--audio', opts.audioPath, '-p', prompt, '--jinja', '--temp', '0']
    try {
      const result = await new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolveRun) => {
        let stdout = '', stderr = '', timedOut = false
        const proc = spawn(exe.path!, args, { detached: false, stdio: 'pipe', cwd: dirname(exe.path!), windowsHide: true })
        registerProcess(proc, { kind: 'stt' })
        runningStt.set(opts.id, proc)
        const timer = setTimeout(() => { timedOut = true; killProcessTreeAsync(proc) }, 300000)
        proc.stdout?.on('data', (d) => { if (stdout.length < 256 * 1024) stdout += d.toString() })
        proc.stderr?.on('data', (d) => { if (stderr.length < 256 * 1024) stderr += d.toString() })
        proc.on('error', (err) => { clearTimeout(timer); runningStt.delete(opts.id); resolveRun({ code: null, stdout, stderr: stderr + String(err), timedOut }) })
        proc.on('exit', (code) => { clearTimeout(timer); runningStt.delete(opts.id); resolveRun({ code, stdout, stderr, timedOut }) })
      })
      if (result.timedOut) return { success: false, error: '语音转写超时（5 分钟）' }
      const tail = result.stderr.slice(-600)
      if (result.code !== 0) {
        // 旧版/无音频支持的二进制对 --mmproj/--audio 等参数报 invalid argument
        const hint = /invalid argument|unknown argument|unrecognized|no such option/i.test(tail)
          ? '。当前 llama.cpp 版本过旧或不含多模态音频支持：请在「后端管理」下载新版本 llama.cpp（2025 年底之后构建，需包含 llama-mtmd-cli.exe）'
          : ''
        return { success: false, error: result.code === null ? 'llama-mtmd-cli 被中止' : `llama-mtmd-cli 退出码 ${result.code}: ${tail}${hint}` }
      }
      // stdout 即转写文本；剥离 ANSI 色码、<asr_text> 标签、"language xxx" 标记与前导逗号
      const text = result.stdout
        .replace(/\u001b\[[0-9;]*m/g, '')
        .replace(/<\/?asr_text>/gi, '')
        .split(/\r?\n/)
        .filter(l => !/^\s*(llama_|main:|ggml_|mtmd|srv |\[llama|loading|\.\.\.|gguf)/i.test(l.trim()))
        .filter(l => !/^language\s+\w+$/i.test(l.trim()))
        .join('\n')
        .replace(/\blanguage\s+[a-z]+\b\s*/gi, '')
        .replace(/^\s*,+\s*/, '')
        .trim()
      if (!text) return { success: false, error: `转写无输出: ${tail.slice(-300)}` }
      return { success: true, text }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  })
  ipcMain.handle('stt-stop', async (_e, id: string) => {
    const proc = runningStt.get(id)
    if (!proc) return { success: false, error: '未在运行' }
    runningStt.delete(id)
    await killProcessTreeAsync(proc)
    return { success: true }
  })

  let cancelBackendDl: (() => void) | null = null
  let pauseBackendDl: (() => void) | null = null
  // 最近一次后端包下载参数：暂停后供「继续」复用；成功/失败/取消后清空。
  // startByte 记录暂停瞬间的真实已下载字节数（文件被预分配为完整大小，
  // 续传必须用真实进度，不能按文件大小推断，否则会误判残留完整文件而删档重下）
  let lastBackendDlOpts: { url: string; version: string; assetName: string; digest?: string; startByte?: number; kind?: EngineKind } | null = null

  // ── 共享的后端发布版本检查（llama.cpp 与 TensorSharp 通用，均直连 GitHub）──
  // repo 形如「owner/name」，由渲染进程显式传入；缺省为 llama.cpp。
  async function checkBackendRelease(repo: string) {
    let release = await fetchGithubJsonCached(`https://api.github.com/repos/${repo}/releases/latest`) as any
    if (!release || !release.assets) return { error: 'GitHub 返回数据无效' }
    const isMac = process.platform === 'darwin'
    const isLinux = process.platform === 'linux'
    const arch = process.arch
    const isTs = repo.toLowerCase().includes('tensorsharp')
    const isSdcpp = repo.toLowerCase().includes('stable-diffusion.cpp')
    const isAudioCpp = repo.toLowerCase().includes('audio.cpp')
    const isBasalt = repo.toLowerCase().includes('basalt')
    const isUnsloth = repo.toLowerCase().includes('unsloth')
    const isBob = repo.toLowerCase() === 'bndrwe/bob'
    // 平台资产筛选器（抽成函数，供 latest 和回退 releases 共用）
    const filterPlatformAssets = (r: any) => r.assets.filter((a: any) => {
      const n = a.name.toLowerCase()
      // Bob：仅 Windows，直取三个裸 exe（排除 noavx / SHA256SUMS 等）
      if (isBob) return process.platform === 'win32' && /^bob-(gpu-|fbx-)?windows-x86_64\.exe$/.test(n)
      if (n.startsWith('cudart-') || n.includes('cuda-runtime')) return false
      if (isTs && !n.includes('tensorsharp-server')) return false
      if (isSdcpp && !n.startsWith('sd-')) return false
      if (isMac) {
        if (isSdcpp || isAudioCpp) {
          if (!n.endsWith('.zip')) return false
          if (!n.includes('darwin') && !n.includes('macos')) return false
          if (!n.includes('audiocpp') && isAudioCpp) return false
          if (arch === 'x64' && n.includes('arm64')) return false
          if (arch === 'arm64' && !n.includes('arm64')) return false
          return true
        }
        if (!n.endsWith('.tar.gz')) return false
        if (isTs) {
          if (!n.includes('osx')) return false
          if (arch === 'x64' && n.includes('arm64')) return false
          return true
        }
        if (!n.includes('macos')) return false
        if (arch === 'arm64' && !n.includes('arm64')) return false
        if (arch === 'x64' && n.includes('arm64')) return false
        return true
      }
      if (isLinux) {
        if (isSdcpp || isAudioCpp) {
          if (!n.endsWith('.zip')) return false
          if (!n.includes('linux')) return false
          if (arch === 'x64' && n.includes('arm64')) return false
          if (arch === 'arm64' && !n.includes('arm64')) return false
          return true
        }
        if (!n.endsWith('.tar.gz')) return false
        if (isTs) return n.includes('linux-x64') && !n.includes('arm64')
        // basalt / unsloth 的 Linux 包命名为 linux-x64，而非官方的 ubuntu-*，单独放行
        if (!n.includes('ubuntu') && !((isBasalt || isUnsloth) && n.includes('linux'))) return false
        if (arch === 'arm64' && !n.includes('arm64')) return false
        if (arch === 'x64' && n.includes('arm64')) return false
        return true
      }
      if (!n.endsWith('.zip')) return false
      if (!(n.includes('win') || n.includes('windows'))) return false
      if (arch === 'x64' && n.includes('arm64')) return false
      if (arch === 'arm64' && n.includes('x64')) return false
      return true
    })
    let platformAssets = filterPlatformAssets(release)
    // 兜底：若 latest release 无当前平台资产（如 llama.cpp 的 v0.3.0 仅有源码标记无包），
    // 回退到 releases 列表找最新一个含有平台资产的可下载 release
    if (platformAssets.length === 0 && !isTs && !isSdcpp && !isAudioCpp && !isBob) {
      const allReleases = await fetchGithubJsonCached(`https://api.github.com/repos/${repo}/releases?per_page=20`) as any[]
      if (Array.isArray(allReleases)) {
        for (const r of allReleases) {
          if (!r || !r.assets) continue
          platformAssets = filterPlatformAssets(r)
          if (platformAssets.length > 0) { release = r; break }
        }
      }
    }
    // 版本号解析（版本目录名 = tagName + '-' + 资产名，版本号位于开头）：
    // 点分版本：v3.1.2.0 → [3,1,2,0]、v0.4.2 → [0,4,2]、tqp-v0.3.0-… → [0,3,0]；
    // 构建号：b4379 → [4379]、4379 → [4379]；解析失败返回 null。
    // 注意必须锚定字符串开头，否则会误取资产名里的 cuda-13.1 等无关数字段
    const parseVersion = (s: string): number[] | null => {
      const dot = s.match(/^v?(\d+(?:\.\d+){1,4})/i)
      if (dot) return dot[1].split('.').map(n => parseInt(n, 10))
      const dotPrefixed = s.match(/^[a-z0-9]+[-_]v?(\d+(?:\.\d+){1,4})/i)
      if (dotPrefixed) return dotPrefixed[1].split('.').map(n => parseInt(n, 10))
      const build = s.match(/^[a-z]+[-_]b?(\d{3,6})/i) || s.match(/^b?(\d{3,6})/i)
      if (build) return [parseInt(build[1], 10)]
      return null
    }
    // 逐位比较版本数组（缺位补 0）：a < b → -1，a === b → 0，a > b → 1
    const cmpVersion = (a: number[], b: number[]): number => {
      const len = Math.max(a.length, b.length)
      for (let i = 0; i < len; i++) {
        const av = a[i] ?? 0, bv = b[i] ?? 0
        if (av !== bv) return av < bv ? -1 : 1
      }
      return 0
    }
    // 引擎识别（与 detectEngineKind 同语义）：只与同引擎的已装目录比较，避免跨引擎版本串扰
    const repoLower = repo.toLowerCase()
    // unsloth 仓库名含 llama.cpp，必须放在默认分支之前单独识别，否则版本比较会串到官方 llama.cpp
    const repoKind = repoLower.includes('bndrwe/bob') ? 'bob'
      : repoLower.includes('unsloth') ? 'unsloth'
      : repoLower.includes('basalt') ? 'basalt'
        : repoLower.includes('tensorsharp') ? 'tensorsharp'
          : repoLower.includes('turboquant') ? 'turboquant'
            : repoLower.includes('beellama') ? 'beellama'
              : repoLower.includes('stable-diffusion.cpp') ? 'sdcpp'
                : repoLower.includes('audio.cpp') ? 'audiocpp'
                  : 'llamacpp'
    const latestVer = parseVersion(String(release.tag_name))
    let isNewer = true
    if (existsSync(BACKEND_DIR)) {
      for (const d of readdirSync(BACKEND_DIR, { withFileTypes: true }).filter(d => d.isDirectory())) {
        const dn = d.name.toLowerCase()
        // unsloth 的版本目录名不含 unsloth（形如 b12588-...-app-...-windows-x64-cuda13-portable），
        // 优先用安装时写入的注册表类型，避免与官方 llama.cpp 的版本判断互相串扰
        const registeredKind = backendRegistryCache?.backends.find(b => b.name === d.name)?.kind
        const dirKind = registeredKind ?? (
          dn.includes('basalt') ? 'basalt'
            : dn.includes('tensorsharp') ? 'tensorsharp'
              : dn.includes('turboquant') ? 'turboquant'
                : dn.includes('beellama') ? 'beellama'
                  // sd 版本目录形如 master-813-bfbef5b-sd-master-bfbef5b-bin-win-cpu-x64
                  : dn.includes('sd-master') || dn.includes('stable-diffusion') ? 'sdcpp'
                    // audio.cpp 版本目录形如 audiocpp-windows-cuda-portable-<hash> 或 audio-v0.7.1-bin-windows-x64-cuda13.3
                    : dn.includes('audiocpp') || dn.includes('audio-') ? 'audiocpp'
                      : 'llamacpp'
        )
        if (dirKind !== repoKind) continue
        // 兜底：目录名包含完整 tagName（历史命名差异 / 无法解析版本号的旧目录）
        if (d.name.includes(release.tag_name)) { isNewer = false; break }
        const installed = parseVersion(d.name)
        if (installed && latestVer && cmpVersion(installed, latestVer) >= 0) { isNewer = false; break }
      }
    }
    // stable-diffusion.cpp 的 CUDA 运行时包（cudart-sd-bin-win-cu12-x64.zip）与
    // audio.cpp 的 CUDA 运行时包（audiocpp-windows-cuda-runtime-*.zip）：
    // 主引擎包不含 CUDA 运行时 DLL，需单独下载合并进引擎目录（仅 Windows；macOS/Linux 包自带运行时）
    const cudartAsset = (isSdcpp || isAudioCpp) && process.platform === 'win32'
      ? (release.assets.find((a: any) => {
        const an = a.name.toLowerCase()
        return (an.startsWith('cudart-') || an.includes('cuda-runtime')) && an.endsWith('.zip')
      }) ?? null)
      : null
    return {
      tagName: release.tag_name, name: release.name, url: release.html_url, publishedAt: release.published_at,
      isNewer, noPackage: platformAssets.length === 0,
      cudartAsset: cudartAsset
        ? { name: cudartAsset.name, downloadUrl: cudartAsset.browser_download_url, size: cudartAsset.size, digest: String(cudartAsset.digest || '').replace(/^sha256:/i, '') }
        : undefined,
      assets: platformAssets.map((a: any) => ({ name: a.name, downloadUrl: a.browser_download_url, size: a.size, digest: String(a.digest || '').replace(/^sha256:/i, '') }))
    }
  }
  ipcMain.handle('check-updates', async (_event, repo?: string) => {
    try {
      const target = String(repo || 'ggml-org/llama.cpp').trim()
      if (!/^[a-zA-Z0-9_.\-]+\/[a-zA-Z0-9_.\-]+$/.test(target)) return { error: '无效的仓库' }
      return await checkBackendRelease(target)
    } catch (err) { return { error: String(err) } }
  })
  // 共享的后端发布包下载 + 解压实现（llama.cpp 与 TensorSharp 通用，直连 GitHub）
  async function downloadBackendRelease(event: Electron.IpcMainInvokeEvent, opts: { url: string; version: string; assetName: string; digest?: string; startByte?: number; kind?: EngineKind }): Promise<{ success: boolean; path?: string; cancelled?: boolean; paused?: boolean; error?: string }> {
    if (!opts.version || /[\\/:*?"<>|]/.test(opts.version) || opts.version.includes('..')) {
      return { success: false, error: '无效的版本' }
    }
    if (!opts.assetName || opts.assetName.includes('..') || opts.assetName.includes('/') || opts.assetName.includes('\\')) {
      return { success: false, error: '无效的资源名称' }
    }
    lastBackendDlOpts = { url: opts.url, version: opts.version, assetName: opts.assetName, digest: opts.digest, kind: opts.kind }
    const archivePath = join(app.getPath('temp'), opts.assetName)
    // 安装目录以引擎名开头，方便在 backend/ 下直接区分各引擎
    const extractPath = join(BACKEND_DIR, backendDirName(opts.version, opts.assetName, opts.kind))
    if (!isSafePath(BACKEND_DIR, extractPath)) return { success: false, error: '访问被拒绝' }
    // 解压先落到同卷的 staging 目录（避免跨盘 rename），全部校验通过后再原子替换正式版本目录；
    // 失败时只清理 staging，绝不误删已安装好的后端
    const stagingDir = join(dirname(BACKEND_DIR), `.staging-${opts.version}-${Date.now()}`)
    const isTarGz = opts.assetName.toLowerCase().endsWith('.tar.gz')
    // 断点续传：保留已下完的临时文件，让 Range 分片从断点继续；损坏与否由下载步自身的校验兜底。
    // 注意：文件被预分配为完整大小，不能按 statSync 大小推断进度；暂停续传优先使用暂停时记录的真实字节数
    let startByte = 0
    if (opts.startByte && opts.startByte > 0) {
      try { const st = statSync(archivePath); if (st.size > 0) startByte = Math.min(opts.startByte, st.size) } catch { }
    } else {
      try { const st = statSync(archivePath); if (st.size > 0) startByte = st.size } catch { }
    }
    let dlReject: ((err: Error) => void) | null = null
    // 用户取消标志 + 内部取消函数（看门狗停滞中止复用内部函数，避免误标为“用户取消”）
    let dlCancelled = false
    // 暂停标志：暂停中止请求但保留临时文件，供「继续」断点续传
    let dlPaused = false
    let cancelFn: (() => void) | null = null
    // 停滞看门狗：任何分片/顺序流一旦超过 2 分钟没有任何数据到达，则判定卡死并中止。
    // 每个分片还有更严的 30s 停滞自检，这里只兜底顺序下载等个别无自检的路径。
    let lastProgressAt = Date.now()
    const watchdog = setInterval(() => {
      if (Date.now() - lastProgressAt > 120 * 1000) {
        if (dlReject) dlReject(new Error('下载停滞'))
        if (cancelFn) { cancelFn(); cancelFn = null }
      }
    }, 30 * 1000)
    // 供顶部进度横幅识别引擎与包名（按资产名推断：TensorSharp / TurboQuant / BeeLlama / stable-diffusion.cpp / audio.cpp，其余视为 llama.cpp）
    const assetLower = opts.assetName.toLowerCase()
    const isBobAsset = /^bob-(gpu-|fbx-)?windows-x86_64\.exe$/.test(assetLower)
    const dlLabel = isBobAsset ? 'Bob'
      : assetLower.startsWith('sd-') || assetLower.includes('stable-diffusion') ? 'stable-diffusion.cpp'
      : assetLower.includes('tensorsharp') ? 'TensorSharp'
        : assetLower.includes('turboquant') ? 'TurboQuant'
          : assetLower.includes('beellama') ? 'BeeLlama'
            : assetLower.includes('audiocpp') || assetLower.includes('audio.cpp') ? 'audio.cpp'
              : assetLower.startsWith('basalt-') ? 'Basalt'
                // unsloth 资产名以 app- 开头且不含仓库名，按显式 kind 标记
                : opts.kind === 'unsloth' ? 'Unsloth'
                  : 'llama.cpp'
    const dlEngine = isBobAsset ? 'other'
      : dlLabel === 'stable-diffusion.cpp' ? 'sdcpp'
      : dlLabel === 'TensorSharp' ? 'tensorsharp'
        : dlLabel === 'TurboQuant' ? 'turboquant'
          : dlLabel === 'BeeLlama' ? 'beellama'
            : dlLabel === 'audio.cpp' ? 'audiocpp'
              : dlLabel === 'Basalt' ? 'basalt'
                : dlLabel === 'Unsloth' ? 'unsloth'
                  : 'llamacpp'
    const progressPayload = (phase: string, received: number, total: number, percent: number, speed?: number, note?: string, chunks?: Array<'idle' | 'active' | 'done'>) => ({ percent, phase, received, total, engine: dlEngine, name: opts.assetName, speed, note, chunks })
    // 最近一次进度快照：onStatus（如回退提示）需要用它补全 payload
    let lastR = 0, lastT = 0, lastSpeed = 0
    let lastChunks: Array<'idle' | 'active' | 'done'> | undefined
    const sendProgress = (phase: string, r: number, t: number, pct: number, noteText?: string, chunks?: Array<'idle' | 'active' | 'done'>) => {
      lastR = r; lastT = t
      if (chunks) lastChunks = chunks
      event.sender.send('download-progress', progressPayload(phase, r, t, pct, lastSpeed, noteText, lastChunks))
    }
    try {
      sendProgress('downloading', 0, 0, 0)
      console.log('[dl] 开始下载:', opts.url, startByte > 0 ? `(续传 ${startByte} 字节)` : '')
      // 用户取消标志：取消时让下载 Promise 立即 settle（否则会挂起到停滞看门狗超时）
      await new Promise<void>((resolve, reject) => {
        dlReject = reject
        cancelFn = startParallelDownload(opts.url, archivePath, startByte,
          (r, t, speed, chunks) => { lastProgressAt = Date.now(); lastSpeed = speed ?? 0; sendProgress('downloading', r, t, t > 0 ? Math.round(r / t * 100) : 0, undefined, chunks) },
          () => { console.log('[dl] 下载完成'); resolve() },
          (err) => { console.log('[dl] 下载失败:', err.message); reject(err) },
          (n) => { sendProgress('downloading', lastR, lastT, lastT > 0 ? Math.round(lastR / lastT * 100) : 0, n) })
        cancelBackendDl = () => {
          dlCancelled = true
          cancelFn?.()
          reject(new Error('已取消'))
        }
        pauseBackendDl = () => {
          dlPaused = true
          cancelFn?.()
          reject(new Error('已暂停'))
        }
      })
      cancelBackendDl = null; pauseBackendDl = null; dlReject = null
      clearInterval(watchdog)
      // GitHub 发布资产携带 sha256 digest 时做下载后校验：解压前拦截损坏/被篡改的包
      if (opts.digest) {
        sendProgress('verifying', 0, 0, 100)
        const want = opts.digest.toLowerCase()
        const got = await sha256OfFile(archivePath)
        console.log('[dl] sha256 校验:', got, '期望:', want, got === want ? '通过' : '不通过')
        if (got !== want) {
          try { unlinkSync(archivePath) } catch { }
          try { unlinkSync(archivePath + '.etag') } catch { }
          throw new Error('校验和失败：文件内容与官方发布不一致（sha256）')
        }
      }
      // 校验通过/无 digest：清理 etag 旁路文件，避免残留陈旧 etag
      try { unlinkSync(archivePath + '.etag') } catch { }
      // Bob 是裸 exe（非压缩包）：不经过解压，直接放到 backend/bob/<版本>/<原文件名>
      if (isBobAsset) {
        const bobDir = join(BACKEND_DIR, 'bob', opts.version)
        if (!isSafePath(BACKEND_DIR, bobDir)) throw new Error('访问被拒绝')
        mkdirSync(bobDir, { recursive: true })
        const dest = join(bobDir, opts.assetName)
        const tmpDest = dest + '.part'
        try { rmSync(tmpDest, { force: true }) } catch { }
        copyFileSync(archivePath, tmpDest)
        try { rmSync(dest, { force: true }) } catch { }
        renameSync(tmpDest, dest)
        try { unlinkSync(archivePath) } catch { }
        lastBackendDlOpts = null
        event.sender.send('download-progress', progressPayload('done', lastT, lastT, 100, lastSpeed, '下载完成'))
        return { success: true, path: dest }
      }
      console.log('[dl] 开始解压:', archivePath, '->', stagingDir)
      event.sender.send('download-progress', progressPayload('extracting', 0, 0, 100))
      const archiveSize = statSync(archivePath).size
      if (archiveSize === 0) throw new Error('下载文件为空')
      // 清理历史崩溃残留的 staging 与旧版本备份目录（app 被杀 / 断电会遗留，大包可达数百 MB）
      try {
        const base = dirname(BACKEND_DIR)
        for (const n of readdirSync(base)) {
          if (n.startsWith('.staging-') || n.startsWith('.old-')) {
            try { rmSync(join(base, n), { recursive: true, force: true }) } catch { }
          }
        }
      } catch { }
      rmSync(stagingDir, { recursive: true, force: true })
      mkdirSync(stagingDir, { recursive: true })
      if (isTarGz) {
        // tar 是顺序格式没有中央目录：先 -tzf 预读条目总数（只读头部，秒级~分钟级），
        // 再 -xzf -v 按 stdout 文件名行计数上报进度，与 zip 路径一致；
        // -t 失败说明包损坏，提前拦截并清理，避免把坏包留给续传复用
        const totalTarEntries = await new Promise<number>((resolve, reject) => {
          const p = spawn('tar', ['-tzf', archivePath], { stdio: ['ignore', 'pipe', 'ignore'] })
          let count = 0
          let buf = ''
          p.stdout.on('data', (d: Buffer) => {
            buf += d.toString()
            const lines = buf.split('\n')
            buf = lines.pop() ?? ''
            count += lines.filter(l => l.trim().length > 0).length
          })
          const t = setTimeout(() => { p.kill(); reject(new Error('tar解压超时')) }, 5 * 60 * 1000)
          p.on('error', (e) => { clearTimeout(t); reject(e) })
          p.on('exit', code => {
            clearTimeout(t)
            if (code === 0) resolve(count)
            else {
              try { unlinkSync(archivePath) } catch { }
              reject(new Error('下载不完整，压缩包损坏'))
            }
          })
        })
        if (totalTarEntries === 0) throw new Error('解压后内容为空')
        let doneTarEntries = 0
        await new Promise<void>((resolve, reject) => {
          const p = spawn('tar', ['-xzf', archivePath, '-C', stagingDir, '-v'], { stdio: ['ignore', 'pipe', 'ignore'] })
          let buf = ''
          p.stdout.on('data', (d: Buffer) => {
            buf += d.toString()
            const lines = buf.split('\n')
            buf = lines.pop() ?? ''
            doneTarEntries += lines.filter(l => l.trim().length > 0).length
            event.sender.send('download-progress', progressPayload('extracting', doneTarEntries, totalTarEntries, totalTarEntries > 0 ? Math.round(doneTarEntries / totalTarEntries * 100) : 100))
          })
          // 分支引擎包体可达数百 MB，解压较慢，超时放宽到 30 分钟
          const t = setTimeout(() => { p.kill(); reject(new Error('tar解压超时')) }, 30 * 60 * 1000)
          p.on('error', (e) => { clearTimeout(t); reject(e) })
          p.on('exit', code => { clearTimeout(t); code === 0 ? resolve() : reject(new Error(`tar 退出码 ${code}`)) })
        })
      } else {
        // ZIP 一律用 extract-zip（纯 JS / yauzl）解压：逐条目落地、破坏包立即抛错，
        // 不依赖外部 PowerShell Expand-Archive / unzip（大包会静默截断、部分解压或超时）
        // 先读取中央目录统计总条目数（只读包尾目录，秒级），用于上报解压进度；
        // 中央目录损坏（下载不完整）时提前失败并清理临时文件，避免把坏包留在 temp 里被续传复用
        const totalEntries = await new Promise<number>((resolve, reject) => {
          yauzl.open(archivePath, { lazyEntries: true }, (err, zip) => {
            if (err) {
              try { unlinkSync(archivePath) } catch { }
              reject(new Error('下载不完整，压缩包损坏'))
              return
            }
            const n = zip.entryCount
            zip.close()
            resolve(n)
          })
        })
        if (totalEntries === 0) throw new Error('解压后内容为空')
        let doneEntries = 0
        await new Promise<void>((resolve, reject) => {
          // 大包（数百 MB，如 TurboQuant / BeeLlama 分支）纯 JS 解压 + 杀毒软件实时扫描
          // 每个 dll/exe 可能很慢，超时放宽到 30 分钟
          const t = setTimeout(() => reject(new Error('解压超时')), 30 * 60 * 1000)
          extractZip(archivePath, {
            dir: stagingDir,
            onEntry: () => {
              doneEntries++
              event.sender.send('download-progress', progressPayload('extracting', doneEntries, totalEntries, Math.round(doneEntries / totalEntries * 100)))
            },
          }).then(() => { clearTimeout(t); resolve() }).catch((e) => { clearTimeout(t); reject(e) })
        })
      }
      // 校验解压结果，避免“解压成功但内容为空”
      const extractedCount = countExtractedFiles(stagingDir)
      console.log('[dl] 解压完成, 文件数:', extractedCount)
      if (extractedCount === 0) throw new Error('解压后内容为空')
      // 部分发布包（如 TensorSharp）zip 内含同名顶层目录，解压后会多套一层；
      // 若解压目录只有一个子目录且无其他内容，则把内容上移一层
      flattenSingleRoot(stagingDir)
      if (countExtractedFiles(stagingDir) === 0) throw new Error('解压后内容为空')
      // 核心可执行文件必须存在（有限深度查找），防止“解压完成但没有主程序”
      if (!findAnyFile(stagingDir, EXTRACT_CHECK_EXE_NAMES)) throw new Error('解压后未找到核心可执行文件，安装包可能不完整')
      // 校验全部通过后才替换正式版本目录（此前版本安装保持原样）。
      // 原子替换：先把旧目录改名成 .old-* 备份（Windows rename 目标已存在会失败，不能直接覆盖），
      // 再 rename staging 进来；新目录未就位前旧目录始终可回滚，绝不出现“版本目录消失”的中间态
      let oldBackup: string | null = null
      if (existsSync(extractPath)) {
        oldBackup = join(dirname(BACKEND_DIR), `.old-${basename(extractPath)}`)
        try { rmSync(oldBackup, { recursive: true, force: true }) } catch { }
        try {
          renameSync(extractPath, oldBackup)
        } catch {
          // 旧目录被占用（后端进程运行中 / 杀毒软件锁定），无法安全替换，报错并保留旧版本
          throw new Error('旧版本目录被占用，无法替换（EBUSY）')
        }
      }
      try {
        renameSync(stagingDir, extractPath)
      } catch (e) {
        // 新目录改名失败：回滚旧目录，保证已安装版本不丢失
        if (oldBackup) { try { renameSync(oldBackup, extractPath) } catch { } }
        throw e
      }
      if (oldBackup) { try { rmSync(oldBackup, { recursive: true, force: true }) } catch { } }
      try { unlinkSync(archivePath) } catch (e) { console.error('清理临时文件失败', e) }
      lastBackendDlOpts = null
      // 全流程成功收尾事件：send 管道 FIFO 保证它排在所有进度事件之后，
      // 渲染端收到 'done' 即清空横幅，避免 invoke 回执与进度事件跨管道乱序导致横幅卡在「解压中」
      event.sender.send('download-progress', progressPayload('done', lastT, lastT, 100, lastSpeed, '安装完成'))
      // 解压校验已通过、目录已原子替换：只扫这一个新目录并写入注册表（通常 1~2 层，
      // 几毫秒到几十毫秒；且文件刚被解压读过一遍，Defender 不会重复首扫），
      // 随后广播让列表无需重启即可刷新
      try {
        const exe = await findBackendExecutable(extractPath)
        const installedKind = detectEngineKind(exe, opts.version, opts.kind, extractPath)
        // 把安装时确定的引擎类型写进目录标记：注册表损坏 / 重扫 / 重启后仍能正确识别（unsloth 必需）
        if (installedKind !== 'other') {
          try { writeFileSync(join(extractPath, ENGINE_KIND_MARKER), installedKind, 'utf-8') } catch { /* 标记失败不影响使用 */ }
        }
        await registerBackend({
          name: opts.version,
          basePath: extractPath,
          exe,
          kind: installedKind,
        })
        if (backendRegistryCache) broadcastBackends(backendRegistryCache.backends)
      } catch (e) {
        console.warn('[backend-registry] register after install failed:', e)
      }
      return { success: true, path: extractPath }
    } catch (err) {
      console.log('[dl] 失败:', err)
      cancelBackendDl = null; pauseBackendDl = null; dlReject = null
      clearInterval(watchdog)
      // 暂停：中止请求但保留临时文件（断点续传依据），并通知渲染端进入暂停态。
      // 记录真实已下载字节数（与文件实际落盘大小取较小值，避免超前后续拼接出空洞）
      if (dlPaused) {
        let savedStart = 0
        try { savedStart = Math.min(lastR, statSync(archivePath).size) } catch { }
        if (lastBackendDlOpts) lastBackendDlOpts.startByte = savedStart
        event.sender.send('download-progress', progressPayload('paused', lastR, lastT, lastT > 0 ? Math.round(lastR / lastT * 100) : 0, lastSpeed, '已暂停，可随时继续'))
        return { success: false, paused: true, cancelled: false, error: '已暂停' }
      }
      // 清理 staging 与临时 zip；正式版本目录（不论新旧）一律保留，失败不回滚也不误删。
      // 临时 zip 必须删除：否则残留的“完整大小但内容损坏”文件会被下次断点续传复用（续传只覆盖尾部），
      // 导致解压持续失败（Z_DATA_ERROR: invalid block type）
      if (existsSync(stagingDir)) {
        try { rmSync(stagingDir, { recursive: true, force: true }) } catch { }
      }
      try { unlinkSync(archivePath) } catch { }
      try { unlinkSync(archivePath + '.etag') } catch { }
      lastBackendDlOpts = null
      const msg = String(err)
      let cnMsg = msg
      if (msg.includes('ERR_CONNECTION_TIMED_OUT') || msg.includes('Connection timeout') || msg.includes('Probe connection timeout')) cnMsg = '连接超时，请检查网络或代理设置'
      else if (msg.includes('ERR_CONNECTION_REFUSED')) cnMsg = '连接被拒绝'
      else if (msg.includes('ERR_INTERNET_DISCONNECTED')) cnMsg = '网络未连接'
      else if (msg.includes('ERR_NAME_NOT_RESOLVED')) cnMsg = 'DNS 解析失败，请检查网络'
      else if (msg.includes('Download stalled') || msg.includes('下载停滞')) cnMsg = '下载停滞，请检查网络'
      else if (msg.includes('已取消')) cnMsg = '已取消'
      else if (msg.includes('解压超时') || msg.includes('tar解压超时')) cnMsg = '解压超时：包体较大或磁盘/杀毒软件扫描较慢。可重试；若反复超时，请将 backend 目录加入杀毒软件排除列表'
      else if (msg.includes('ENOSPC')) cnMsg = '磁盘空间不足，请清理磁盘后重试'
      else if (msg.includes('EACCES')) cnMsg = '文件写入被拒绝，可能被杀毒软件占用，请将 backend 目录加入排除列表后重试'
      else if (msg.includes('HTTP 4') || msg.includes('HTTP 5')) cnMsg = '服务器返回错误：' + (msg.match(/HTTP \d+/)?.[0] || '')
      else if (msg.includes('下载不完整') || msg.includes('分片下载不完整') || msg.includes('解压后内容为空') || msg.includes('下载文件为空')) cnMsg = '下载不完整，压缩包可能已损坏，请重试'
      else if (msg.includes('校验和失败')) cnMsg = '文件校验失败：与官方 sha256 不一致，可能被代理篡改或下载损坏，已清理，请重试'
      else if (msg.includes('Z_DATA_ERROR') || msg.includes('invalid block type') || msg.includes('incorrect header check')) cnMsg = '解压失败：压缩包内容损坏（通常为上次下载不完整），已清理临时文件，请重新下载'
      else if (msg.includes('压缩包损坏') || msg.includes('tar') || msg.includes('unzip') || msg.includes('zip') || msg.includes('corrupt')) cnMsg = '解压失败，压缩包可能已损坏'
      else if (msg.includes('EBUSY') || msg.includes('EPERM') || msg.includes('ECONNREFUSED')) cnMsg = '文件被占用，请先停止该后端再更新'
      return { success: false, cancelled: dlCancelled, error: cnMsg }
    }
  }
  ipcMain.handle('download-release', (event, opts: { url: string; version: string; assetName: string; digest?: string; kind?: EngineKind }) => downloadBackendRelease(event, opts))
  // Bob 3D 工具状态：扫描 backend/bob/<版本>/ 下三个 exe，并算 sha256 供与最新发布比对
  ipcMain.handle('bob-status', async () => {
    const root = join(BACKEND_DIR, 'bob')
    const names = ['bob-windows-x86_64.exe', 'bob-gpu-windows-x86_64.exe', 'bob-fbx-windows-x86_64.exe']
    type BobFiles = Record<string, { exists: boolean; size?: number; sha256?: string }>
    const scanDir = async (dir: string): Promise<{ files: BobFiles; any: boolean }> => {
      const files: BobFiles = {}
      let any = false
      for (const n of names) {
        const p = join(dir, n)
        if (existsSync(p)) {
          any = true
          try {
            files[n] = { exists: true, size: statSync(p).size, sha256: await sha256OfFile(p) }
          } catch {
            files[n] = { exists: true }
          }
        } else {
          files[n] = { exists: false }
        }
      }
      return { files, any }
    }
    const versions: Array<{ version: string; legacy?: boolean; files: BobFiles }> = []
    if (existsSync(root)) {
      // 根目录遗留的未分版 exe（旧结构），单独列一组便于清理
      const rootScan = await scanDir(root)
      if (rootScan.any) versions.push({ version: '未分版', legacy: true, files: rootScan.files })
      for (const d of readdirSync(root, { withFileTypes: true })) {
        if (!d.isDirectory()) continue
        const scan = await scanDir(join(root, d.name))
        if (scan.any) versions.push({ version: d.name, files: scan.files })
      }
    }
    return { dir: root, versions }
  })
  // 删除 Bob 的某个旧版本目录（未分版时只删根目录下三个 exe，不动版本子目录）
  ipcMain.handle('bob-delete-version', async (_e, version: string) => {
    const root = join(BACKEND_DIR, 'bob')
    const names = ['bob-windows-x86_64.exe', 'bob-gpu-windows-x86_64.exe', 'bob-fbx-windows-x86_64.exe']
    try {
      if (version === '未分版') {
        for (const n of names) {
          const p = join(root, n)
          if (existsSync(p)) unlinkSync(p)
        }
        return { success: true }
      }
      if (!version || /[\\/:*?"<>|]/.test(version) || version.includes('..')) return { success: false, error: '无效的版本' }
      const target = join(root, version)
      if (!isSafePath(root, target) || target === root) return { success: false, error: '访问被拒绝' }
      if (!existsSync(target)) return { success: false, error: '版本不存在' }
      rmSync(target, { recursive: true, force: true })
      return { success: true }
    } catch (e) {
      return { success: false, error: `删除失败：${e instanceof Error ? e.message : String(e)}` }
    }
  })
  // ── Bob 实时预览（bob-live）──
  // 组件放 backend/bob/live/：bob-live.py + bob-live.html + bob-mcp.py（脚本启动时必需）
  const BOB_LIVE_FILES = [
    { name: 'bob-live.py', path: 'tools/live/bob-live.py' },
    { name: 'bob-live.html', path: 'tools/live/bob-live.html' },
    { name: 'bob-mcp.py', path: 'tools/mcp/bob-mcp.py' },
  ]
  function detectPython(): { ok: boolean; cmd: string[]; version?: string } {
    const cands: string[][] = process.platform === 'win32' ? [['py', '-3'], ['python']] : [['python3'], ['python']]
    for (const c of cands) {
      try {
        const r = spawnSync(c[0], [...c.slice(1), '--version'], { encoding: 'utf-8', timeout: 5000, windowsHide: true })
        const out = `${r.stdout || ''}${r.stderr || ''}`.trim()
        const m = out.match(/Python (\d+)\.(\d+)/)
        if (r.status === 0 && m && (Number(m[1]) > 3 || (Number(m[1]) === 3 && Number(m[2]) >= 8))) {
          return { ok: true, cmd: c, version: out }
        }
      } catch { /* 试下一个 */ }
    }
    return { ok: false, cmd: [] }
  }
  function findBobExe(): string | null {
    const root = join(BACKEND_DIR, 'bob')
    if (!existsSync(root)) return null
    let best: { p: string; m: number } | null = null
    for (const d of readdirSync(root, { withFileTypes: true })) {
      if (!d.isDirectory()) continue
      const p = join(root, d.name, 'bob-windows-x86_64.exe')
      if (!existsSync(p)) continue
      const m = statSync(p).mtimeMs
      if (!best || m > best.m) best = { p, m }
    }
    return best?.p ?? null
  }
  ipcMain.handle('bob-live-status', async () => {
    const dir = join(BACKEND_DIR, 'bob', 'live')
    const files = {
      py: existsSync(join(dir, 'bob-live.py')),
      html: existsSync(join(dir, 'bob-live.html')),
      mcp: existsSync(join(dir, 'bob-mcp.py')),
    }
    return { dir, files, python: detectPython() }
  })
  ipcMain.handle('bob-live-download', async () => {
    const dir = join(BACKEND_DIR, 'bob', 'live')
    try {
      mkdirSync(dir, { recursive: true })
      for (const it of BOB_LIVE_FILES) {
        // 优先 raw.githubusercontent，失败回退 GitHub API 的 raw 内容接口
        let buf: Buffer | null = null
        const urls = [
          `https://raw.githubusercontent.com/bndrwe/bob/main/${it.path}`,
          `https://api.github.com/repos/bndrwe/bob/contents/${it.path}?ref=main`,
        ]
        let lastErr = ''
        for (let i = 0; i < urls.length && !buf; i++) {
          try {
            const res = await fetch(urls[i], {
              headers: i === 1 ? { Accept: 'application/vnd.github.raw', 'User-Agent': 'llama-studio' } : undefined,
            })
            if (!res.ok) { lastErr = `HTTP ${res.status}`; continue }
            const data = Buffer.from(await res.arrayBuffer())
            if (data.length < 100) { lastErr = '内容为空'; continue }
            buf = data
          } catch (e) {
            lastErr = e instanceof Error ? e.message : String(e)
          }
        }
        if (!buf) throw new Error(`${it.name} 下载失败：${lastErr}`)
        const tmp = join(dir, it.name + '.part')
        writeFileSync(tmp, buf)
        renameSync(tmp, join(dir, it.name))
      }
      return { success: true }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  })
  const bobLiveProcs = new Map<string, { proc: ChildProcess; url: string }>()
  // 应用退出时清掉所有 bob-live 预览进程（否则 python 进程残留占着 8420 端口）
  app.on('will-quit', () => {
    for (const rec of bobLiveProcs.values()) {
      void killProcessTreeAsync(rec.proc)
    }
    bobLiveProcs.clear()
  })
  const startBobLive = async (scriptAbs: string): Promise<{ ok: boolean; url?: string; pid?: number; error?: string }> => {
    if (!existsSync(scriptAbs)) return { ok: false, error: `找不到脚本：${scriptAbs}` }
    const py = detectPython()
    if (!py.ok) return { ok: false, error: '未检测到 Python 3.8+，安装 Python 后重试' }
    const liveDir = join(BACKEND_DIR, 'bob', 'live')
    if (!BOB_LIVE_FILES.every(f => existsSync(join(liveDir, f.name)))) return { ok: false, error: '预览组件未下载，请先点「下载预览组件」' }
    const bobExe = findBobExe()
    if (!bobExe) return { ok: false, error: '未找到 Bob 主程序，请先下载主程序' }
    const existing = bobLiveProcs.get(scriptAbs)
    if (existing && existing.proc.exitCode === null && existing.url) {
      // 同一脚本已有存活进程：直接复用 URL（调用方会重新打开预览面板），不重启服务
      return { ok: true, url: existing.url, pid: existing.proc.pid }
    }
    if (existing) {
      try { await killProcessTreeAsync(existing.proc) } catch { /* ignore */ }
      bobLiveProcs.delete(scriptAbs)
    }
    return await new Promise((resolvePromise) => {
      let settled = false
      const finish = (r: { ok: boolean; url?: string; pid?: number; error?: string }): void => {
        if (!settled) { settled = true; resolvePromise(r) }
      }
      const proc = spawn(py.cmd[0], [...py.cmd.slice(1), join(liveDir, 'bob-live.py'), scriptAbs, '--json', '--no-open', '--cwd', dirname(scriptAbs)], {
        cwd: liveDir,
        env: { ...process.env, BOB: bobExe, PYTHONIOENCODING: 'utf-8' },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      bobLiveProcs.set(scriptAbs, { proc, url: '' })
      registerProcess(proc, { kind: 'bob-live' })
      let out = ''
      let err = ''
      const timer = setTimeout(() => {
        if (!settled) {
          try { proc.kill() } catch { /* ignore */ }
          bobLiveProcs.delete(scriptAbs)
          finish({ ok: false, error: '启动超时：bob-live 未返回链接' })
        }
      }, 15000)
      proc.stdout?.on('data', (d: Buffer) => {
        out += d.toString('utf-8')
        const line = out.split(/\r?\n/).find(l => l.trim().startsWith('{'))
        if (line) {
          try {
            const j = JSON.parse(line) as { url?: string }
            if (j.url) {
              const rec = bobLiveProcs.get(scriptAbs)
              if (rec && rec.proc === proc) rec.url = String(j.url)
              clearTimeout(timer)
              finish({ ok: true, url: String(j.url), pid: proc.pid })
            }
          } catch { /* 等待下一行 */ }
        }
      })
      proc.stderr?.on('data', (d: Buffer) => { err += d.toString('utf-8') })
      proc.on('exit', (code) => {
        clearTimeout(timer)
        if (bobLiveProcs.get(scriptAbs)?.proc === proc) bobLiveProcs.delete(scriptAbs)
        finish({ ok: false, error: `bob-live 已退出（${code}）${err.trim().slice(-300)}` })
      })
      proc.on('error', (e) => {
        clearTimeout(timer)
        if (bobLiveProcs.get(scriptAbs)?.proc === proc) bobLiveProcs.delete(scriptAbs)
        finish({ ok: false, error: e.message })
      })
    })
  }
  const stopBobLive = async (key: string | null): Promise<{ success: boolean }> => {
    const entries = key ? (bobLiveProcs.has(key) ? [[key, bobLiveProcs.get(key)!] as const] : []) : [...bobLiveProcs.entries()]
    for (const [k, p] of entries) {
      try { await killProcessTreeAsync(p.proc) } catch { /* ignore */ }
      bobLiveProcs.delete(k)
    }
    return { success: true }
  }
  ipcMain.handle('bob-live-start', async (_e, scriptPath: string) => {
    const raw = String(scriptPath || '').trim()
    if (!raw) return { ok: false, error: '请输入 .pipe 脚本路径' }
    return startBobLive(isAbsolute(raw) ? raw : resolve(APP_ROOT, raw))
  })
  ipcMain.handle('bob-live-stop', async (_e, scriptPath?: string) => {
    const raw = String(scriptPath || '').trim()
    return stopBobLive(raw ? (isAbsolute(raw) ? raw : resolve(APP_ROOT, raw)) : null)
  })
  // agent 工具 bob_live：脚本路径相对工作区解析；stop=true 停止该脚本的预览进程
  ipcInternal.handleBobLive = async (workspaceDir, input) => {
    const raw = String(input?.path ?? '').trim()
    if (!raw) return { ok: false, error: '缺少 .pipe 脚本路径' }
    const abs = isAbsolute(raw) ? resolve(raw) : resolve(workspaceDir || '.', raw)
    if (input?.stop) { await stopBobLive(abs); return { ok: true } }
    return startBobLive(abs)
  }
  // 拉取 stable-diffusion.cpp 上游 CUDA 运行时包的「当前状态」：
  // 找到最近一个附带 cudart 资产的 release，取其发布时间与该资产的 sha256；
  // 另外取仓库默认分支最新提交时间作为兜底信号。结果走 GitHub 缓存（30 分钟 TTL），
  // 频繁检查不会额外消耗匿名 API 限额；断网/超限时抛错由调用方兜底。
  async function fetchSdCudartUpstream(): Promise<SdCudartUpstream> {
    const out: SdCudartUpstream = {
      repo: SD_REPO,
      assetName: null,
      downloadUrl: null,
      size: 0,
      digest: '',
      releaseTag: null,
      publishedAt: null,
      updatedAt: null,
      commitAt: null,
    }
    const pickCudartAsset = (r: unknown): any => {
      const assets = (r as { assets?: unknown[] } | null)?.assets
      if (!Array.isArray(assets)) return null
      return assets.find((a) => {
        const an = String((a as { name?: unknown })?.name || '').toLowerCase()
        return (an.startsWith('cudart-') || an.includes('cuda-runtime')) && an.endsWith('.zip')
      }) ?? null
    }
    // 仓库最新提交时间：仅作辅助信号（release 元数据缺失时兜底，同时可在界面上展示上游活跃度）
    try {
      const commits = await fetchGithubJsonCached(`https://api.github.com/repos/${SD_REPO}/commits?per_page=1`) as any[]
      const c = Array.isArray(commits) ? commits[0] : null
      out.commitAt = c?.commit?.committer?.date ?? c?.commit?.author?.date ?? null
    } catch { /* 拿不到不影响主判据 */ }
    try {
      // 先问 latest（一次请求，绝大多数情况命中）；latest 未附带 cudart 资产时再回退扫最近若干 release，
      // 避免「最新 release 恰好没上传 cudart 包」导致误判成上游无包
      let release: any = await fetchGithubJsonCached(`https://api.github.com/repos/${SD_REPO}/releases/latest`)
      let asset = pickCudartAsset(release)
      if (!asset) {
        const list = await fetchGithubJsonCached(`https://api.github.com/repos/${SD_REPO}/releases?per_page=10`) as any[]
        if (Array.isArray(list)) {
          for (const r of list) {
            const a = pickCudartAsset(r)
            if (a) { release = r; asset = a; break }
          }
        }
      }
      if (release) {
        out.releaseTag = release.tag_name ?? null
        out.publishedAt = release.published_at ?? null
        out.updatedAt = release.updated_at ?? null
      }
      if (asset) {
        out.assetName = asset.name ?? null
        out.downloadUrl = asset.browser_download_url ?? null
        out.size = Number(asset.size) || 0
        out.digest = String(asset.digest || '').replace(/^sha256:/i, '')
      }
    } catch (e) {
      out.error = String(e instanceof Error ? e.message : e)
    }
    return out
  }
  // 检查 stable-diffusion.cpp 的 CUDA 运行时状态：本地 dll 是否齐全 + 本地副本相对上游是否过期。
  // 过期判据（按可靠性排序，命中一条即判定过期）：
  //   a. 资产 sha256 变化 —— 包内容确实变了，最可靠；
  //   b. 资产文件名变化   —— 上游重新打包 / 换了 CUDA 版本号；
  //   c. 上游 release 发布时间晚于本地安装时记录的上游时间；
  //   d. 缺少安装记录     —— 历史安装或手工拷贝，无法确认新鲜度；
  //   e. 仓库最新提交时间（默认关闭，见 SD_CUDART_TRACK_COMMITS）。
  // 上游查询失败（离线 / API 超限）时只依据本地 dll 存在性判断，绝不误判过期。
  ipcMain.handle('check-sd-cudart-installed', async (_event, backendName: string): Promise<SdCudartStatus> => {
    const required = ['cudart64_12.dll', 'cublas64_12.dll', 'cublasLt64_12.dll']
    const targetDir = join(BACKEND_DIR, String(backendName || ''))
    if (!isSafePath(BACKEND_DIR, targetDir) || !existsSync(targetDir)) {
      return { installed: false, found: [], missing: [...required], stale: true, needsUpdate: true, reasons: ['目标后端目录不存在'], local: null, upstream: null }
    }
    const found: string[] = []
    const missing: string[] = []
    for (const n of required) {
      if (existsSync(join(targetDir, n))) { found.push(n) } else { missing.push(n) }
    }
    const installed = missing.length === 0
    const local = readCudartMarker(targetDir)
    let upstream: SdCudartUpstream | null = null
    try { upstream = await fetchSdCudartUpstream() } catch { upstream = null }
    const reasons: string[] = []
    if (!installed) {
      reasons.push(`缺少运行库：${missing.join(', ')}`)
    } else {
      const upDigest = String(upstream?.digest || '').toLowerCase()
      const loDigest = String(local?.digest || '').toLowerCase()
      const upName = String(upstream?.assetName || '')
      const loName = String(local?.assetName || '')
      // 主时间信号取 release 发布时间：只在真正发新版时变化。
      // 不单独用 updatedAt —— 改发布说明也会刷新它，会造成假过期。
      const upMs = isoToMs(upstream?.publishedAt) ?? isoToMs(upstream?.updatedAt)
      const loMs = isoToMs(local?.upstreamPublishedAt) ?? local?.installedAt ?? null
      const commitMs = isoToMs(upstream?.commitAt)
      if (upDigest && loDigest && upDigest !== loDigest) {
        reasons.push('上游 CUDA 运行时包内容已变化（sha256 校验值不同）')
      } else if (upName && loName && upName !== loName) {
        reasons.push(`上游包名已变化：${loName} → ${upName}`)
      } else if (upMs !== null && loMs !== null && upMs > loMs) {
        reasons.push(`上游有新发布：${new Date(upMs).toLocaleString('zh-CN')}`)
      } else if (!local) {
        reasons.push('缺少安装记录，无法确认本地副本是否为上游最新版本')
      } else if (SD_CUDART_TRACK_COMMITS && commitMs !== null && loMs !== null && commitMs > loMs) {
        reasons.push(`上游有新提交：${new Date(commitMs).toLocaleString('zh-CN')}`)
      }
    }
    return {
      installed,
      found,
      missing,
      stale: reasons.length > 0,
      needsUpdate: !installed || reasons.length > 0,
      reasons,
      local,
      upstream,
    }
  })

  // --- install-sd-cudart: 下载 stable-diffusion.cpp 的 CUDA 运行时包（cudart/cublas）并合并进已安装的引擎目录 ---
  // 主引擎包（sd-master-*-bin-win-cuda12-x64.zip）不含 CUDA 运行时，需此包补充；
  // 与主引擎不同，它不新建 backend 目录，而是把 dll 合并进已有 sd 后端目录
  ipcMain.handle('install-sd-cudart', async (event, opts: { url: string; assetName: string; backendName: string; digest?: string }): Promise<{ success: boolean; installed?: string[]; verified?: boolean; found?: string[]; missing?: string[]; error?: string }> => {
    const targetDir = join(BACKEND_DIR, String(opts?.backendName || ''))
    if (!opts?.url || !opts?.assetName || !isSafePath(BACKEND_DIR, targetDir) || !existsSync(targetDir) ||
      !findAnyFile(targetDir, ['sd-server.exe', 'sd-server', 'sd-cli.exe', 'sd-cli'])) {
      return { success: false, error: '目标后端目录不存在或不是 stable-diffusion.cpp 引擎' }
    }
    if (opts.assetName.includes('..') || opts.assetName.includes('/') || opts.assetName.includes('\\')) {
      return { success: false, error: '无效的资源名称' }
    }
    const archivePath = join(app.getPath('temp'), opts.assetName)
    const stagingDir = join(dirname(BACKEND_DIR), `.sd-cudart-staging-${Date.now()}`)
    const sendP = (phase: string, r: number, t: number, pct: number, speed?: number) => {
      event.sender.send('sd-cudart-progress', { phase, received: r, total: t, percent: pct, speed })
    }
    try {
      sendP('downloading', 0, 0, 0)
      await new Promise<void>((resolve, reject) => {
        startParallelDownload(opts.url, archivePath, 0,
          (r, t, speed) => sendP('downloading', r, t, t > 0 ? Math.round(r / t * 100) : 0, speed),
          () => resolve(),
          (err) => reject(err),
          () => { })
      })
      if (opts.digest) {
        sendP('verifying', 0, 0, 100)
        const got = await sha256OfFile(archivePath)
        if (got !== opts.digest.toLowerCase()) throw new Error('校验和失败：文件内容与官方发布不一致（sha256）')
      }
      const totalEntries = await new Promise<number>((resolve, reject) => {
        yauzl.open(archivePath, { lazyEntries: true }, (err, zip) => {
          if (err) { try { unlinkSync(archivePath) } catch { }; reject(new Error('下载不完整，压缩包损坏')); return }
          const n = zip.entryCount
          zip.close(); resolve(n)
        })
      })
      if (totalEntries === 0) throw new Error('解压后内容为空')
      rmSync(stagingDir, { recursive: true, force: true })
      mkdirSync(stagingDir, { recursive: true })
      let done = 0
      await extractZip(archivePath, {
        dir: stagingDir,
        onEntry: () => { done++; sendP('extracting', done, totalEntries, Math.round(done / totalEntries * 100)) }
      })
      flattenSingleRoot(stagingDir)
      // 收集包内全部 dll 并复制进引擎目录（cudart/cublas/cublasLt 等）
      const dllFiles: string[] = []
      const collect = (dir: string): void => {
        for (const e of readdirSync(dir, { withFileTypes: true })) {
          const p = join(dir, e.name)
          if (e.isDirectory()) collect(p)
          else if (e.name.toLowerCase().endsWith('.dll')) dllFiles.push(p)
        }
      }
      collect(stagingDir)
      if (dllFiles.length === 0) throw new Error('CUDA 运行时包中未找到 dll 文件')
      const installed: string[] = []
      for (const f of dllFiles) {
        const dest = join(targetDir, basename(f))
        await fsPromises.copyFile(f, dest)
        installed.push(basename(f))
      }
      if (!['cudart64_12.dll', 'cublas64_12.dll', 'cublasLt64_12.dll'].some(n => existsSync(join(targetDir, n)))) {
        const missing = ['cudart64_12.dll', 'cublas64_12.dll', 'cublasLt64_12.dll'].filter(n => !existsSync(join(targetDir, n)))
        throw new Error(`CUDA 运行时安装不完整：缺少 ${missing.join(' / ')}`)
      }
      const required = ['cudart64_12.dll', 'cublas64_12.dll', 'cublasLt64_12.dll']
      const found = required.filter(n => existsSync(join(targetDir, n)))
      const missing = required.filter(n => !existsSync(join(targetDir, n)))
      try { rmSync(stagingDir, { recursive: true, force: true }) } catch { }
      try { unlinkSync(archivePath) } catch { }
      // 写入安装记录：记下「装的是上游哪一版」（资产名 / sha256 / 当时的 release 发布时间），
      // 供下次检查判断本地副本是否过期。仅当关键 dll 齐全时写入，
      // 避免把不完整的安装标记成已就绪。上游查不到时仍写入（时间留空），
      // 此时下次检查会因「有记录但无上游时间」而落到 installedAt 兜底，不会误判过期。
      if (missing.length === 0) {
        let up: SdCudartUpstream | null = null
        try { up = await fetchSdCudartUpstream() } catch { up = null }
        writeCudartMarker(targetDir, {
          repo: SD_REPO,
          assetName: opts.assetName,
          digest: String(opts.digest || up?.digest || ''),
          installedAt: Date.now(),
          upstreamPublishedAt: up?.publishedAt ?? up?.updatedAt ?? null,
          upstreamCommitAt: up?.commitAt ?? null,
        })
      }
      sendP('done', 0, 0, 100)
      return { success: true, installed, verified: missing.length === 0, found, missing }
    } catch (err) {
      try { rmSync(stagingDir, { recursive: true, force: true }) } catch { }
      try { unlinkSync(archivePath) } catch { }
      return { success: false, error: String(err instanceof Error ? err.message : err) }
    }
  })
  // 取消：中止下载并删除临时文件（含暂停残留）
  ipcMain.handle('cancel-backend-download', () => {
    if (cancelBackendDl) {
      cancelBackendDl()
      cancelBackendDl = null
    } else if (lastBackendDlOpts) {
      // 暂停后无活动请求：清除暂停残留的临时文件（及 etag 旁路），防止被续传复用
      const tmp = join(app.getPath('temp'), lastBackendDlOpts.assetName)
      try { unlinkSync(tmp) } catch { }
      try { unlinkSync(tmp + '.etag') } catch { }
      lastBackendDlOpts = null
    }
    return { success: true }
  })
  // 暂停：中止请求但保留已下载部分，供「继续」断点续传
  ipcMain.handle('pause-backend-download', () => {
    if (pauseBackendDl) {
      pauseBackendDl()
      pauseBackendDl = null
      return { success: true }
    }
    return { success: false, error: '没有正在进行的下载' }
  })
  // 继续：复用上次下载参数重新发起，主进程自动从临时文件断点续传
  ipcMain.handle('resume-backend-download', (event) => {
    if (!lastBackendDlOpts) return { success: false, error: '没有可恢复的下载' }
    if (cancelBackendDl) return { success: false, error: '已有下载进行中' }
    return downloadBackendRelease(event, lastBackendDlOpts)
  })

  // ── 应用自身更新 ───────────────────────────────────────────
  const APP_GITHUB_OWNER = 'zwchyt'
  const APP_GITHUB_REPO = 'llama-studio'
  let cancelAppDl: (() => void) | null = null

  ipcMain.handle('check-app-update', async () => {
    try {
      const currentVersion = app.getVersion() || '0.0.0'

      const release = await fetchGithubJsonCached(`https://api.github.com/repos/${APP_GITHUB_OWNER}/${APP_GITHUB_REPO}/releases/latest`) as GitHubRelease
      if (!release || !release.tag_name) {
        return { available: false, currentVersion }
      }

      const tagName = release.tag_name
      const latestVersion = tagName.replace(/^v/, '')

      const currentParts = currentVersion.split('.').map(Number)
      const latestParts = latestVersion.split('.').map(Number)
      let available = false
      for (let i = 0; i < 3; i++) {
        const cur = currentParts[i] || 0
        const lat = latestParts[i] || 0
        if (lat > cur) { available = true; break }
        if (lat < cur) break
      }

      const isWin = process.platform === 'win32'
      const platformAssets = release.assets.filter((a: GitHubAsset) => {
        const n = a.name.toLowerCase()
        if (isWin) {
          return n.endsWith('.exe') && (n.includes('setup') || n.includes('installer'))
        }
        return false
      })

      const asset = platformAssets.length > 0 ? platformAssets[0] : null

      return {
        available,
        latestVersion,
        currentVersion,
        tagName,
        releaseName: release.name || tagName,
        releaseUrl: release.html_url,
        publishedAt: release.published_at,
        assetName: asset?.name || '',
        assetUrl: asset?.browser_download_url || '',
        assetSize: asset?.size || 0,
        assetDigest: String(asset?.digest || '').replace(/^sha256:/i, ''),
      }
    } catch {
      return { available: false, currentVersion: app.getVersion() }
    }
  })

  ipcMain.handle('download-app-update', async (event, opts: { url: string; assetName: string; digest?: string }) => {
    await loadSettings()
    const urlOk = opts.url.startsWith('https://github.com/') || opts.url.startsWith('https://objects.githubusercontent.com/')
    if (!urlOk) {
      return { success: false, error: '无效的下载地址' }
    }
    if (!opts.assetName || opts.assetName.includes('..') || opts.assetName.includes('/') || opts.assetName.includes('\\')) {
      return { success: false, error: '无效的资源名称' }
    }

    const archivePath = join(app.getPath('temp'), opts.assetName)
    // 断点续传：保留上次残留文件，按已下载字节数续传（不再删档）。
    // 完整性由 startParallelDownload 的 ETag 校验兜底：远端文件已更新（ETag 变化）
    // 时它会自动删档重下；ETag 相同则用 Range 分片从断点继续，避免大包中断后重头下。
    let startByte = 0
    try { const st = statSync(archivePath); if (st.size > 0) startByte = st.size } catch { }

    try {
      event.sender.send('app-download-progress', { percent: 0, phase: 'downloading' })

      await new Promise<void>((resolve, reject) => {
        cancelAppDl = startParallelDownload(
          opts.url, archivePath, startByte,
          (r, t) => {
            event.sender.send('app-download-progress', {
              percent: t > 0 ? Math.round(r / t * 100) : 0,
              phase: 'downloading',
              received: r,
              total: t
            })
          },
          () => {
            event.sender.send('app-download-progress', { percent: 100, phase: 'downloaded' })
            resolve()
          },
          (err) => reject(err)
        )
      })
      cancelAppDl = null
      // GitHub 发布资产携带 sha256 digest 时做下载后校验：安装前拦截损坏/被篡改的包。
      // 不匹配时删除临时档（含 etag 旁路），下次点击从全新开始，避免坏包被续传复用。
      if (opts.digest) {
        const want = opts.digest.toLowerCase()
        const got = await sha256OfFile(archivePath)
        console.log('[app-dl] sha256 校验:', got, '期望:', want, got === want ? '通过' : '不通过')
        if (got !== want) {
          try { unlinkSync(archivePath) } catch { }
          try { unlinkSync(archivePath + '.etag') } catch { }
          return { success: false, error: '校验和失败：安装包内容与官方发布不一致（sha256）' }
        }
      }
      // 校验通过/无 digest：清理 etag 旁路文件，避免残留陈旧 etag
      try { unlinkSync(archivePath + '.etag') } catch { }
      return { success: true, path: archivePath }
    } catch (err) {
      cancelAppDl = null
      // 保留 archivePath 以支持断点续传：下次下载从断点继续，而不是从头重来
      return { success: false, error: String(err) }
    }
  })

  ipcMain.handle('cancel-app-download', () => {
    if (cancelAppDl) {
      cancelAppDl()
      cancelAppDl = null
    }
    return { success: true }
  })

  ipcMain.handle('install-app-update', async (_e, opts: { installerPath: string }) => {
    if (!opts.installerPath || !existsSync(opts.installerPath)) {
      return { success: false, error: '安装程序未找到' }
    }
    if (!opts.installerPath.toLowerCase().endsWith('.exe')) {
      return { success: false, error: '不支持的安装程序类型' }
    }

    try {
      const installDir = dirname(app.getPath('exe'))

      // start 启动 GUI 安装器，/D= 指定默认安装路径
      // 用 shell 启动避免 Node 对含空格路径加引号导致 NSIS 解析失败
      const shellCmd = `start "" "${opts.installerPath}" /D=${installDir}`
      spawn(shellCmd, {
        shell: true,
        detached: true,
        stdio: 'ignore',
      })

      // 先返回 IPC 响应，再退出应用释放文件锁
      setTimeout(() => app.quit(), 2000)
      return { success: true }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  })
  ipcMain.handle('open-folder', async (_e, folderPath: string) => {
    const settings = await loadSettings()
    const allowedBases = [MODELS_DIR, BACKEND_DIR, CHATS_DIR, CHAT_TEMPLATES_DIR, ...settings.externalModelFolders, ...settings.imageModelFolders, ...settings.ttsModelFolders, ...settings.asrModelFolders, ...settings.ocrModelFolders, ...settings.sdModelFolders, ...settings.sdVaeFolders, ...settings.sdLlmFolders]
    if (!allowedBases.some(base => isSafePath(base, folderPath))) return
    // 确保目录存在（例如 chats/images、chats/pdf_exports 是惰性创建的），
    // 否则 shell.openPath 在路径不存在时会静默失败、什么也不打开。
    if (!existsSync(folderPath)) mkdirSync(folderPath, { recursive: true })
    const err = await shell.openPath(folderPath)
    if (err) console.error('[open-folder] 无法打开目录:', folderPath, err)
    return err
  })
  ipcMain.handle('get-paths', () => ({ models: MODELS_DIR, templates: TEMPLATES_DIR, backend: BACKEND_DIR, chats: CHATS_DIR, chatImages: join(CHAT_ASSETS_DIR, 'images'), chatPdfExports: join(CHAT_ASSETS_DIR, 'pdf_exports'), chatTemplates: CHAT_TEMPLATES_DIR }))
  ipcMain.handle('open-external', (_e, url: string) => {
    try {
      const parsed = new URL(url)
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        shell.openExternal(url)
      }
    } catch { }
  })
  ipcMain.handle('hf-search', async (_e, query: string, opts: any = {}) => {
    try {
      const library = opts.library || 'gguf'
      const filter = library === 'all' ? '' : `&filter=${encodeURIComponent(library)}`
      const sortMap: Record<string, string> = { downloads: 'downloads', likes: 'likes', newest: 'lastModified', trending: 'trendingScore' }
      const sort = sortMap[opts.sort] || 'downloads'
      const limit = Math.min(opts.limit || 20, 100)
      const offset = opts.offset || 0
      const url = `https://huggingface.co/api/models?search=${encodeURIComponent(query)}${filter}&limit=${limit}&offset=${offset}&sort=${sort}&direction=-1`
      const data = await fetchJson(url)
      if (!Array.isArray(data)) return { error: 'API 返回格式异常' }
      const items = data.map((m: HfModelRaw) => ({ id: m.id, author: m.author || m.id.split('/')[0] || '', name: m.id.split('/').pop() || m.id, downloads: m.downloads || 0, likes: m.likes || 0, tags: m.tags || [], lastModified: m.lastModified || '', avatar: `https://huggingface.co/${encodeURIComponent(m.author || m.id.split('/')[0] || '')}/avatar` }))
      return { items, hasMore: data.length === limit }
    } catch (err) { return { error: String(err) } }
  })
  ipcMain.handle('hf-get-files', async (_e, repoId: string) => {
    try {
      // repoId 格式为 "owner/repo"，斜杠是路径分隔符不能被编码
      const safeRepoId = repoId.split('/').map(s => encodeURIComponent(s)).join('/')
      const data = await fetchJson(`https://huggingface.co/api/models/${safeRepoId}/tree/main?recursive=true`)
      if (!Array.isArray(data)) {
        const errMsg = typeof data === 'object' && data !== null && 'error' in data ? String((data as any).error) : 'API 返回异常'
        return { error: errMsg }
      }
      const ggufFiles = data.filter((f: HfFileRaw) => f.type === 'file' && f.path.toLowerCase().endsWith('.gguf'))
      if (ggufFiles.length === 0) return { error: '该仓库中没有找到 GGUF 模型文件（.gguf）' }
      return ggufFiles.map((f: HfFileRaw) => ({
        name: f.path,
        size: f.size || 0,
        downloadUrl: `https://huggingface.co/${safeRepoId}/resolve/main/${f.path.split('/').map(s => encodeURIComponent(s)).join('/')}`
      }))
    } catch (err) { return { error: String(err) } }
  })
  ipcMain.handle('hf-model-info', async (_e, repoId: string) => {
    try {
      const safeRepoId = repoId.split('/').map(s => encodeURIComponent(s)).join('/')
      const readme = await fetchText(`https://huggingface.co/${safeRepoId}/raw/main/README.md`)
      const capped = readme.length > 200000 ? readme.slice(0, 200000) + '\n\n…(已截断)' : readme
      return { description: firstReadmeParagraph(readme), readme: capped, isHtml: false }
    } catch (err) { return { description: '', readme: '', isHtml: false } }
  })
  ipcMain.handle('hf-download-model', (_event, opts: { repoId: string; filename: string; downloadUrl: string }) => {
    const id = opts.filename
    if (downloadTasks.has(id)) {
      const existing = downloadTasks.get(id)!
      if (existing.phase === 'downloading') return { success: false, error: '已在下载中' }
    }
    const folder = opts.repoId.split('/').pop() || 'downloads'
    const destDir = join(MODELS_DIR, folder)
    if (!isSafePath(MODELS_DIR, destDir)) return { success: false, error: '访问被拒绝' }
    if (!existsSync(destDir)) mkdirSync(destDir, { recursive: true })
    const finalPath = join(destDir, opts.filename)
    if (!isSafePath(MODELS_DIR, finalPath)) return { success: false, error: '访问被拒绝' }
    const tmpPath = finalPath + '.tmp'
    const task: DownloadTask = { id, url: opts.downloadUrl, filename: opts.filename, destPath: finalPath, receivedBytes: 0, totalBytes: 0, speed: 0, phase: 'downloading', repoId: opts.repoId }
    const hfBroadcast = makeDownloadBroadcaster(['hf-download-progress'])
    const broadcast = (force = false): void => hfBroadcast(task, force)
    task.cancelFn = startDownload(
      opts.downloadUrl, tmpPath, 0,
      (r, t, speed) => { task.receivedBytes = r; task.totalBytes = t; task.speed = speed; broadcast() },
      () => {
        try { renameSync(tmpPath, finalPath) } catch { }
        task.phase = 'done'; task.speed = 0; broadcast(true)
        invalidateModelsCache()
        setTimeout(() => { downloadTasks.delete(id); broadcastTimes.delete(id); lastSent.delete(id) }, 10000)
      },
      (err) => { task.phase = 'error'; task.speed = 0; broadcast(true); console.error('HF 模型下载错误:', err) }
    )
    downloadTasks.set(id, task)
    return { success: true }
  })
  ipcMain.handle('check-file-exists', async (_e, filePath: string) => {
    // 不做缓存：existsSync 是微秒级本地调用，缓存反而让「用户删除文件后」状态永久陈旧
    if (isSafePath(MODELS_DIR, filePath)) return existsSync(filePath)
    const s = await loadSettings()
    // 白名单包含全部可注册的模型文件夹（外部 / 图片 / TTS / OCR / sd 三件套），
    // 否则通过设置添加的目录（如 stable-diffusion.cpp 模型文件夹）会被误判为文件缺失
    const allowedRoots = [
      ...s.externalModelFolders,
      ...s.imageModelFolders,
      ...s.ttsModelFolders,
      ...s.asrModelFolders,
      ...s.ocrModelFolders,
      ...s.sdModelFolders,
      ...s.sdVaeFolders,
      ...s.sdLlmFolders
    ]
    const allowed = allowedRoots.some(f => isSafePath(f, filePath))
    if (!allowed) return false
    return existsSync(filePath)
  })
  ipcMain.handle('select-directory', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const r = await dialog.showOpenDialog(win!, { title: 'Select Directory', properties: ['openDirectory'] })
    if (r.canceled || !r.filePaths.length) return { path: null }
    return { path: r.filePaths[0] }
  })

  // 原生文件选择对话框（多选）：供 Agent Code 输入框附件选取任意磁盘文件
  ipcMain.handle('select-files', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const r = await dialog.showOpenDialog(win!, { title: '选择文件', properties: ['openFile', 'multiSelections'] })
    if (r.canceled || !r.filePaths.length) return { paths: [] }
    return { paths: r.filePaths }
  })

  // 枚举可用磁盘（Windows A:-Z:）：供文件选择面板「此电脑」视图列出盘符
  ipcMain.handle('list-drives', async () => {
    const drives: string[] = []
    for (let i = 65; i <= 90; i++) {
      const root = String.fromCharCode(i) + ':\\'
      try { if (existsSync(root)) drives.push(root) } catch { /* 不可访问盘符跳过 */ }
    }
    return { drives }
  })

  // --- metrics ---
  const lastCacheHit = new Map<string, { cached: number; total: number }>()
  const lastDecodeCount = new Map<string, { count: number; time: number }>()
  async function httpGetText(url: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const req = http.get(url, { agent: httpAgent }, (res) => {
        let body = ''
        res.on('data', (c) => { body += c.toString(); if (body.length > 1e6) { req.destroy(); reject(new Error('响应数据过大')) } })
        res.on('end', () => resolve(body))
      })
      req.on('error', reject)
      req.setTimeout(3000, () => { req.destroy(); reject(new Error('超时')) })
    })
  }

  function tryParseJson(text: string): unknown {
    try { return JSON.parse(text) } catch { return null }
  }

  function parsePrometheusMetrics(text: string): Record<string, number> {
    const nativeMetrics = getNativeIndexEngine()
    if (nativeMetrics?.parsePrometheusMetrics) {
      try {
        const arr = nativeMetrics.parsePrometheusMetrics(text)
        const out: Record<string, number> = {}
        for (const m of arr) out[m.name] = m.value
        return out
      } catch (err) {
        console.warn('[metrics] 原生解析失败，回退 JS 实现：', err)
        recordNativeFallback('parsePrometheusMetrics', 'NATIVE_ERROR')
      }
    }
    const result: Record<string, number> = {}
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const parts = trimmed.split(/\s+/)
      if (parts.length >= 2) {
        const val = parseFloat(parts[parts.length - 1])
        // 指标名可能带 label（如 llamacpp:prompt_tokens_seconds{model="x"}），剥离后按裸名匹配
        if (!isNaN(val)) result[parts[0].split('{')[0]] = val
      }
    }
    return result
  }

  /** 跑一次 nvidia-smi 取回 stdout（与 refreshGpuData 同款 spawn 方式，win 下走 shell）。 */
  function runNvidiaSmi(smiPath: string, args: string[], timeoutMs = 8000): Promise<string> {
    return new Promise((resolve, reject) => {
      const isWin = process.platform === 'win32'
      const proc = spawn(
        isWin ? `"${smiPath}" ${args.map(a => `"${a}"`).join(' ')}` : smiPath,
        isWin ? [] : args,
        { windowsHide: true, shell: isWin }
      )
      let stdout = '', stderr = ''
      const timer = setTimeout(() => {
        try { proc.kill() } catch { /* 已自行退出 */ }
        reject(new Error('nvidia-smi 超时'))
      }, timeoutMs)
      proc.stdout.on('data', (d: Buffer) => { stdout += d.toString() })
      proc.stderr.on('data', (d: Buffer) => { stderr += d.toString() })
      proc.on('error', (err) => { clearTimeout(timer); reject(err) })
      proc.on('close', (code) => {
        clearTimeout(timer)
        if (code === 0) resolve(stdout)
        else reject(new Error(`nvidia-smi 退出码 ${code}: ${stderr.trim()}`))
      })
    })
  }

  /** 从 `nvidia-smi -q -d POWER` 输出里取 Power Samples 段的 Avg（瓦）。
   *  必须限定在这个段内匹配 —— 同一份输出里还有多行 `Average Power Draw : N/A`，
   *  全局找 Avg 会先撞上它们（或直接匹配失败）。
   *  窗口按「段起点往下若干行」取而不是按字节数切：nvidia-smi 哪天多打两行，
   *  固定字节窗口就会漏掉 Avg。 */
  function parsePowerSampleAvg(out: string): number | null {
    const lines = out.split('\n')
    const start = lines.findIndex((l) => l.includes('Power Samples'))
    if (start < 0) return null
    const end = Math.min(start + 8, lines.length)
    for (let i = start + 1; i < end; i++) {
      const m = /^\s*Avg\s*:\s*([\d.]+)\s*W\s*$/.exec(lines[i]!)
      if (m) return parseFloat(m[1]!)
    }
    return null
  }

  /** 后台补 GPU 功耗采样（见上方 cachedGpuPower 的说明）。失败保留上一次的值。 */
  async function refreshGpuPower(): Promise<void> {
    if (gpuPowerInFlight) return
    if (Date.now() - lastGpuPowerAttempt < GPU_POWER_TTL) return
    const smiPath = findNvidiaSmi()
    if (!smiPath) return
    gpuPowerInFlight = true
    // 先占位再跑：失败也要计一次节流，否则每轮广播都会重开一次进程
    lastGpuPowerAttempt = Date.now()
    try {
      const avg = parsePowerSampleAvg(await runNvidiaSmi(smiPath, ['-q', '-d', 'POWER']))
      if (avg !== null) {
        cachedGpuPower = avg
        // 直接写回当前对象：广播读的就是它，不必等下一轮 refreshGpuData 重建
        if (cachedGpuData) cachedGpuData.powerDraw = avg
      }
    } catch { /* nvidia-smi 不可用 / 超时：保留上一次的值，不打断主轮询 */ }
    finally { gpuPowerInFlight = false }
  }

  // 核心 7 项：老驱动一定认识，扩展项被拒时靠它保底
  const CORE_GPU_FIELDS = 'utilization.gpu,memory.used,memory.total,temperature.gpu,name,power.draw,power.limit'
  // 扩展项：设备面板的风扇 / 时钟 / 显存总线 / 显存温度 / PCIe 链路
  const EXT_GPU_FIELDS = `${CORE_GPU_FIELDS},fan.speed,clocks.current.sm,clocks.current.mem,utilization.memory,temperature.memory,pcie.link.gen.current,pcie.link.width.current`

  /** 先试扩展查询，被拒（未知字段 → 退出码非 0）就退回核心查询，见 gpuExtUnsupported 注释 */
  async function queryGpu(smiPath: string): Promise<string> {
    const fmt = '--format=csv,noheader,nounits'
    if (!gpuExtUnsupported) {
      try {
        return await runNvidiaSmi(smiPath, [`--query-gpu=${EXT_GPU_FIELDS}`, fmt])
      } catch {
        // 老驱动不支持扩展字段：静默回落核心读数，不在控制台刷警告
        gpuExtUnsupported = true
      }
    }
    return runNvidiaSmi(smiPath, [`--query-gpu=${CORE_GPU_FIELDS}`, fmt])
  }

  async function refreshGpuData(optTtlMs = GPU_CACHE_TTL): Promise<void> {
    const now = Date.now()
    if (cachedGpuData && (now - lastGpuFetch) < optTtlMs) return
    const smiPath = findNvidiaSmi()
    if (!smiPath) {
      if (!gpuLoggedFail) { console.warn('[gpu] nvidia-smi not found in any known path'); gpuLoggedFail = true }
      return
    }
    try {
      const result = (await queryGpu(smiPath)).trim()
      // output: "32, 8192, 24576, 45, NVIDIA GeForce RTX 4090, 150.50, 350.00, 0, 210, 96, 3, 41, 4, 16"
      const parts = result.split(',').map(s => s.trim())
      // 单个字段可能返回 "[N/A]"（笔记本风扇、空闲功耗等），统一折成 null，不污染读数
      const numAt = (i: number): number | null => {
        const raw = parts[i]
        if (raw == null || raw === '' || /^\[?n\/a\]?$/i.test(raw)) return null
        const v = parseFloat(raw)
        return Number.isFinite(v) ? v : null
      }
      if (parts.length >= 4) {
        const name = parts[4] || ''
        // power.draw 能读就直接用（多数卡如此）；读不到（返回 [N/A]）则回落到采样通道的缓存值
        const directPower = numAt(5)
        gpuDirectPowerSupported = directPower !== null
        cachedGpuData = {
          name: name || 'Unknown GPU',
          temperatureGpu: numAt(3),
          utilizationGpu: numAt(0),
          memoryUsed: numAt(1),
          memoryTotal: numAt(2),
          powerDraw: directPower ?? cachedGpuPower,
          powerLimit: numAt(6),
          fanPct: numAt(7),
          clockCoreMhz: numAt(8),
          clockMemMhz: numAt(9),
          memoryBusPct: numAt(10),
          memoryTempC: numAt(11),
          pcieGen: numAt(12),
          pcieWidth: numAt(13),
        }
        lastGpuFetch = now
        gpuLoggedFail = false
      }
    } catch (err) {
      if (!gpuLoggedFail) { console.warn('[gpu] nvidia-smi failed:', err); gpuLoggedFail = true }
      // 探测状态作废：否则一旦被置成 false，之后即使 GPU 查询持续失败，
      // broadcastMetrics 仍会每 3s 白起一个 nvidia-smi 采样进程
      gpuDirectPowerSupported = null
    }
  }

  async function collectMetrics(id: string, port: number, pid?: number): Promise<Record<string, unknown>> {
    // TensorSharp 没有 /slots 与 /metrics（llama.cpp 专属），payload 里只剩模型侧的空值
    const kind = runningProcesses.get(id)?.kind
    const [rawSlots, rawMetrics] = kind === 'tensorsharp'
      ? ['', '']
      : await Promise.all([
        httpGetText(`http://127.0.0.1:${port}/slots`).catch(() => ''),
        httpGetText(`http://127.0.0.1:${port}/metrics`).catch(() => ''),
      ])
    const payload: Record<string, unknown> = { id, lastUpdated: Date.now() }
    const slots = rawSlots ? tryParseJson(rawSlots) : null
    if (slots && Array.isArray(slots) && slots.length > 0) {
      // 多槽时取「已用上下文最多的那个槽」，不能固定读 0 号槽：
      // 实时语音、并行会话会落在别的槽上，读空闲槽会让上下文占用永远显示 0。
      // 注意：这样取到的 nCtx 是**单个槽**的容量（总上下文 ÷ 并行数），
      // 不是服务端总量——上下文面板里的「上下文窗口」因此显示的是单槽可用量。
      type SlotMetrics = {
        n_ctx?: number
        n_prompt_tokens?: number
        n_prompt_tokens_processed?: number
        n_prompt_tokens_cache?: number
        is_processing?: boolean
        next_token?: Array<{ n_decoded?: number }>
        params?: { n_predict?: number }
      }
      const list = slots as SlotMetrics[]
      const s = list.reduce(
        (best, cur) => ((cur.n_prompt_tokens ?? 0) > (best.n_prompt_tokens ?? 0) ? cur : best),
        list[0]!
      )
      if (s.n_ctx !== undefined) payload.nCtx = s.n_ctx
      if (s.n_prompt_tokens !== undefined) payload.nPromptTokens = s.n_prompt_tokens
      if (s.n_prompt_tokens_processed !== undefined) payload.nPromptTokensProcessed = s.n_prompt_tokens_processed
      if (s.n_prompt_tokens_cache !== undefined && s.n_prompt_tokens_cache > 0) {
        payload.nPromptTokensCache = s.n_prompt_tokens_cache
        lastCacheHit.set(id, { cached: s.n_prompt_tokens_cache, total: s.n_prompt_tokens ?? 0 })
      } else {
        // 请求完成后保持最后一次有效缓存快照
        const snap = lastCacheHit.get(id)
        if (snap) {
          payload.nPromptTokensCache = snap.cached
          payload.nPromptTokens = snap.total || (s.n_prompt_tokens ?? 0)
        }
      }
      if (s.next_token?.[0]?.n_decoded !== undefined) payload.nDecoded = s.next_token[0].n_decoded
      if (s.is_processing !== undefined) payload.isProcessing = s.is_processing
      if (s.params?.n_predict !== undefined) payload.nPredict = s.params.n_predict
    }
    if (rawMetrics) {
      const prom = parsePrometheusMetrics(rawMetrics)
      // 适配本地构建(b10545)实际指标名：带 _total 后缀、词序为 tokens_predicted_*
      // 旧名 llamacpp:predicted_tokens_seconds / llamacpp:prompt_tokens_seconds / llamacpp:n_decode_total 已不存在
      const predSec = prom['llamacpp:tokens_predicted_seconds_total'] ?? prom['llamacpp:predicted_tokens_seconds']
      const predTok = prom['llamacpp:tokens_predicted_total']
      if (predSec !== undefined && predTok !== undefined && predSec > 0) {
        payload.decodeTokS = predTok / predSec
      } else if (prom['llamacpp:predicted_tokens_seconds'] !== undefined) {
        // 旧构建：该指标本身即速率
        payload.decodeTokS = prom['llamacpp:predicted_tokens_seconds']
      }
      const promptSec = prom['llamacpp:prompt_seconds_total'] ?? prom['llamacpp:prompt_tokens_seconds']
      const promptTok = prom['llamacpp:prompt_tokens_total']
      if (promptSec !== undefined && promptTok !== undefined && promptSec > 0) {
        payload.prefillTokS = promptTok / promptSec
      } else if (prom['llamacpp:prompt_tokens_seconds'] !== undefined) {
        payload.prefillTokS = prom['llamacpp:prompt_tokens_seconds']
      }
      // 请求吞吐(requests/s)：本地构建无 n_decode_total 等价指标；decode 速度已由 decodeTokS 覆盖
      const nDecode = prom['llamacpp:n_decode_total']
      if (nDecode !== undefined) {
        const prev = lastDecodeCount.get(id)
        const now = Date.now()
        if (prev && prev.count >= 0) {
          const dt = (now - prev.time) / 1000
          if (dt > 0) {
            const delta = nDecode - prev.count
            if (delta > 0) payload.reqPerSec = delta / dt
          }
        }
        lastDecodeCount.set(id, { count: nDecode, time: now })
      }
      // 不覆盖 nPromptTokensCache：slots API 的 n_prompt_tokens_cache 是真正的缓存命中数
      // kv_cache_tokens 是全局 KV cache 占用量，语义不同，仅用于推算 nCtx
      if (prom['llamacpp:kv_cache_usage_ratio'] !== undefined && prom['llamacpp:kv_cache_tokens'] !== undefined && prom['llamacpp:kv_cache_usage_ratio'] > 0) {
        payload.nCtx = Math.round(prom['llamacpp:kv_cache_tokens'] / prom['llamacpp:kv_cache_usage_ratio'])
      }
    }
    // 这里不再塞 GPU 系列字段（vramUsedMb / gpuTemperature / gpuUtilization / gpuName /
    // gpuPowerDraw）：面板上的显卡数据一律读 systemMetrics（system-metrics-update 那条
    // 常驻广播），modelMetrics 上那份从来没有任何组件读过，属于纯冗余。
    // Estimate TTFT from prompt token count and prefill speed
    if (typeof payload.nPromptTokens === 'number' && payload.nPromptTokens > 0 &&
      typeof payload.prefillTokS === 'number' && payload.prefillTokS > 0) {
      const ttftMs = Math.round((payload.nPromptTokens / payload.prefillTokS) * 1000)
      payload.ttftMs = ttftMs
      lastTtft.set(id, ttftMs)
    } else {
      // prefill 窗口极短（2s 轮询大概率错过），保持最后一次成功估算值持续展示
      const prev = lastTtft.get(id)
      if (prev !== undefined) payload.ttftMs = prev
    }
    if (pid !== undefined) {
      payload.cpuUsage = await getCpuUsage()
    }
    return payload
  }

  // ── 系统级资源指标（常驻「运行状态」面板）──
  // GPU（nvidia-smi 缓存）/ CPU（os.cpus 增量）/ 内存（os.totalmem/freemem）与模型
  // 是否运行无关：每轮 2s 广播一条 system-metrics-update，无模型运行时面板也持续显示。
  // （模型自身的运行数据 decode/TTFT/生成进度仍只随模型启动后才有值。）
  let lastCpuSample: { idle: number; total: number } | null = null
  function getSystemCpuUsage(): number | null {
    try {
      const sample = cpus().reduce((acc, c) => {
        acc.idle += c.times.idle
        acc.total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq
        return acc
      }, { idle: 0, total: 0 })
      const prev = lastCpuSample
      lastCpuSample = sample
      if (!prev) return null // 首轮无增量基线，2s 后的下一轮开始出值
      const dTotal = sample.total - prev.total
      const dIdle = sample.idle - prev.idle
      if (dTotal <= 0) return null
      return Math.min(100, Math.max(0, (1 - dIdle / dTotal) * 100))
    } catch { return null }
  }

  // 高频轻量广播：250ms 一次，只取 /slots 的瞬时态和 /metrics 的计数差分。
  // 不碰 GPU / CPU 那些秒级通道，也不调用较重的 collectMetrics。
  async function broadcastFastMetrics(): Promise<void> {
    // 清理已停止模型的基线：否则同名模型下次启动会拿旧计数算出错误速率
    for (const id of lastFastDecode.keys()) if (!runningProcesses.has(id)) lastFastDecode.delete(id)
    for (const id of lastRealTtft.keys()) if (!runningProcesses.has(id)) lastRealTtft.delete(id)
    for (const id of lastSlotDecode.keys()) if (!runningProcesses.has(id)) lastSlotDecode.delete(id)
    if (runningProcesses.size === 0) return
    const now = Date.now()
    for (const [id, { proc, port }] of runningProcesses) {
      if (proc && proc.pid === undefined) continue
      try {
        const [rawSlots, rawMetrics] = await Promise.all([
          httpGetText(`http://127.0.0.1:${port}/slots`).catch(() => ''),
          httpGetText(`http://127.0.0.1:${port}/metrics`).catch(() => '')
        ])
        const payload: Record<string, unknown> = { id, lastUpdated: now }
        const slots = rawSlots ? tryParseJson(rawSlots) : null
        // 本轮是否读到槽级 n_decoded：读到就以它为准，不再退回 /metrics 差分
        let slotCounterSeen = false
        if (slots && Array.isArray(slots) && slots.length > 0) {
          type SlotMetrics = {
            n_ctx?: number; n_prompt_tokens?: number; n_prompt_tokens_cache?: number
            next_token?: Array<{ n_decoded?: number }>; params?: { n_predict?: number }
          }
          const s = (slots as SlotMetrics[]).reduce(
            (best, cur) => ((cur.n_prompt_tokens ?? 0) > (best.n_prompt_tokens ?? 0) ? cur : best),
            (slots as SlotMetrics[])[0]!
          )
          if (s.n_ctx !== undefined) payload.nCtx = s.n_ctx
          if (s.n_prompt_tokens !== undefined) payload.nPromptTokens = s.n_prompt_tokens
          if (s.n_prompt_tokens_cache !== undefined && s.n_prompt_tokens_cache > 0) payload.nPromptTokensCache = s.n_prompt_tokens_cache
          if (s.next_token?.[0]?.n_decoded !== undefined) payload.nDecoded = s.next_token[0].n_decoded
          if (s.params?.n_predict !== undefined) payload.nPredict = s.params.n_predict
        }
        // 瞬时 decode 速率首选槽级差分：n_decoded 逐 token 递增，250ms 窗口内必有增量，
        // 曲线才能像实时读数一样连续波动
        if (typeof payload.nDecoded === 'number') {
          slotCounterSeen = true
          const prevSlot = lastSlotDecode.get(id)
          const dtSlot = prevSlot ? (now - prevSlot.time) / 1000 : 0
          if (prevSlot && dtSlot > 0 && payload.nDecoded >= prevSlot.n) {
            payload.decodeTokS = (payload.nDecoded - prevSlot.n) / dtSlot
          }
          // 计数回退 = 新一轮请求开始（槽内 n_decoded 归零）：本帧不产速率，只更新基线。
          // 也不退回 /metrics 差分 —— 那是整轮平均值，会造出「对话结束时跳一下」的假尖峰。
          lastSlotDecode.set(id, { n: payload.nDecoded, time: now })
        }
        if (rawMetrics) {
          const prom = parsePrometheusMetrics(rawMetrics)
          // 兼容两代指标名：新构建 tokens_predicted_total + tokens_predicted_seconds_total，
          // 旧构建直接给 predicted_tokens_seconds（本身即速率）。只认新名会让旧构建恒为 0。
          const predTok = prom['llamacpp:tokens_predicted_total']
          const predSec = prom['llamacpp:tokens_predicted_seconds_total']
          const legacyRate = prom['llamacpp:predicted_tokens_seconds']
          const nDecode = prom['llamacpp:n_decode_total']
          const promptTok = prom['llamacpp:prompt_tokens_total']
          const promptSec = prom['llamacpp:prompt_seconds_total']
          // 累计总量：进程级单调计数器，前端据此画「从零增长、不左移消失」的曲线。
          // 停机/对话结束不再广播，前端保留最后读数；进程重启后计数器归零，前端据此重置。
          if (typeof predTok === 'number') payload.decodeTokensTotal = predTok
          if (typeof nDecode === 'number') payload.requestsTotal = nDecode
          // 进程平均 decode 速率：两个端点 counter 直接相除（tokens_predicted_total /
          // tokens_predicted_seconds_total），不是瞬时差分、也不是估算。counter 单调，
          // 空闲时不归零，稳定反映整段进程的平均吞吐。
          if (typeof predTok === 'number' && typeof predSec === 'number' && predSec > 0) {
            payload.decodeTokSAvg = predTok / predSec
          }
          const prev = lastFastDecode.get(id)
          if (prev) {
            const dt = (now - prev.time) / 1000
            if (dt > 0) {
              // 兜底：只有读不到槽级 n_decoded（如接管端点 / 非 llama.cpp 后端）才走计数差分
              if (!slotCounterSeen) {
                if (typeof predTok === 'number' && typeof predSec === 'number' && predSec > prev.seconds && predTok >= prev.tokens) {
                  // 新构建：token 增量 / 耗时增量
                  payload.decodeTokS = (predTok - prev.tokens) / (predSec - prev.seconds)
                } else if (typeof predTok === 'number' && predTok >= prev.tokens) {
                  payload.decodeTokS = (predTok - prev.tokens) / dt
                } else if (typeof legacyRate === 'number') {
                  payload.decodeTokS = legacyRate
                }
              }
              // 请求速率：沿用 n_decode_total 差分口径，只是窗口从 2s 缩到 250ms
              if (typeof nDecode === 'number' && nDecode >= prev.nDecode) payload.reqPerSec = (nDecode - prev.nDecode) / dt
              // Prefill 瞬时速率：prompt_tokens_total 的 counter 增量 / 墙钟 dt。
              // prefill 是短脉冲，若用 counter 秒做分母会被「promptSec 必须增长」的硬条件
              // 挡掉大部分帧、只剩一条直线；改墙钟分母后每帧都发，脉冲期间连续采到多个
              // 不同值，曲线才有波动。空闲帧 Δtokens=0 算出 0，前端已过滤以冻结读数。
              if (typeof promptTok === 'number' && promptTok >= prev.promptTokens) {
                payload.prefillTokS = (promptTok - prev.promptTokens) / dt
              }
            }
          } else if (!slotCounterSeen && typeof legacyRate === 'number') {
            // 首帧还没有差分基线，旧构建先给速率本身，避免开头几帧空白
            payload.decodeTokS = legacyRate
          }
          lastFastDecode.set(id, {
            tokens: typeof predTok === 'number' ? predTok : 0,
            seconds: typeof predSec === 'number' ? predSec : 0,
            nDecode: typeof nDecode === 'number' ? nDecode : 0,
            promptTokens: typeof promptTok === 'number' ? promptTok : 0,
            promptSeconds: typeof promptSec === 'number' ? promptSec : 0,
            time: now
          })
        }
        // 实测 TTFT 优先于 2s 轮询的估算值
        const realTtft = lastRealTtft.get(id)
        if (realTtft !== undefined) payload.ttftMs = realTtft
        BrowserWindow.getAllWindows().forEach(win => {
          if (!win.isDestroyed()) win.webContents.send('metrics-update', payload)
        })
      } catch { }
    }
  }

  async function broadcastMetrics(): Promise<void> {
    const gpuReady = refreshGpuData()
    const sysCpu = getSystemCpuUsage()
    await gpuReady
    // GPU 功耗：本卡 power.draw 直读不可用时才走采样通道（见 refreshGpuPower 的说明）。
    // 触发点放在这里而不是 refreshGpuData 内 —— 后者有 5s 缓存，靠它触发会让功耗
    // 实际变成 ~10s 一档；这里每轮广播（2s）都会问一次，由 GPU_POWER_TTL 自己节流。
    if (gpuDirectPowerSupported === false) void refreshGpuPower()
    if (cachedGpuData || sysCpu !== null) {
      const sysPayload = {
        gpuTemperature: cachedGpuData?.temperatureGpu ?? null,
        gpuUtilization: cachedGpuData?.utilizationGpu ?? null,
        vramUsedMb: cachedGpuData?.memoryUsed ?? null,
        vramTotalMb: cachedGpuData?.memoryTotal ?? null,
        gpuName: cachedGpuData?.name ?? '',
        gpuPowerDraw: cachedGpuData?.powerDraw ?? null,
        gpuPowerLimit: cachedGpuData?.powerLimit ?? null,
        gpuFanPct: cachedGpuData?.fanPct ?? null,
        gpuClockCoreMhz: cachedGpuData?.clockCoreMhz ?? null,
        gpuClockMemMhz: cachedGpuData?.clockMemMhz ?? null,
        gpuMemBusPct: cachedGpuData?.memoryBusPct ?? null,
        gpuMemTempC: cachedGpuData?.memoryTempC ?? null,
        pcieGen: cachedGpuData?.pcieGen ?? null,
        pcieWidth: cachedGpuData?.pcieWidth ?? null,
        cpuUsage: sysCpu,
        // 标称主频（os.cpus().speed）。不是实时频率，但足以撑住面板上那行「2638 MHz」
        cpuSpeedMhz: cpus()[0]?.speed ?? null,
        ramUsedMb: Math.round((totalmem() - freemem()) / (1024 * 1024)),
        ramTotalMb: Math.round(totalmem() / (1024 * 1024)),
        lastUpdated: Date.now()
      }
      BrowserWindow.getAllWindows().forEach(win => {
        if (!win.isDestroyed()) win.webContents.send('system-metrics-update', sysPayload)
      })
    }
    if (runningProcesses.size === 0) return
    for (const [id, { proc, port }] of runningProcesses) {
      // 接管项 proc = null：/slots 与 /metrics 是 HTTP 端点照样能采，只是没有进程级 CPU/pid
      if (proc && proc.pid === undefined) continue
      try {
        const payload = await collectMetrics(id, port, proc?.pid)
        if (proc?.pid !== undefined) payload.pid = proc.pid
        // 这些瞬时态已有 250ms 快通道负责，2s 通道不再重复发：
        // 两组值算法不同（累计平均 vs 短窗差分），同时发会互相覆盖、还会让历史序列混进重复点。
        delete payload.decodeTokS
        delete payload.reqPerSec
        delete payload.prefillTokS // Prefill 瞬时速率同样交给 250ms 快通道，避免累计平均覆盖
        delete payload.nCtx
        delete payload.nPromptTokens
        delete payload.nPromptTokensCache
        delete payload.nDecoded
        delete payload.nPredict
        // TTFT：实测值优先，没测到才用本轮估算
        if (lastRealTtft.has(id)) payload.ttftMs = lastRealTtft.get(id)
        BrowserWindow.getAllWindows().forEach(win => {
          if (!win.isDestroyed()) win.webContents.send('metrics-update', payload)
        })
      } catch { }
    }
  }

  function startMetricsInterval(): void {
    // 250ms 轻量通道：吞吐 / 请求速率 / 生成进度等瞬时态
    if (!fastMetricsInterval) fastMetricsInterval = setInterval(() => { void broadcastFastMetrics() }, FAST_METRICS_MS)
    if (metricsInterval) return
    // 2s 全量广播：GPU/CPU/缓存命中/预填进度等面板数据（collectMetrics 较重，
    // 过短的周期会让数据流被单轮耗时阻塞）。
    metricsInterval = setInterval(() => broadcastMetrics(), 2000)
  }

  // 主动查询一次模型最新 /slots 指标：agent 轮末以此快照 n_decoded 最终值，
  // 与端点当前值精确一致（不依赖广播周期，广播间隔内 finalize 也能拿到最新值）。
  ipcMain.handle('query-metrics-now', async (_e, id: string) => {
    const entry = runningProcesses.get(id)
    // 接管项没有 pid，但 n_decoded 快照照样能取 —— 这里放过它，否则外部服务的
    // 轮末 token 快照会静默变 null（记账断链与当初 worker 进程那次同款症状）
    if (!entry || (entry.proc && entry.proc.pid === undefined)) return null
    try {
      const payload = await collectMetrics(id, entry.port, entry.proc?.pid)
      const v = payload.nDecoded
      return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null
    } catch {
      return null
    }
  })

  function stopMetricsInterval(): void {
    if (fastMetricsInterval) {
      clearInterval(fastMetricsInterval)
      fastMetricsInterval = null
    }
    if (metricsInterval) {
      clearInterval(metricsInterval)
      metricsInterval = null
    }
  }

  ipcMain.handle('get-metrics-polling', () => metricsPollingEnabled)
  ipcMain.handle('set-metrics-polling', async (_e, enabled: boolean) => {
    metricsPollingEnabled = enabled
    try {
      await updateSettings(s => { s.metricsPolling = enabled })
    } catch (e) { return settingsWriteFailed(e) }
    if (enabled) startMetricsInterval()
    else stopMetricsInterval()
    return { success: true }
  })
  ipcMain.handle('get-ui-settings', async () => {
    const s = await loadSettings()
    return { splashEnabled: s.splashEnabled ?? true, soundEnabled: s.soundEnabled ?? true, linkOpenMode: s.linkOpenMode ?? 'system', notificationSound: s.notificationSound ?? 'minimal', chatSidebarCollapsed: s.chatSidebarCollapsed ?? false, ttsEngine: s.ttsEngine ?? 'system', ttsModelPath: s.ttsModelPath ?? '', ttsVocoderPath: s.ttsVocoderPath ?? '', sttModelPath: s.sttModelPath ?? '', sttMmprojPath: s.sttMmprojPath ?? '', sttPrompt: s.sttPrompt ?? '', sttResult: s.sttResult ?? '', slashCommands: s.slashCommands ?? [] }
  })
  ipcMain.handle('set-ui-setting', async (_e, key: string, value: boolean | string) => {
    if (!UI_KEYS.has(key)) return { success: true }
    try {
      await updateSettings(s => { (s as any)[key] = value })
    } catch (e) { return settingsWriteFailed(e) }
    return { success: true }
  })
  ipcMain.handle('get-engine-releases-cache', async () => {
    const s = await loadSettings()
    return { cache: s.engineReleasesCache ?? null, checkedAt: s.engineReleasesCheckedAt ?? null }
  })
  ipcMain.handle('set-engine-releases-cache', async (_e, cache: Record<string, ReleaseInfo> | null, checkedAt: number | null) => {
    try {
      await updateSettings(s => {
        s.engineReleasesCache = cache ?? undefined
        s.engineReleasesCheckedAt = checkedAt ?? undefined
      })
    } catch (e) { return settingsWriteFailed(e) }
    return { success: true }
  })
  ipcMain.handle('get-metrics', async () => {
    const result: Record<string, unknown> = {}
    await refreshGpuData()
    for (const [id, { proc, port }] of runningProcesses) {
      if (proc && proc.pid === undefined) continue
      try {
        const entry = await collectMetrics(id, port, proc?.pid)
        if (proc?.pid !== undefined) entry.pid = proc.pid
        result[id] = entry
      } catch { }
    }
    return { metrics: result }
  })
  ipcMain.handle('get-running-processes', async () => {
    return Array.from(runningProcesses.keys())
  })

  // --- wait-for-server ---
  ipcMain.handle('wait-for-server', async (_e, port: number) => {
    const maxAttempts = 60
    const delayMs = 500
    let resolved = false
    for (let i = 0; i < maxAttempts; i++) {
      if (resolved) return true
      try {
        await new Promise<void>((resolve, reject) => {
          const req = http.get(`http://127.0.0.1:${port}/v1/models`, (res) => {
            (res as any).resume()
            if (res.statusCode === 200) {
              resolved = true
              resolve()
            } else {
              reject(new Error(`状态码 ${res.statusCode}`))
            }
          })
          req.on('error', () => reject())
          req.setTimeout(1000, () => { req.destroy(); reject() })
        })
        return true
      } catch {
        await new Promise(r => setTimeout(r, delayMs))
      }
    }
    return false
  })

  // --- fetch-server-endpoint ---
  ipcMain.handle('fetch-server-endpoint', (_e, port: number, endpoint: string): Promise<{ ok: boolean; status?: number; text?: string; error?: string }> => {
    return new Promise((resolve) => {
      const url = `http://127.0.0.1:${port}/${endpoint}`
      const req = http.get(url, (res) => {
        let body = ''
        res.on('data', (c: Buffer) => { body += c.toString() })
        res.on('end', () => resolve({ ok: (res.statusCode ?? 500) < 400, status: res.statusCode, text: body }))
      })
      req.on('error', (e) => resolve({ ok: false, error: e.message }))
      req.setTimeout(5000, () => { req.destroy(); resolve({ ok: false, error: 'timeout' }) })
    })
  })

  // --- sdapi-request: 向运行中的 sd-server 发起 sdapi 请求（文生图/图生图/采样器列表等） ---
  ipcMain.handle('sdapi-request', (_e, opts: { port: number; path: string; method?: 'GET' | 'POST'; body?: unknown }): Promise<{ ok: boolean; status?: number; data?: any; error?: string }> => {
    return new Promise((resolve) => {
      const p = String(opts?.path || '')
      // 路径白名单：只放行 sd-server 的 /sdapi/ 端点，防止任意路径请求
      if (!/^\/sdapi\/[a-zA-Z0-9_\-\/]*$/.test(p)) { resolve({ ok: false, error: '仅允许 /sdapi/ 端点' }); return }
      const port = Number(opts?.port)
      if (!Number.isInteger(port) || port < 1 || port > 65535) { resolve({ ok: false, error: '无效端口' }); return }
      const method = opts?.method === 'POST' ? 'POST' : 'GET'
      let bodyStr: string | null = null
      if (method === 'POST') {
        try { bodyStr = JSON.stringify(opts?.body ?? {}) } catch { resolve({ ok: false, error: '请求体序列化失败' }); return }
      }
      const req = http.request({
        host: '127.0.0.1', port, path: p, method,
        headers: bodyStr ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bodyStr) } : {}
      }, (res) => {
        let buf = ''
        res.on('data', (d: Buffer) => { buf += d.toString() })
        res.on('end', () => {
          try {
            const parsed = JSON.parse(buf)
            resolve({ ok: (res.statusCode ?? 500) < 400, status: res.statusCode, data: parsed })
          } catch {
            resolve({ ok: (res.statusCode ?? 500) < 400, status: res.statusCode, error: buf.slice(0, 500) })
          }
        })
      })
      req.on('error', (e) => resolve({ ok: false, error: e.message }))
      // 图像生成可能耗时较长（数十秒），超时放宽到 5 分钟
      req.setTimeout(5 * 60 * 1000, () => { req.destroy(); resolve({ ok: false, error: '请求超时' }) })
      if (bodyStr) req.write(bodyStr)
      req.end()
    })
  })

  // --- server-props (查询 llama-server /props：多模态能力检测) ---
  ipcMain.handle('server-props', async (_e, port: number): Promise<ServerPropsResult> => {
    try {
      const raw = await httpGetText(`http://127.0.0.1:${port}/props`)
      const props = JSON.parse(raw)
      const modalities = props && typeof props.modalities === 'object' ? props.modalities : undefined
      // 并行槽数：实时语音要按它决定能不能再开一条转写会话
      const slots = props && typeof props.total_slots === 'number' ? props.total_slots : undefined
      return { ok: true, modalities, slots }
    } catch (e: any) {
      return { ok: false, error: e?.message || '/props 请求失败' }
    }
  })

  // ── 接管本机已运行的服务 / 连接远程端点 ────────────────────────────────
  // 探测是只读的：本机打 /props + /v1/models，远程只打 models 列表。
  // 绝不发补全请求探路 —— 那会真花钱、真占上下文。
  /** 一次 GET，返回状态码与正文（4xx/5xx 也算成功返回，交由调用方判状态码） */
  function httpFetchText(url: string, headers?: Record<string, string>, timeoutMs = 4000): Promise<{ status: number; body: string }> {
    return new Promise((resolveP, rejectP) => {
      let u: URL
      try {
        u = new URL(url)
      } catch {
        rejectP(new Error('URL 非法'))
        return
      }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        rejectP(new Error('只支持 http/https'))
        return
      }
      const mod = u.protocol === 'https:' ? https : http
      const req = mod.get(url, { headers: headers ?? {}, timeout: timeoutMs }, (res) => {
        let body = ''
        res.on('data', (c) => { body += c.toString(); if (body.length > 1e6) req.destroy() })
        res.on('end', () => resolveP({ status: res.statusCode ?? 0, body }))
      })
      req.on('error', rejectP)
      req.on('timeout', () => { req.destroy(); rejectP(new Error('请求超时')) })
    })
  }

  /** models 列表响应 → 模型名数组（OpenAI 与 Anthropic 都是 { data: [{ id }] }） */
  function parseModelIds(body: string): string[] {
    const parsed = tryParseJson(body) as { data?: Array<{ id?: unknown }> } | null
    const ids = (parsed?.data ?? []).map((m) => (typeof m?.id === 'string' ? m.id.trim() : '')).filter(Boolean)
    return [...new Set(ids)].slice(0, 60)
  }

  async function probeLocalPort(port: number): Promise<EndpointProbe> {
    if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, port, engine: null, error: '端口非法' }
    const base = `http://127.0.0.1:${port}`
    const props = await httpGetText(`${base}/props`)
      .then((t) => tryParseJson(t) as Record<string, unknown> | null).catch(() => null)
    const ids = await httpGetText(`${base}/v1/models`)
      .then((t) => parseModelIds(t)).catch(() => [] as string[])
    if (!props && ids.length === 0) return { ok: false, port, engine: null, error: `端口 ${port} 上没有探测到可用服务` }
    const out: EndpointProbe = { ok: true, port, engine: props ? 'llamacpp' : 'other', modelIds: ids }
    if (ids[0]) out.modelId = ids[0]
    if (props) {
      if (typeof props.model_alias === 'string' && props.model_alias.trim()) out.modelAlias = props.model_alias.trim()
      if (typeof props.n_ctx === 'number' && props.n_ctx > 0) out.nCtx = props.n_ctx
      const m = props.modalities
      if (m && typeof m === 'object') out.modalities = m as { vision?: boolean; audio?: boolean }
    }
    return out
  }

  // 从给定端口起找第一个可绑定的空闲端口（渲染层在端口冲突时自动改用并回写模板）
  ipcMain.handle('find-free-port', async (_e, startPort: number) => {
    const port = await findBindablePort(Number(startPort) || 8080)
    return port > 0 ? { success: true, port } : { success: false, error: '未找到可用端口' }
  })

  async function probeRemoteEndpoint(t: ProbeTarget): Promise<EndpointProbe> {
    const base = String(t.baseUrl ?? '').trim().replace(/\/+$/, '')
    if (!base) return { ok: false, engine: null, error: 'base URL 不能为空' }
    if (!/^https?:\/\//i.test(base)) return { ok: false, engine: null, baseUrl: base, error: 'base URL 必须以 http:// 或 https:// 开头' }
    const api = t.api ?? 'openai-completions'
    const key = String(t.apiKey ?? '').trim()
    const headers: Record<string, string> = api === 'anthropic-messages'
      ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
      : (key ? { Authorization: `Bearer ${key}` } : {})
    // OpenAI 兼容的 base 习惯已含版本段（…/v1）→ /models 直接命中；Anthropic 的 base
    // 可能是裸域名（要补 /v1）也可能已含 /v1，两种各试一次，谁给列表用谁。
    const paths = ['/models', '/v1/models']
    let lastError = `端点没有可读的 models 列表`
    for (const p of paths) {
      try {
        const res = await httpFetchText(`${base}${p}`, headers)
        if (res.status >= 200 && res.status < 300) {
          const ids = parseModelIds(res.body)
          if (ids.length > 0) {
            const out: EndpointProbe = { ok: true, baseUrl: base, engine: 'other', modelIds: ids, modelId: ids[0] }
            // Strata / vLLM 等兼容端点会在 /v1/models 里给出上下文长度与输入模态：
            // context_length 或 meta.n_ctx；architecture.input_modalities 含 image 即支持视觉
            try {
              const parsed = tryParseJson(res.body) as { data?: Array<{ id?: unknown; context_length?: unknown; meta?: { n_ctx?: unknown }; architecture?: { input_modalities?: unknown } }> } | null
              const first = (parsed?.data ?? []).find(m => typeof m?.id === 'string' && String(m.id).trim()) ?? parsed?.data?.[0]
              const ctxRaw = Number(first?.context_length ?? first?.meta?.n_ctx)
              if (Number.isFinite(ctxRaw) && ctxRaw > 0) out.nCtx = Math.floor(ctxRaw)
              const mods = first?.architecture?.input_modalities
              if (Array.isArray(mods)) out.modalities = { vision: mods.map(String).includes('image') }
            } catch { /* 解析失败忽略 */ }
            // 兼容 llama.cpp 的 /props（Strata 等也提供）：取服务端真实上下文窗口与模态，拿不到不影响探测
            const root = base.replace(/\/v1$/i, '')
            for (const pu of [`${root}/props`, `${base}/props`]) {
              try {
                const pr = await httpFetchText(pu, headers)
                if (pr.status < 200 || pr.status >= 300) continue
                const props = tryParseJson(pr.body) as Record<string, unknown> | null
                if (!props) continue
                const nCtxRaw = props.n_ctx ?? (props.default_generation_settings as Record<string, unknown> | undefined)?.n_ctx
                if (typeof nCtxRaw === 'number' && nCtxRaw > 0) out.nCtx = nCtxRaw
                if (props.modalities && typeof props.modalities === 'object') out.modalities = props.modalities as { vision?: boolean; audio?: boolean }
                if (out.nCtx || out.modalities) { out.engine = 'llamacpp'; break }
              } catch { /* 忽略该地址 */ }
            }
            return out
          }
          lastError = 'models 列表是空的（可能该端点不支持列模型）'
          continue
        }
        if (res.status === 401 || res.status === 403) {
          return { ok: false, baseUrl: base, engine: null, error: `鉴权被拒（HTTP ${res.status}）：API key 不对或没有该端点权限` }
        }
        lastError = `HTTP ${res.status}`
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e)
      }
    }
    return { ok: false, baseUrl: base, engine: null, error: `探测 ${base} 失败：${lastError}` }
  }

  // 远程端点探测缓存：每次开跑都会探测 /v1/models 取上下文/视觉，60s 内复用结果减少启动延迟
  const remoteProbeCache = new Map<string, { at: number; result: EndpointProbe }>()
  async function probeEndpointTarget(t: ProbeTarget): Promise<EndpointProbe> {
    if (typeof t?.port === 'number' && t.port > 0) return probeLocalPort(t.port)
    const key = `${t?.baseUrl || ''}|${t?.api || ''}|${t?.apiKey || ''}`
    const hit = remoteProbeCache.get(key)
    if (hit && Date.now() - hit.at < 60_000) return hit.result
    const result = await probeRemoteEndpoint(t)
    if (result.ok) remoteProbeCache.set(key, { at: Date.now(), result })
    return result
  }

  ipcMain.handle('probe-endpoint', (_e, target: ProbeTarget): Promise<EndpointProbe> => probeEndpointTarget(target ?? {}))
  // 读取本机 Strata 引擎的启动配置（%LOCALAPPDATA%/Strata/install/strata-<model>.json）：
  // 取 --max-context（真实上下文窗口）与 --vision 标志，供远程端点会话直接使用
  ipcMain.handle('strata-config', async (_e, modelId?: string) => {
    try {
      const base = process.env.LOCALAPPDATA || join(process.env.USERPROFILE || '', 'AppData', 'Local')
      const installDir = join(base, 'Strata', 'install')
      if (!existsSync(installDir)) return { ok: false }
      const want = String(modelId || '').trim().toLowerCase()
      let best: { path: string; mtime: number; ctx: number; vision: boolean; model: string } | null = null
      for (const f of readdirSync(installDir)) {
        if (!/^strata-.*\.json$/i.test(f)) continue
        const p = join(installDir, f)
        try {
          const cfg = JSON.parse(readFileSync(p, 'utf-8')) as { model_name?: string; args?: unknown[] }
          const args = Array.isArray(cfg.args) ? cfg.args.map(String) : []
          let ctx = 0
          for (let i = 0; i < args.length - 1; i++) {
            if (args[i] === '--max-context' || args[i] === '--ctx-size' || args[i] === '-c') {
              const n = Number(args[i + 1])
              if (Number.isFinite(n) && n > 0) ctx = Math.floor(n)
            }
          }
          const vision = args.includes('--vision')
          const model = String(cfg.model_name || '')
          const match = !!want && (model.toLowerCase() === want || model.toLowerCase().includes(want) || f.toLowerCase().includes(want))
          const cand = { path: p, mtime: statSync(p).mtimeMs, ctx, vision, model }
          if (match) { best = cand; break }
          if (!best || cand.mtime > best.mtime) best = cand
        } catch { /* 跳过坏文件 */ }
      }
      if (!best) return { ok: false }
      return { ok: true, contextWindow: best.ctx || undefined, vision: best.vision, model: best.model, configPath: best.path }
    } catch {
      return { ok: false }
    }
  })

  // 接管＝在运行表里挂一条 proc=null 的登记，让指标采集 / 端口反查 / Token 记账都把这个端口
  // 当作本应用在用的服务看待，但登记本身不带任何杀进程的权限（见 stop-model 与 cleanup）。
  ipcMain.handle('attach-endpoint', async (_e, id: string, port: number): Promise<EndpointAttachResult> => {
    const sid = String(id)
    const num = Number(port)
    const owned = runningProcesses.get(sid)
    if (owned?.proc) return { success: false, error: '该卡片正由本应用运行，无需接管' }
    const conflict = [...runningProcesses].find(([otherId, other]) => otherId !== sid && other.port === num)
    if (conflict) return { success: false, error: `端口 ${num} 已被另一张卡片使用` }
    const probed = await probeLocalPort(num)
    if (!probed.ok) return { success: false, error: probed.error ?? '探测失败' }
    runningProcesses.set(sid, { proc: null, port: num, kind: probed.engine === 'llamacpp' ? 'llamacpp' : 'other' })
    // Token 记账簿按端口回查模型身份：/v1/models 的 data[0].id 就是服务端实际加载的模型
    portModelInfos.set(num, { templateId: sid, modelPath: probed.modelId ?? null })
    return {
      success: true,
      engine: probed.engine,
      ...(probed.modelId ? { modelId: probed.modelId } : {}),
      ...(probed.modelAlias ? { modelAlias: probed.modelAlias } : {}),
      ...(probed.nCtx ? { nCtx: probed.nCtx } : {}),
      ...(probed.modalities ? { modalities: probed.modalities } : {})
    }
  })

  ipcMain.handle('detach-endpoint', (_e, id: string) => {
    const sid = String(id)
    const entry = runningProcesses.get(sid)
    // 只摘接管项：本应用 spawn 出来的卡不该由这条通道动
    if (entry && !entry.proc) {
      runningProcesses.delete(sid)
      portModelInfos.delete(entry.port)
      hostedModelCache.delete(entry.port)
      lastTtft.delete(sid)
    }
    return { success: true }
  })

  // 按端口反查运行中模型的引擎类型（runModel 时登记），供聊天代理按引擎调整请求体
  function engineKindByPort(port: number): EngineKind | null {
    for (const entry of runningProcesses.values()) {
      if (entry.port === port) return entry.kind ?? 'llamacpp'
    }
    return null
  }

  // ── 聊天代理 model 字段兜底 ──
  // llama.cpp 忽略 model 名，但 TensorSharp 的 /v1/chat/completions 会严格校验 model 必须
  // 与 --model 托管的 GGUF 匹配（否则返回 "model 'X' is not hosted by this server"）。
  // 原生聊天不发送 model 字段、Agent 兜底可能发送占位符 '模型'，统一按端口查询
  // /v1/models 的托管模型 id 自动填充；查询失败不阻断，保持原样转发。
  async function resolveChatModel(port: number, model?: unknown): Promise<string | undefined> {
    if (typeof model === 'string' && model.trim() && model.trim() !== '模型') return model
    const cached = hostedModelCache.get(port)
    if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.id
    try {
      const raw = await httpGetText(`http://127.0.0.1:${port}/v1/models`)
      const parsed = JSON.parse(raw) as { data?: Array<{ id?: unknown }>; id?: unknown }
      const list = Array.isArray(parsed?.data) ? parsed.data : []
      const id = list[0]?.id ?? parsed?.id
      if (typeof id === 'string' && id.trim()) {
        hostedModelCache.set(port, { id: id.trim(), at: Date.now() })
        return id.trim()
      }
    } catch { /* 查询失败：保持原样转发 */ }
    return undefined
  }

  // --- chat-completion (非流式聊天代理：POST /v1/chat/completions，返回解析后的 JSON) ---
  /** POST 一段 JSON 并解析 JSON 响应（远程端点用；返回结构与本地聊天代理一致） */
  function httpPostJson(url: string, body: Record<string, unknown>, headers: Record<string, string>, timeoutMs = 120000): Promise<{ ok: boolean; status?: number; data?: unknown; error?: string }> {
    return new Promise((resolve) => {
      let u: URL
      try {
        u = new URL(url)
      } catch {
        resolve({ ok: false, error: 'URL 非法' })
        return
      }
      const mod = u.protocol === 'https:' ? https : http
      const bodyStr = JSON.stringify(body)
      const req = mod.request(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(bodyStr)), ...headers },
        timeout: timeoutMs
      }, (res) => {
        let respBody = ''
        res.on('data', (c: Buffer) => { respBody += c.toString() })
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 400) {
            resolve({ ok: false, status: res.statusCode, error: `HTTP 错误 ${res.statusCode}: ${respBody.slice(0, 500)}` })
            return
          }
          try {
            resolve({ ok: true, status: res.statusCode, data: JSON.parse(respBody) })
          } catch (e: unknown) {
            resolve({ ok: false, error: `解析失败: ${e instanceof Error ? e.message : String(e)}` })
          }
        })
      })
      req.on('error', (e) => resolve({ ok: false, error: e.message }))
      req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: '请求超时' }) })
      req.write(bodyStr)
      req.end()
    })
  }

  /** 远程端点的鉴权头（OpenAI 用 Bearer，Anthropic 用 x-api-key + 版本头） */
  function endpointAuthHeaders(ep: RemoteEndpoint): Record<string, string> {
    const key = String(ep.apiKey ?? '').trim()
    if (ep.api === 'anthropic-messages') return { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
    return key ? { Authorization: `Bearer ${key}` } : {}
  }

  ipcMain.handle('chat-completion', async (_e, opts: { port: number; endpoint?: RemoteEndpoint; body: Record<string, unknown> }): Promise<{ ok: boolean; status?: number; data?: unknown; error?: string }> => {
    const { port, body } = opts
    // 远程端点：OpenAI 兼容那两种协议能直接复用同一套请求体。Anthropic 的 messages
    // 请求体不一样（system 是独立字段、max_tokens 必填），在这里硬凑一份映射不值当，
    // 明确报错让界面如实提示，也比静默失败好。
    const ep = opts.endpoint
    if (ep) {
      if (ep.api === 'anthropic-messages') return { ok: false, error: 'Anthropic 协议端点暂不支持压缩请求' }
      const base = String(ep.baseUrl ?? '').replace(/\/+$/, '')
      if (!base) return { ok: false, error: '端点缺少 baseUrl' }
      return httpPostJson(`${base}/chat/completions`, { ...body, ...(ep.modelId ? { model: ep.modelId } : {}) }, endpointAuthHeaders(ep))
    }
    const model = await resolveChatModel(port, body.model)
    const finalBody = model ? { ...body, model } : body
    // max_tokens 兜底：llama.cpp 用 -1 表示沿用服务端默认，TensorSharp 对负数/0 会抛
    // ArgumentOutOfRangeException → HTTP 500（实测）。统一剔除非正数，让服务端默认值生效。
    if (typeof finalBody.max_tokens !== 'number' || finalBody.max_tokens <= 0) {
      delete finalBody.max_tokens
    }
    // 思考链兜底：TensorSharp 需显式 think:true 才返回 reasoning_content（llama.cpp 默认返回），
    // 按端口反查引擎自动补上；调用方已显式指定时以调用方为准。
    if (finalBody.think === undefined && engineKindByPort(port) === 'tensorsharp') {
      finalBody.think = true
    }
    return new Promise((resolve) => {
      const bodyStr = JSON.stringify({ ...finalBody, stream: false })
      const req = http.request(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bodyStr) },
        agent: httpAgent
      }, (res) => {
        let respBody = ''
        res.on('data', (c: Buffer) => { respBody += c.toString() })
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 400) {
            resolve({ ok: false, status: res.statusCode, error: `HTTP 错误 ${res.statusCode}: ${respBody.slice(0, 500)}` })
            return
          }
          try {
            resolve({ ok: true, status: res.statusCode, data: JSON.parse(respBody) })
          } catch (e: any) {
            resolve({ ok: false, error: `解析失败: ${e?.message || String(e)}` })
          }
        })
      })
      req.on('error', (e) => resolve({ ok: false, error: e.message }))
      req.setTimeout(120000, () => { req.destroy(); resolve({ ok: false, error: '请求超时' }) })
      req.write(bodyStr)
      req.end()
    })
  })

  // --- chat-completion-stream (流式聊天代理：POST /v1/chat/completions，SSE 转发) ---
  ipcMain.handle('chat-completion-stream', async (e, opts: {
    streamId: string; port: number; body: Record<string, unknown>; channel?: string
  }): Promise<{ success: boolean; error?: string }> => {
    const { streamId, port, body, channel = 'chat-stream-chunk' } = opts
    const model = await resolveChatModel(port, body.model)
    const finalBody = model ? { ...body, model } : body
    // max_tokens 兜底：同 chat-completion（TensorSharp 对负数/0 抛 ArgumentOutOfRangeException）
    if (typeof finalBody.max_tokens !== 'number' || finalBody.max_tokens <= 0) {
      delete finalBody.max_tokens
    }
    // 思考链兜底：同 chat-completion（TensorSharp 需 think:true 才返回 reasoning_content）
    if (finalBody.think === undefined && engineKindByPort(port) === 'tensorsharp') {
      finalBody.think = true
    }
    // 节流：累积多个 token 后再发送，减少 IPC 频率（约 20fps）
    const streamThrottleTimers = new Map<string, ReturnType<typeof setTimeout>>()
    const streamPendingDeltas = new Map<string, string>()
    const STREAM_THROTTLE_MS = 5
    function flushStreamDelta(streamId: string): void {
      const delta = streamPendingDeltas.get(streamId)
      if (delta) {
        streamPendingDeltas.delete(streamId)
        e.sender.send(channel, { streamId, delta, done: false })
      }
    }
    function queueStreamDelta(streamId: string, delta: string): void {
      const existing = streamPendingDeltas.get(streamId) || ''
      streamPendingDeltas.set(streamId, existing + delta)
      if (!streamThrottleTimers.has(streamId)) {
        streamThrottleTimers.set(streamId, setTimeout(() => {
          streamThrottleTimers.delete(streamId)
          flushStreamDelta(streamId)
        }, STREAM_THROTTLE_MS))
      }
    }
    function flushStreamNow(streamId: string): void {
      const t = streamThrottleTimers.get(streamId)
      if (t) { clearTimeout(t); streamThrottleTimers.delete(streamId) }
      flushStreamDelta(streamId)
    }
    return new Promise((resolve) => {
      // stream_options.include_usage 让 llama-server 在流结束前发送 usage 统计
      const bodyStr = JSON.stringify({ ...finalBody, stream: true, stream_options: { include_usage: true } })
      const streamStartTime = Date.now()
      let firstTokenTime: number | null = null
      let lastUsage: { promptTokens: number; completionTokens: number } | null = null
      let lastFinishReason: string | undefined
      let endMetricsPromise: Promise<{ decodeTokS?: number; completionTokens?: number }> | null = null
      // Strata 等引擎在响应 JSON 中直接携带 timings.predicted_per_second（它们没有 llama-server 的 /metrics）
      let apiDecodeTokS: number | null = null
      // ── idle 看门狗（借鉴 DeepSeek-Reasonix 的 defaultStreamIdleTimeout）──
      // 流已开始（已收到首个数据块）后，若连续 IDLE_TIMEOUT_MS 无任何新数据，则判定为服务假死并主动中止，
      // 避免半开连接永久阻塞前端转圈。整体请求兜底仍为下方 300000ms。
      const IDLE_TIMEOUT_MS = 120000
      let idleTimer: ReturnType<typeof setTimeout> | null = null
      let nativeDeltaTimer: ReturnType<typeof setTimeout> | null = null
      let sseParser: import('./native/indexEngine').NativeChatSseParser | null = null
      let sseParserFailed = false
      // 原生会话 delta 节流（5ms）：文本累积在 Rust 待发缓冲，到点 take 一次下发
      const flushNativeDelta = (): void => {
        if (nativeDeltaTimer) { clearTimeout(nativeDeltaTimer); nativeDeltaTimer = null }
        if (!sseParser) return
        const d = sseParser.takePendingDelta()
        if (d) e.sender.send(channel, { streamId, delta: d, done: false })
      }
      let streamStarted = false
      const resetIdleTimer = (): void => {
        if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
        idleTimer = setTimeout(() => {
          // 原生会话：看门狗状态以 Rust 为准（aborted 时静默忽略；idle/total 才判超时）
          if (sseParser && !sseParserFailed) {
            try {
              const st = sseParser.poll(Date.now())
              if (st === 'aborted') return
              if (nativeDeltaTimer) { clearTimeout(nativeDeltaTimer); nativeDeltaTimer = null }
              const d = sseParser.takePendingDelta()
              if (d) e.sender.send(channel, { streamId, delta: d, done: false })
              sseParser.abort()
              activeChatParsers.delete(streamId)
            } catch { /* ignore */ }
          }
          req.destroy()
          chatStreamInReasoning.delete(streamId)
          chatStreamToolCalls.delete(streamId)
          chatStreamToolProgress.delete(streamId)
          flushStreamNow(streamId)
          e.sender.send(channel, { streamId, done: true, error: '流式响应空闲超时（服务可能已停止输出）' })
          abortedChatStreams.delete(streamId)
          activeChatStreams.delete(streamId)
          resolve({ success: false, error: 'idle timeout' })
        }, IDLE_TIMEOUT_MS)
      }
      const clearIdleTimer = (): void => {
        if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
      }
      const req = http.request(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bodyStr) },
        agent: httpAgent
      }, (res) => {
        if (res.statusCode && res.statusCode >= 400) {
          let errBody = ''
          res.on('data', (c: Buffer) => { errBody += c.toString() })
          res.on('end', () => {
            activeChatStreams.delete(streamId)
            flushStreamNow(streamId)
            e.sender.send(channel, { streamId, done: true, error: `HTTP 错误 ${res.statusCode}: ${errBody.slice(0, 500)}` })
            resolve({ success: false, error: `HTTP 错误 ${res.statusCode}` })
          })
          return
        }
        let buf = ''
        // 原生 Rust SSE 解析器（优先）：分帧/JSON 解析/reasoning 包裹/tool_calls 累积在 Rust 完成；
        // 不可用/异常时回退下方 JS processBuf（并计入回退统计）。
        const sseEngine = getNativeIndexEngine()
        try { sseParser = sseEngine?.ChatSseParser ? new sseEngine.ChatSseParser(IDLE_TIMEOUT_MS, 300000) : null } catch { sseParser = null }
        if (sseParser) activeChatParsers.set(streamId, sseParser)
        else recordNativeFallback('chatSseParser', sseEngine ? 'NATIVE_ERROR' : 'ENGINE_UNAVAILABLE')
        // 解析器事件处理（原生路径）：与下方 JS 分支语义一致
        const handleSseEvent = (ev: import('./native/indexEngine').NativeSseEvent): void => {
          if (ev.kind === 'timings' && ev.decodeTps != null) { apiDecodeTokS = ev.decodeTps; return }
          if (ev.kind === 'usage') {
            lastUsage = { promptTokens: ev.promptTokens ?? 0, completionTokens: ev.completionTokens ?? 0 }
            if (!endMetricsPromise) {
              endMetricsPromise = httpGetText(`http://127.0.0.1:${port}/metrics`)
                .then(raw => {
                  const prom = parsePrometheusMetrics(raw)
                  return { decodeTokS: prom['llamacpp:predicted_tokens_seconds'], completionTokens: lastUsage?.completionTokens }
                })
                .catch(() => ({ completionTokens: lastUsage?.completionTokens }))
            }
            return
          }
          if (ev.kind === 'delta' && ev.text) {
            if (firstTokenTime === null) {
              firstTokenTime = Date.now() - streamStartTime
              if (firstTokenTime > 0) {
                for (const [mid, entry] of runningProcesses) {
                  if (entry.port !== port) continue
                  lastRealTtft.set(mid, firstTokenTime)
                  break
                }
              }
            }
            queueStreamDelta(streamId, ev.text)
            return
          }
          if (ev.kind === 'tool_progress' && ev.names && ev.names.length > 0) {
            const sig = ev.names.join('|')
            if (sig !== chatStreamToolProgress.get(streamId)) {
              chatStreamToolProgress.set(streamId, sig)
              e.sender.send(channel, { streamId, done: false, toolCallsProgress: ev.names.map(n => ({ name: n })) })
            }
            return
          }
          if (ev.kind === 'finish_reason' && ev.finishReason) lastFinishReason = ev.finishReason
        }
        // SSE 事件解析：处理 buf 中以 \n\n 分隔的事件
        function processBuf() {
          let idx: number
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const raw = buf.slice(0, idx)
            buf = buf.slice(idx + 2)
            const line = raw.split('\n').find(l => l.startsWith('data: '))
            if (!line) continue
            const payload = line.slice(6).trim()
            if (payload === '[DONE]') {
              return
            }
            try {
              const parsed = JSON.parse(payload)
              // Strata 引擎：chunk 内直接携带 timings（predicted_per_second = 生成速度 tok/s）
              const apiTps = parsed?.timings?.predicted_per_second
              if (typeof apiTps === 'number' && isFinite(apiTps) && apiTps > 0) apiDecodeTokS = apiTps
              // 提取 usage（llama-server 在最后一个 SSE 事件中返回，choices 为空数组）
              if (parsed?.usage) {
                lastUsage = {
                  promptTokens: parsed.usage.prompt_tokens ?? 0,
                  completionTokens: parsed.usage.completion_tokens ?? 0
                }
                // usage chunk 到达时立即获取 /metrics 读取 predicted_tokens_seconds（与监控面板同源）
                if (!endMetricsPromise) {
                  endMetricsPromise = httpGetText(`http://127.0.0.1:${port}/metrics`)
                    .then(raw => {
                      const prom = parsePrometheusMetrics(raw)
                      return {
                        decodeTokS: prom['llamacpp:predicted_tokens_seconds'],
                        completionTokens: lastUsage?.completionTokens
                      }

                    })
                    .catch(() => ({ completionTokens: lastUsage?.completionTokens }))
                }
              }
              const choice = parsed?.choices?.[0]
              const content = choice?.delta?.content
              const reasoning = choice?.delta?.reasoning_content
              const inReasoning = chatStreamInReasoning.get(streamId) ?? false

              // 记录首 token 时间（content 或 reasoning 均算首 token）
              if ((content || reasoning) && firstTokenTime === null) {
                firstTokenTime = Date.now() - streamStartTime
                // 实测 TTFT 立刻写入监控通道：不用等 2s 轮询去猜 prefill 窗口
                if (firstTokenTime > 0) {
                  for (const [mid, entry] of runningProcesses) {
                    if (entry.port !== port) continue
                    lastRealTtft.set(mid, firstTokenTime)
                    break
                  }
                }
              }

              // reasoning_content → 包裹在 <think> 标签中，以便前端折叠显示
              if (reasoning) {
                const delta = (inReasoning ? '' : '<think>') + reasoning
                queueStreamDelta(streamId, delta)
                chatStreamInReasoning.set(streamId, true)
              }
              if (content) {
                const prefix = inReasoning || (chatStreamInReasoning.get(streamId) ?? false) ? '</think>\n' : ''
                if (prefix) chatStreamInReasoning.set(streamId, false)
                queueStreamDelta(streamId, prefix + content)
              }

              // 累积 tool_calls 增量片段（delta.tool_calls 按 index 分片到达）
              const deltaToolCalls = choice?.delta?.tool_calls
              if (Array.isArray(deltaToolCalls)) {
                let acc = chatStreamToolCalls.get(streamId)
                if (!acc) { acc = []; chatStreamToolCalls.set(streamId, acc) }
                for (const tc of deltaToolCalls) {
                  const idx = tc.index ?? 0
                  if (!acc[idx]) {
                    acc[idx] = { index: idx, id: tc.id ?? '', type: tc.type ?? 'function', function: { name: '', arguments: '' } }
                  }
                  if (tc.id) acc[idx].id = tc.id
                  if (tc.function?.name) acc[idx].function.name += tc.function.name
                  if (tc.function?.arguments) acc[idx].function.arguments += tc.function.arguments
                }
                // ── 流式期工具调用进度上报（非 done 事件）──
                // 一旦某个工具的名称已知，就把当前已知的工具名推给前端，用于在 arguments
                // 仍在生成时就显示“正在生成…”卡片并及时收起“思考中”转圈。仅当名称集变化时发送。
                const names = acc.map(a => a.function.name).filter(Boolean).join('|')
                if (names && names !== chatStreamToolProgress.get(streamId)) {
                  chatStreamToolProgress.set(streamId, names)
                  e.sender.send(channel, {
                    streamId, done: false,
                    toolCallsProgress: acc.filter(a => a.function.name).map(a => ({ name: a.function.name })),
                  })
                }
              }
              // 记录 finish_reason（通常只在最后一个有 choices 的 chunk 中出现）
              if (choice?.finish_reason) lastFinishReason = choice.finish_reason
            } catch { /* 忽略心跳/keepalive/不完整 JSON */ }
          }
        }
        res.on('data', (chunk: Buffer) => {
          if (!streamStarted) { streamStarted = true; resetIdleTimer() }
          else { resetIdleTimer() }
          const text = chunk.toString()
          if (sseParser && !sseParserFailed) {
            try {
              const evs = sseParser.pushSession(text, Date.now())
              for (const ev of evs) handleSseEvent(ev)
              if (sseParser.pendingLen() > 0) {
                if (firstTokenTime === null) {
                  firstTokenTime = Date.now() - streamStartTime
                  if (firstTokenTime > 0) {
                    for (const [mid, entry] of runningProcesses) {
                      if (entry.port !== port) continue
                      lastRealTtft.set(mid, firstTokenTime)
                      break
                    }
                  }
                }
                if (!nativeDeltaTimer) nativeDeltaTimer = setTimeout(flushNativeDelta, 5)
              }
            } catch (err) {
              // 禁止静默失败：记录回退并切到 JS 解析剩余数据
              sseParserFailed = true
              console.warn('[chat-sse] 原生解析异常，回退 JS 解析：', err)
              recordNativeFallback('chatSseParser', 'NATIVE_ERROR')
              activeChatParsers.delete(streamId)
              buf += text
              processBuf()
            }
          } else {
            buf += text
            processBuf()
          }
        })
        res.on('end', () => {
          clearIdleTimer()
          const nativeEnd = sseParser !== null && !sseParserFailed
          if (nativeEnd && sseParser) {
            // 原生路径：处理残留事件、补全 </think>（进待发缓冲）、取回完整 tool_calls
            try {
              const fin = sseParser.finishSession(Date.now())
              for (const ev of fin.events) handleSseEvent(ev)
              const acc = fin.toolCalls.map((tc, i) => ({
                index: i, id: tc.id, type: 'function',
                function: { name: tc.name, arguments: tc.arguments }
              }))
              if (acc.length > 0) chatStreamToolCalls.set(streamId, acc)
              flushNativeDelta()
            } catch (err) {
              console.warn('[chat-sse] 原生 finish 异常：', err)
              recordNativeFallback('chatSseParser', 'NATIVE_ERROR')
            }
            activeChatParsers.delete(streamId)
          } else {
            // 处理缓冲区中可能残留的未以 \n\n 结尾的 SSE 事件（如 usage chunk）
            if (buf.trim()) {
              buf += '\n\n'
              processBuf()
            }
          }
          // 先把节流队列里残留的内容 flush 出去，保证内容顺序正确
          flushStreamNow(streamId)
          // 如果流结束时 <think> 尚未闭合，补上闭合标签（原生路径由 parser.finish 负责）
          const wasInReasoning = !nativeEnd && (chatStreamInReasoning.get(streamId) ?? false)
          if (wasInReasoning) {
            queueStreamDelta(streamId, '</think>')
            flushStreamNow(streamId)
          }
          chatStreamInReasoning.delete(streamId)

          // 先取出累积的 tool_calls，done 事件要立即携带它们，绝不能等 /metrics
          const accToolCalls = chatStreamToolCalls.get(streamId)
          chatStreamToolCalls.delete(streamId)
          chatStreamToolProgress.delete(streamId)

          // 立即发送 done + toolCalls：usage / msFirstToken 已在流内同步解析得到，
          // 唯有 decodeTokS（来自 /metrics 异步请求）可能尚未就绪。done 不等待 /metrics，
          // 前端即可立刻展示工具调用并停止「思考中」转圈。
          const finalTokens = lastUsage?.completionTokens
          const finalUsage = finalTokens != null
            ? { promptTokens: lastUsage?.promptTokens ?? 0, completionTokens: finalTokens }
            : undefined
          // Token 记账：流结束即入账，独立于聊天记录持久化（删除会话不影响累计）。
          // 登记表缺失时（模型外部/手动启动、或应用重启后端口未重新登记）异步兜底：
          // 从该端口 llama-server 的 /v1/models 读真实模型路径（data[0].id 即路径），
          // 避免这类记录统计成「未知模型」；done 消息不等待兜底，记账完成后补写。
          if (finalUsage) {
            const m = portModelInfos.get(opts.port)
            const base = {
              ts: Date.now(),
              port: opts.port,
              templateId: m?.templateId,
              promptTokens: finalUsage.promptTokens,
              completionTokens: finalUsage.completionTokens,
            }
            if (m?.modelPath) {
              appendTokenUsage({ ...base, modelPath: m.modelPath })
            } else {
              fetch(`http://127.0.0.1:${opts.port}/v1/models`, { signal: AbortSignal.timeout(2000) })
                .then(async (resp) => {
                  let modelPath: string | null = null
                  if (resp.ok) {
                    const data = await resp.json() as { data?: Array<{ id?: string }> } | null
                    const id = data?.data?.[0]?.id
                    if (typeof id === 'string' && id.trim()) {
                      modelPath = id.trim()
                      // 成功后回填登记表，后续请求不再重复请求
                      portModelInfos.set(opts.port, { templateId: m?.templateId ?? '', modelPath })
                    }
                  }
                  appendTokenUsage({ ...base, modelPath })
                })
                .catch(() => appendTokenUsage({ ...base, modelPath: null }))
            }
          }
          e.sender.send(channel, {
            streamId,
            done: true,
            usage: finalUsage,
            msFirstToken: firstTokenTime ?? undefined,
            decodeTokS: undefined,
            toolCalls: accToolCalls?.length ? accToolCalls.map(tc => ({ id: tc.id, function: tc.function })) : undefined,
            finishReason: lastFinishReason ?? (accToolCalls?.length ? 'tool_calls' : undefined)
          })
          activeChatStreams.delete(streamId)
          resolve({ success: true })

          // 生成速度补充事件（不携带 done，不会触发前端二次 finalize / 二次工具执行）。
          // 来源优先级：① 响应内 timings.predicted_per_second（Strata 等引擎）
          //          ② /metrics（llama-server，与监控面板同源）
          //          ③ 客户端实测兜底：completion_tokens ÷ (流结束 − 首token)，对任意引擎有效
          const clientMeasuredTokS = (): number | undefined => {
            const tok = lastUsage?.completionTokens
            // firstTokenTime 是相对流起点的 TTFT（ms），不是绝对时间戳；
            // 解码耗时 = 流总耗时 − 首 token 等待时间，两端必须同基准。
            const elapsedMs = (Date.now() - streamStartTime) - (firstTokenTime ?? 0)
            if (firstTokenTime != null && tok != null && tok > 0 && elapsedMs > 300) {
              return tok / (elapsedMs / 1000)
            }
            return undefined
          }
          if (apiDecodeTokS != null) {
            e.sender.send(channel, { streamId, metrics: { decodeTokS: apiDecodeTokS, completionTokens: lastUsage?.completionTokens } })
          } else if (endMetricsPromise) {
            endMetricsPromise
              .then(m => {
                const tokS = (typeof m.decodeTokS === 'number' && m.decodeTokS > 0) ? m.decodeTokS : clientMeasuredTokS()
                if (tokS !== undefined) e.sender.send(channel, { streamId, metrics: { ...m, decodeTokS: tokS } })
              })
              .catch(() => { })
          } else {
            const fb = clientMeasuredTokS()
            if (fb !== undefined) e.sender.send(channel, { streamId, metrics: { decodeTokS: fb, completionTokens: lastUsage?.completionTokens } })
          }
        })
      })
      req.on('error', (err) => {
        clearIdleTimer()
        if (nativeDeltaTimer) { clearTimeout(nativeDeltaTimer); nativeDeltaTimer = null }
        activeChatParsers.delete(streamId)
        chatStreamInReasoning.delete(streamId)
        chatStreamToolCalls.delete(streamId)
        chatStreamToolProgress.delete(streamId)
        // 主动中止的流不发 error 事件，避免前端误显示
        if (!abortedChatStreams.has(streamId)) {
          flushStreamNow(streamId)
          e.sender.send(channel, { streamId, done: true, error: err.message })
        }
        abortedChatStreams.delete(streamId)
        activeChatStreams.delete(streamId)
        resolve({ success: false, error: err.message })
      })
      // 流式生成可能很久，给一个较长的超时（5 分钟），超时则中止
      req.setTimeout(300000, () => {
        clearIdleTimer()
        if (nativeDeltaTimer) { clearTimeout(nativeDeltaTimer); nativeDeltaTimer = null }
        if (sseParser && !sseParserFailed) {
          try {
            const d = sseParser.takePendingDelta()
            if (d) e.sender.send(channel, { streamId, delta: d, done: false })
            sseParser.abort()
          } catch { /* ignore */ }
          activeChatParsers.delete(streamId)
        }
        req.destroy()
        chatStreamInReasoning.delete(streamId)
        chatStreamToolCalls.delete(streamId)
        chatStreamToolProgress.delete(streamId)
        flushStreamNow(streamId)
        e.sender.send(channel, { streamId, done: true, error: '超时' })
        activeChatStreams.delete(streamId)
        resolve({ success: false, error: '超时' })
      })
      activeChatStreams.set(streamId, req)
      req.write(bodyStr)
      req.end()
    })
  })

  // --- chat-stream-abort (中止一个进行中的聊天流) ---
  ipcMain.handle('chat-stream-abort', (_e, streamId: string) => {
    // 取消传播到原生 SSE 会话（丢弃待发 delta，后续 push 不再产出）
    const parser = activeChatParsers.get(streamId)
    if (parser) {
      try { parser.abort() } catch { /* ignore */ }
      activeChatParsers.delete(streamId)
    }
    const req = activeChatStreams.get(streamId)
    if (req) {
      abortedChatStreams.add(streamId)
      req.destroy()
      activeChatStreams.delete(streamId)
    }
    return { success: true }
  })

  // --- ocr-stream ---
  // 走 OpenAI 兼容的 /v1/chat/completions：由服务端套用模型自带的对话模板并插入图片标记。
  // 原先手写 <|user|>\n<image>\n{prompt}\n<|assistant|> 再打 /completion——
  // 模板只要和模型对不上，模型收到的就是畸形输入（官方 Web UI 走的正是这条 chat 路径）。
  ipcMain.handle('ocr-stream', async (e, opts: {
    streamId: string; port: number; image: string; prompt: string
  }): Promise<{ success: boolean; error?: string }> => {
    const { streamId, port, image, prompt } = opts
    const imageUrl = image.startsWith('data:') ? image : `data:image/png;base64,${image}`
    // 不写死任何生成/采样参数（n_predict、temperature 等）：一律由模型卡的启动参数决定。
    const body = {
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt || 'OCR' },
            { type: 'image_url', image_url: { url: imageUrl } }
          ]
        }
      ],
      stream: true
    }
    const bodyStr = JSON.stringify(body)
    return new Promise((resolve) => {
      // handler 必须保证 settle：只要有一条出口没走到，ipcRenderer.invoke 就会永久挂起，
      // 渲染端一重载（dev 下 HMR 每次存盘都算）就会抛 "reply was never sent"。
      // 所以下面所有出口统一走 settle / send，且各自只生效一次。
      let settled = false
      let finished = false
      const settle = (r: { success: boolean; error?: string }): void => {
        if (settled) return
        settled = true
        resolve(r)
      }
      // 渲染端可能已经重载/关闭，此时 send 会抛异常；它绝不能中断主流程
      const send = (payload: Record<string, unknown>): void => {
        try { e.sender.send('ocr-chunk', payload) } catch { /* 渲染端已不在 */ }
      }
      const finish = (error?: string): void => {
        activeChatStreams.delete(streamId)
        if (!finished) {
          finished = true
          send(error ? { streamId, done: true, error } : { streamId, done: true })
        }
        settle(error ? { success: false, error } : { success: true })
      }

      const req = http.request(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bodyStr) },
        agent: httpAgent
      }, (res) => {
        if (res.statusCode && res.statusCode >= 400) {
          let errBody = ''
          res.on('data', (c: Buffer) => { errBody += c.toString() })
          res.on('end', () => finish(`HTTP 错误 ${res.statusCode}: ${errBody.slice(0, 500)}`))
          res.on('error', () => finish(`HTTP 错误 ${res.statusCode}`))
          res.on('close', () => finish(`HTTP 错误 ${res.statusCode}`))
          return
        }
        let buf = ''
        res.on('data', (c: Buffer) => {
          buf += c.toString()
          let idx: number
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const raw = buf.slice(0, idx)
            buf = buf.slice(idx + 2)
            const line = raw.split('\n').find(l => l.startsWith('data: '))
            if (!line) continue
            const payload = line.slice(6).trim()
            if (payload === '[DONE]') {
              finish()
              continue
            }
            try {
              const parsed = JSON.parse(payload)
              const choice = parsed?.choices?.[0]
              const delta = choice?.delta?.content
              if (delta) send({ streamId, delta, done: false })
              if (choice?.finish_reason) finish()
            } catch { /* skip */ }
          }
        })
        res.on('end', () => finish())
        // 兜底：连接被中断（服务端崩溃 / 被 abort）时 res 只有 error/close，不会有 end
        res.on('error', (err) => finish(err.message))
        res.on('close', () => finish())
      })
      req.on('error', (err) => finish(err.message))
      // 先登记再写出：写失败时 finish 会把它摘掉，反过来会留下一个已死的登记
      activeChatStreams.set(streamId, req)
      try {
        req.write(bodyStr)
        req.end()
      } catch (err) {
        finish(err instanceof Error ? err.message : String(err))
      }
    })
  })

  // --- ocr-stream-abort ---
  ipcMain.handle('ocr-stream-abort', (_e, streamId: string) => {
    const req = activeChatStreams.get(streamId)
    if (req) {
      abortedChatStreams.add(streamId)
      req.destroy()
      activeChatStreams.delete(streamId)
    }
    return { success: true }
  })

  // load initial settings (cache is already populated synchronously above)
  metricsPollingEnabled = settingsCache!.metricsPolling ?? true
  if (metricsPollingEnabled) startMetricsInterval()

  ipcMain.handle('hf-open-models-dir', () => shell.openPath(MODELS_DIR))
  // ── ModelScope ──
  // 拉取模型详情取作者/组织头像（Organization.Avatar 优先，缺省回退顶层 Avatar）；
  // 单条加超时，避免某个请求拖垮整个搜索；失败返回 null（前端回退首字母）
  const msAvatarCache = new Map<string, { value: string | null; ts: number }>()
  async function msModelAvatar(repoId: string): Promise<string | null> {
    const timeout = new Promise<null>(resolve => setTimeout(() => resolve(null), 3000))
    const key = String(repoId).toLowerCase()
    const cached = msAvatarCache.get(key)
    if (cached && Date.now() - cached.ts < AVATAR_TTL) return cached.value
    const fetch = (async () => {
      try {
        const safe = repoId.split('/').map(s => encodeURIComponent(s)).join('/')
        const data: any = await fetchJson(`https://modelscope.cn/api/v1/models/${safe}`)
        const d = data?.Data
        if (!d) return null
        return (d.Organization && d.Organization.Avatar) || d.Avatar || null
      } catch { return null }
    })()
    const result = await Promise.race([fetch, timeout])
    msAvatarCache.set(key, { value: result, ts: Date.now() })
    return result
  }
  ipcMain.handle('ms-search', async (_e, query: string, opts: any = {}) => {
    try {
      const library = opts.library || 'gguf'
      // MS 搜索需要用 Name 参数（Query 参数无效），附加 GGUF 关键词精确定位
      const searchName = query.trim() ? query + ' GGUF' : 'GGUF'
      const sortMap: Record<string, string> = { downloads: 'DownloadCount', likes: 'StarCount', newest: 'LastUpdatedTime', trending: 'DownloadCount' }
      const sortBy = sortMap[opts.sort] || 'DownloadCount'
      const pageSize = Math.min(opts.limit || 20, 100)
      const pageNumber = opts.page || 1
      const data: any = await fetchJsonWithBody('https://modelscope.cn/api/v1/dolphin/models', {
        Name: searchName,
        PageSize: pageSize,
        PageNumber: pageNumber,
        Sort: { SortBy: sortBy, Descending: true }
      })
      const raw = data?.Data?.Model?.Models
      if (!Array.isArray(raw)) return { error: 'API 返回格式异常' }
      // 辅助函数：解析 Libraries 字段（可能是 JSON 字符串或数组）
      const parseLibs = (libs: any): string[] => {
        if (typeof libs === 'string') { try { return JSON.parse(libs) } catch { return [] } }
        return Array.isArray(libs) ? libs : []
      }
      // 只保留 GGUF 模型
      const libFilter = library === 'all' ? null : library
      const ggufModels = libFilter
        ? raw.filter((m: any) => parseLibs(m.Libraries).some((l: string) => l.toLowerCase() === libFilter))
        : raw
      if (ggufModels.length === 0) return { error: libFilter ? `未找到 ${libFilter.toUpperCase()} 模型，请尝试其他关键词` : '未找到模型，请尝试其他关键词' }
      // 头像不在搜索阶段拉取（避免阻塞搜索返回），改为前端卡片挂载后懒加载
      const results = ggufModels.map((m: any) => ({
        id: String(m.Path) + '/' + String(m.Name),
        author: String(m.CreatedBy || m.Path || ''),
        name: String(m.Name),
        downloads: m.Downloads || 0,
        likes: m.Stars || 0,
        tags: typeof m.Tags === 'string' ? (() => { try { return JSON.parse(m.Tags) } catch { return [] } })() : (Array.isArray(m.Tags) ? m.Tags : []),
        lastModified: m.LastUpdatedTime ? new Date(m.LastUpdatedTime * 1000).toISOString() : '',
        avatar: ''
      }))
      return { items: results, hasMore: raw.length === pageSize }
    } catch (err) { return { error: String(err) } }
  })
  // 前端卡片懒加载模型头像（非阻塞，失败返回 null 由前端回退首字母）
  ipcMain.handle('ms-model-avatar', (_e, repoId: string) => msModelAvatar(repoId))
  // 把图片二进制拉取为 data: URL（渲染端用 data: 直接渲染，绕开 CDN/CORS/重定向问题）。
  // 使用 Node https（rejectUnauthorized:false 仅作用于头像拉取，绕开本环境对 HF 头像 CDN 的 TLS 证书不被信任问题）。
  function fetchImageDataUrl(url: string): Promise<string | null> {
    return new Promise((resolve) => {
      const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'
      const tryOnce = (u: string, depth: number): void => {
        if (depth > 5) return resolve(null)
        let req: any
        try {
          req = https.get(u, {
            headers: { 'User-Agent': UA, Accept: 'image/avif,image/webp,image/png,image/*,*/*' },
            rejectUnauthorized: false,
            timeout: 8000
          }, (res: any) => {
            const ct: string = (res.headers && (res.headers['content-type'] as string)) || ''
            const code = res.statusCode || 0
            if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
              res.resume()
              return tryOnce(new URL(res.headers.location, u).toString(), depth + 1)
            }
            if (code !== 200) { res.resume(); return resolve(null) }
            const chunks: Buffer[] = []
            res.on('data', (c: Buffer) => chunks.push(Buffer.from(c)))
            res.on('end', () => {
              const buf = Buffer.concat(chunks)
              if (buf.length === 0) return resolve(null)
              const mime = ct.startsWith('image/') ? ct : 'image/png'
              resolve(`data:${mime};base64,${buf.toString('base64')}`)
            })
          })
        } catch { return resolve(null) }
        req.on('error', () => resolve(null))
        req.on('timeout', () => { try { req.destroy() } catch { } resolve(null) })
      }
      tryOnce(url, 0)
    })
  }
  // 作者头像缓存：成功与失败（含 404）都缓存一段时间，避免重复打 HF API 触发限流。
  const avatarCache = new Map<string, { value: string | null; ts: number }>()
  const AVATAR_TTL = 10 * 60 * 1000
  // 服务端代理拉取 HuggingFace 作者头像。
  // 正确路径是 /api/users/{author}/overview（注意带 /overview，否则 404），
  // 其返回的 avatarUrl 形如 https://huggingface.co/avatars/{hash}.svg（主域，与搜索同源可达），
  // 而不是 cdn-avatars.huggingface.co（本环境主进程访问该 CDN 被连接关闭）。
  async function hfModelAvatar(author: string): Promise<string | null> {
    const timeout = new Promise<null>(resolve => setTimeout(() => resolve(null), 8000))
    const go = (async () => {
      if (!author) return null
      const key = String(author).toLowerCase()
      const cached = avatarCache.get(key)
      if (cached && Date.now() - cached.ts < AVATAR_TTL) return cached.value
      let result: string | null = null
      const norm = (v: any): string | null => {
        if (typeof v !== 'string' || !v) return null
        if (v.startsWith('http')) return v
        if (v.startsWith('/')) return `https://huggingface.co${v}`
        return `https://huggingface.co/${v}`
      }
      // 1) 用户/组织 overview API 取真实 avatarUrl（主域 /avatars/*.svg，可达）
      for (const ep of [
        `https://huggingface.co/api/users/${encodeURIComponent(author)}/overview`,
        `https://huggingface.co/api/orgs/${encodeURIComponent(author)}/overview`
      ]) {
        try {
          const d: any = await fetchJson(ep)
          const av = norm(d?.avatarUrl || d?.avatar || d?.picture)
          if (av && !av.includes('cdn-avatars')) {
            const dataUrl = await fetchImageDataUrl(av)
            if (dataUrl) { result = dataUrl; break }
          }
        } catch { /* 继续 */ }
      }
      // 2) 兜底：/avatar 直接拿图片字节（会 302 到 cdn-avatars，本环境多半失败但无害）
      if (!result) result = await fetchImageDataUrl(`https://huggingface.co/${encodeURIComponent(author)}/avatar`)
      avatarCache.set(key, { value: result, ts: Date.now() })
      return result
    })()
    return Promise.race([go, timeout])
  }
  ipcMain.handle('hf-model-avatar', (_e, author: string) => hfModelAvatar(author))
  ipcMain.handle('ms-get-files', async (_e, repoId: string) => {
    try {
      const safeRepoId = repoId.split('/').map(s => encodeURIComponent(s)).join('/')
      const data: any = await fetchJson(`https://modelscope.cn/api/v1/models/${safeRepoId}/repo/files?Revision=master&Root=`)
      const files = data?.Data?.Files
      if (!Array.isArray(files)) return { error: 'API 返回格式异常' }
      const ggufFiles = files.filter((f: any) => f.Type === 'blob' && String(f.Name).toLowerCase().endsWith('.gguf'))
      if (ggufFiles.length === 0) return { error: '该仓库中没有找到 GGUF 模型文件（.gguf）' }
      return ggufFiles.map((f: any) => ({
        name: f.Name,
        size: f.Size || 0,
        downloadUrl: `https://modelscope.cn/models/${safeRepoId}/resolve/master/${String(f.Name).split('/').map(s => encodeURIComponent(s)).join('/')}`
      }))
    } catch (err) { return { error: String(err) } }
  })
  ipcMain.handle('ms-model-info', async (_e, repoId: string) => {
    try {
      const safe = repoId.split('/').map(s => encodeURIComponent(s)).join('/')
      const data: any = await fetchJson(`https://modelscope.cn/api/v1/models/${safe}`)
      const d = data?.Data
      if (!d) return { description: '', readme: '', isHtml: true }
      // 优先用 Introduction（HTML），为空则回退拉 README.md 原始 markdown
      const intro = d.Introduction || d.Readme || d.ReadMe || ''
      if (intro && intro.trim()) {
        const capped = intro.length > 200000 ? intro.slice(0, 200000) : intro
        return { description: firstReadmeParagraph(intro), readme: capped, isHtml: true }
      }
      // 回退：ModelScope README 原始内容（markdown），与下载 resolve 同域可达
      try {
        const readme = await fetchText(`https://modelscope.cn/models/${safe}/resolve/master/README.md`)
        if (readme && readme.trim()) {
          const rCapped = readme.length > 200000 ? readme.slice(0, 200000) + '\n\n…(已截断)' : readme
          return { description: firstReadmeParagraph(readme), readme: rCapped, isHtml: false }
        }
      } catch { /* README 也拿不到，返回空 */ }
      return { description: '', readme: '', isHtml: false }
    } catch (err) { return { description: '', readme: '', isHtml: true } }
  })
  // ms-download-model 复用 hf-download-model 的下载基础设施，仅下载URL不同
  ipcMain.handle('ms-download-model', (_event, opts: { repoId: string; filename: string; downloadUrl: string }) => {
    const id = opts.filename
    if (downloadTasks.has(id)) {
      const existing = downloadTasks.get(id)!
      if (existing.phase === 'downloading') return { success: false, error: '已在下载中' }
    }
    const folder = opts.repoId.split('/').pop() || 'downloads'
    const destDir = join(MODELS_DIR, folder)
    if (!isSafePath(MODELS_DIR, destDir)) return { success: false, error: '访问被拒绝' }
    if (!existsSync(destDir)) mkdirSync(destDir, { recursive: true })
    const finalPath = join(destDir, opts.filename)
    if (!isSafePath(MODELS_DIR, finalPath)) return { success: false, error: '访问被拒绝' }
    const tmpPath = finalPath + '.tmp'
    const task: DownloadTask = { id, url: opts.downloadUrl, filename: opts.filename, destPath: finalPath, receivedBytes: 0, totalBytes: 0, speed: 0, phase: 'downloading', repoId: opts.repoId }
    const hfBroadcast = makeDownloadBroadcaster(['hf-download-progress'])
    const broadcast = (force = false): void => hfBroadcast(task, force)
    task.cancelFn = startDownload(
      opts.downloadUrl, tmpPath, 0,
      (r, t, speed) => { task.receivedBytes = r; task.totalBytes = t; task.speed = speed; broadcast() },
      () => {
        try { renameSync(tmpPath, finalPath) } catch { }
        task.phase = 'done'; task.speed = 0; broadcast(true)
        invalidateModelsCache()
        setTimeout(() => { downloadTasks.delete(id); broadcastTimes.delete(id); lastSent.delete(id) }, 10000)
      },
      (err) => { task.phase = 'error'; task.speed = 0; broadcast(true); console.error('MS 模型下载错误:', err) }
    )
    downloadTasks.set(id, task)
    return { success: true }
  })
  ipcMain.handle('ms-open-models-dir', () => shell.openPath(MODELS_DIR))
  ipcMain.handle('onDownloadProgress', () => { })
  ipcMain.handle('removeDownloadListener', () => { })

  // --- AI Agent detection ---
  const KNOWN_AGENTS: { name: string; pkg: string; cmd: string; nonNpm?: boolean; logo?: string; website?: string }[] = [
    { name: 'OpenCode', pkg: 'opencode-ai', cmd: 'opencode', logo: './agent-logos/OpenCode.png', website: 'https://opencode.ai' },
    { name: 'Codex', pkg: '@openai/codex', cmd: 'codex', logo: './agent-logos/Codex.png', website: 'https://developers.openai.com/codex/cli' },
    { name: 'Qwen Code', pkg: '@qwen-code/qwen-code', cmd: 'qwen', logo: './agent-logos/QwenCode.png', website: 'https://qwen.ai/qwencode' },
    { name: 'Droid', pkg: 'droid', cmd: 'droid', logo: './agent-logos/Droid.png', website: 'https://factory.ai/' },
    { name: 'Pi Coding Agent', pkg: '@earendil-works/pi-coding-agent', cmd: 'pi', logo: './agent-logos/Pi.png', website: 'https://pi.dev/' },
    { name: 'GitHub Copilot', pkg: '@github/copilot', cmd: 'copilot', logo: './agent-logos/Copilot.png', website: 'https://github.com/features/copilot/cli' },
    { name: 'KiloCode', pkg: '@kilocode/cli', cmd: 'kilo', logo: './agent-logos/KiloCode.png', website: 'https://kilo.ai/cli' },
    { name: 'Mimo AI', pkg: '@mimo-ai/cli', cmd: 'mimo', logo: './agent-logos/MiMoCode .png', website: 'https://mimo.xiaomi.com/mimocode/install' },
    { name: 'Command Code', pkg: 'command-code', cmd: 'command-code', logo: './agent-logos/Command Code.png', website: 'https://commandcode.ai/' },
    { name: 'OpenClaude', pkg: '@gitlawb/openclaude', cmd: 'openclaude', logo: './agent-logos/OpenClaude.png', website: 'https://openclaude.gitlawb.com/' },
    { name: 'Crush', pkg: '@charmland/crush', cmd: 'crush', logo: './agent-logos/Cursh.png', website: 'https://github.com/charmbracelet/crush' },
    { name: 'CodeWhale', pkg: 'codewhale', cmd: 'codewhale', logo: './agent-logos/CodeWhale.jpg', website: 'https://github.com/Hmbown/CodeWhale' },
    { name: 'Kimi', pkg: '@moonshot-ai/kimi-code', cmd: 'kimi', logo: './agent-logos/KimiCode.jpg', website: 'https://www.kimi.com/code' },
    { name: 'Cline', pkg: 'cline', cmd: 'cline', logo: './agent-logos/Cline.png', website: 'https://cline.bot/' },
    { name: 'Augment Code', pkg: '@augmentcode/auggie', cmd: 'auggie', logo: './agent-logos/Augment Code.png', website: 'https://www.augmentcode.com/product/cli' },
    { name: 'Gemini CLI', pkg: '@google/gemini-cli', cmd: 'gemini', logo: './agent-logos/Gemini.jpg', website: 'https://geminicli.com/' },
    { name: 'Claude Code', pkg: '@anthropic/claude-code', cmd: 'claude', nonNpm: true, logo: './agent-logos/Claude code.png', website: 'https://claude.com/product/claude-code' },
    { name: 'Zero', pkg: '@gitlawb/zero', cmd: 'zero', logo: './agent-logos/OpenClaude.png', website: 'https://zero.gitlawb.com/' },
    { name: 'Grok', pkg: 'grok', cmd: 'grok', nonNpm: true, logo: './agent-logos/Grok.png', website: 'https://x.ai/cli' },
    { name: 'Claurst', pkg: 'claurst', cmd: 'claurst', logo: './agent-logos/Caurst.png', website: 'https://claurst.kuber.studio/' },
    { name: 'Codeep', pkg: 'codeep', cmd: 'codeep', logo: './agent-logos/Codeep.png', website: 'https://codeep.dev/' },
    { name: 'DeepSeek Code', pkg: '@vegamo/deepcode-cli', cmd: 'deepcode', logo: './agent-logos/DeepSeek Code.png', website: 'https://deepcode.vegamo.cn/' },
    { name: 'Langcli', pkg: 'langcli-com', cmd: 'langcli', logo: './agent-logos/Langcli.webp', website: 'https://langcli.com/' },
    { name: 'Reasonix', pkg: 'reasonix', cmd: 'reasonix', logo: './agent-logos/reasonix.png', website: 'https://reasonix.io/' },
  ]
  // Special update commands — agents not updated via npm install -g
  const AGENT_UPDATE_OVERRIDES: Record<string, { exe: string; args: string[] }> = {
    '@earendil-works/pi-coding-agent': { exe: 'pi', args: ['update'] },
    'codewhale': { exe: 'codewhale', args: ['update'] },
    '@moonshot-ai/kimi-code': { exe: 'npm', args: ['install', '-g', '@moonshot-ai/kimi-code@latest'] },
    '@anthropic/claude-code': { exe: 'claude', args: ['update'] },
    'grok': { exe: 'grok', args: ['update'] },
  }
  // Install commands per agent — non-npm agents use custom exe/args
  const INSTALL_OVERRIDES: Record<string, { exe: string; args: string[] }> = {
    '@earendil-works/pi-coding-agent': { exe: 'npm', args: ['install', '-g', '--ignore-scripts', '@earendil-works/pi-coding-agent'] },
    '@moonshot-ai/kimi-code': { exe: 'npm', args: ['install', '-g', '--ignore-scripts', '@moonshot-ai/kimi-code'] },
    '@anthropic/claude-code': { exe: 'powershell.exe', args: ['-Command', 'irm https://claude.ai/install.ps1 | iex'] },
    'grok': { exe: 'powershell.exe', args: ['-Command', 'irm https://x.ai/cli/install.ps1 | iex'] },
  }
  let agentsCache: { ts: number; result: { name: string; pkg: string; cmd: string; installed: boolean; version: string | null; logo?: string }[] } | null = null
  // 常规缓存 10 分钟；安装 Agent 后走短 TTL（15 秒），保证 5 秒安装轮询能及时看到安装结果
  const AGENTS_CACHE_TTL = 10 * 60 * 1000
  const AGENTS_SHORT_TTL = 15000
  let agentsShortTtlUntil = 0
  let agentsRefreshing = false

  /** Detect non-npm agents by checking if the binary exists in PATH */
  async function detectNonNpmAgents(results: { name: string; pkg: string; cmd: string; installed: boolean; version: string | null; logo?: string }[]): Promise<void> {
    const nonNpmAgents = KNOWN_AGENTS.filter(a => a.nonNpm)
    const checks = nonNpmAgents.map(async (agent) => {
      const idx = results.findIndex(r => r.pkg === agent.pkg)
      if (idx === -1) return
      try {
        // Check if binary exists in PATH
        const whereCmd = process.platform === 'win32' ? 'where' : 'which'
        await new Promise<void>((resolve, reject) => {
          const p = spawn(whereCmd, [agent.cmd], { windowsHide: true, stdio: 'ignore' })
          p.on('close', (code) => code === 0 ? resolve() : reject(new Error('未找到')))
          p.on('error', reject)
        })
        // Binary exists, get version
        const version = await new Promise<string | null>((resolve) => {
          const isWin = process.platform === 'win32'
          const vp = spawn(isWin ? `"${agent.cmd}" --version` : agent.cmd, isWin ? [] : ['--version'], { windowsHide: true, shell: isWin })
          let out = ''
          vp.stdout?.on('data', (d: Buffer) => { out += d.toString() })
          const t = setTimeout(() => { try { vp.kill() } catch { } resolve(null) }, 5000)
          vp.on('close', () => {
            clearTimeout(t)
            const v = out.trim().match(/(\d+\.\d+\.\d+)/)
            resolve(v ? v[1] : out.trim() || null)
          })
          vp.on('error', () => { clearTimeout(t); resolve(null) })
        })
        results[idx] = { ...results[idx], installed: true, version }
      } catch {
        // not found, keep as not installed
      }
    })
    await Promise.all(checks)
  }

  let resolvedNpmCmd: string | null = null
  let resolvingNpmCmd: Promise<string> | null = null
  // 异步探测 npm 路径：execSync 会阻塞主进程（窗口卡死），必须用 spawn
  async function findNpmCmd(): Promise<string> {
    if (resolvedNpmCmd) return resolvedNpmCmd
    if (!resolvingNpmCmd) resolvingNpmCmd = (async () => {
      if (process.platform === 'win32') {
        const appDataNpm = process.env.APPDATA ? join(process.env.APPDATA, 'npm', 'npm.cmd') : ''
        if (appDataNpm && existsSync(appDataNpm)) return appDataNpm
        try {
          const out = await new Promise<string>((resolve, reject) => {
            const p = spawn('where', ['npm.cmd'], { windowsHide: true })
            let buf = ''
            p.stdout?.on('data', (d: Buffer) => { buf += d.toString() })
            p.on('error', reject)
            p.on('close', (code) => code === 0 ? resolve(buf) : reject(new Error(`where npm.cmd 退出码 ${code}`)))
            const t = setTimeout(() => { try { p.kill() } catch { } reject(new Error('where npm.cmd 超时')) }, 5000)
            p.on('close', () => clearTimeout(t))
          })
          const cwd = process.cwd().toLowerCase()
          for (const line of out.trim().split(/\r?\n/)) {
            const found = line.trim()
            if (found && !found.toLowerCase().startsWith(cwd)) return found
          }
        } catch { }
      }
      return 'npm'
    })()
    const cmd = await resolvingNpmCmd
    resolvedNpmCmd = cmd
    return cmd
  }
  function npmGlobalEnv(): Record<string, string | undefined> {
    const npmBinDir = process.env.APPDATA ? join(process.env.APPDATA, 'npm') : ''
    return npmBinDir
      ? { ...process.env, PATH: `${npmBinDir};${process.env.PATH || ''}` }
      : { ...process.env }
  }

  ipcMain.handle('list-global-agents', async () => {
    const now = Date.now()
    const ttl = now < agentsShortTtlUntil ? AGENTS_SHORT_TTL : AGENTS_CACHE_TTL
    if (agentsCache && (now - agentsCache.ts) < ttl) {
      return agentsCache.result
    }
    // 无缓存时同步等待完整检测结果
    if (!agentsCache) {
      const result = await fetchAgentsResult()
      agentsCache = { ts: Date.now(), result }
      return result
    }
    // stale-while-revalidate：先返回过期旧数据让界面即时可用，后台静默刷新
    if (!agentsRefreshing) {
      agentsRefreshing = true
      fetchAgentsResult()
        .then((result) => { agentsCache = { ts: Date.now(), result } })
        .catch((err) => { console.warn('[list-global-agents] background refresh failed:', err) })
        .finally(() => { agentsRefreshing = false })
    }
    return agentsCache.result
  })

  async function fetchAgentsResult(): Promise<{ name: string; pkg: string; cmd: string; installed: boolean; version: string | null; logo?: string }[]> {
    const npmCmd = await findNpmCmd()
    const isWin = process.platform === 'win32'
    const result = await new Promise<{ name: string; pkg: string; cmd: string; installed: boolean; version: string | null }[]>((resolve) => {
      const proc = spawn(isWin ? `"${npmCmd}" list -g --depth=0 --json` : npmCmd, isWin ? [] : ['list', '-g', '--depth=0', '--json'], { windowsHide: true, shell: isWin })
      let stdout = ''
      let stderr = ''
      proc.stdout?.on('data', (d: Buffer) => { stdout += d.toString() })
      proc.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
      const timeout = setTimeout(() => {
        try { proc.kill() } catch { }
        console.warn('[npm list] timed out after 15s, stderr:', stderr.slice(0, 300))
        const fallback = KNOWN_AGENTS.map(a => ({ ...a, installed: false, version: null }))
        resolve(fallback)
      }, 15000)
      proc.on('close', () => {
        clearTimeout(timeout)
        if (stderr.trim()) console.warn('[npm list stderr]', stderr.trim())
        try {
          const data = JSON.parse(stdout)
          const deps = data.dependencies || {}
          const r = KNOWN_AGENTS.map(a => {
            const entry = deps[a.pkg]
            return {
              name: a.name,
              pkg: a.pkg,
              cmd: a.cmd,
              installed: !!entry,
              version: entry?.version ?? null,
              logo: a.logo,
              website: a.website
            }
          })
          resolve(r)
        } catch {
          console.warn('[npm list] JSON parse failed, stdout:', stdout.slice(0, 500))
          const fallback = KNOWN_AGENTS.map(a => ({ ...a, installed: false, version: null }))
          resolve(fallback)
        }
      })
      proc.on('error', (err) => {
        clearTimeout(timeout)
        console.warn('[npm list] spawn error:', err.message)
        const fallback = KNOWN_AGENTS.map(a => ({ ...a, installed: false, version: null }))
        resolve(fallback)
      })
    })
    // Detect non-npm agents (e.g. kimi installed via PowerShell script)
    await detectNonNpmAgents(result)
    return result
  }

  ipcMain.handle('check-agent-updates', async (_e, installed: { pkg: string; version: string }[]) => {
    const results: Record<string, { latest: string }> = {}
    // Some non-npm agents support a flag to check the latest published version.
    // `json: true` means the command emits machine-readable JSON we parse for `latestVersion`.
    const CLI_LATEST_VERSION: Record<string, { exe: string; args: string[]; json?: boolean }> = {
      'grok': { exe: 'grok', args: ['update', '--check', '--json'], json: true },
    }
    // Non-npm agents are not looked up on the npm registry.
    const nonNpmPkgs = new Set(KNOWN_AGENTS.filter(a => a.nonNpm).map(a => a.pkg))
    const npmAgents = installed.filter(a => !nonNpmPkgs.has(a.pkg))
    const checks = npmAgents.map(async (agent) => {
      try {
        // npm registry API: scoped packages use @scope%2Fname
        const encodedPkg = agent.pkg.startsWith('@')
          ? agent.pkg.replace('/', '%2F')
          : agent.pkg
        const data = await fetchJson(`https://registry.npmjs.org/${encodedPkg}/latest`) as { version?: string }
        if (data?.version && data.version !== agent.version) {
          results[agent.pkg] = { latest: data.version }
        }
      } catch {
        // silently skip failed queries
      }
    })
    await Promise.all(checks)
    // Check non-npm agents that support --latest-version
    for (const agent of installed) {
      const cliCheck = CLI_LATEST_VERSION[agent.pkg]
      if (!cliCheck) continue
      try {
        const latestVersion = await new Promise<string | null>((resolve) => {
          const isWin = process.platform === 'win32'
          const p = spawn(isWin ? `"${cliCheck.exe}" ${cliCheck.args.join(' ')}` : cliCheck.exe, isWin ? [] : cliCheck.args, { windowsHide: true, shell: isWin })
          let out = ''
          p.stdout?.on('data', (d: Buffer) => { out += d.toString() })
          const t = setTimeout(() => { try { p.kill() } catch { } resolve(null) }, 10000)
          p.on('close', () => {
            clearTimeout(t)
            if (cliCheck.json) {
              try {
                const data = JSON.parse(out)
                resolve(typeof data.latestVersion === 'string' ? data.latestVersion : null)
              } catch {
                resolve(null)
              }
            } else {
              const v = out.trim().match(/(\d+\.\d+\.\d+)/)
              resolve(v ? v[1] : null)
            }
          })
          p.on('error', () => { clearTimeout(t); resolve(null) })
        })
        if (latestVersion && latestVersion !== agent.version) {
          results[agent.pkg] = { latest: latestVersion }
        }
      } catch {
        // silently skip
      }
    }
    // Non-npm agents that publish releases on GitHub — query the latest release tag.
    // (Keeps update detection aligned with their non-npm / ps1 install channel.)
    const GITHUB_LATEST: Record<string, string> = {
      '@anthropic/claude-code': 'anthropics/claude-code',
    }
    for (const agent of installed) {
      const repo = GITHUB_LATEST[agent.pkg]
      if (!repo) continue
      try {
        const data = await fetchGithubJsonCached(`https://api.github.com/repos/${repo}/releases/latest`) as { tag_name?: string }
        const tag = data?.tag_name
        if (tag) {
          const m = tag.match(/(\d+\.\d+\.\d+)/)
          const latest = m ? m[1] : tag.replace(/^v/, '')
          if (latest && latest !== agent.version) {
            results[agent.pkg] = { latest }
          }
        }
      } catch {
        // silently skip failed queries (e.g. rate limit)
      }
    }
    return results
  })

  ipcMain.handle('update-agent', async (_e, opts: { pkg: string }) => {
    if (!opts.pkg) return { success: false, error: '缺少包名' }
    const known = KNOWN_AGENTS.find(a => a.pkg === opts.pkg)
    if (!known) return { success: false, error: `未知 agent: ${opts.pkg}` }
    try {
      const override = AGENT_UPDATE_OVERRIDES[opts.pkg]
      let exe: string, args: string[], env: Record<string, string | undefined> | undefined
      if (override) {
        exe = override.exe
        args = override.args
        env = npmGlobalEnv()
      } else {
        exe = await findNpmCmd()
        args = ['install', '-g', `${opts.pkg}@latest`]
        env = undefined
      }
      if (process.platform === 'win32') {
        spawn('cmd.exe', ['/c', 'start', 'cmd', '/k', exe, ...args], {
          detached: true, stdio: 'ignore', env: env || npmGlobalEnv()
        }).unref()
      } else if (process.platform === 'darwin') {
        const fullCmd = [exe, ...args].join(' ')
        spawn('open', ['-a', 'Terminal', '.'], { detached: true, stdio: 'ignore' }).unref()
        setTimeout(() => {
          spawn('osascript', ['-e', `tell application "Terminal" to do script "${fullCmd}" in front window`], {
            detached: true, stdio: 'ignore', env
          }).unref()
        }, 500)
      } else {
        const fullCmd = [exe, ...args].join(' ')
        const terminals = ['x-terminal-emulator', 'gnome-terminal', 'xterm']
        for (const term of terminals) {
          try {
            spawn(term, ['-e', fullCmd], { detached: true, stdio: 'ignore', env }).unref()
            return { success: true }
          } catch { /* try next */ }
        }
        return { success: false, error: '未找到终端模拟器' }
      }
      return { success: true }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  })

  ipcMain.handle('install-agent', async (_e, opts: { pkg: string }) => {
    if (!opts.pkg) return { success: false, error: '缺少包名' }
    const known = KNOWN_AGENTS.find(a => a.pkg === opts.pkg)
    if (!known) return { success: false, error: `未知 agent: ${opts.pkg}` }
    // 安装期间检测轮询需要看到最新状态：15 秒内不做长缓存
    agentsShortTtlUntil = Date.now() + 10 * 60 * 1000
    agentsCache = null
    try {
      const override = INSTALL_OVERRIDES[opts.pkg]
      let exe: string, args: string[]
      if (override) {
        exe = override.exe
        args = override.args
      } else {
        exe = await findNpmCmd()
        args = ['install', '-g', opts.pkg]
      }
      const env = npmGlobalEnv()
      if (process.platform === 'win32') {
        spawn('cmd.exe', ['/c', 'start', 'cmd', '/k', exe, ...args], {
          detached: true, stdio: 'ignore', env
        }).unref()
      } else if (process.platform === 'darwin') {
        const fullCmd = [exe, ...args].join(' ')
        spawn('open', ['-a', 'Terminal', '.'], { detached: true, stdio: 'ignore' }).unref()
        setTimeout(() => {
          spawn('osascript', ['-e', `tell application "Terminal" to do script "${fullCmd}" in front window`], {
            detached: true, stdio: 'ignore', env
          }).unref()
        }, 500)
      } else {
        const fullCmd = [exe, ...args].join(' ')
        const terminals = ['x-terminal-emulator', 'gnome-terminal', 'xterm']
        for (const term of terminals) {
          try {
            spawn(term, ['-e', fullCmd], { detached: true, stdio: 'ignore', env }).unref()
            return { success: true }
          } catch { /* try next */ }
        }
        return { success: false, error: '未找到终端模拟器' }
      }
      return { success: true }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  })

  ipcMain.handle('launch-agent', async (_e, opts: { cmd: string; cwd: string }) => {
    if (!opts.cmd || !opts.cwd) return { success: false, error: '缺少命令或目录' }
    const known = KNOWN_AGENTS.find(a => a.cmd === opts.cmd)
    if (!known) return { success: false, error: `未知的命令: ${opts.cmd}` }
    if (!existsSync(opts.cwd)) return { success: false, error: `目录未找到: ${opts.cwd}` }
    try {
      if (process.platform === 'win32') {
        // Do NOT set windowsHide: true — the new cmd window must be visible
        spawn('cmd.exe', ['/c', 'start', 'cmd', '/k', opts.cmd], {
          cwd: opts.cwd, detached: true, stdio: 'ignore', env: npmGlobalEnv()
        }).unref()
      } else if (process.platform === 'darwin') {
        spawn('open', ['-a', 'Terminal', opts.cwd], {
          detached: true, stdio: 'ignore'
        }).unref()
        setTimeout(() => {
          spawn('osascript', ['-e', `tell application "Terminal" to do script "${opts.cmd}" in front window`], {
            detached: true, stdio: 'ignore'
          }).unref()
        }, 500)
      } else {
        const terminals = ['x-terminal-emulator', 'gnome-terminal', 'xterm']
        for (const term of terminals) {
          try {
            spawn(term, ['-e', opts.cmd], {
              cwd: opts.cwd, detached: true, stdio: 'ignore'
            }).unref()
            return { success: true }
          } catch { /* try next */ }
        }
        return { success: false, error: '未找到终端模拟器' }
      }
      return { success: true }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  })

  // ── 终端控制台 ──
  const MAX_PTY_SESSIONS = 64
  const MAX_REPLAY_CHARS = 200_000

  function ownedSession(ownerKey: string): TerminalSession | null {
    const id = sessionsByOwner.get(ownerKey)
    const session = id ? sessions.get(id) : null
    if (!session) sessionsByOwner.delete(ownerKey)
    return session ?? null
  }

  // PTY 尺寸钳制：防渲染层传入 NaN/负数/超大值触发 ConPTY 异常分配
  const clampPty = (v: unknown, def: number, max: number): number => {
    const n = Math.floor(Number(v))
    return Number.isFinite(n) ? Math.min(Math.max(n, 2), max) : def
  }

  ipcMain.handle('terminal:create', async (_e, opts: { id?: string; cwd?: string; cols?: number; rows?: number; ownerKey?: string }) => {
    const ownerKey = (opts.ownerKey || '').trim() || null
    const cols = clampPty(opts.cols, 80, 1000)
    const rows = clampPty(opts.rows, 24, 300)
    const cwd = opts.cwd && existsSync(opts.cwd) ? opts.cwd : app.getPath('home')

    // 若已有该 owner 的活跃 session，直接 attach 并返回 replay
    if (ownerKey) {
      const existing = ownedSession(ownerKey)
      if (existing) {
        if (existing.cols !== cols || existing.rows !== rows) {
          existing.cols = cols
          existing.rows = rows
          try { existing.pty.resize(cols, rows) } catch { }
        }
        return { success: true, id: existing.id, replay: existing.replay, reused: true, shell: existing.shell }
      }
    }

    // 限制同时存在的 PTY 数量
    if (sessions.size >= MAX_PTY_SESSIONS) {
      return { success: false, error: `PTY 数量已达上限（${MAX_PTY_SESSIONS}）` }
    }

    const id = opts.id || `term_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    try {
      const shell = process.platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : (process.env.SHELL || '/bin/bash')
      const pty = await getPty()
      const p = pty.spawn(shell, [], {
        name: 'xterm-color',
        cols, rows, cwd,
        env: { ...process.env, TERM: 'xterm-256color' } as any,
      })
      p.onData((data) => {
        const s = sessions.get(id)
        if (!s) return
        s.pendingData.push(data)
        // Replay buffer：累积输出供重新 attach 时回放
        s.replay += data
        if (s.replay.length > MAX_REPLAY_CHARS) {
          s.replay = s.replay.slice(-MAX_REPLAY_CHARS)
        }
        // OSC 标题解析：累积缓冲区并匹配 \x1b][02];<title>\x07
        s.oscBuf = (s.oscBuf || '') + data
        const oscRe = /\x1b\][02];([^\x07\x1b]*)\x07/g
        let m: RegExpExecArray | null
        while ((m = oscRe.exec(s.oscBuf)) !== null) {
          const newTitle = m[1].trim()
          if (newTitle && newTitle !== s.title) {
            s.title = newTitle
            terminalSend('terminal:title', { id, title: newTitle })
          }
        }
        // 只保留末尾未完成的 OSC 序列片段（最多 256 字节）
        const lastEsc = s.oscBuf.lastIndexOf('\x1b')
        s.oscBuf = lastEsc >= 0 ? s.oscBuf.slice(lastEsc).slice(0, 256) : ''
        const totalBytes = s.pendingData.reduce((sum, d) => sum + Buffer.byteLength(d, 'utf-8'), 0)
        if (totalBytes > 1024 * 1024 && !s.paused) {
          try { s.pty.pause() } catch { }
          s.paused = true
        }
        if (!s.flushTimer) {
          s.flushTimer = setTimeout(() => flushTerminalData(id), 16)
        }
      })
      p.onExit(({ exitCode }) => {
        const s = sessions.get(id)
        if (s?.flushTimer) {
          clearTimeout(s.flushTimer)
          s.flushTimer = null
        }
        flushTerminalData(id)
        terminalSend('terminal:exited', { id, exitCode })
        if (s?.ownerKey) sessionsByOwner.delete(s.ownerKey)
        sessions.delete(id)
      })
      sessions.set(id, { id, ownerKey, pty: p, cols, rows, cwd, shell, title: shell, pendingData: [], flushTimer: null, paused: false, oscBuf: '', replay: '' })
      if (ownerKey) sessionsByOwner.set(ownerKey, id)
      return { success: true, id, shell }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  })

  ipcMain.handle('terminal:input', (_e, { id, data }: { id: string; data: string }) => {
    sessions.get(id)?.pty.write(data)
  })

  ipcMain.handle('terminal:resize', (_e, { id, cols, rows }: { id: string; cols: number; rows: number }) => {
    try { sessions.get(id)?.pty.resize(clampPty(cols, 80, 1000), clampPty(rows, 24, 300)) } catch { }
  })

  ipcMain.handle('terminal:kill', (_e, { id }: { id: string }) => {
    try { sessions.get(id)?.pty.kill() } catch { }
    const s = sessions.get(id)
    if (s?.ownerKey) sessionsByOwner.delete(s.ownerKey)
    sessions.delete(id)
  })

  // ── 终端回退模式：无 PTY 时逐条执行命令 ──
  // 输出上限 + 超时：防止海量输出无界累积内存、命令挂起占死通道
  const EXEC_OUTPUT_CAP = 512 * 1024
  const EXEC_TIMEOUT_MS = 30_000
  ipcMain.handle('terminal:exec', async (_e, { command, cwd }: { command: string; cwd?: string }) => {
    try {
      const execCwd = cwd && existsSync(cwd) ? cwd : app.getPath('home')
      let stdout = ''
      let stderr = ''
      let exitCode: number | null = null
      await new Promise<void>((resolve, reject) => {
        const child = spawn(command, [], { shell: true, cwd: execCwd, windowsHide: true })
        const cap = (buf: string, chunk: Buffer): string => (buf.length < EXEC_OUTPUT_CAP ? buf + chunk.toString() : buf)
        const timer = setTimeout(() => { child.kill(); reject(new Error(`命令执行超时（${EXEC_TIMEOUT_MS / 1000}s），已终止`)) }, EXEC_TIMEOUT_MS)
        child.stdout?.on('data', (chunk: Buffer) => { stdout = cap(stdout, chunk) })
        child.stderr?.on('data', (chunk: Buffer) => { stderr = cap(stderr, chunk) })
        child.on('error', (err) => { clearTimeout(timer); reject(err) })
        child.on('close', (code) => { clearTimeout(timer); exitCode = code; resolve() })
      })
      return { success: true, stdout, stderr, exitCode }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  })

  // ── 网络搜索工具 ──────────────────────────────────────────
  const handleWebSearch = async (query: string): Promise<string> => {
    if (!query?.trim()) return JSON.stringify({ error: '搜索关键词不能为空' })
    try {
      const encoded = encodeURIComponent(query.trim())
      const url = `https://html.duckduckgo.com/html/?q=${encoded}`
      const html = await fetchText(url)
      // 解析 DuckDuckGo HTML 搜索结果
      const results: Array<{ title: string; url: string; snippet: string }> = []
      const rgLink = /<a[^>]+class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
      const rgSnippet = /<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gi
      const rgUrl = /uddg=([^&"]+)/i
      let m: RegExpExecArray | null
      while ((m = rgLink.exec(html)) !== null) {
        const rawHref = m[1]
        const title = stripHtml(m[2]).trim()
        const hrefMatch = rawHref.match(rgUrl)
        const resultUrl = hrefMatch ? decodeURIComponent(hrefMatch[1]) : rawHref
        results.push({ title, url: resultUrl, snippet: '' })
      }
      let si = 0
      while ((m = rgSnippet.exec(html)) !== null && si < results.length) {
        results[si].snippet = stripHtml(m[1]).trim()
        si++
      }
      return JSON.stringify(results.slice(0, 5))
    } catch (e: any) {
      return JSON.stringify({ error: `搜索失败: ${e?.message || e}` })
    }
  }
  ipcInternal.handleWebSearch = handleWebSearch
  ipcMain.handle('web-search', async (_e, query: string) => handleWebSearch(query))

  // ── 必应（国内版）网络搜索工具 ──────────────────────────────
  // 解析器没问题：Bing 返回正常页面时同一套正则 5/5 正确解析。问题是 Bing 的 HTML SERP
  // 会对**部分查询**整体降级 —— 词数一多就分词失败，退化成单字匹配或该实体的通用介绍页
  // （实测：`重庆 天气预报 温度 湿度` → 重庆百科+旅游攻略；`特斯拉 财报` → 「特（汉语汉字）」）。
  // 换 setlang / mkt / cc、www.bing.com、补 cookie / Referer 全部无效 —— 请求侧无法补救。
  // 因此这里加一道**结果侧兜底**：相关性不达标就用更短的查询重搜，取分最高的一批。
  const BING_MAX_RESULTS = 5

  /** 相关性打分：前若干条**标题**里覆盖了几个查询词（只看长度 ≥2 的词，避免单字巧合命中）。
   *  用标题而不是摘要：摘要里出现查询词可能只是正文顺带提到，标题命中才是真相关。 */
  function scoreBingRelevance(results: Array<{ title: string }>, terms: string[]): number {
    if (terms.length === 0 || results.length === 0) return 0
    const blob = results.map(r => r.title).join('\n')
    let hit = 0
    for (const t of terms) if (blob.includes(t)) hit++
    return hit
  }

  /** 按词数递降的候选查询：原查询 → 前 2 词 → 首词。
   *  无空格的中文查询（如「特斯拉财报」）**不参与切分** —— 没有真分词，按字符截断
   *  反而可能造出无意义的片段，宁可不兜底。 */
  function bingQueryCandidates(query: string): string[] {
    const terms = query.trim().split(/\s+/).filter(t => t.length >= 2)
    if (terms.length < 2) return [query]
    const out = [query]
    if (terms.length > 2) out.push(terms.slice(0, 2).join(' '))
    out.push(terms[0]!)
    return out
  }

  function parseBingResults(html: string): Array<{ title: string; url: string; snippet: string }> {
    const results: Array<{ title: string; url: string; snippet: string }> = []
    const blockRe = /<li class="b_algo"[^>]*>([\s\S]*?)<\/li>/gi
    let bm: RegExpExecArray | null
    while ((bm = blockRe.exec(html)) !== null && results.length < BING_MAX_RESULTS) {
      const block = bm[1]
      const linkM = /<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>\s*<\/h2>/i.exec(block)
      if (!linkM) continue
      const rawUrl = linkM[1]
      if (!/^https?:\/\//i.test(rawUrl)) continue
      const title = stripHtml(linkM[2]).trim()
      if (!title) continue
      const snipM = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block)
      const snippet = snipM ? stripHtml(snipM[1]).trim() : ''
      results.push({ title, url: rawUrl, snippet })
    }
    return results
  }

  const handleWebSearchBing = async (query: string): Promise<string> => {
    if (!query?.trim()) return JSON.stringify({ error: '搜索关键词不能为空' })
    const q = query.trim()
    const terms = q.split(/\s+/).filter(t => t.length >= 2)
    // 达标线：至少命中 2 个词（查询本身不足 2 个词时要求全中）
    const pass = Math.min(2, Math.max(1, terms.length))
    try {
      let best: Array<{ title: string; url: string; snippet: string }> | null = null
      let bestScore = -1
      for (const candidate of bingQueryCandidates(q)) {
        const html = await fetchText(`https://cn.bing.com/search?q=${encodeURIComponent(candidate)}`, 15_000)
        const results = parseBingResults(html)
        // 打分始终用**原查询**的词，各候选之间才可比
        const score = scoreBingRelevance(results, terms)
        if (score > bestScore) { best = results; bestScore = score }
        // 达标即停。降级重搜只在两种情况下发生（其余情况原查询已经够用）：
        //   ① 一个词都没命中 —— 结果与查询完全无关（如「特斯拉 财报」被按单字匹配）；
        //   ② 查询有 3 个词以上且未达标 —— 实测词数越多越容易触发降级。
        // 刻意不对「2 个词 + 命中 1 个」做重搜：那多半是结果标题为外文（如腾讯财报返回
        // 英文标题）导致的误判，重搜成单词反而会把更精确的结果换掉。
        if (score >= pass) break
        if (score > 0 && terms.length < 3) break
      }
      return JSON.stringify(best ?? [])
    } catch (e: any) {
      return JSON.stringify({ error: `必应搜索失败: ${e?.message || e}` })
    }
  }
  ipcInternal.handleWebSearchBing = handleWebSearchBing
  ipcMain.handle('web-search-bing', async (_e, query: string) => handleWebSearchBing(query))

  const handleFetchWebpage = async (url: string): Promise<string> => {
    if (!url?.trim()) return JSON.stringify({ error: 'URL 不能为空' })
    try {
      await validateUrlAsync(url)
      const html = await fetchText(url, 15_000)
      const text = stripHtml(html)
        .replace(/\s*\x0a\s*\x0a\s*/g, '\x0a\x0a')
        .replace(/[ \t]+/g, ' ')
        .trim()
      // 截取前 8192 个字符（约 2048 token）。
      // 「是否截断」走结构化字段，而不是让渲染层去认末尾那句「…（内容已截断）」——
      // 靠字符串匹配的话，这里改文案渲染层会静默失效（不报错，只是标签消失）
      const clipped = text.length > 8192
      const content = clipped ? text.slice(0, 8192) + '\n\n…（内容已截断）' : text
      return JSON.stringify({ url, content: content || '（页面无文本内容）', truncated: clipped })
    } catch (e: any) {
      return JSON.stringify({ error: `获取页面失败: ${e?.message || e}` })
    }
  }
  ipcInternal.handleFetchWebpage = handleFetchWebpage
  ipcMain.handle('fetch-webpage', async (_e, url: string) => handleFetchWebpage(url))

  // ── 站点图标（favicon）抓取 + 磁盘缓存 ────────────────────────────
  // 网络搜索结果每条前面要显示站点图标。图标只能由主进程取：渲染进程直接引用第三方
  // 图标服务在弱网/受限网络下会大面积失败，也拿不到可控的降级路径。这里做三层兜底：
  //   ① 首页 HTML 里声明的 <link rel="icon">（现代站点的事实标准，命中率最高）
  //   ② 站点根目录 /favicon.ico（老站兜底）
  //   ③ DuckDuckGo 图标服务（前两者都失败时；不用 Google——国内不可达且对未知域名
  //      返回统一的地球占位图，会把「首字母色块」这个更有信息量的降级挤掉）
  // 取到的字节一律用「魔数」验一遍是不是真图片：很多站点对不存在的图标返回 200 +
  // 一段 HTML 错误页，只看状态码会把错误页当图标缓存下来。命中后转 data URL 落盘，
  // 同一站点后续直接读缓存不再发请求；全部失败则返回 error，由渲染进程回退首字母色块。
  const FAVICON_CACHE_DIR = join(app.getPath('userData'), 'favicon-cache')
  const FAVICON_MAX_BYTES = 256 * 1024
  const FAVICON_OK_TTL = 30 * 24 * 60 * 60 * 1000 // 命中：30 天
  const FAVICON_MISS_TTL = 6 * 60 * 60 * 1000 // 未命中：6 小时，避免每次渲染都重试
  // 只接受常规域名：host 会被拼进缓存文件名，且抓取目标由渲染进程给定，必须收紧。
  const FAVICON_HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/

  /** 按魔数判断字节是不是图片并给出 MIME；不是图片返回 null。
   *  这是「拒绝错误页」的关键：HTTP 200 不代表内容是图标。 */
  function sniffImageMime(buf: Buffer): string | null {
    if (buf.length < 8) return null
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif'
    if (buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00) return 'image/x-icon'
    if (buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp'
    if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
    // SVG 是文本：去掉 BOM 与前导空白后再看是不是 <svg
    const head = buf.toString('utf-8', 0, Math.min(buf.length, 256)).replace(/^\uFEFF/, '').trimStart()
    if (/^<svg[\s>]/i.test(head) || (/^<\?xml/i.test(head) && /<svg[\s>]/i.test(head))) return 'image/svg+xml'
    return null
  }

  /** 取二进制：与 fetchText 同款超时/体积护栏，但保留 Buffer（图标不能按 utf-8 解码）。 */
  function fetchBinary(url: string, timeout = 6000): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const req = net.request({
        url,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
          Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
        }
      })
      const t = setTimeout(() => { req.abort(); reject(new Error('请求超时')) }, timeout)
      req.on('response', (res) => {
        clearTimeout(t)
        if (res.statusCode !== 200) { reject(new Error(`HTTP ${res.statusCode}`)); return }
        const chunks: Buffer[] = []
        let received = 0
        let idle = setTimeout(() => { req.abort(); reject(new Error('响应接收超时')) }, timeout)
        res.on('data', (c: Buffer) => {
          clearTimeout(idle)
          received += c.length
          if (received > FAVICON_MAX_BYTES) { req.abort(); reject(new Error('响应体过大')); return }
          chunks.push(c)
          idle = setTimeout(() => { req.abort(); reject(new Error('响应接收超时')) }, timeout)
        })
        res.on('end', () => { clearTimeout(idle); resolve(Buffer.concat(chunks)) })
        res.on('error', (err: Error) => { clearTimeout(idle); reject(err) })
      })
      req.on('error', (err) => { clearTimeout(t); reject(err) })
      req.end()
    })
  }

  /** 候选图标打分：apple-touch-icon / png 通常比 .ico 分辨率高，排前面。 */
  function scoreIconHref(u: string): number {
    let s = 0
    if (/apple-touch-icon/i.test(u)) s += 3
    if (/\.png(\?|$)/i.test(u)) s += 2
    if (/\.svg(\?|$)/i.test(u)) s += 1
    return s
  }

  /** 从首页 HTML 里抠出所有 icon 声明，解析成绝对 URL 并排序。 */
  function extractIconHrefs(html: string, base: string): string[] {
    const out: string[] = []
    const re = /<link\b[^>]*>/gi
    let m: RegExpExecArray | null
    while ((m = re.exec(html)) !== null) {
      const tag = m[0]
      const rel = (/\brel\s*=\s*["']?([^"'>\s]+)/i.exec(tag)?.[1] ?? '').toLowerCase()
      if (!rel.includes('icon')) continue
      const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1]
      if (!href) continue
      try { out.push(new URL(href, base).toString()) } catch { /* 相对路径解析失败，跳过 */ }
    }
    return out.sort((a, b) => scoreIconHref(b) - scoreIconHref(a))
  }

  const handleFetchFavicon = async (raw: string): Promise<{ dataUrl?: string; error?: string }> => {
    const host = String(raw ?? '').trim().toLowerCase().replace(/^www\./, '')
    // IP 字面量 / localhost / .local 一律拒绝：抓取目标由渲染进程给定，避免被用作内网探测
    if (!host || !FAVICON_HOST_RE.test(host)) return { error: '域名不合法' }
    if (/^\d+(\.\d+){3}$/.test(host) || host === 'localhost' || host.endsWith('.local')) return { error: '域名不合法' }

    const cacheFile = join(FAVICON_CACHE_DIR, `${createHash('sha1').update(host).digest('hex')}.json`)
    try {
      const cached = JSON.parse(readFileSync(cacheFile, 'utf-8')) as { dataUrl?: string; error?: string; at: number }
      const ttl = cached.dataUrl ? FAVICON_OK_TTL : FAVICON_MISS_TTL
      if (Date.now() - cached.at < ttl) {
        return cached.dataUrl ? { dataUrl: cached.dataUrl } : { error: cached.error ?? '未找到站点图标' }
      }
    } catch { /* 无缓存或缓存损坏：走抓取 */ }

    const candidates: string[] = []
    try {
      candidates.push(...extractIconHrefs(await fetchText(`https://${host}/`, 6000), `https://${host}/`))
    } catch { /* 首页取不到（http-only 站点 / 超时）：直接走兜底候选 */ }
    candidates.push(`https://${host}/favicon.ico`)
    candidates.push(`https://icons.duckduckgo.com/ip3/${host}.ico`)

    for (const url of candidates.slice(0, 6)) {
      try {
        const buf = await fetchBinary(url)
        const mime = sniffImageMime(buf)
        if (!mime) continue
        const dataUrl = `data:${mime};base64,${buf.toString('base64')}`
        try {
          mkdirSync(FAVICON_CACHE_DIR, { recursive: true })
          writeFileSync(cacheFile, JSON.stringify({ dataUrl, at: Date.now() }))
        } catch { /* 缓存写失败不影响本次返回 */ }
        return { dataUrl }
      } catch { /* 该候选不可用，试下一个 */ }
    }

    try {
      mkdirSync(FAVICON_CACHE_DIR, { recursive: true })
      writeFileSync(cacheFile, JSON.stringify({ error: '未找到站点图标', at: Date.now() }))
    } catch { /* ignore */ }
    return { error: '未找到站点图标' }
  }
  ipcMain.handle('fetch-favicon', (_e, host: string) => handleFetchFavicon(host))

  ipcMain.handle('print-to-pdf', async (_e, html: string): Promise<string> => {
    // 内联 KaTeX CSS，避免 CDN 加载失败
    let katexCss = ''
    try {
      const katexPkgPath = require.resolve('katex/package.json')
      const katexCssPath = join(dirname(katexPkgPath), 'dist', 'katex.min.css')
      katexCss = readFileSync(katexCssPath, 'utf-8')
    } catch { /* 找不到就跳过，公式仍可见只是缺少样式 */ }
    // CSP：导出 HTML 由聊天内容拼成（可能含模型输出），显式禁掉脚本执行面（script-src 回落到
    // default-src 'none'）；打印只需内联样式与图片，导出模板本身不含脚本，功能不受影响
    const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data: blob: file: https: http:; font-src data:;">`
    const finalHtml = html.replace('</head>', `<style>${katexCss}</style>${cspMeta}</head>`)

    const pdfWindow = new BrowserWindow({
      show: false,
      width: 1024, height: 768,
      webPreferences: { offscreen: false, sandbox: false }
    })
    try {
      await pdfWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(finalHtml)}`)
      const pdfBuffer = await pdfWindow.webContents.printToPDF({
        printBackground: true,
        preferCSSPageSize: true
      })
      const chatDir = join(CHAT_ASSETS_DIR, 'pdf_exports')
      mkdirSync(chatDir, { recursive: true })
      const filePath = join(chatDir, `chat-${Date.now()}.pdf`)
      writeFileSync(filePath, pdfBuffer)
      return filePath
    } finally {
      if (!pdfWindow.isDestroyed()) pdfWindow.close()
    }
  })

  // ── Edge TTS（聊天朗读用）──
  // 合成返回 data URL：与「语音合成」视图同一条播放路径（renderer 侧 new Audio(url)），
  // 免去临时文件与自定义协议的往返。
  ipcMain.handle('edge-tts-synthesize', async (_e, opts: { text: string; voice: string; rate?: number; pitch?: number }): Promise<string> => {
    const mp3 = await synthesizeEdgeTts(opts)
    return `data:audio/mpeg;base64,${mp3.toString('base64')}`
  })

  ipcMain.handle('edge-tts-voices', async () => listEdgeVoices())

  ipcMain.handle('save-png', async (_e, dataUrl: string): Promise<string> => {
    const chatDir = join(CHAT_ASSETS_DIR, 'images')
    mkdirSync(chatDir, { recursive: true })
    const matches = dataUrl.match(/^data:image\/png;base64,(.+)$/)
    if (!matches) throw new Error('无效的 PNG data URL')
    const buffer = Buffer.from(matches[1], 'base64')
    const filePath = join(chatDir, `chat-${Date.now()}.png`)
    writeFileSync(filePath, buffer)
    return filePath
  })

  // 截窗口内一块区域（视口坐标，CSS 像素）→ PNG data URL，供「导出图片」落盘。
  // 不用 html2canvas：它要把整篇文档克隆进 iframe（document.write）再自行光栅化
  // CSS / 内联 SVG，遇到本项目大量 color-mix() 与 SVG 图表就失败，控制台还一直刷日志。
  // 原生截屏拿到的就是屏幕上那一块，颜色与主题完全一致，也不会解析失败。
  ipcMain.handle('capture-region', async (event, rect: { x: number; y: number; width: number; height: number }): Promise<string> => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) throw new Error('窗口已关闭')
    if (!rect || rect.width < 1 || rect.height < 1) throw new Error('要截取的区域不可见')
    const img = await win.webContents.capturePage(rect)
    return img.toDataURL()
  })

  // ── Agent Code 工作台 文件操作 ──
  const MAX_FILE_SIZE = 1024 * 1024 * 1024 // 1 GiB
  const MAX_READ_TOKENS = 25_000
  const CHARS_PER_TOKEN = 4
  // 超过该大小的文件采用流式逐行读取（仅取所需行），避免整文件载入内存
  const STREAM_READ_THRESHOLD = 32 * 1024 * 1024 // 32 MiB
  // 未指定 limit 时默认最多读取的行数（参考 grok-build 的「默认截断到 1000 行」），
  // 避免大文件一次性全文读入占用大量上下文；超出 token 预算时仍会引导改用 Grep。
  const DEFAULT_READ_LINES = 2000
  // 读侧黑名单常量与 confineRead 已抽至 ipc-helpers/security.ts（供单元测试直接导入）

  function detectEncoding(buffer: Buffer): 'utf16le' | 'utf8' {
    return buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe ? 'utf16le' : 'utf8'
  }

  // 借鉴 DeepSeek-Reasonix read_file 的编码/二进制探测：
  // 1) BOM UTF-16LE (FF FE) → utf16le
  // 2) 无 BOM 的 UTF-16（Windows 源码常见：ASCII 字符呈 X\0X\0 模式）→ utf16le
  // 3) 采样段含 NUL 字节 → 判定为二进制文件（非文本）
  // 返回 { binary, encoding }。encoding 在 binary=true 时无意义。
  function analyzeBuffer(buf: Buffer): { binary: boolean; encoding: 'utf16le' | 'utf8' } {
    const sampleLen = Math.min(buf.length, 256 * 1024)
    const sample = buf.subarray(0, sampleLen)
    // BOM UTF-16
    if (sample.length >= 2 && sample[0] === 0xff && sample[1] === 0xfe) {
      return { binary: false, encoding: 'utf16le' }
    }
    // 无 BOM UTF-16：前若干字节呈 X 0x00 X 0x00 模式（ASCII 透明）
    if (sample.length >= 4 && sample[1] === 0x00 && sample[3] === 0x00 && sample[0] !== 0x00) {
      let utf16ish = 0
      let total = 0
      const probe = Math.min(sample.length, 512)
      for (let i = 0; i + 1 < probe; i += 2) {
        total++
        if (sample[i + 1] === 0x00) utf16ish++
      }
      if (total > 0 && utf16ish / total > 0.8) {
        return { binary: false, encoding: 'utf16le' }
      }
    }
    // NUL 字节 → 二进制（如 .exe/.png/.zip）
    for (let i = 0; i < sampleLen; i++) {
      if (sample[i] === 0x00) return { binary: true, encoding: 'utf8' }
    }
    return { binary: false, encoding: 'utf8' }
  }

  // confineRead（含敏感目录/UNC 判定）已抽至 ipc-helpers/security.ts

  // 流式读取指定行范围（仅收集 offset..offset+limit-1 行，不整文件载入），
  // 同时统计总行数（继续读到文件末尾计数，但不保留多余行内容）。
  function readFileLinesStream(filePath: string, encoding: 'utf16le' | 'utf8', offset: number, limit: number): Promise<{ lines: string[]; totalLines: number }> {
    const out: string[] = []
    const wantStart = Math.max(1, offset)
    const wantEnd = wantStart + limit - 1
    const rl = readline.createInterface({
      input: createReadStream(filePath, { encoding: encoding === 'utf16le' ? 'utf16le' : 'utf8' }),
      crlfDelay: Infinity
    })
    let lineNo = 0
    return new Promise<{ lines: string[]; totalLines: number }>((resolve, reject) => {
      rl.on('line', (line: string) => {
        lineNo++
        // 只收集所需行，但不提前 close：继续读到末尾才能拿到真实总行数
        // （提前 close 会把 totalLines 截到 wantEnd+1，头部 “of N” 与 offset 越界判断都会失真）
        if (lineNo >= wantStart && lineNo <= wantEnd) out.push(line)
      })
      rl.on('close', () => resolve({ lines: out, totalLines: lineNo }))
      rl.on('error', (e: Error) => reject(e))
    })
  }

  // 大文件专用：只读头部若干字节做二进制/编码嗅探（与 readFileContent 返回形状一致，content 恒空）。
  // 避免 >32MiB 文件被完整同步读入内存、嗅探完随即丢弃再流式重读。
  function readFileHead(filePath: string, bytes: number): { content: string; encoding: string; fileExists: boolean; binary?: boolean } {
    const headEngine = getNativeIndexEngine()
    if (headEngine?.readFileHead) {
      let r: import('./native/indexEngine').NativeReadHeadResult | null = null
      try { r = headEngine.readFileHead(filePath, bytes) } catch (err) {
        console.warn('[file] 原生头部嗅探失败，回退 JS 实现：', err)
        recordNativeFallback('readFileHead', 'NATIVE_ERROR')
      }
      if (r && !r.fallback) {
        if (r.error) throw new Error(r.error)
        return { content: '', encoding: r.encoding, fileExists: r.fileExists, ...(r.binary ? { binary: true } : {}) }
      }
      if (r?.fallback) recordNativeFallback('readFileHead', 'UNSUPPORTED_INPUT')
    } else {
      recordNativeFallback('readFileHead', 'ENGINE_UNAVAILABLE')
    }
    let fd: number | null = null
    try {
      fd = openSync(filePath, 'r')
      const buf = Buffer.alloc(bytes)
      const n = readSync(fd, buf, 0, bytes, 0)
      const { binary, encoding } = analyzeBuffer(buf.subarray(0, n))
      return { content: '', encoding, fileExists: true, binary }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { content: '', encoding: 'utf8', fileExists: false }
      throw e
    } finally {
      if (fd !== null) closeSync(fd)
    }
  }

  function readFileContent(filePath: string): { content: string; encoding: string; fileExists: boolean; binary?: boolean } {
    const contentEngine = getNativeIndexEngine()
    if (contentEngine?.readFileContent) {
      let r: import('./native/indexEngine').NativeReadContentResult | null = null
      try { r = contentEngine.readFileContent(filePath) } catch (err) {
        console.warn('[file] 原生读取失败，回退 JS 实现：', err)
        recordNativeFallback('readFileContent', 'NATIVE_ERROR')
      }
      if (r && !r.fallback) {
        if (r.error) throw new Error(r.error)
        return { content: r.content, encoding: r.encoding, fileExists: r.fileExists, ...(r.binary ? { binary: true } : {}) }
      }
      if (r?.fallback) recordNativeFallback('readFileContent', 'UNSUPPORTED_INPUT')
    } else {
      recordNativeFallback('readFileContent', 'ENGINE_UNAVAILABLE')
    }
    try {
      const buf = readFileSync(filePath)
      const { binary, encoding } = analyzeBuffer(buf)
      if (binary) return { content: '', encoding: 'utf8', fileExists: true, binary: true }
      const content = buf.toString(encoding as BufferEncoding).replaceAll('\r\n', '\n')
      return { content, encoding, fileExists: true }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        return { content: '', encoding: 'utf8', fileExists: false }
      }
      throw e
    }
  }

  // 文件内容快照（hash+mtime+size）：Read/Write 完整读取后记录，
  // 作为后续一致性比对的基准（edit 链路已移除，记录逻辑保留供 Read/Write 使用）。
  interface FileSnapshot { mtimeMs: number; size: number; hash?: string }
  const fileSnapshots = new Map<string, FileSnapshot>()
  const SNAPSHOT_HASH_MAX = 5 * 1024 * 1024 // 仅对 <=5MB 文件算内容 hash，超出退回 mtime+size
  function computeFileSnapshot(fp: string): FileSnapshot | null {
    try {
      const st = statSync(fp)
      const snap: FileSnapshot = { mtimeMs: st.mtimeMs, size: st.size }
      if (st.size <= SNAPSHOT_HASH_MAX) {
        try { snap.hash = createHash('sha1').update(readFileSync(fp)).digest('hex') } catch { /* 忽略，退回 mtime */ }
      }
      return snap
    } catch { return null }
  }
  function recordFileSnapshot(fp: string): void { const s = computeFileSnapshot(fp); if (s) fileSnapshots.set(fp, s) }

  /** 用 ~4 chars/token 估算 token 数 */
  function estimateTokens(text: string): number {
    return Math.ceil(text.length / CHARS_PER_TOKEN)
  }

  /** 格式化行号：每 10 行显示一次行号，其余用 ":" 占位 */
  function formatLines(lines: string[], startLine: number): string {
    return lines.map((line, i) => {
      const lineNum = startLine + i
      if (lineNum % 10 === 1 || lineNum === startLine || i === lines.length - 1) {
        return `${lineNum}: ${line}`
      }
      return `: ${line}`
    }).join('\n')
  }

  const handleReadFile = async (filePath: string, opts?: { maxBytes?: number; offset?: number; limit?: number; raw?: boolean }): Promise<{
    success: boolean
    content?: string
    lines?: number
    totalLines?: number
    startLine?: number
    truncated?: boolean
    error?: string
    errorType?: string
    fileSize?: number
    /** 文件修改时间（预览保存前的「外部是否改过」比对基准；statSync 已算过，零额外开销） */
    mtimeMs?: number
    suggestedCommand?: string
  }> => {
    try {
      filePath = resolveAgentPath(filePath)
      filePath = redirectToWorkspaceIfMissing(filePath)

      // 显式沙箱：拒绝读取禁止目录（借鉴 DeepSeek-Reasonix 的 confineRead / forbidRoots）
      if (confineRead(filePath)) {
        return { success: false, error: `权限不足，禁止读取受保护的系统目录：${filePath}`, errorType: 'PermissionDenied' }
      }
      // 敏感文件名（.env/id_rsa/*.pem 等）：目录不命中黑名单也拒绝盲读
      if (isSensitiveName(basename(filePath))) {
        return { success: false, error: `禁止读取凭证/敏感文件：${filePath}`, errorType: 'PermissionDenied' }
      }

      // 结构化错误：检查路径是否存在、是否为目录、权限等
      let fileStat: import('fs').Stats
      try {
        fileStat = statSync(filePath)
        if (fileStat.isDirectory()) {
          return { success: false, error: `路径是目录，无法作为文件读取。请使用 ListDir 工具列出其内容，或读取其中的具体文件：${filePath}`, errorType: 'IsADirectory' }
        }
      } catch (e) {
        const err = e as NodeJS.ErrnoException
        if (err.code === 'ENOENT') {
          return { success: false, error: `文件不存在：${filePath}`, errorType: 'FileNotFound' }
        }
        if (err.code === 'EACCES' || err.code === 'EPERM') {
          return { success: false, error: `权限不足，无法读取：${filePath}`, errorType: 'PermissionDenied' }
        }
        throw e
      }

      const fileSize = fileStat.size
      if (fileSize > MAX_FILE_SIZE) {
        return {
          success: false,
          error: `文件过大（${(fileSize / 1024 / 1024).toFixed(1)} MiB），最大允许读取 1 GiB`,
          errorType: 'FileTooLarge',
          fileSize
        }
      }

      // 仅「完整读取」（模型 Read 工具无 maxBytes）才更新内容快照作为一致性基准；
      // 带 maxBytes 的部分/预览读取（UI 预览）不刷新快照，避免覆盖完整读取建立的基准。
      if (!(opts?.maxBytes && opts.maxBytes > 0)) recordFileSnapshot(filePath)

      // 预览场景（UI 文件浏览器）：仅读取前 maxBytes 字节
      const maxBytes = opts?.maxBytes ?? 0
      const previewLarge = maxBytes > 0 && fileSize > maxBytes
      let content: string
      let totalLines = 0
      // 流式路径标记：行范围已在 readFileLinesStream 内截取，下方不得再按 offset 二次切片
      let streamed = false
      if (previewLarge) {
        const fh = await fsPromises.open(filePath, 'r')
        try {
          const buf = Buffer.alloc(maxBytes)
          const { bytesRead } = await fh.read(buf, 0, maxBytes, 0)
          content = buf.slice(0, bytesRead).toString('utf-8')
        } finally {
          await fh.close()
        }
        content = content.replace(/[\uD800-\uDBFF]$/u, '')
        totalLines = content.split('\n').length
      } else {
        // 大文件只嗅探头部（readFileContent 会把整个文件读入内存）
        const r = fileSize > STREAM_READ_THRESHOLD ? readFileHead(filePath, 64 * 1024) : readFileContent(filePath)
        if (!r.fileExists) {
          return { success: false, error: `文件不存在：${filePath}`, errorType: 'FileNotFound' }
        }
        // 二进制文件早拒（借鉴 DeepSeek-Reasonix 的 NUL 检测），避免乱码 token 污染上下文
        if (r.binary) {
          return {
            success: false,
            error: `文件为二进制文件（检测到 NUL 字节），read_file 不展示其内容。如需查看，请使用 Bash 的 hexdump 或 base64 命令：${filePath}`,
            errorType: 'BinaryFile',
            fileSize
          }
        }
        // 大文件（> 阈值）采用流式读取，仅取所需行，不整文件载入内存（借鉴 Reasonix 的流式 scan）
        if (fileSize > STREAM_READ_THRESHOLD) {
          const enc = (r.encoding === 'utf16le' ? 'utf16le' : 'utf8') as 'utf16le' | 'utf8'
          let offsetForStream = opts?.offset ?? 1
          // 负 offset（从末尾数）需先知道总行数：先做一遍只计数、不收集的扫描
          if (offsetForStream < 0) {
            const counted = await readFileLinesStream(filePath, enc, 1, 0)
            offsetForStream = Math.max(1, counted.totalLines + offsetForStream + 1)
          }
          const limitForStream = opts?.limit ?? DEFAULT_READ_LINES
          const streamedRes = await readFileLinesStream(filePath, enc, offsetForStream, limitForStream)
          content = streamedRes.lines.join('\n')
          totalLines = streamedRes.totalLines
          streamed = true
        } else {
          content = r.content
          totalLines = content.split('\n').length
        }
      }

      // offset/limit 行级分片
      let offset = opts?.offset ?? 1
      const limit = opts?.limit ?? DEFAULT_READ_LINES

      if (offset < 0) {
        offset = Math.max(1, totalLines + offset + 1)
      }
      // 起始行超出文件末尾：结构化报错。原先静默钳到末行只返回最后一行，
      // 模型无从察觉行号已过期（文件被改短），只会拿到一行对不上的内容。
      if (offset > totalLines) {
        return {
          success: false,
          error: `起始行 ${offset} 超出文件总行数 ${totalLines}（文件可能已被修改、行号已过期），请从第 1 行重读或用 Grep 重新定位：${filePath}`,
          errorType: 'OffsetBeyondEof',
          fileSize,
          totalLines
        }
      }
      offset = Math.max(1, offset)

      // 流式路径已按 offset/limit 取好行（content 即所选行）；非流式路径在此切片
      let selectedLines: string[]
      if (streamed) {
        selectedLines = content.split('\n')
      } else {
        const allLines = content.split('\n')
        const endLine = limit > 0 ? Math.min(offset + limit - 1, totalLines) : totalLines
        selectedLines = allLines.slice(offset - 1, endLine)
      }
      const slicedContent = selectedLines.join('\n')

      // Token 预算预估：超限则引导使用 Grep。raw=true 是 UI 预览专用（不带行号、不进模型
      // 上下文），这个预算守卫只针对模型读取——UI 侧自带 maxBytes 上限，这里放行，
      // 否则 128KB 以上的密集文本预览会被误判 FileTooLarge（25k token ≈ 100KB 文本）。
      const estimatedTokens = opts?.raw ? 0 : estimateTokens(slicedContent)
      if (estimatedTokens > MAX_READ_TOKENS) {
        return {
          success: false,
          error: `内容过多（约 ${estimatedTokens} tokens，超出 ${MAX_READ_TOKENS} token 预算），`
            + `请缩小 offset/limit 范围，或使用 Grep 按关键字搜索`,
          errorType: 'FileTooLarge',
          fileSize,
          suggestedCommand: `grep(pattern, path: "${filePath}")`
        }
      }

      // 格式化行号：每 10 行显示一次行号。
      // raw=true 时跳过行号前缀，返回纯净原文——供 UI 文件预览（尤其是 Markdown 渲染）
      // 使用，避免 "N: " / ": " 前缀破坏 Markdown 语法（表现为满屏 "::::" 且标题/列表失效）。
      // 工具 Read 结果展示仍走带行号格式（对模型/工具卡片更友好）。
      const formattedContent = opts?.raw ? slicedContent : formatLines(selectedLines, offset)

      return {
        success: true,
        content: formattedContent,
        lines: selectedLines.length,
        totalLines,
        startLine: offset,
        truncated: previewLarge,
        fileSize,
        mtimeMs: fileStat.mtimeMs
      }
    } catch (e) {
      return { success: false, error: `读取失败：${e instanceof Error ? e.message : String(e)}`, errorType: 'FileReadError' }
    }
  }
  ipcInternal.handleReadFile = handleReadFile
  ipcMain.handle('read-file', (_e, filePath, opts) => handleReadFile(filePath, opts))

  // 读取文件并以 data URL（base64）形式返回，供渲染进程内联本地图片。
  // 预览面板里的 Markdown 可能引用相对路径图片（assets/xxx.png）；dev 模式下渲染进程
  // 是 http://localhost 源，无法加载 file:// 子资源，故把图片内联为 data: URL 以跨源显示。
  const MIME_BY_EXT: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml', ico: 'image/x-icon',
    avif: 'image/avif',
  }
  ipcMain.handle('read-file-base64', async (_e, filePath: string, opts?: { maxBytes?: number }): Promise<{ success: boolean; dataUrl?: string; error?: string; fileSize?: number }> => {
    try {
      filePath = resolveAgentPath(filePath)
      // 体积守卫：整份读进内存再转 base64，不设限时几十 MB 的图会把内存和主线程一起拖住。
      // 读之前用 statSync 只查元信息，超限直接拒——别等 readFileSync 把字节全搬进来再判。
      if (opts?.maxBytes && opts.maxBytes > 0) {
        try {
          const size = statSync(filePath).size
          if (size > opts.maxBytes) {
            const mb = (n: number) => (n / 1024 / 1024).toFixed(1)
            return { success: false, error: `文件过大（${mb(size)} MB），超过内联上限 ${mb(opts.maxBytes)} MB`, fileSize: size }
          }
        } catch { /* stat 失败留给下面的 readFileSync 报错 */ }
      }
      const ext = /\.([a-z0-9]+)$/i.exec(filePath)
      const mime = ext ? (MIME_BY_EXT[ext[1]!.toLowerCase()] ?? 'application/octet-stream') : 'application/octet-stream'
      const buf = readFileSync(filePath)
      const base64 = buf.toString('base64')
      return { success: true, dataUrl: `data:${mime};base64,${base64}` }
    } catch (e) {
      return { success: false, error: `读取失败：${e instanceof Error ? e.message : String(e)}` }
    }
  })

  // ── view_image 工具用：读一张工作区图片并交给 pi 作为图片块回灌 ──
  // 与 read-file-base64 的区别：① 只放行图片，且用 magic bytes 再验一次（不能只信扩展名，
  // 否则 Read 一个改名成 .png 的文本也会被当图片塞给模型）；② 强制工作区边界（与 Read/Write
  // 同一套 isSafePath 判定）；③ 限制单张大小 —— 本地模型上下文只有 4k~32k，一张几 MB 的图
  // 光是视觉 token 就能把窗口吃光。
  const IMAGE_MAX_BYTES = 8 * 1024 * 1024
  const IMAGE_MAGIC: Array<{ mime: string; test: (b: Buffer) => boolean }> = [
    { mime: 'image/png', test: b => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
    { mime: 'image/jpeg', test: b => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
    { mime: 'image/gif', test: b => b.length > 6 && b.subarray(0, 3).toString('latin1') === 'GIF' },
    { mime: 'image/webp', test: b => b.length > 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
    { mime: 'image/bmp', test: b => b.length > 2 && b[0] === 0x42 && b[1] === 0x4d },
  ]
  ipcInternal.handleReadImage = (raw: string) => {
    if (!agentWorkspaceRoot) return { ok: false as const, error: '尚未确定 agent 工作区目录' }
    const p = redirectToWorkspaceIfMissing(resolveAgentPath(String(raw ?? '')))
    if (!p) return { ok: false as const, error: 'file_path 不能为空' }
    if (!isSafePath(agentWorkspaceRoot, p)) return { ok: false as const, error: '路径超出当前工作区范围' }
    if (!existsSync(p)) return { ok: false as const, error: `文件不存在：${basename(p)}` }
    let buf: Buffer
    try {
      buf = readFileSync(p)
    } catch (e) {
      return { ok: false as const, error: `读取失败：${e instanceof Error ? e.message : String(e)}` }
    }
    if (buf.byteLength > IMAGE_MAX_BYTES) {
      return { ok: false as const, error: `图片 ${(buf.byteLength / 1024 / 1024).toFixed(1)}MB 超过 ${IMAGE_MAX_BYTES / 1024 / 1024}MB 上限，请先压缩或裁剪后再看` }
    }
    const hit = IMAGE_MAGIC.find(m => m.test(buf))
    if (!hit) {
      return { ok: false as const, error: `不是可识别的图片（只支持 png / jpg / gif / webp / bmp）：${basename(p)}` }
    }
    return { ok: true as const, base64: buf.toString('base64'), mimeType: hit.mime, bytes: buf.byteLength, path: p }
  }
  // 渲染层那条通道（legacy 路径）走同一个实现
  ipcMain.handle('read-image', (_e, filePath: string) => ipcInternal.handleReadImage!(filePath))
  // Bob 3D 工具：主进程执行（backend/bob/<版本>/ 主程序 + 工作区沙箱）
  ipcInternal.handleBobSpec = (topic) => bobSpec(join(BACKEND_DIR, 'bob'), topic)
  ipcInternal.handleBobEval = (workspaceDir, input) => bobEval(join(BACKEND_DIR, 'bob'), workspaceDir, input)
  ipcInternal.handleBobRender = async (workspaceDir, input) => {
    const r = await bobRender(join(BACKEND_DIR, 'bob'), workspaceDir, input)
    // 渲染成功且拿到 PNG：存成聊天图片引用，工具结果改成含 imageId 的 JSON，渲染层工具卡据此展示图片
    if (r.ok && r.imageBase64) {
      try {
        const png = Buffer.from(r.imageBase64, 'base64')
        const saved = ipcInternal.handleSaveBrowserScreenshot?.(png)
        if (saved?.ref) {
          return {
            ok: true,
            text: JSON.stringify({ ok: true, imageId: saved.ref, note: '渲染图已显示在对话中', report: r.text }),
            imageBase64: r.imageBase64,
          }
        }
      } catch { /* 存图失败退回纯文本结果 */ }
    }
    return r
  }

  // ── 模型自定义 Logo（Agent Code 模型列表）────────────────────────
  // 图片与记录均为运行时用户数据：目录定点在 renderer/public/logos
  // （dev 即项目内该路径，可被渲染进程直接引用），图片本身不进打包产物
  // （electron-builder files 排除 out/renderer/logos），记录存 logos/logos.json
  // （{模板id: 文件名}），与模型来源解耦，不依赖 templates/ 下模板文件。
  const LOGOS_DIR = join(APP_ROOT, 'src/renderer/public', 'logos')
  const LOGOS_MAP_FILE = join(LOGOS_DIR, 'logos.json')
  // 模型能力检测结果持久化（{模板id: {thinking,tools,vision}}），避免每次打开项目重读 GGUF
  const MODEL_CAPS_FILE = join(APP_ROOT, 'model-capabilities.json')
  function readModelCaps(): Record<string, { thinking: boolean; tools: boolean; vision: boolean }> {
    try {
      if (!existsSync(MODEL_CAPS_FILE)) return {}
      const data = JSON.parse(readFileSync(MODEL_CAPS_FILE, 'utf-8'))
      return typeof data === 'object' && data && !Array.isArray(data) ? data : {}
    } catch { return {} }
  }
  function writeModelCaps(map: Record<string, { thinking: boolean; tools: boolean; vision: boolean }>): void {
    writeFileSync(MODEL_CAPS_FILE, JSON.stringify(map, null, 2))
  }
  const LOGO_EXT_RE = /^\.(png|jpe?g|svg|webp)$/i
  // 模板 id 转 logo 文件名主干（去非法字符，保持唯一且可回映射）
  function sanitizeLogoFileBase(id: string): string {
    return String(id ?? '').trim().replace(/[\\/:*?"<>|\r\n\t]+/g, '_').replace(/\s+/g, '_') || 'model'
  }
  function readLogosMap(): Record<string, string> {
    try {
      if (!existsSync(LOGOS_MAP_FILE)) return {}
      const data = JSON.parse(readFileSync(LOGOS_MAP_FILE, 'utf-8'))
      return typeof data === 'object' && data && !Array.isArray(data) ? data : {}
    } catch { return {} }
  }
  function writeLogosMap(map: Record<string, string>): void {
    mkdirSync(LOGOS_DIR, { recursive: true })
    writeFileSync(LOGOS_MAP_FILE, JSON.stringify(map, null, 2))
  }
  // 弹文件选择框 → 复制进 logos/ → 更新映射 → 返回文件名
  ipcMain.handle('set-model-logo', async (event, templateId: string): Promise<{ success: boolean; fileName?: string; error?: string }> => {
    try {
      // 确保目录存在后直接打开 logos 目录，方便用户挑选/管理已有图片
      mkdirSync(LOGOS_DIR, { recursive: true })
      const opts = {
        title: '选择模型 Logo 图片',
        defaultPath: LOGOS_DIR,
        filters: [{ name: '图片文件', extensions: ['png', 'jpg', 'jpeg', 'svg', 'webp'] }],
        properties: ['openFile' as const]
      }
      // 挂到发起窗口上：无父窗口的对话框在部分 Windows 环境下会被主窗口盖住，
      // 表现为「点了没反应」；有父窗口就是窗口模态，必定浮在前面
      const win = BrowserWindow.fromWebContents(event.sender)
      const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
      if (r.canceled || r.filePaths.length === 0) return { success: false, error: '已取消' }
      const src = r.filePaths[0]!
      const ext = extname(src).toLowerCase()
      if (!LOGO_EXT_RE.test(ext)) return { success: false, error: '仅支持 png/jpg/svg/webp 图片' }
      // 选中的就是 logos/ 目录内已有图片 → 直接复用原文件（不复制，避免目录里出现重复图片）
      const inLogosDir = resolve(dirname(src)) === resolve(LOGOS_DIR)
      const fileName = inLogosDir ? basename(src) : `${sanitizeLogoFileBase(String(templateId))}${ext}`
      const map = readLogosMap()
      // 换图时保留旧文件：同一个图片可能被别的卡片复用，删掉会连带弄坏它们
      if (!inLogosDir) writeFileSync(join(LOGOS_DIR, fileName), readFileSync(src))
      map[String(templateId)] = fileName
      writeLogosMap(map)
      return { success: true, fileName }
    } catch (err) { return { success: false, error: err instanceof Error ? err.message : String(err) } }
  })
  // 全量 Logo 映射（渲染端打开列表时拉取，按模板 id 匹配）
  ipcMain.handle('get-model-logos', (): Record<string, string> => readLogosMap())
  // 按文件名读 logos/ 下图片为 data URL（渲染端展示用）
  ipcMain.handle('get-model-logo-image', (_e, fileName: string): Promise<{ success: boolean; dataUrl?: string; error?: string }> => {
    try {
      const fp = join(LOGOS_DIR, basename(String(fileName ?? '')))
      if (!isSafePath(LOGOS_DIR, fp) || !existsSync(fp)) return Promise.resolve({ success: false, error: 'Logo 不存在' })
      const ext = /\.([a-z0-9]+)$/i.exec(fp)
      const mime = ext ? (MIME_BY_EXT[ext[1]!.toLowerCase()] ?? 'application/octet-stream') : 'application/octet-stream'
      return Promise.resolve({ success: true, dataUrl: `data:${mime};base64,${readFileSync(fp).toString('base64')}` })
    } catch (err) { return Promise.resolve({ success: false, error: err instanceof Error ? err.message : String(err) }) }
  })
  // 只解除关联，保留图片文件（logos/ 是用户图库，同一张图可能被其他卡片复用）
  ipcMain.handle('remove-model-logo', (_e, templateId: string): Promise<{ success: boolean; error?: string }> => {
    try {
      const map = readLogosMap()
      delete map[String(templateId)]
      writeLogosMap(map)
      return Promise.resolve({ success: true })
    } catch (err) { return Promise.resolve({ success: false, error: err instanceof Error ? err.message : String(err) }) }
  })
  // ── 界面背景图（整窗背景）────────────────────────────────────────
  // 与上面 logos 同一套路：目录定点在 APP_ROOT 下的 src/renderer/public/backgrounds
  // （目录本身入库、图片由 .gitignore 排除），打包后 APP_ROOT 是 userData，图片又被
  // electron-builder 排除出产物，所以渲染端一律按「文件名」请主进程回读字节。
  // 目录就是图库：用户可以攒多张，在「设置 › 界面背景」里点选切换。
  const BACKGROUNDS_DIR = join(APP_ROOT, 'src/renderer/public', 'backgrounds')
  const BG_EXT_RE = /^\.(png|jpe?g|webp|gif|avif)$/i
  // 库里挑一张的公共校验：只认目录内的纯文件名，路径穿越挡掉
  function bgPathOf(fileName: string): string | null {
    const fp = join(BACKGROUNDS_DIR, basename(String(fileName ?? '')))
    return isSafePath(BACKGROUNDS_DIR, fp) && existsSync(fp) ? fp : null
  }

  // 目录真实位置：dev 在项目里，打包后在 userData 下，设置页要显示这个路径
  ipcMain.handle('get-backgrounds-dir', (): string => {
    try { mkdirSync(BACKGROUNDS_DIR, { recursive: true }) } catch { /* 打不开目录也让界面照常显示路径 */ }
    return BACKGROUNDS_DIR
  })

  // 「打开背景目录」走这条，不走通用的 open-folder：那条带目录白名单
  // （只放行模型/后端/会话等），背景目录不在名单里会被静默 return。
  // 路径由主进程自己拼，渲染端不传参，也就没有越权面。
  ipcMain.handle('open-backgrounds-dir', async (): Promise<{ success: boolean; error?: string }> => {
    try {
      mkdirSync(BACKGROUNDS_DIR, { recursive: true })
      const err = await shell.openPath(BACKGROUNDS_DIR)
      return err ? { success: false, error: err } : { success: true }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  // 删掉库里的一张图（设置页缩略图上的 ×，点一下就走，不弹确认）。
  // 只认背景目录内的纯文件名，跟回读那条共用 bgPathOf，越界与不存在都直接拒。
  // 先丢回收站：没有确认框兜底，误点还能捞回来；系统不支持回收站才真删。
  ipcMain.handle('delete-background', async (_e, fileName: string): Promise<{ success: boolean; error?: string }> => {
    const fp = bgPathOf(fileName)
    if (!fp) return { success: false, error: '背景图不存在' }
    try {
      await shell.trashItem(fp)
      return { success: true }
    } catch {
      // 回收站不是哪里都有（网络盘、U 盘），那时退回真删
      try { unlinkSync(fp); return { success: true } }
      catch (e2) { return { success: false, error: e2 instanceof Error ? e2.message : String(e2) } }
    }
  })

  ipcMain.handle('list-backgrounds', (): string[] => {
    try {
      mkdirSync(BACKGROUNDS_DIR, { recursive: true })
      return readdirSync(BACKGROUNDS_DIR)
        .filter(f => BG_EXT_RE.test(extname(f)))
        .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'))
    } catch { return [] }
  })

  // 选图 → 不在背景目录内就复制进去（同名自动加序号，不顶掉库里已有的图）→ 返回文件名
  ipcMain.handle('import-background', async (): Promise<{ success: boolean; fileName?: string; error?: string }> => {
    try {
      mkdirSync(BACKGROUNDS_DIR, { recursive: true })
      const r = await dialog.showOpenDialog({
        title: '选择背景图片',
        defaultPath: BACKGROUNDS_DIR,
        filters: [{ name: '图片文件', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif'] }],
        properties: ['openFile']
      })
      if (r.canceled || r.filePaths.length === 0) return { success: false, error: '已取消' }
      const src = r.filePaths[0]!
      const ext = extname(src).toLowerCase()
      if (!BG_EXT_RE.test(ext)) return { success: false, error: '仅支持 png/jpg/jpeg/webp/gif/avif 图片' }
      if (resolve(dirname(src)) === resolve(BACKGROUNDS_DIR)) return { success: true, fileName: basename(src) }
      const stem = basename(src, extname(src)).replace(/[\\/:*?"<>|\r\n\t]+/g, '_').trim() || 'background'
      let fileName = `${stem}${ext}`
      let n = 2
      while (existsSync(join(BACKGROUNDS_DIR, fileName))) fileName = `${stem}-${n++}${ext}`
      const dst = join(BACKGROUNDS_DIR, fileName)
      if (!isSafePath(BACKGROUNDS_DIR, dst)) return { success: false, error: '背景目录路径非法' }
      writeFileSync(dst, readFileSync(src))
      return { success: true, fileName }
    } catch (err) { return { success: false, error: err instanceof Error ? err.message : String(err) } }
  })

  // 原图 → data URL（铺整窗背景用；CSP 的 img-src 已放行 data:）
  ipcMain.handle('get-background-image', (_e, fileName: string): Promise<{ success: boolean; dataUrl?: string; error?: string }> => {
    try {
      const fp = bgPathOf(fileName)
      if (!fp) return Promise.resolve({ success: false, error: '背景图不存在' })
      const ext = /\.([a-z0-9]+)$/i.exec(fp)
      const mime = ext ? (MIME_BY_EXT[ext[1]!.toLowerCase()] ?? 'application/octet-stream') : 'application/octet-stream'
      return Promise.resolve({ success: true, dataUrl: `data:${mime};base64,${readFileSync(fp).toString('base64')}` })
    } catch (err) { return Promise.resolve({ success: false, error: err instanceof Error ? err.message : String(err) }) }
  })

  // 缩略图：设置页一次列出整库，直接回读原图会几十 MB 走 IPC，用 nativeImage 压到 240 宽
  ipcMain.handle('get-background-thumb', async (_e, fileName: string): Promise<{ success: boolean; dataUrl?: string; error?: string }> => {
    try {
      const fp = bgPathOf(fileName)
      if (!fp) return { success: false, error: '背景图不存在' }
      const img = nativeImage.createFromPath(fp)
      if (img.isEmpty()) return { success: false, error: '图片无法解码（格式可能不受支持）' }
      const size = img.getSize()
      return { success: true, dataUrl: (size.width > 240 ? img.resize({ width: 240 }) : img).toDataURL() }
    } catch (err) { return { success: false, error: err instanceof Error ? err.message : String(err) } }
  })

  // 全量能力检测缓存（渲染端启动/打开列表时拉取）
  ipcMain.handle('get-model-capabilities', (): Record<string, { thinking: boolean; tools: boolean; vision: boolean }> => readModelCaps())
  // 单条写入能力检测缓存（检测成功后合并落盘）
  ipcMain.handle('save-model-capabilities', (_e, templateId: string, caps: { thinking: boolean; tools: boolean; vision: boolean }): void => {
    try {
      const map = readModelCaps()
      map[String(templateId)] = caps
      writeModelCaps(map)
    } catch { /* 缓存失败不影响主流程 */ }
  })

  const handleWriteFile = async (filePath: string, content: string): Promise<{ success: boolean; error?: string }> => {
    try {
      filePath = resolveAgentPath(filePath)
      // SECURITY: 拒绝 UNC 路径防 NTLM 凭据泄露
      if (filePath.startsWith('\\\\') || filePath.startsWith('//')) {
        return { success: false, error: '不支持 UNC 路径' }
      }
      // SECURITY: 写入必须落在工作区/应用范围内，防止模型把文件写到工作区之外
      if (!isAgentPathInScope(resolve(filePath))) {
        return { success: false, error: '写入被拒绝：目标路径不在工作区/应用范围内，请改用工作区内的相对路径。' }
      }
      // 原生 Rust 原子写入：统一编码嗅探（BOM/无 BOM UTF-16LE 均保留）+ 临时文件 rename 覆盖（失败回退直接写）
      const writeEngine = getNativeIndexEngine()
      if (writeEngine?.writeFileAtomic) {
        try {
          const r = writeEngine.writeFileAtomic(filePath, content)
          if (r.success) {
            recordFileSnapshot(filePath)
            return { success: true }
          }
          if (r.errorCode === 'E_PERMISSION_DENIED') return { success: false, error: r.error ?? '不支持 UNC 路径' }
          return { success: false, error: `写入失败：${r.error ?? 'unknown'}` }
        } catch (err) {
          console.warn('[file] 原生写入失败，回退 JS 实现：', err)
          recordNativeFallback('writeFileAtomic', 'NATIVE_ERROR')
        }
      } else {
        recordNativeFallback('writeFileAtomic', 'ENGINE_UNAVAILABLE')
      }
      mkdirSync(dirname(filePath), { recursive: true })
      // 检测原文件编码并保留
      let encoding: string = 'utf8'
      if (existsSync(filePath)) {
        const buf = readFileSync(filePath)
        encoding = detectEncoding(buf)
      }
      await fsPromises.writeFile(filePath, content, encoding as BufferEncoding)
      recordFileSnapshot(filePath)
      return { success: true }
    } catch (e) {
      return { success: false, error: `写入失败：${e instanceof Error ? e.message : String(e)}` }
    }
  }
  ipcInternal.handleWriteFile = handleWriteFile
  ipcMain.handle('write-file', (_e, filePath, content) => handleWriteFile(filePath, content))

  // ── 麦克风录音等：将 base64 编码文件写入系统临时目录专用子目录，返回路径供本地使用 ──
  // 安全：basename 剥离路径成分 + 扩展名白名单 + 专用子目录圈死落点，防渲染层失陷后任意路径写
  const TEMP_AUDIO_DIR = join(tmpdir(), 'llama-studio-tmp')
  const TEMP_FILE_EXTS = new Set(['.wav', '.mp3', '.webm', '.ogg', '.m4a', '.txt'])
  ipcMain.handle('write-temp-file', async (_e, fileName: string, base64: string) => {
    try {
      const base = basename(String(fileName || ''))
      const ext = extname(base).toLowerCase()
      if (!base || !TEMP_FILE_EXTS.has(ext)) return { success: false, error: `不支持的临时文件名/扩展名：${fileName}` }
      mkdirSync(TEMP_AUDIO_DIR, { recursive: true })
      const fp = join(TEMP_AUDIO_DIR, base)
      await fsPromises.writeFile(fp, Buffer.from(String(base64 || ''), 'base64'))
      return { success: true, path: fp }
    } catch (e) {
      return { success: false, error: `写入临时文件失败：${e instanceof Error ? e.message : String(e)}` }
    }
  })
    // 启动清理：删除专用临时目录中超过 24h 的遗留文件（历史版本/崩溃残留均无清理路径）
    ; (async () => {
      try {
        for (const f of readdirSync(TEMP_AUDIO_DIR)) {
          const fp = join(TEMP_AUDIO_DIR, f)
          try {
            if (Date.now() - statSync(fp).mtimeMs > 24 * 3600 * 1000) void fsPromises.unlink(fp)
          } catch { /* 忽略单个文件 */ }
        }
      } catch { /* 目录不存在则忽略 */ }
    })()

  // 文件元信息（mtime/size，无内容读取）：供 renderer Read 工具缓存做新鲜度校验
  ipcMain.handle('stat-file', (_e, filePath: string) => {
    try {
      const p = resolveAgentPath(filePath)
      if (confineRead(p)) return null
      const st = statSync(p)
      return { mtimeMs: st.mtimeMs, size: st.size }
    } catch { return null }
  })

  // ── Agent Code: glob / grep ──
  const handleGlob = async (opts: { pattern: string; path: string; limit?: number }): Promise<{ success: boolean; filenames?: string[]; numFiles?: number; truncated?: boolean; timedOut?: boolean; error?: string }> => {
    try {
      if (!opts || !opts.path) return { success: false, error: '缺少搜索目录' }
      opts.path = resolveAgentPath(opts.path)
      if (opts.path.startsWith('\\\\') || opts.path.startsWith('//')) return { success: false, error: '不支持 UNC 路径' }
      if (confineRead(opts.path)) return { success: false, error: '不允许访问系统/敏感目录' }
      if (!existsSync(opts.path)) return { success: false, error: '目录不存在' }
      const limit = Math.max(1, Math.min(opts.limit ?? 100, 2000))
      // 遍历预算超时（借鉴 DeepSeek-Reasonix glob 的 ctx 可取消）：超大 monorepo 搜 ** 时，
      // 同步递归 walk 会独占事件循环，setTimeout 回调根本没机会执行，故改用
      // Date.now() 截止时间在循环内主动比较——超时后停止继续遍历，
      // 保留已收集结果并返回 timedOut，避免主进程长时间阻塞。
      const GLOB_TIMEOUT_MS = 10_000
      const globDeadline = Date.now() + GLOB_TIMEOUT_MS
      let timedOut = false
      const checkGlobTimeout = (): boolean => {
        if (!timedOut && Date.now() > globDeadline) timedOut = true
        return timedOut
      }
      // 敏感文件过滤：与 grep 共用同一份 isSensitiveName 名单（见下方定义），
      // 避免两处名单各自维护时漂移。
      // 简单文件名回退（借鉴 DeepSeek-Reasonix glob 的 bare-filename fallback）：
      // 模型常只给 "*.ts" / "foo.ts" 这类不含路径分隔符的 pattern，却希望搜到全树任意层级的文件。
      // 由于 globToRegExp 用 [^/]* 匹配 *（不跨 /），裸 "*.ts" 只能命中搜索根直接下层。
      // 这里对「不含路径分隔符且非显式 ** 递归」的 pattern 自动改写为 "**/<pattern>"，
      // 使正则可跨目录深度匹配（等价于在整棵树中查找该文件名）。
      let effectivePattern = opts.pattern
      const hasSep = opts.pattern.includes('/') || opts.pattern.includes('\\')
      const isExplicitRecursive = opts.pattern.includes('**')
      if (!hasSep && !isExplicitRecursive) {
        effectivePattern = '**/' + opts.pattern
      }
      // 原生 Rust 遍历/匹配（libuv 线程池异步，不阻塞主进程）；不可用/失败回退下方 JS 实现
      const nativeGlob = getNativeIndexEngine()
      if (nativeGlob?.globSearch) {
        try {
          const r = await nativeGlob.globSearch({ root: opts.path, pattern: effectivePattern, limit, timeoutMs: GLOB_TIMEOUT_MS })
          if (r && !r.fallback) {
            if (!r.success) return { success: false, error: r.error ?? r.errorCode ?? '搜索失败' }
            return {
              success: true,
              filenames: r.filenames ?? [],
              numFiles: r.numFiles ?? 0,
              truncated: r.truncated === true,
              timedOut: r.timedOut === true
            }
          }
          recordNativeFallback('glob', r?.fallback ? 'UNSUPPORTED_INPUT' : 'NATIVE_ERROR')
        } catch (err) {
          console.warn('[glob] 原生执行失败，回退 JS 实现：', err)
          recordNativeFallback('glob', 'NATIVE_ERROR')
        }
      } else {
        recordNativeFallback('glob', 'ENGINE_UNAVAILABLE')
      }
      const re = globToRegExp(effectivePattern)
      const giPatterns = loadGitignorePatterns(opts.path)
      const found: string[] = []
      const walk = (dir: string) => {
        if (checkGlobTimeout() || found.length >= limit) return
        let entries: any[]
        try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
        for (const e of entries) {
          if (checkGlobTimeout() || found.length >= limit) return
          const full = join(dir, e.name)
          const rel = relative(opts.path, full).split('\\').join('/')
          if (isGitignored(rel, giPatterns)) continue
          if (e.isDirectory()) {
            if (GLOB_GREP_IGNORE_DIRS.has(e.name)) continue
            walk(full)
          } else if (e.isFile()) {
            if (re.test(rel) && !isSensitiveName(e.name)) found.push(full)
          }
        }
      }
      // path 既可为目录，也可为单个文件；为文件时若匹配模式则直接返回该文件
      const rootStat = statSync(opts.path)
      if (rootStat.isFile()) {
        if (re.test(basename(opts.path)) && !isSensitiveName(basename(opts.path))) found.push(opts.path)
      } else {
        walk(opts.path)
      }
      found.sort()
      const truncated = found.length >= limit
      return { success: true, filenames: found, numFiles: found.length, truncated, timedOut }
    } catch (e) {
      return { success: false, error: `搜索失败：${e instanceof Error ? e.message : String(e)}` }
    }
  }
  ipcInternal.handleGlob = handleGlob
  ipcMain.handle('glob', (_e, opts) => handleGlob(opts))

  const handleListDir = async (dirPath: string): Promise<{
    success: boolean
    entries?: { name: string; isDir: boolean; fileCount: number; size?: number }[]
    truncated?: boolean
    total?: number
    error?: string
  }> => {
    try {
      if (!dirPath) return { success: false, error: '缺少路径' }
      const resolved = resolve(redirectToWorkspaceIfMissing(resolveAgentPath(dirPath)))
      if (resolved.startsWith('\\\\') || resolved.startsWith('//')) return { success: false, error: '不支持 UNC 路径' }
      if (confineRead(resolved)) return { success: false, error: '不允许访问系统/敏感目录' }
      if (!existsSync(resolved)) return { success: false, error: '目录不存在' }
      const stat = statSync(resolved)
      if (!stat.isDirectory()) return { success: false, error: '路径不是目录' }
      let children: { name: string; isDir: boolean; fileCount: number; size?: number }[]
      const nativeFs = getNativeIndexEngine()
      let nativeEntries: { name: string; isDir: boolean; fileCount: number; size?: number | null }[] | null = null
      if (nativeFs?.listDir) {
        try {
          const r = await nativeFs.listDir(resolved)
          if (r && !r.fallback) {
            if (!r.success) return { success: false, error: r.error ?? r.errorCode ?? '列出目录失败' }
            nativeEntries = r.entries ?? []
          } else {
            recordNativeFallback('listDir', r?.fallback ? 'UNSUPPORTED_INPUT' : 'NATIVE_ERROR')
          }
        } catch (err) {
          console.warn('[listDir] 原生执行失败，回退 JS 实现：', err)
          recordNativeFallback('listDir', 'NATIVE_ERROR')
          nativeEntries = null
        }
      } else {
        recordNativeFallback('listDir', 'ENGINE_UNAVAILABLE')
      }
      if (nativeEntries) {
        children = nativeEntries.map(e => ({ name: e.name, isDir: e.isDir, fileCount: e.fileCount, size: e.size ?? undefined }))
      } else {
        const entries = readdirSync(resolved, { withFileTypes: true })
        // 默认排除：版本控制/依赖/构建产物等无分析价值的重目录与隐藏文件（兜底），
        // 并叠加项目 .gitignore 的忽略项（gitignore 单一真源，参考 grok-build）。
        const LISTDIR_IGNORE = new Set(['.git', 'node_modules', '__pycache__', 'dist', 'build', '.next', '.idea', '.vscode', 'target', 'bin', 'obj'])
        const giPatterns = loadGitignorePatterns(resolved)
        children = entries
          .filter(e => {
            if (!(e.isDirectory() || e.isFile())) return false
            if (LISTDIR_IGNORE.has(e.name)) return false
            if (e.name.startsWith('.')) return false
            if (giPatterns.length && isGitignored(e.name, giPatterns)) return false
            return true
          })
          .map(e => {
            const isDir = e.isDirectory()
            let fileCount = 0
            let size: number | undefined
            if (isDir) {
              try { fileCount = readdirSync(join(resolved, e.name)).length } catch { }
            } else {
              try { size = statSync(join(resolved, e.name)).size } catch { }
            }
            return { name: e.name, isDir, fileCount, size }
          })
      }
      children.sort((a, b) => {
        if (a.isDir && !b.isDir) return -1
        if (!a.isDir && b.isDir) return 1
        return a.name.localeCompare(b.name)
      })
      const MAX_ITEMS = 1000
      const truncated = children.length > MAX_ITEMS
      return { success: true, entries: children.slice(0, MAX_ITEMS), truncated, total: children.length }
    } catch (e) {
      return { success: false, error: `列出目录失败：${e instanceof Error ? e.message : String(e)}` }
    }
  }
  ipcInternal.handleListDir = handleListDir
  ipcMain.handle('list-dir', (_e, dirPath) => handleListDir(dirPath))

  const handleGrep = async (opts: { pattern: string; path: string; glob?: string; output_mode?: string; head_limit?: number; '-i'?: boolean; context?: number; '-n'?: boolean; type?: string; timeout_seconds?: number }): Promise<{ success: boolean; content?: string; numFiles?: number; truncated?: boolean; timedOut?: boolean; error?: string }> => {
    // timeout_seconds 可调（借鉴 Reasonix grep 的 timeout_seconds，1-30s 封顶）。
    // 搜索走原生 Rust 内核（libuv 线程池执行，不阻塞主进程）；原生不可用或正则语法不支持时回退 JS 实现。
    const DEFAULT_GREP_TIMEOUT_MS = 20_000
    const reqSec = typeof opts.timeout_seconds === 'number' && opts.timeout_seconds > 0 ? opts.timeout_seconds : 0
    const timeoutMs = reqSec > 0
      ? Math.min(Math.max(reqSec * 1000, 1000), 30_000)
      : DEFAULT_GREP_TIMEOUT_MS
    try {
      if (!opts || !opts.path) return { success: false, error: '缺少搜索目录', timedOut: false }
      opts.path = resolveAgentPath(opts.path)
      if (opts.path.startsWith('\\\\') || opts.path.startsWith('//')) return { success: false, error: '不支持 UNC 路径', timedOut: false }
      if (confineRead(opts.path)) return { success: false, error: '不允许访问系统/敏感目录', timedOut: false }
      if (!existsSync(opts.path)) return { success: false, error: '目录不存在', timedOut: false }
      const mode = (opts.output_mode || 'files_with_matches') as 'content' | 'files_with_matches' | 'count'
      const headLimit = opts.head_limit === undefined ? 250 : opts.head_limit
      const flags = opts['-i'] ? 'i' : ''
      try { new RegExp(opts.pattern, flags) } catch (e) { return { success: false, error: `无效正则：${e instanceof Error ? e.message : String(e)}`, timedOut: false } }
      let globPattern = opts.glob
      if (!globPattern && opts.type && TYPE_GLOB_MAP[opts.type]) globPattern = TYPE_GLOB_MAP[opts.type]
      return await handleGrepCore({
        root: opts.path,
        pattern: opts.pattern,
        ...(globPattern ? { globPattern } : {}),
        outputMode: mode,
        headLimit,
        ignoreCase: !!opts['-i'],
        context: opts.context ?? 0,
        showLineNumbers: opts['-n'] !== false,
        timeoutMs,
        maxBytes: 5 * 1024 * 1024
      })
    } catch (e) {
      return { success: false, error: `搜索失败：${e instanceof Error ? e.message : String(e)}`, timedOut: false }
    }
  }
  ipcInternal.handleGrep = handleGrep
  ipcMain.handle('grep', (_e, opts) => handleGrep(opts))

  // ── Ripgrep 工具执行端：spawn 捆绑的 rg 引擎（@vscode/ripgrep），与 handleGrep（纯 JS 逐文件遍历）并存 ──
  // rg 引擎优势：多线程并行、自动尊重 .gitignore、编码自动检测（UTF-8/GBK/Latin1…），
  // 大仓库全局搜索显著快于 JS 遍历。安全设施与 handleGrep 对齐：resolveAgentPath 路径校验、
  // SENSITIVE_FILES 名单 --glob 排除（rg 会把文件内容带进上下文，密钥类必须剔除）、
  // 超时 kill 取部分结果、head_limit 截断、行内 1000 字符截断。
  function resolveRgPath(): string {
    if (!app.isPackaged) return rgPath
    // 打包后二进制由 electron-builder extraResources 拷至 <resources>/bin/
    const p = join(process.resourcesPath, 'bin', process.platform === 'win32' ? 'rg.exe' : 'rg')
    if (existsSync(p)) return p
    return 'rg' // 最后兜底 PATH
  }
  const handleRipgrep = async (opts: { pattern: string; path: string; glob?: string; output_mode?: string; head_limit?: number; '-i'?: boolean; context?: number; '-n'?: boolean; type?: string; timeout_seconds?: number }): Promise<{ success: boolean; content?: string; numFiles?: number; truncated?: boolean; timedOut?: boolean; error?: string }> => {
    try {
      if (!opts || !opts.pattern) return { success: false, error: '缺少搜索模式' }
      if (!opts.path) return { success: false, error: '缺少搜索目录' }
      const searchPath = resolveAgentPath(opts.path)
      if (searchPath.startsWith('\\\\') || searchPath.startsWith('//')) return { success: false, error: '不支持 UNC 路径' }
      if (confineRead(searchPath)) return { success: false, error: '不允许访问系统/敏感目录' }
      if (!existsSync(searchPath)) return { success: false, error: '目录不存在' }
      const mode = (opts.output_mode || 'files_with_matches') as 'content' | 'files_with_matches' | 'count'
      if (!['content', 'files_with_matches', 'count'].includes(mode)) return { success: false, error: `无效 output_mode：${mode}` }
      // 正则预校验：让模型尽早收到可读的「无效正则」错误，而不是 rg 的英文 stderr
      try { new RegExp(opts.pattern, opts['-i'] ? 'i' : '') } catch (e) { return { success: false, error: `无效正则：${e instanceof Error ? e.message : String(e)}` } }
      const headLimit = opts.head_limit === undefined ? 250 : opts.head_limit
      const maxItems = headLimit === 0 ? Infinity : headLimit
      const reqSec = typeof opts.timeout_seconds === 'number' && opts.timeout_seconds > 0 ? opts.timeout_seconds : 0
      const timeoutMs = reqSec > 0 ? Math.min(Math.max(reqSec * 1000, 1000), 30_000) : 20_000

      const args: string[] = ['--color', 'never', '--no-heading', '--with-filename', '--no-messages']
      for (const p of SENSITIVE_FILES) args.push('--glob', `!${p}`)
      if (opts['-i']) args.push('--ignore-case')
      let globPattern = opts.glob
      if (!globPattern && opts.type && TYPE_GLOB_MAP[opts.type]) globPattern = TYPE_GLOB_MAP[opts.type]
      if (globPattern) args.push('--glob', globPattern)
      if (mode === 'count') args.push('--count-matches')
      else if (mode === 'content') {
        if (opts['-n'] !== false) args.push('--line-number')
        const ctx = opts.context ?? 0
        if (ctx > 0) args.push('-C', String(ctx))
      } else args.push('--files-with-matches')
      args.push('--', opts.pattern, searchPath)

      return await new Promise((resolvePromise) => {
        const child = spawn(resolveRgPath(), args, { windowsHide: true })
        const lines: string[] = []
        let buf = ''
        let truncated = false
        let timedOut = false
        let stopped = false
        const stop = (): void => {
          if (stopped) return
          stopped = true
          try { child.kill() } catch { /* ignore */ }
        }
        const timer = setTimeout(() => { timedOut = true; stop() }, timeoutMs)
        child.stdout.setEncoding('utf-8')
        child.stdout.on('data', (chunk: string) => {
          buf += chunk
          for (; ;) {
            const nl = buf.indexOf('\n')
            if (nl < 0) break
            const raw = buf.slice(0, nl)
            buf = buf.slice(nl + 1)
            if (raw.length === 0) continue
            if (lines.length >= maxItems) { truncated = true; stop(); break }
            lines.push(raw.length > DEFAULT_MAX_CHARS_PER_LINE ? trimLine(raw, DEFAULT_MAX_CHARS_PER_LINE) : raw)
          }
          if (stopped) { try { child.stdout.destroy() } catch { /* ignore */ } }
        })
        let stderrTail = ''
        child.stderr.setEncoding('utf-8')
        child.stderr.on('data', (d: string) => { stderrTail = (stderrTail + d).slice(-500) })
        const finish = (): void => {
          clearTimeout(timer)
          if (lines.length >= maxItems) truncated = true
          const items = headLimit === 0 ? lines : lines.slice(0, maxItems)
          let content: string
          let numFiles = items.length
          if (items.length === 0) {
            content = mode === 'content' ? 'No matches found.' : 'No files found.'
            if (timedOut) content = '搜索超时，返回部分结果。请缩小搜索范围或使用更具体的参数。'
          } else if (mode === 'files_with_matches') {
            content = `Found ${items.length} file(s):\n${items.join('\n')}`
          } else if (mode === 'count') {
            let total = 0
            for (const l of items) { const i = l.lastIndexOf(':'); const n = parseInt(l.slice(i + 1), 10); if (Number.isFinite(n)) total += n }
            content = `Found ${total} matches across ${items.length} file(s):\n${items.join('\n')}`
          } else {
            // content 行格式 path:line:text；懒惰匹配停在首个「:行号:」，Windows 盘符冒号安全
            const filesSet = new Set<string>()
            for (const l of items) {
              const m = l.match(/^(.+?):\d+:/)
              if (m) filesSet.add(m[1])
            }
            numFiles = filesSet.size
            content = items.join('\n')
          }
          if (truncated) content += '\n(结果已截断)'
          if (timedOut) content += '\n(搜索超时，返回部分结果)'
          resolvePromise({ success: true, content, numFiles, truncated: truncated || undefined, timedOut: timedOut || undefined })
        }
        child.on('error', (e) => {
          clearTimeout(timer)
          resolvePromise({ success: false, error: `无法启动 ripgrep：${e.message}` })
        })
        child.on('close', (code) => {
          // code 0=有匹配 1=无匹配 ≥2=出错；超时/截断主动 kill 的非零码不算错误
          if (!timedOut && !truncated && code !== null && code >= 2 && lines.length === 0) {
            clearTimeout(timer)
            resolvePromise({ success: false, error: `ripgrep 退出码 ${code}${stderrTail.trim() ? `：${stderrTail.trim()}` : ''}` })
            return
          }
          finish()
        })
      })
    } catch (e) {
      return { success: false, error: `搜索失败：${e instanceof Error ? e.message : String(e)}` }
    }
  }
  ipcInternal.handleRipgrep = handleRipgrep

  // ── 文件树浏览 ──
  ipcMain.handle('build-file-tree', async (_e, dir: string, maxDepth = 3): Promise<{ success: boolean; tree?: { name: string; path: string; isDir: boolean; children?: any[] }; error?: string }> => {
    try {
      if (!existsSync(dir)) return { success: false, error: '目录不存在' }
      async function buildTree(dirPath: string, depth: number): Promise<{ name: string; path: string; isDir: boolean; children?: any[] }> {
        const name = basename(dirPath)
        const node: any = { name, path: dirPath, isDir: true, children: [] }
        const entries = readdirSync(dirPath, { withFileTypes: true })
        for (const entry of entries) {
          const fullPath = join(dirPath, entry.name)
          if (entry.isDirectory() && depth > 0) {
            const child = await buildTree(fullPath, depth - 1)
            node.children.push(child)
          } else if (entry.isFile()) {
            node.children.push({ name: entry.name, path: fullPath, isDir: false })
          }
        }
        node.children.sort((a: any, b: any) => a.name.localeCompare(b.name))
        return node
      }
      const tree = await buildTree(dir, maxDepth)
      return { success: true, tree }
    } catch (e) {
      return { success: false, error: `读取目录失败：${e instanceof Error ? e.message : String(e)}` }
    }
  })

  ipcMain.handle('expand-file-tree', async (_e, dir: string, limit = 500): Promise<{ success: boolean; children?: { name: string; path: string; isDir: boolean; size?: number }[]; truncated?: boolean; total?: number; error?: string }> => {
    try {
      if (!existsSync(dir)) return { success: false, error: '目录不存在' }
      const entries = readdirSync(dir, { withFileTypes: true })
      const all = entries
        .filter(e => e.isDirectory() || e.isFile())
        .map(e => {
          const isDir = e.isDirectory()
          let size: number | undefined
          if (!isDir) { try { size = statSync(join(dir, e.name)).size } catch { /* ignore */ } }
          return { name: e.name, path: join(dir, e.name), isDir, size }
        })
        .sort((a, b) => {
          if (a.isDir && !b.isDir) return -1
          if (!a.isDir && b.isDir) return 1
          return a.name.localeCompare(b.name)
        })
      const truncated = all.length > limit
      const children = all.slice(0, limit)
      return { success: true, children, truncated, total: all.length }
    } catch (e) {
      return { success: false, error: `展开目录失败：${e instanceof Error ? e.message : String(e)}` }
    }
  })

  // ── Agent Code 输入框 @ 文件补全：递归扁平列举工作区全部文件（带上限保护）──
  // 跳过 .git / node_modules 等噪声目录；仅收集文件（不含目录）。
  ipcMain.handle('list-flat-files', async (_e, dir: string, opts?: { maxDepth?: number; maxFiles?: number }): Promise<{ success: boolean; files?: { name: string; path: string; relPath: string }[]; truncated?: boolean; total?: number; error?: string }> => {
    try {
      if (!dir || !existsSync(dir)) return { success: false, error: '目录不存在' }
      // 路径安全：防止通过异常路径遍历越出工作区
      if (!isSafePath(dir, dir)) return { success: false, error: '访问被拒绝' }
      const maxDepth = Math.max(1, Math.min(opts?.maxDepth ?? 12, 32))
      const maxFiles = Math.max(100, Math.min(opts?.maxFiles ?? 3000, 20000))
      const root = resolve(dir)
      // 原生 Rust 递归列举（libuv 线程池异步）；不可用/失败回退 JS 实现
      const nativeFs = getNativeIndexEngine()
      if (nativeFs?.listFlatFiles) {
        try {
          const r = await nativeFs.listFlatFiles({ root, maxDepth, maxFiles, timeoutMs: 10_000 })
          if (r && !r.fallback) {
            if (!r.success) return { success: false, error: r.error ?? r.errorCode ?? '列举文件失败' }
            return { success: true, files: r.files ?? [], truncated: r.truncated === true, total: r.total ?? 0 }
          }
          recordNativeFallback('listFlatFiles', r?.fallback ? 'UNSUPPORTED_INPUT' : 'NATIVE_ERROR')
        } catch (err) {
          console.warn('[listFlatFiles] 原生执行失败，回退 JS 实现：', err)
          recordNativeFallback('listFlatFiles', 'NATIVE_ERROR')
        }
      } else {
        recordNativeFallback('listFlatFiles', 'ENGINE_UNAVAILABLE')
      }
      const SKIP = new Set(['.git', 'node_modules', '.hg', '.svn', 'dist', 'build', 'out', '.cache'])
      const files: { name: string; path: string; relPath: string }[] = []
      let truncated = false
      const walk = (cur: string, depth: number) => {
        if (truncated || depth > maxDepth) return
        let entries
        try { entries = readdirSync(cur, { withFileTypes: true }) } catch { return }
        // 目录优先深度遍历，文件收集；保持一定顺序稳定性
        entries.sort((a, b) => a.name.localeCompare(b.name))
        for (const entry of entries) {
          if (truncated) return
          const full = join(cur, entry.name)
          if (entry.isDirectory()) {
            if (SKIP.has(entry.name)) continue
            walk(full, depth + 1)
          } else if (entry.isFile()) {
            if (files.length >= maxFiles) { truncated = true; return }
            const rel = relative(root, full).split(sep).join('/')
            files.push({ name: entry.name, path: full, relPath: rel })
          }
        }
      }
      walk(root, 1)
      return { success: true, files, truncated, total: files.length }
    } catch (e) {
      return { success: false, error: `列举文件失败：${e instanceof Error ? e.message : String(e)}` }
    }
  })

  // ── Agent Code 文件树：自动监听目录变化（免去手动刷新按钮）──
  let agentFileWatcher: import('fs').FSWatcher | null = null
  function startAgentFileWatch(dir: string): { success: boolean; error?: string } {
    try {
      if (agentFileWatcher) { agentFileWatcher.close(); agentFileWatcher = null }
      const watcher = watch(
        dir,
        process.platform === 'win32' || process.platform === 'darwin' ? { recursive: true } : {},
        (_event, filename) => {
          const payload = { dir, filename: typeof filename === 'string' ? filename : '' }
          // 窗口/渲染 frame 可能已销毁（窗口关闭、刷新中）：isDestroyed 检查外再 try/catch 兜底
          // 检查与 send 之间的竞态（Render frame was disposed 报错源头）
          BrowserWindow.getAllWindows().forEach(w => {
            if (w.isDestroyed() || w.webContents.isDestroyed()) return
            try { w.webContents.send('agent-file-changed', payload) } catch { /* frame 已销毁，忽略 */ }
          })
        }
      )
      watcher.on('error', () => { /* 目录被删除等瞬时错误，忽略 */ })
      agentFileWatcher = watcher
      return { success: true }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  }
  function stopAgentFileWatch(): void {
    if (agentFileWatcher) { try { agentFileWatcher.close() } catch { /* ignore */ } agentFileWatcher = null }
  }
  ipcMain.handle('start-agent-file-watch', (_e, dir: string) => startAgentFileWatch(dir))
  ipcMain.handle('stop-agent-file-watch', () => { stopAgentFileWatch(); return { success: true } })

  // ── 认知地图服务（codeMapService）：codemap-* 通道集中注册 ──
  registerCodeMapIpc(APP_ROOT)
  // ── 代码混合检索服务（retrievalService）：codesearch-* 通道 ──
  registerRetrievalIpc()
  // 本地知识库 RAG（knowledgeService）：knowledge-* 通道（BM25 检索 + 落盘）
  registerKnowledgeIpc(APP_ROOT)

  // ── Agent Tracing 落盘 ──
  // ── Agent Code 工作台：项目（含会话）持久化 ──
  // 每个会话独立存储为一个 JSON 文件，按模式分两个子目录存放：
  //   Agent session/chat/<sessionId>.json  —— 通用聊天会话（projectId = CHAT_WORKSPACE_ID）
  //   Agent session/code/<sessionId>.json  —— 编码项目会话
  // 加载时按 projectId 分组重建出项目列表；空文件夹通过 .gitkeep 保留在仓库中。
  // 根目录的历史会话文件仍会被扫描并读取（兼容旧版本），保存时归位到对应子目录。
  const AGENT_PROJECTS_DIR = join(APP_ROOT, 'Agent session')
  const AGENT_CHAT_DIR = join(AGENT_PROJECTS_DIR, 'chat')
  const AGENT_CODE_DIR = join(AGENT_PROJECTS_DIR, 'code')
  const SESSION_DIRS = [AGENT_CHAT_DIR, AGENT_CODE_DIR, AGENT_PROJECTS_DIR] // 根目录垫底兼容旧文件

  // 会话 id 即文件名：sess-YYYYMMDD-HHMMSS-xxxx，按创建时间可读、末尾随机防撞。
  // 与渲染层 agent-code/utils/ids.ts 的 newSessionId 保持同一格式（导入会话在主进程生成 id）。
  function newSessionIdForMain(now: number = Date.now()): string {
    const d = new Date(now)
    const p = (n: number) => String(n).padStart(2, '0')
    const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
    return `sess-${stamp}-${randomUUID().slice(0, 4)}`
  }
  // 遗留单文件（旧版：所有会话塞进一个 agent-projects.json）
  const AGENT_PROJECTS_LEGACY_PATH = join(AGENT_PROJECTS_DIR, 'agent-projects.json')
  const AGENT_PROJECTS_ROOT_LEGACY_PATH = join(APP_ROOT, 'agent-projects.json')

  // 按会话所属项目推断其落盘子目录：通用聊天进 chat，编码项目进 code。
  function sessionDirForProject(projectId: string): string {
    return projectId === CHAT_WORKSPACE_ID ? AGENT_CHAT_DIR : AGENT_CODE_DIR
  }

  // 定位会话文件的真实路径：新子目录优先，兼容根目录历史文件；找不到时按 projectId 给出目标路径。
  function findSessionFile(sessionId: string, projectId?: string): string {
    for (const dir of SESSION_DIRS) {
      const p = join(dir, `${sessionId}.json`)
      if (existsSync(p)) return p
    }
    return join(sessionDirForProject(projectId ?? ''), `${sessionId}.json`)
  }

  // 列出全部会话文件（chat / code 子目录 + 根目录历史文件），返回所在目录以便就地清理。
  function listSessionFiles(): { dir: string; name: string; path: string }[] {
    const out: { dir: string; name: string; path: string }[] = []
    for (const dir of SESSION_DIRS) {
      let names: string[] = []
      try { names = readdirSync(dir) } catch { continue }
      for (const name of names) {
        if (!name.endsWith('.json') || name === 'agent-projects.json') continue
        out.push({ dir, name, path: join(dir, name) })
      }
    }
    return out
  }

  // 会话派生数据目录：轨迹（pi 事件流）与审计（工具执行记录）。
  // 严格按会话归属，文件名 = `pi-` + 应用会话 id；会话删除时必须随之清理，
  // 否则孤儿文件无限增长（轨迹单会话可达数 MB）。
  const AGENT_TRAJECTORY_DIR = join(AGENT_PROJECTS_DIR, 'trajectory')
  const AGENT_TRACE_DIR = join(AGENT_PROJECTS_DIR, 'traces')

  // 删除某会话的轨迹 / 审计文件（含 .1 轮转副本）；codemap 按工作区哈希存储，
  // 是项目级共享数据，不随单会话删除
  function deleteSessionArtifacts(sessionId: string): void {
    for (const dir of [AGENT_TRAJECTORY_DIR, AGENT_TRACE_DIR]) {
      for (const suffix of ['.jsonl', '.jsonl.1']) {
        try { unlinkSync(join(dir, `pi-${sessionId}${suffix}`)) } catch { /* 不存在则忽略 */ }
      }
    }
  }

  // 清扫孤儿派生数据：轨迹/审计文件还在、但对应会话文件已被删除的（历史版本遗留）
  function sweepOrphanSessionArtifacts(liveIds: Set<string>): void {
    for (const dir of [AGENT_TRAJECTORY_DIR, AGENT_TRACE_DIR]) {
      let names: string[] = []
      try { names = readdirSync(dir) } catch { continue }
      for (const name of names) {
        // 兼容新旧两种命名：pi-<sessionId>.jsonl（现行）与 <sessionId>.jsonl（更早版本）
        const m = /^(?:pi-)?(.+)\.jsonl(\.1)?$/.exec(name)
        if (m && m[1] && !liveIds.has(m[1])) {
          try { unlinkSync(join(dir, name)) } catch { /* ignore */ }
        }
      }
    }
  }

  // 启动加载时清理无引用的工作区级数据：codemap 快照按 sha1(工作区路径) 命名，
  // 不在现存会话工作区集合内的即为孤儿（项目已删除或历史遗留）
  function sweepOrphanWorkspaceArtifacts(liveWorkspaceDirs: string[]): void {
    const live = new Set(liveWorkspaceDirs.filter(Boolean).map(d => {
      try { return createHash('sha1').update(resolve(d).toLowerCase()).digest('hex') } catch { return '' }
    }))
    for (const dir of [join(AGENT_PROJECTS_DIR, 'codemap')]) {
      let names: string[] = []
      try { names = readdirSync(dir) } catch { continue }
      for (const name of names) {
        if (!name.endsWith('.json')) continue
        if (!live.has(name.slice(0, -5))) {
          try { unlinkSync(join(dir, name)) } catch { /* ignore */ }
        }
      }
    }
  }

  // 删除已无任何现存会话引用的工作区级数据（codemap 快照 + 分块索引）。
  // 只处理传入的候选工作区（来自被删除的会话文件），避免误伤未落盘的新会话。
  function deleteWorkspaceArtifactsIfUnreferenced(workspaceDirs: string[]): void {
    const candidates = [...new Set(workspaceDirs.filter(Boolean).map(d => { try { return resolve(d) } catch { return '' } }))]
    if (candidates.length === 0) return
    const files = listSessionFiles()
    const live = new Set<string>()
    for (const f of files) {
      try {
        const raw = JSON.parse(readFileSync(f.path, 'utf-8')) as { workspaceDir?: string }
        if (raw?.workspaceDir) live.add(resolve(raw.workspaceDir).toLowerCase())
      } catch { /* 跳过损坏文件 */ }
    }
    for (const ws of candidates) {
      if (live.has(ws.toLowerCase())) continue
      deleteSnapshotForWorkspace(ws)
      disposeIndexForWorkspace(ws) // M13：同步清理 retrievalService 的内存分块索引
    }
  }

  // 单个会话落盘文件结构：在 AgentSession 基础上附带项目信息，便于按项目分组还原
  interface SessionFile {
    id: string
    title: string
    projectId: string
    projectTitle: string
    workspaceDir: string
    createdAt: number
    messages: AgentMessage[]
    // 项目级设置随每个会话文件冗余存储（项目本身无独立文件，重启后靠这里还原）
    knowledgeBaseId?: string
    systemPrompt?: string
    // 会话级状态：通用模式的工具开关与压缩摘要。不落盘的话重启后会静默复位 / 丢失。
    // 注意工作区的「模式」（通用 / 编码）不在这里存：通用工作区靠 CHAT_WORKSPACE_ID 哨兵识别。
    chatTools?: string[]
    memory?: AgentSession['memory']
  }

  function ensureAgentProjectsDir(): void {
    if (!existsSync(AGENT_PROJECTS_DIR)) mkdirSync(AGENT_PROJECTS_DIR, { recursive: true })
    if (!existsSync(AGENT_CHAT_DIR)) mkdirSync(AGENT_CHAT_DIR, { recursive: true })
    if (!existsSync(AGENT_CODE_DIR)) mkdirSync(AGENT_CODE_DIR, { recursive: true })
  }

  // 将遗留的单文件（所有会话）拆分为多个独立会话文件，并删除旧单文件
  async function migrateLegacyAgentProjects(): Promise<void> {
    for (const legacy of [AGENT_PROJECTS_LEGACY_PATH, AGENT_PROJECTS_ROOT_LEGACY_PATH]) {
      if (!existsSync(legacy)) continue
      let data: unknown = null
      try { data = JSON.parse(readFileSync(legacy, 'utf-8')) } catch { /* 损坏则直接丢弃 */ }
      if (Array.isArray(data)) {
        ensureAgentProjectsDir()
        let order = 0
        for (const p of data as AgentProject[]) {
          for (const s of p.sessions || []) {
            const file: SessionFile = {
              id: s.id,
              title: s.title,
              projectId: p.id,
              projectTitle: p.title,
              workspaceDir: p.workspaceDir,
              createdAt: Date.now() + order++,
              messages: s.messages || [],
            }
            try {
              await fsPromises.writeFile(join(sessionDirForProject(p.id), `${s.id}.json`), JSON.stringify(file, null, 2))
            } catch { /* 单条失败不影响其他 */ }
          }
        }
      }
      try { unlinkSync(legacy) } catch { /* 旧文件删除失败不影响使用 */ }
    }
  }

  // 读取所有独立会话文件，按 projectId 分组重建出项目列表；无会话文件时尝试迁移遗留单文件
  async function loadAgentProjectsFromDisk(): Promise<AgentProject[]> {
    ensureAgentProjectsDir()
    const files = listSessionFiles()
    const sessions: SessionFile[] = []
    for (const f of files) {
      try {
        const raw = JSON.parse(readFileSync(f.path, 'utf-8'))
        if (raw && typeof raw.id === 'string' && Array.isArray(raw.messages)) sessions.push(raw as SessionFile)
      } catch { /* 跳过损坏文件 */ }
    }
    if (sessions.length === 0) {
      if (existsSync(AGENT_PROJECTS_LEGACY_PATH) || existsSync(AGENT_PROJECTS_ROOT_LEGACY_PATH)) {
        await migrateLegacyAgentProjects()
        return loadAgentProjectsFromDisk() // 重新读取刚写好的独立会话文件
      }
      return []
    }
    // 会话集合确定后再清扫孤儿轨迹/审计，避免误删迁移中的遗留会话数据
    sweepOrphanSessionArtifacts(new Set(sessions.map(s => s.id)))
    sweepOrphanWorkspaceArtifacts(sessions.map(s => s.workspaceDir))
    // 按 projectId 分组
    const byProject = new Map<string, SessionFile[]>()
    for (const s of sessions) {
      const arr = byProject.get(s.projectId) ?? []
      arr.push(s)
      byProject.set(s.projectId, arr)
    }
    const projects: AgentProject[] = []
    const orderInfo: { id: string; minCreated: number }[] = []
    for (const [projectId, sessList] of byProject) {
      sessList.sort((a, b) => a.createdAt - b.createdAt)
      const first = sessList[0]!
      projects.push({
        id: projectId,
        title: first.projectTitle || projectId,
        workspaceDir: first.workspaceDir || '',
        expanded: true,
        // 项目级设置：取该组会话文件里最近一次写入的值（save 侧每个文件都冗余了同一份）
        knowledgeBaseId: [...sessList].reverse().find(s => typeof s.knowledgeBaseId === 'string')?.knowledgeBaseId,
        systemPrompt: [...sessList].reverse().find(s => typeof s.systemPrompt === 'string')?.systemPrompt,
        sessions: sessList.map(s => ({
          id: s.id, title: s.title, messages: s.messages,
          // 会话级状态一并还原（通用模式的工具开关 / 压缩摘要）
          ...(s.chatTools ? { chatTools: s.chatTools } : {}),
          ...(s.memory ? { memory: s.memory } : {}),
        })),
      })
      orderInfo.push({ id: projectId, minCreated: Math.min(...sessList.map(s => s.createdAt)) })
    }
    projects.sort((a, b) => {
      const am = orderInfo.find(o => o.id === a.id)!.minCreated
      const bm = orderInfo.find(o => o.id === b.id)!.minCreated
      return am - bm
    })
    return projects
  }

  ipcMain.handle('load-agent-projects', async (): Promise<AgentProject[]> => {
    try {
      return await loadAgentProjectsFromDisk()
    } catch (e) {
      console.error('[load-agent-projects] 读取失败:', e)
      return []
    }
  })
  ipcMain.handle('save-agent-projects', async (_e, projects: AgentProject[], opts?: { gcScope?: string[] }): Promise<{ success: boolean; error?: string }> => {
    try {
      ensureAgentProjectsDir()
      // 空数组需要继续执行 GC 以清理已删除项目的残留会话文件
      if (!projects) {
        return { success: true }
      }
      const liveIds = new Set<string>()
      for (const p of projects || []) {
        for (const s of p.sessions || []) {
          liveIds.add(s.id)
          // 保留已有文件的 createdAt，保证排序稳定（新会话用当前时间戳）
          let createdAt = Date.now()
          const targetDir = sessionDirForProject(p.id)
          const targetPath = join(targetDir, `${s.id}.json`)
          const existingPath = findSessionFile(s.id, p.id)
          try {
            if (existsSync(existingPath)) {
              const ex = JSON.parse(readFileSync(existingPath, 'utf-8'))
              if (typeof ex.createdAt === 'number') createdAt = ex.createdAt
            }
          } catch { /* 忽略，使用新时间戳 */ }
          const file: SessionFile = {
            id: s.id,
            title: s.title,
            projectId: p.id,
            projectTitle: p.title,
            workspaceDir: p.workspaceDir,
            createdAt,
            messages: s.messages || [],
            knowledgeBaseId: p.knowledgeBaseId,
            systemPrompt: p.systemPrompt,
            ...(s.chatTools ? { chatTools: s.chatTools } : {}),
            ...(s.memory ? { memory: s.memory } : {}),
          }
          await fsPromises.writeFile(targetPath, JSON.stringify(file, null, 2))
          // 归位：文件此前落在根目录或错误子目录时，把配套 tasks 迁到目标目录并删掉旧主文件
          if (existingPath !== targetPath && existsSync(existingPath)) {
            const oldTasks = join(dirname(existingPath), `${s.id}.tasks.json`)
            const newTasks = join(targetDir, `${s.id}.tasks.json`)
            if (existsSync(oldTasks) && !existsSync(newTasks)) {
              try { renameSync(oldTasks, newTasks) } catch { /* 迁移失败不阻塞保存 */ }
            }
            try { unlinkSync(existingPath) } catch { /* ignore */ }
          }
        }
      }
      // GC：删除已被删除会话残留的孤立文件（排除遗留单文件，含 .tasks.json）
      // 增量落盘时只在该项目范围内 GC（gcScope），避免误删其他项目的会话文件
      const gcScope = opts?.gcScope
      const allFiles = listSessionFiles()
      const deletedWorkspaceDirs: string[] = []
      for (const f of allFiles) {
        const sessionId = f.name.endsWith('.tasks.json') ? f.name.slice(0, -11) : f.name.slice(0, -5)
        if (!liveIds.has(sessionId)) {
          let wsDir: string | undefined
          try {
            const ex = JSON.parse(readFileSync(f.path, 'utf-8')) as { projectId?: string; workspaceDir?: string }
            if (gcScope && gcScope.length && !gcScope.includes(ex.projectId || '')) continue
            wsDir = ex.workspaceDir
          } catch { if (gcScope && gcScope.length) continue }
          try { unlinkSync(f.path) } catch { /* ignore */ }
          // 会话删除的同时清掉其轨迹 / 审计派生文件，防止孤儿数据无限增长
          deleteSessionArtifacts(sessionId)
          if (wsDir) deletedWorkspaceDirs.push(wsDir)
        }
      }
      // 工作区不再被任何现存会话引用时，清掉其 memory / codemap
      if (deletedWorkspaceDirs.length) deleteWorkspaceArtifactsIfUnreferenced(deletedWorkspaceDirs)
      return { success: true }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  })

  // 即时删除单个会话：界面删除后不依赖 800ms 防抖回写 + GC，直接落盘删文件。
  // 幂等：文件不存在也视为成功；同时清掉配套 tasks 与轨迹/审计派生文件。
  ipcMain.handle('delete-agent-session', async (_e, { sessionId }: { sessionId: string }): Promise<{ success: boolean; error?: string }> => {
    try {
      if (typeof sessionId !== 'string' || !sessionId) return { success: false, error: '缺少会话编号' }
      let wsDir: string | undefined
      // 主会话文件：可能在 chat / code 子目录，也可能是根目录历史文件
      const mainPath = findSessionFile(sessionId)
      if (existsSync(mainPath)) {
        try {
          const ex = JSON.parse(readFileSync(mainPath, 'utf-8')) as { workspaceDir?: string }
          wsDir = ex?.workspaceDir
        } catch { /* 损坏文件也要删掉 */ }
        try { unlinkSync(mainPath) } catch { /* ignore */ }
      }
      // 配套任务清单：与主文件同目录（findSessionFile 已覆盖各目录）
      for (const dir of SESSION_DIRS) {
        const tasksPath = join(dir, `${sessionId}.tasks.json`)
        if (existsSync(tasksPath)) {
          try { unlinkSync(tasksPath) } catch { /* ignore */ }
        }
      }
      // 轨迹 / 审计派生文件
      deleteSessionArtifacts(sessionId)
      // 工作区不再被任何现存会话引用时，清掉其 memory / codemap
      if (wsDir) deleteWorkspaceArtifactsIfUnreferenced([wsDir])
      return { success: true }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  })

  // ── Agent 会话导入 / 导出（.jsonl：首行为会话元数据，其后每行一条消息）──
  ipcMain.handle('export-agent-session', async (_e, { sessionId }: { sessionId: string }): Promise<{ success: boolean; canceled?: boolean; error?: string }> => {
    try {
      ensureAgentProjectsDir()
      const src = findSessionFile(sessionId)
      if (!existsSync(src)) return { success: false, error: '会话文件不存在' }
      const data = JSON.parse(readFileSync(src, 'utf-8'))
      const r = await dialog.showSaveDialog({
        title: '导出会话',
        defaultPath: `${data.title || sessionId}.jsonl`,
        filters: [{ name: '会话 JSONL', extensions: ['jsonl'] }],
      })
      if (r.canceled || !r.filePath) return { success: true, canceled: true }
      const meta = {
        __type: 'agent-session',
        title: data.title,
        projectId: data.projectId,
        projectTitle: data.projectTitle,
        workspaceDir: data.workspaceDir,
        systemPrompt: data.systemPrompt,
        knowledgeBaseId: data.knowledgeBaseId,
        memory: data.memory,
        exportedAt: Date.now(),
      }
      const lines = [JSON.stringify(meta), ...(data.messages || []).map((m: unknown) => JSON.stringify(m))]
      writeFileSync(r.filePath, lines.join('\n'), 'utf-8')
      return { success: true }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  })

  ipcMain.handle('import-agent-session', async (_e, { projectId }: { projectId: string }): Promise<{ success: boolean; canceled?: boolean; sessionId?: string; session?: AgentSession; error?: string }> => {
    try {
      const r = await dialog.showOpenDialog({
        title: '导入会话',
        filters: [{ name: '会话 JSONL', extensions: ['jsonl'] }],
        properties: ['openFile'],
      })
      if (r.canceled || !r.filePaths[0]) return { success: true, canceled: true }
      const text = readFileSync(r.filePaths[0], 'utf-8')
      const lines = text.split('\n').map((l) => l.trim()).filter(Boolean)
      if (lines.length === 0) return { success: false, error: '文件为空' }
      const meta = JSON.parse(lines[0])
      if (meta?.__type !== 'agent-session') return { success: false, error: '不是有效的会话 JSONL 文件' }
      const messages = lines.slice(1).map((l) => JSON.parse(l))
      const newId = newSessionIdForMain()
      ensureAgentProjectsDir()
      const file = {
        id: newId,
        title: meta.title || '导入的会话',
        projectId,
        projectTitle: '',
        workspaceDir: meta.workspaceDir || '',
        createdAt: Date.now(),
        messages,
        knowledgeBaseId: meta.knowledgeBaseId,
        systemPrompt: meta.systemPrompt,
        memory: meta.memory,
      }
      writeFileSync(join(sessionDirForProject(projectId), `${newId}.json`), JSON.stringify(file, null, 2), 'utf-8')
      const session: AgentSession = { id: newId, title: file.title, messages: file.messages || [], memory: file.memory }
      return { success: true, sessionId: newId, session }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  })

  // ── Agent Code 任务清单（Todo / Task）─────────────────
  // 每个会话的任务清单持久化为 <sessionId>.tasks.json（与会话文件同目录），
  // 主进程内用 Map 缓存，惰性加载、每次变更落盘。
  const agentTaskStore = new Map<string, AgentTask[]>()

  function agentTaskFilePath(sessionId: string): string {
    // 任务清单始终与主会话文件同目录；主文件按模式落在 chat 或 code 子目录。
    return join(dirname(findSessionFile(sessionId)), `${sessionId}.tasks.json`)
  }

  function loadAgentTasks(sessionId: string): AgentTask[] {
    const cached = agentTaskStore.get(sessionId)
    if (cached) return cached
    let tasks: AgentTask[] = []
    try {
      const p = agentTaskFilePath(sessionId)
      if (existsSync(p)) {
        const parsed = JSON.parse(readFileSync(p, 'utf-8'))
        if (Array.isArray(parsed)) tasks = parsed as AgentTask[]
      }
    } catch (e) {
      console.error('[agent-task] 读取失败:', e)
      tasks = []
    }
    agentTaskStore.set(sessionId, tasks)
    return tasks
  }

  function saveAgentTasks(sessionId: string, tasks: AgentTask[]): void {
    agentTaskStore.set(sessionId, tasks)
    try {
      const p = agentTaskFilePath(sessionId)
      // 空任务清单不落盘：不为每个会话多造一个只有 `[]` 的子文件。
      // 若此前写过（有任务后又清空），把文件删掉，保持"无任务即无文件"。
      if (tasks.length === 0) {
        if (existsSync(p)) {
          try { unlinkSync(p) } catch { /* ignore */ }
        }
        return
      }
      ensureAgentProjectsDir()
      writeFileSync(p, JSON.stringify(tasks, null, 2))
    } catch (e) {
      console.error('[agent-task] 保存失败:', e)
    }
  }

  function validateNoDuplicateIds(updates: TodoUpdate[]): string | null {
    const seen = new Set<string>()
    for (const u of updates) {
      if (u.id && seen.has(u.id)) return u.id
      if (u.id) seen.add(u.id)
    }
    return null
  }

  function todoContentFallback(u: TodoUpdate): string {
    if (u.content && u.content.length > 0) return u.content
    return u.id ?? ''
  }

  function todoUpdateToAgentTask(u: TodoUpdate, i: number, now: number): AgentTask {
    return {
      id: u.id || String(i + 1),
      subject: todoContentFallback(u),
      description: u.description ?? '',
      status: u.status || 'pending',
      activeForm: u.activeForm,
      priority: u.priority || 'medium',
      notes: u.notes ?? '',
      createdAt: now,
      updatedAt: now
    }
  }

  const handleAgentTodoWrite = async (sessionId: string, input: { merge: boolean; todos: TodoUpdate[] }): Promise<{ success: boolean; tasks?: AgentTask[]; error?: string }> => {
    try {
      const updates = input?.todos ?? []

      // Validate duplicate IDs
      const dup = validateNoDuplicateIds(updates)
      if (dup) return { success: false, error: `重复的 todo ID: "${dup}"。每个 todo 必须有唯一 ID。` }

      const now = Date.now()
      const existing = loadAgentTasks(sessionId)

      // Auto-upgrade to merge when state is non-empty and all updates target
      // existing IDs without providing content (model forgot merge:true).
      const autoMerge = !input.merge
        && existing.length > 0
        && updates.length > 0
        && updates.every(u => !(u.content?.length) && existing.some(e => e.id === u.id))

      const effectiveMerge = input.merge || autoMerge

      let tasks: AgentTask[]
      if (effectiveMerge) {
        const byId = new Map(existing.map(t => [t.id, t]))
        for (const u of updates) {
          const existingTask = u.id ? byId.get(u.id) : undefined
          if (existingTask) {
            if (u.content?.length) existingTask.subject = u.content
            if (u.description !== undefined) existingTask.description = u.description
            if (u.status) existingTask.status = u.status as AgentTaskStatus
            if (u.priority) existingTask.priority = u.priority
            if (u.activeForm !== undefined) existingTask.activeForm = u.activeForm
            if (u.notes !== undefined) existingTask.notes = u.notes
            existingTask.updatedAt = now
          } else {
            const task = todoUpdateToAgentTask(u, byId.size, now)
            byId.set(task.id, task)
          }
        }
        tasks = Array.from(byId.values())
      } else {
        // Replace mode: clear and build fresh list
        tasks = updates.map((u, i) => todoUpdateToAgentTask(u, i, now))
      }

      saveAgentTasks(sessionId, tasks)
      return { success: true, tasks }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  }
  ipcInternal.handleAgentTodoWrite = handleAgentTodoWrite
  ipcMain.handle('agent-todo-write', (_e, sessionId, input) => handleAgentTodoWrite(sessionId, input))

  const handleAgentTaskGet = async (sessionId: string, taskId: string): Promise<{ success: boolean; task?: AgentTask; error?: string }> => {
    const task = loadAgentTasks(sessionId).find(t => t.id === String(taskId))
    return task ? { success: true, task } : { success: false, error: `Task ${taskId} not found` }
  }
  ipcInternal.handleAgentTaskGet = handleAgentTaskGet
  ipcMain.handle('agent-task-get', (_e, sessionId, taskId) => handleAgentTaskGet(sessionId, taskId))

  const handleAgentTaskList = async (sessionId: string): Promise<{ success: boolean; tasks: AgentTask[] }> => {
    return { success: true, tasks: loadAgentTasks(sessionId) }
  }
  ipcInternal.handleAgentTaskList = handleAgentTaskList
  ipcMain.handle('agent-task-list', (_e, sessionId) => handleAgentTaskList(sessionId))

  // Token 记账用：查询端口当前加载的模型信息（模板 id + 模型文件路径）
  ipcInternal.getPortModelInfo = (port: number) => portModelInfos.get(port)
  ipcMain.handle('get-port-model-info', async (_e, port: number) => portModelInfos.get(port))

  // Agent Code 文件工具的“工作区根目录”。渲染进程在切换项目/目录时通过
  // set-agent-workspace 同步过来。模型若给出相对路径，统一在下面各 handler 中解析到
  // 工作区根目录，避免相对路径被错误地解析到应用进程的工作目录（process.cwd()），
  // 从而出现“在 test 同级目录新建目录而非在 test 内创建文件”这类错位。
  let agentWorkspaceRoot: string | null = null
  const handleSetAgentWorkspace = (dir: string): { success: boolean } => {
    agentWorkspaceRoot = dir || null
    return { success: true }
  }
  ipcInternal.handleSetAgentWorkspace = handleSetAgentWorkspace
  ipcMain.handle('set-agent-workspace', (_e, dir) => handleSetAgentWorkspace(dir))

  // 清理模型给出的路径参数：去掉首尾空白、包裹的引号、以及（仅当被引号包裹时）
  // 字面的 \r\n\t 转义——避免误吞 Windows 路径里的反斜杠。
  function sanitizeAgentPathArg(raw: string): string {
    let s = String(raw ?? '')
    s = s.trim()
    // 去掉模型常在外面裹的单/双引号
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
      s = s.slice(1, -1).trim()
    }
    // 去掉尾部换行（模型偶尔在 JSON 参数里带 \n）
    s = s.replace(/\r?\n+$/, '')
    // 仅当原参数被引号包裹时才剥离字面转义，避免破坏 Windows 路径反斜杠
    if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
      s = s.replace(/\\r|\\n|\\t/g, '')
    }
    return s
  }

  // 将模型给出的（可能相对的）路径解析到工作区根目录；绝对路径原样返回
  function resolveAgentPath(raw: string): string {
    const p = sanitizeAgentPathArg(raw)
    if (!p) return p
    if (isAbsolute(p)) return p
    if (agentWorkspaceRoot) return resolve(agentWorkspaceRoot, p)
    return p
  }

  // 智能重定向：当解析后的路径不存在，但取文件名放到工作区根下能命中真实文件时，
  // 重定向过去。主要处理模型把「嵌套目录」与「项目根」搞混的情况
  // （如实际文件在 C:\proj\example.md，模型却传 C:\proj\sub\example.md）。
  function redirectToWorkspaceIfMissing(p: string): string {
    if (agentWorkspaceRoot && !existsSync(p)) {
      const alt = resolve(agentWorkspaceRoot, basename(p))
      if (alt !== p && existsSync(alt)) return alt
    }
    return p
  }

  // 浏览器预览（browser_show 的 type:"file"）：把模型给的路径解析成工作区内的 HTML 文件绝对路径。
  // 只认工作区内的 .html/.htm —— 预览的是模型刚写进项目的那个文件，不能借这个入口读磁盘上其它东西。
  ipcInternal.handleResolvePreviewFile = (raw: string): { path?: string; error?: string } => {
    if (!agentWorkspaceRoot) return { error: '尚未确定 agent 工作区目录' }
    const p = redirectToWorkspaceIfMissing(resolveAgentPath(String(raw ?? '')))
    if (!p) return { error: 'path 不能为空' }
    const ext = extname(p).toLowerCase()
    if (ext !== '.html' && ext !== '.htm') return { error: `只允许打开 .html/.htm 文件，收到「${ext || '无扩展名'}」` }
    if (!isSafePath(agentWorkspaceRoot, p)) return { error: '路径超出当前工作区范围' }
    if (!existsSync(p)) return { error: `文件不存在：${basename(p)}（若尚未写出请先用 Write 创建）` }
    return { path: p }
  }

  // 预览 iframe 的资源（css / js / 图片 / 字体…）经自定义协议 app:// 回主进程取。
  // 范围锁死在工作区内：被预览的 HTML 里写 ../../../Windows/... 也出不去，不把整盘暴露出去。
  ipcInternal.resolvePreviewAsset = (urlPath: string): string | null => {
    if (!agentWorkspaceRoot) return null
    let p: string
    try { p = decodeURIComponent(urlPath) } catch { return null }
    // app://local/E:/proj/a.css 的 pathname 是 "/E:/proj/a.css"：Windows 去掉盘符前那个斜杠，
    // POSIX 的 "/home/..." 原样保留
    if (/^\/[a-zA-Z]:/.test(p)) p = p.slice(1)
    if (!p || !isAbsolute(p)) return null
    const abs = resolve(p)
    if (!isSafePath(agentWorkspaceRoot, abs)) return null
    try {
      if (!statSync(abs).isFile()) return null
      // 与 handleDeletePath 同样做一次 realpath 二次校验，防止工作区内的软链指到外面
      if (!isSafePath(agentWorkspaceRoot, realpathSync(abs))) return null
    } catch { return null }
    return abs
  }

  // 敏感环境变量名过滤（借鉴 Reasonix 的 secrets.ProcessEnv）：执行命令前剔除凭证类
  // 环境变量，避免模型通过 echo $SECRET / %TOKEN% 读取并泄漏进上下文或日志。
  // （Agent Bash 已改用 pi 原生实现，env 过滤在其 spawnHook 中执行；此处保留
  // 供 runGit 等主进程内 shell 调用使用。）
  const SENSITIVE_ENV_PATTERN = /(^|[-_])(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL|\.ENV|ENV_?FILE)($|[-_])/i
  function sanitizeCommandEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {}
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue
      if (SENSITIVE_ENV_PATTERN.test(k)) continue // 剔除敏感变量
      env[k] = v
    }
    return env
  }

  // ── Agent Code 文件删除（安全校验）────────────────────
  // 使用 isSafePath 确保删除操作不会越出项目目录（或 App 根目录）
  const DELETE_BASES = (): string[] => {
    const bases = [APP_ROOT]
    // 写/改/删边界永远锁死在工作区根（Bash 已改用 pi 原生实现、cwd 固定为工作区根，
    // 不随 cd 移动；此处双重保险）。
    if (agentWorkspaceRoot) bases.push(agentWorkspaceRoot)
    return bases
  }
  // 写/改/删的路径安全边界：限制在 App 根 / 当前 bash 工作目录 / Agent 工作区根之内，
  // 防止模型用越界的绝对/相对路径把文件写到工作区之外（读取另有 confineRead 保护）。
  function isAgentPathInScope(target: string): boolean {
    return DELETE_BASES().some(base => isSafePath(base, target))
  }
  const handleDeletePath = async (targetPath: string, recursive: boolean): Promise<{ success: boolean; message?: string; error?: string }> => {
    try {
      const resolved = resolve(resolveAgentPath(targetPath))
      if (!isAgentPathInScope(resolved)) return { success: false, error: '访问被拒绝：路径不在安全范围内' }
      if (!existsSync(resolved)) return { success: false, error: '路径不存在' }
      // M30 加固：realpath 解析符号链接/junction 的真实落点后二次校验，
      // 防止工作区内的链接指向外部目录而被删除
      const real = realpathSync(resolved)
      if (!isAgentPathInScope(real)) return { success: false, error: '访问被拒绝：路径不在安全范围内' }
      // 原生 Rust 删除（文件/空目录/递归目录；UNC 二次兜底）；异常/不可用回退 JS
      const delEngine = getNativeIndexEngine()
      if (delEngine?.deletePath) {
        try {
          const r = delEngine.deletePath(resolved, recursive)
          if (r.success) return { success: true, ...(r.message ? { message: r.message } : {}) }
          return { success: false, error: r.error ?? '删除失败' }
        } catch (err) {
          console.warn('[file] 原生删除失败，回退 JS 实现：', err)
          recordNativeFallback('deletePath', 'NATIVE_ERROR')
        }
      } else {
        recordNativeFallback('deletePath', 'ENGINE_UNAVAILABLE')
      }
      const isDir = statSync(resolved).isDirectory()
      if (!isDir) {
        unlinkSync(resolved)
        return { success: true, message: `✅ 已删除文件：${resolved}` }
      }
      // isDirectory
      if (!recursive) {
        const contents = readdirSync(resolved)
        if (contents.length > 0) return { success: false, error: '目录非空：如需删除非空目录请设置 recursive: true' }
        rmdirSync(resolved)
      } else {
        rmSync(resolved, { recursive: true, force: true })
      }
      return { success: true, message: `✅ 已删除目录：${resolved}${recursive ? '（含所有子内容）' : ''}` }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  }
  ipcInternal.handleDeletePath = handleDeletePath
  ipcMain.handle('delete-path', (_e, targetPath, recursive) => handleDeletePath(targetPath, recursive))

  // ── Agent Code 文件重命名（限同一目录内改名，安全校验与删除一致）────
  const ILLEGAL_NAME_CHARS = /[<>:"/\\|?*\x00-\x1F]/
  const handleRenamePath = async (fromPath: string, newName: string): Promise<{ success: boolean; newPath?: string; message?: string; error?: string }> => {
    try {
      const name = sanitizeAgentPathArg(newName)
      if (!name) return { success: false, error: '名称不能为空' }
      if (name === '.' || name === '..') return { success: false, error: '名称不合法' }
      if (ILLEGAL_NAME_CHARS.test(name)) return { success: false, error: '名称含非法字符：\\ / : * ? " < > |' }
      const from = resolve(resolveAgentPath(String(fromPath ?? '')))
      if (!existsSync(from)) return { success: false, error: '原文件不存在' }
      if (!isAgentPathInScope(from)) return { success: false, error: '访问被拒绝：路径不在安全范围内' }
      // 同 handleDeletePath：符号链接/junction 解析真实落点后二次校验
      const real = realpathSync(from)
      if (!isAgentPathInScope(real)) return { success: false, error: '访问被拒绝：路径不在安全范围内' }
      const to = resolve(dirname(from), name)
      // Windows/macOS 默认文件系统不区分大小写，仅改大小写视作未变化
      if (to.toLowerCase() === from.toLowerCase()) return { success: false, error: '名称未发生变化' }
      if (existsSync(to)) return { success: false, error: `同名项已存在：${name}` }
      renameSync(from, to)
      return { success: true, newPath: to, message: `✅ 已重命名为：${to}` }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  }
  ipcMain.handle('rename-path', (_e, fromPath, newName) => handleRenamePath(fromPath, newName))

  // ── Agent Code：Git 变更（只读 diff 查看）────────────────
  // 在工作区跑 git，返回改动文件清单 + 相对 HEAD 的 unified diff（含未跟踪文件内容）。
  // 严格只读：不做 add/commit/checkout 等写操作。
  function runGit(args: string[], cwd: string, timeoutMs = 15000): Promise<{ ok: boolean; code: number; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      let done = false
      let child: ReturnType<typeof spawn>
      try {
        child = spawn('git', args, { cwd, windowsHide: true, env: sanitizeCommandEnv() })
      } catch (e) {
        resolve({ ok: false, code: -1, stdout: '', stderr: e instanceof Error ? e.message : String(e) })
        return
      }
      const out: Buffer[] = []
      const err: Buffer[] = []
      const timer = setTimeout(() => {
        if (done) return
        done = true
        try { child.kill() } catch { /* ok */ }
        resolve({ ok: false, code: -1, stdout: decodeCommandOutput(Buffer.concat(out)), stderr: 'git 命令超时' })
      }, timeoutMs)
      child.stdout?.on('data', (d: Buffer) => out.push(d))
      child.stderr?.on('data', (d: Buffer) => err.push(d))
      child.on('error', (e) => { if (done) return; done = true; clearTimeout(timer); resolve({ ok: false, code: -1, stdout: '', stderr: e instanceof Error ? e.message : String(e) }) })
      child.on('close', (code) => { if (done) return; done = true; clearTimeout(timer); resolve({ ok: code === 0, code: code ?? -1, stdout: decodeCommandOutput(Buffer.concat(out)), stderr: decodeCommandOutput(Buffer.concat(err)) }) })
    })
  }

  // 把 `git diff` 的整段 unified 输出按文件切分为 { 路径 -> diff 块 }。
  // 路径优先取 `+++ b/<path>`；删除文件（+++ /dev/null）时取 `--- a/<path>`。
  function splitGitDiff(diff: string): Record<string, string> {
    const map: Record<string, string> = {}
    if (!diff) return map
    const lines = diff.split('\n')
    let cur: string[] | null = null
    let curPath = ''
    let oldPath = ''
    const flush = () => { if (cur && curPath) map[curPath] = cur.join('\n') }
    for (const line of lines) {
      if (line.startsWith('diff --git ')) {
        flush()
        cur = [line]; curPath = ''; oldPath = ''
        // 兜底：二进制/模式变更块没有 +++ b/ 行，先从头部 `a/x b/y` 取路径（+++ b/ 会覆盖之，更可靠）
        const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line)
        if (m) curPath = m[2]
      } else if (cur) {
        cur.push(line)
        if (line.startsWith('--- a/')) oldPath = line.slice(6)
        else if (line.startsWith('+++ b/')) curPath = line.slice(6)
        else if (line.startsWith('+++ ') && line.includes('/dev/null')) curPath = oldPath
      }
    }
    flush()
    return map
  }

  // 解析 porcelain v1 状态行：'XY path' 或 'XY orig -> new'（重命名取 new）。X=暂存态，Y=工作区态。
  function parseGitPorcelain(text: string): Array<{ path: string; x: string; y: string; untracked: boolean }> {
    const entries: Array<{ path: string; x: string; y: string; untracked: boolean }> = []
    for (const raw of text.split('\n')) {
      if (!raw) continue
      const xy = raw.slice(0, 2)
      let rest = raw.slice(3)
      if (xy === '??') { entries.push({ path: rest, x: '?', y: '?', untracked: true }); continue }
      const arrow = rest.indexOf(' -> ')
      if (arrow >= 0) rest = rest.slice(arrow + 4)
      entries.push({ path: rest, x: xy[0], y: xy[1], untracked: false })
    }
    return entries
  }

  // 二进制 diff 判定：git 的标记行「Binary files a/x and b/x differ」位于行首（列 0）；
  // 文本 diff 的内容行都带 +/-/空格 前缀，故用行首锚定，避免把「内容里出现 Binary files 字样」误判为二进制。
  function isBinaryDiff(diff: string): boolean {
    return /(?:^|\n)Binary files .+ differ/.test(diff)
  }

  ipcMain.handle('git-changes', async (_e, dir: string): Promise<{
    isRepo: boolean
    staged: Array<{ path: string; status: string; staged: boolean; untracked: boolean; binary: boolean; diff: string; content?: string }>
    unstaged: Array<{ path: string; status: string; staged: boolean; untracked: boolean; binary: boolean; diff: string; content?: string }>
    error?: string
  }> => {
    type F = { path: string; status: string; staged: boolean; untracked: boolean; binary: boolean; diff: string; content?: string }
    try {
      const cwd = resolveAgentPath(dir || '')
      if (!cwd || !existsSync(cwd)) return { isRepo: false, staged: [], unstaged: [] }
      // --no-optional-locks：让 git 仅读，不刷新/写入 .git/index，避免触发文件监听造成刷新回环。
      const base = ['-c', 'core.quotepath=false', '--no-optional-locks']
      const inside = await runGit([...base, 'rev-parse', '--is-inside-work-tree'], cwd)
      if (!inside.ok || inside.stdout.trim() !== 'true') return { isRepo: false, staged: [], unstaged: [] }
      const st = await runGit([...base, 'status', '--porcelain=v1', '-uall'], cwd)
      const stagedDiff = await runGit([...base, 'diff', '--cached', '--no-color'], cwd)
      const unstagedDiff = await runGit([...base, 'diff', '--no-color'], cwd)
      const stagedByPath = splitGitDiff(stagedDiff.stdout)
      const unstagedByPath = splitGitDiff(unstagedDiff.stdout)
      const CONTENT_CAP = 200 * 1024
      const staged: F[] = []
      const unstaged: F[] = []
      for (const e of parseGitPorcelain(st.stdout)) {
        if (e.untracked) {
          const abs = join(cwd, e.path)
          let binary = false; let content = ''
          try {
            const buf = readFileSync(abs)
            const a = analyzeBuffer(buf)
            if (a.binary) binary = true
            else content = buf.subarray(0, CONTENT_CAP).toString(a.encoding as BufferEncoding).replace(/\r\n/g, '\n')
          } catch { /* 读不到（目录/权限）→ 忽略内容 */ }
          unstaged.push({ path: e.path, status: '?', staged: false, untracked: true, binary, diff: '', content })
          continue
        }
        // X（暂存态）非空 → 已暂存组；Y（工作区态）非空 → 更改组。同一文件可同时出现在两组。
        if (e.x !== ' ' && e.x !== '?') {
          const diff = stagedByPath[e.path] || ''
          staged.push({ path: e.path, status: e.x, staged: true, untracked: false, binary: isBinaryDiff(diff), diff })
        }
        if (e.y !== ' ' && e.y !== '?') {
          const diff = unstagedByPath[e.path] || ''
          unstaged.push({ path: e.path, status: e.y, staged: false, untracked: false, binary: isBinaryDiff(diff), diff })
        }
      }
      return { isRepo: true, staged, unstaged }
    } catch (e) {
      return { isRepo: false, staged: [], unstaged: [], error: e instanceof Error ? e.message : String(e) }
    }
  })

  // ── Agent Code：Git 暂存/取消暂存（单文件）────────────
  ipcMain.handle('git-stage-file', async (_e, dir: string, filePath: string): Promise<{ success: boolean; error?: string }> => {
    try {
      const cwd = resolveAgentPath(dir || '')
      if (!cwd || !existsSync(cwd)) return { success: false, error: '目录不存在' }
      const r = await runGit(['add', '--', filePath], cwd)
      return { success: r.ok, error: r.ok ? undefined : r.stderr }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  })

  ipcMain.handle('git-unstage-file', async (_e, dir: string, filePath: string): Promise<{ success: boolean; error?: string }> => {
    try {
      const cwd = resolveAgentPath(dir || '')
      if (!cwd || !existsSync(cwd)) return { success: false, error: '目录不存在' }
      const r = await runGit(['restore', '--staged', '--', filePath], cwd)
      return { success: r.ok, error: r.ok ? undefined : r.stderr }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  })

  ipcMain.handle('git-discard-file', async (_e, dir: string, filePath: string): Promise<{ success: boolean; error?: string }> => {
    try {
      const cwd = resolveAgentPath(dir || '')
      if (!cwd || !existsSync(cwd)) return { success: false, error: '目录不存在' }
      const r = await runGit(['restore', '--', filePath], cwd)
      return { success: r.ok, error: r.ok ? undefined : r.stderr }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  })

  ipcMain.handle('git-stage-all', async (_e, dir: string): Promise<{ success: boolean; error?: string }> => {
    try {
      const cwd = resolveAgentPath(dir || '')
      if (!cwd || !existsSync(cwd)) return { success: false, error: '目录不存在' }
      const r = await runGit(['add', '-u'], cwd)
      return { success: r.ok, error: r.ok ? undefined : r.stderr }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  })

  ipcMain.handle('git-unstage-all', async (_e, dir: string): Promise<{ success: boolean; error?: string }> => {
    try {
      const cwd = resolveAgentPath(dir || '')
      if (!cwd || !existsSync(cwd)) return { success: false, error: '目录不存在' }
      // restore --staged . 会把已暂存的新增文件一并退回 untracked
      const r = await runGit(['restore', '--staged', '--', '.'], cwd)
      return { success: r.ok, error: r.ok ? undefined : r.stderr }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  })

  ipcMain.handle('git-discard-all', async (_e, dir: string): Promise<{ success: boolean; error?: string }> => {
    try {
      const cwd = resolveAgentPath(dir || '')
      if (!cwd || !existsSync(cwd)) return { success: false, error: '目录不存在' }
      const r = await runGit(['restore', '--', '.'], cwd)
      return { success: r.ok, error: r.ok ? undefined : r.stderr }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  })

  // ── Git 分支管理 ──
  ipcMain.handle('git-list-branches', async (_e, dir: string): Promise<{
    branches: Array<{ name: string; current: boolean }>
    error?: string
  }> => {
    try {
      const cwd = resolveAgentPath(dir || '')
      if (!cwd || !existsSync(cwd)) return { branches: [] }
      const r = await runGit(['branch', '--no-color'], cwd)
      if (!r.ok) return { branches: [], error: r.stderr }
      const branches = r.stdout.split('\n')
        .filter(Boolean)
        .map(line => ({
          current: line.startsWith('* '),
          name: line.replace(/^\*\s+/, '').trim(),
        }))
      return { branches }
    } catch (e) {
      return { branches: [], error: e instanceof Error ? e.message : String(e) }
    }
  })

  ipcMain.handle('git-checkout-branch', async (_e, dir: string, branch: string): Promise<{
    success: boolean; error?: string
  }> => {
    try {
      const cwd = resolveAgentPath(dir || '')
      if (!cwd || !existsSync(cwd)) return { success: false, error: '目录不存在' }
      const r = await runGit(['checkout', branch], cwd)
      return { success: r.ok, error: r.ok ? undefined : r.stderr }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  })

  // ── Git 提交历史 / 单次提交 diff（变更面板「已提交」作用域，严格只读）──
  // 字段用 \x1f、记录用 \x1e 分隔：提交标题是单行文本，不含这两个控制字符，比按空格或换行
  // 切分安全（已实测 git log --pretty=format:%H%x1f…%x1e 原样输出，中文标题不被转义）。
  ipcMain.handle('git-log', async (_e, dir: string, limit = 60): Promise<{
    isRepo: boolean
    commits: Array<{ hash: string; shortHash: string; author: string; time: number; subject: string }>
    error?: string
  }> => {
    try {
      const cwd = resolveAgentPath(dir || '')
      if (!cwd || !existsSync(cwd)) return { isRepo: false, commits: [] }
      const base = ['-c', 'core.quotepath=false', '--no-optional-locks']
      const n = Math.max(1, Math.min(Math.floor(Number(limit)) || 60, 500))
      const r = await runGit([...base, 'log', '--pretty=format:%H%x1f%h%x1f%an%x1f%at%x1f%s%x1e', '-n', String(n)], cwd)
      if (!r.ok) {
        const msg = r.stderr.trim()
        // 还没有任何提交的空仓库按「无历史」返回，前端只给提示不报错
        if (/not a git repository|does not have any commits|unknown revision/i.test(msg)) return { isRepo: true, commits: [] }
        return { isRepo: false, commits: [], error: msg || 'git log 失败' }
      }
      const commits = r.stdout.split('\x1e')
        .map(s => s.replace(/^\n+/, ''))
        .filter(Boolean)
        .map(seg => {
          const [hash = '', shortHash = '', author = '', at = '', subject = ''] = seg.split('\x1f')
          return { hash, shortHash, author, time: Number(at) * 1000, subject }
        })
      return { isRepo: true, commits }
    } catch (e) {
      return { isRepo: false, commits: [], error: e instanceof Error ? e.message : String(e) }
    }
  })

  // `git show --format=` 只输出 diff 体（根提交同样可用，不需要特判父提交）。
  ipcMain.handle('git-commit-diff', async (_e, dir: string, hash: string): Promise<{
    files: Array<{ path: string; status: string; staged: boolean; untracked: boolean; binary: boolean; diff: string }>
    error?: string
  }> => {
    try {
      const cwd = resolveAgentPath(dir || '')
      if (!cwd || !existsSync(cwd)) return { files: [], error: '目录不存在' }
      // hash 直接进 argv（不经 shell），仍限死 ref 合法字符并挡掉 `..`，避免把怪异字符串交给 git
      if (!/^[\w][\w.@-]{2,127}$/.test(hash) || hash.includes('..')) return { files: [], error: '提交号不合法' }
      const base = ['-c', 'core.quotepath=false', '--no-optional-locks']
      const r = await runGit([...base, 'show', '--no-color', '--format=', '--find-renames', hash], cwd)
      if (!r.ok) return { files: [], error: r.stderr.trim() || '读取提交失败' }
      const files = Object.entries(splitGitDiff(r.stdout)).map(([path, diff]) => ({
        path,
        // 状态从块头判定，省一次 --name-status 调用
        status: /^new file mode/m.test(diff) ? 'A' : /^deleted file mode/m.test(diff) ? 'D' : /^rename from /m.test(diff) ? 'R' : 'M',
        staged: false,
        untracked: false,
        binary: isBinaryDiff(diff),
        diff,
      }))
      files.sort((a, b) => a.path.localeCompare(b.path))
      return { files }
    } catch (e) {
      return { files: [], error: e instanceof Error ? e.message : String(e) }
    }
  })
}

// ── 辅助函数 ──────────────────────────────────────────────
/**
 * 将命令输出的原始 Buffer 解码为字符串，兼容 Windows 中文环境下的两种编码：
 * 优先按 UTF-8 解码（node/git/npm 等现代程序）；若含非法 UTF-8 序列（cmd 内部命令
 * 经管道输出 GBK/CP936），则回退用 GBK 解码，避免中文乱码。
 */
function decodeCommandOutput(buf: Buffer | string | undefined): string {
  if (typeof buf === 'string') return buf
  if (!buf || buf.length === 0) return ''
  const asUtf8 = buf.toString('utf8')
  // U+FFFD 替换字符说明存在非法 UTF-8 字节，大概率是 GBK 输出
  if (!asUtf8.includes('\uFFFD')) return asUtf8
  try {
    return iconv.decode(buf, 'gbk')
  } catch {
    return asUtf8
  }
}

// fetch-webpage 响应体上限：下游仅截取 8192 字符，5MB 远超所需，防恶意超大响应耗尽内存
const FETCH_TEXT_MAX_BYTES = 5 * 1024 * 1024

function fetchText(url: string, timeout = 10_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = net.request({ url, headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36' } })
    const t = setTimeout(() => { req.abort(); reject(new Error('请求超时')) }, timeout)
    req.on('response', (res) => {
      clearTimeout(t)
      if (res.statusCode !== 200) {
        reject(new Error(`HTTP ${res.statusCode}`))
        return
      }
      const chunks: Buffer[] = []
      let received = 0
      // 响应体阶段：总量上限 + 空闲超时（每收到数据重置），防 body 中途 stall 永挂
      let idle = setTimeout(() => { req.abort(); reject(new Error('响应接收超时')) }, timeout)
      res.on('data', (c: Buffer) => {
        clearTimeout(idle)
        received += c.length
        if (received > FETCH_TEXT_MAX_BYTES) { req.abort(); reject(new Error('响应体过大')); return }
        chunks.push(c)
        idle = setTimeout(() => { req.abort(); reject(new Error('响应接收超时')) }, timeout)
      })
      res.on('end', () => { clearTimeout(idle); resolve(Buffer.concat(chunks).toString('utf-8')) })
      res.on('error', (err: Error) => { clearTimeout(idle); reject(err) })
    })
    req.on('error', (err) => { clearTimeout(t); reject(err) })
    req.end()
  })
}

function stripHtml(html: string): string {
  return html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_m, d) => String.fromCharCode(parseInt(d, 10)))
    .replace(/&ensp;|&emsp;|&thinsp;/g, ' ')
    .replace(/&hellip;/g, '…')
    .replace(/&mdash;/g, '—')
    .replace(/&ndash;/g, '–')
}

// 从模型 README(markdown) 中抽取首段描述，用于详情面板简介展示
function firstReadmeParagraph(md: string): string {
  if (!md) return ''
  let text = md
  // 去掉 YAML frontmatter
  if (text.startsWith('---')) {
    const end = text.indexOf('\n---', 3)
    if (end !== -1) text = text.slice(end + 4)
  }
  const specialRe = /^(#{1,6}\s|!\[|<!--|<\!--|<\/?[a-zA-Z]|[\|>]|```)/
  const paraLines: string[] = []
  let started = false
  for (const ln of text.split('\n')) {
    const line = ln.trim()
    if (!line) { if (started) break; continue }
    if (specialRe.test(line)) { if (started) break; continue }
    const clean = line
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/`([^`]*)`/g, '$1')
      .replace(/[*_~]/g, '')
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (!clean) { if (started) break; continue }
    started = true
    paraLines.push(clean)
  }
  let result = paraLines.join(' ')
  if (result.length > 280) result = result.slice(0, 280) + '…'
  return result
}

// isPrivateIp / validateUrl / validateUrlAsync 已抽至 ipc-helpers/security.ts（供单元测试直接导入）

