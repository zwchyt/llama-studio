/**
 * 助手正文里的「工作区文件引用」——解析、校验、跳转。
 *
 * 正文里形如 `src/foo.ts:42` 的行内代码、`[foo.ts](src/foo.ts)` 的链接、
 * ```ts src/foo.ts:42 围栏 info 里的来源，都应该能点开右侧预览并定位到对应行。
 * 本模块负责三件事：
 *   1. 把一段文本解析成 { 路径, 行号 }——只认明确的路径写法，宁可漏判不可误判；
 *   2. 把相对路径按当前工作区解析成绝对路径，并拦掉 `..` 越出工作区；
 *   3. 用 statFile 预校验存在性，只把真实存在的引用变成可点击——普通单词、包名、
 *      URL 因此不会被误判成文件。
 *
 * 为什么是模块级快照 + 广播，而不是 props / context：
 * markstream 的节点覆写组件是 setCustomComponents 全局注册的，拿不到使用方的实例 props
 * （见 markdown/markstream.tsx 头部注释）；工作区根又会在会话/项目切换后变化。所以用
 * 「模块级快照 + 订阅」让已挂载的引用在根变化、或别处校验完成时自动重算重渲染。
 * 这与项目里 workspaceRoot.ts、markstream.tsx 的 _hfBase 是同一套路。
 *
 * 安全边界：renderer 侧做 `..` 折叠 + 工作区前缀校验（双保险之一）；主进程的
 * stat-file 自己还走 resolveAgentPath + confineRead，越界直接返回 null。
 */

import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { notify } from '../store/notificationStore'

// ── 存在性缓存 ──────────────────────────────────────────────
// 缓存的是「这一瞬间存在」这个事实，不是文件内容；TTL 只用来让「文件后来被创建」
// 能在合理时间内被发现，避免用户删掉文件后链接永久失真。
const EXISTS_TTL = 30_000
const existsCache = new Map<string, { exists: boolean; at: number }>()
const inflight = new Map<string, Promise<void>>()

// ── 工作区根：模块级快照 + 广播 ──────────────────────────────
let workspaceRoot = ''
let version = 0
const listeners = new Set<() => void>()

function emit(): void {
  version++
  for (const fn of listeners) fn()
}

// 校验是并发发出的（一条消息里可能有好几个引用），每个都在自己的 then 里 emit 的话，
// 一次挂载会连着重渲染好几轮。合并到同一微任务里只广播一次。
let emitScheduled = false
function scheduleEmit(): void {
  if (emitScheduled) return
  emitScheduled = true
  queueMicrotask(() => { emitScheduled = false; emit() })
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb)
  return () => { listeners.delete(cb) }
}

function getVersion(): number {
  return version
}

/** 由工作台视图写入当前工作区根（空串 = 纯聊天模式，本模块整体不启用）。 */
export function setFileLinkWorkspace(dir: string): void {
  const next = (dir || '').replace(/\\/g, '/').replace(/\/+$/, '')
  if (next === workspaceRoot) return
  workspaceRoot = next
  // 换工作区后旧的校验结果不再有意义（同名字符串在不同项目下指向不同文件）
  existsCache.clear()
  emit()
}

// ── 跳转回调：由工作台视图注入 openFileAtLine ────────────────
// endLine 只在范围引用（`a.ts:10-15`）时给，预览据此整段高亮
type FileLinkOpener = (abs: string, line?: number, endLine?: number) => void
let opener: FileLinkOpener | null = null

export function setFileLinkOpener(fn: FileLinkOpener | null): void {
  opener = fn
}

// ── 存在性校验 ──────────────────────────────────────────────
function ensureChecked(abs: string): void {
  const hit = existsCache.get(abs)
  if (hit && Date.now() - hit.at < EXISTS_TTL) return
  if (inflight.has(abs)) return
  const task = window.api.statFile(abs)
    .then(st => { existsCache.set(abs, { exists: !!st, at: Date.now() }) })
    .catch(() => { existsCache.set(abs, { exists: false, at: Date.now() }) })
    .finally(() => { inflight.delete(abs); scheduleEmit() })
  inflight.set(abs, task)
}

// ── 路径解析 ────────────────────────────────────────────────
// 协议类文本一律不认（linkify 产生的裸 URL、mailto、data: 等）。
// 注意只排除带 `//` 的协议：`C:\a.ts` 的盘符冒号不能被当成协议分隔。
const PROTOCOL_RE = /^[a-z][a-z0-9+.-]*:\/\//i
const BARE_SCHEME_RE = /^(mailto|tel|data|javascript|vbscript):/i

// 无扩展名但确实是文件的名字（其余无扩展名的文本一律不当路径，避免把目录名变链接）
const KNOWN_BARE_FILES = /^(Makefile|Dockerfile|LICENSE|README|CHANGELOG|Procfile|Gemfile|Rakefile|CMakeLists\.txt)$/i

// 常见目录名：statFile 对目录同样返回非 null，光靠存在性拦不住，先按名字排掉。
// 正文里 `src/renderer/src/components` 这种目录路径很常见，误判成文件就会变成
// 「点开即报错」的链接。
const DIR_NAMES = new Set([
  '.git', '.github', '.next', '.cache', '.venv', '.idea', '.vscode', '.turbo', '.gradle',
  'node_modules', 'dist', 'out', 'build', 'coverage',
])

export interface ParsedFileRef {
  path: string
  line?: number
  endLine?: number
}

/**
 * 把一段文本解析成「路径 + 行号」。支持：
 *   path:42 / path:42-60 / path:42:8（列号忽略）/ path#L42 / path#L42-L60
 * 分隔符容错：全角冒号（：）、en/em dash（– —）、波浪线（~）都算——中文输入法下模型
 * 常把 `:` 和 `-` 打成全角，按半角死磕会让这些引用点了不跳。
 * 盘符冒号靠「三段优先 + 惰性前缀」区分：`C:\a.ts:42` 的 `C:` 不会被当行号分隔符。
 */
export function parseFileRef(raw: string): ParsedFileRef | null {
  const s = (raw || '').trim()
  if (!s || s.length > 300) return null
  if (PROTOCOL_RE.test(s) || BARE_SCHEME_RE.test(s)) return null

  // path#L42-L60 / path#L42
  let m = /^(.+?)#L(\d+)(?:[-–—~]L?(\d+))?$/i.exec(s)
  if (m) return { path: m[1], line: Number(m[2]), endLine: m[3] ? Number(m[3]) : undefined }

  // path:42:8（行:列）——必须排在「行号」之前，否则会被切成 path="a.ts:42"、line=8
  m = /^(.+)[:：](\d+)[:：](\d+)$/.exec(s)
  if (m) return { path: m[1], line: Number(m[2]) }

  // path:42-60 / path:42
  m = /^(.+?)[:：](\d+)(?:[-–—~](\d+))?$/.exec(s)
  if (m) return { path: m[1], line: Number(m[2]), endLine: m[3] ? Number(m[3]) : undefined }

  return { path: s }
}

/** 是否值得当作「文件路径」去校验存在性（不做任何 IO）。 */
function looksLikeFile(p: string): boolean {
  if (!p || p.length > 260) return false
  // 空格、引号、括号、通配符、管道符：出现在路径里通常意味着这不是路径，而是一段代码/命令
  if (/[\s"'`<>()|*?]/.test(p)) return false
  if (p.startsWith('-') || p.includes('@')) return false
  const base = p.split(/[\\/]/).pop() || ''
  if (!base || base === '.' || base === '..') return false
  if (DIR_NAMES.has(base.toLowerCase())) return false
  if (KNOWN_BARE_FILES.test(base)) return true
  // 必须有扩展名（无扩展名的靠上面的白名单）。目录路径因此不会被当成文件——
  // 误判成本不对称：漏判只是少一个链接，误判是点开就报错。
  return /\.[A-Za-z0-9]{1,10}$/.test(base)
}

/** 折叠 `.` / `..`；`..` 越过根时返回 null（越界）。 */
function foldPath(p: string): string | null {
  const isAbs = p.startsWith('/')
  const segs = p.split('/').filter(s => s !== '' && s !== '.')
  const out: string[] = []
  for (const s of segs) {
    if (s === '..') {
      if (!out.length) return null
      out.pop()
      continue
    }
    out.push(s)
  }
  return (isAbs ? '/' : '') + out.join('/')
}

/** 相对路径按工作区解析为绝对路径；绝对路径必须仍在工作区内，否则返回 null。 */
function resolveInWorkspace(p: string, root: string): string | null {
  const rootN = foldPath(root)
  if (!rootN) return null
  const unified = p.replace(/\\/g, '/')
  const isAbs = /^[a-zA-Z]:\//.test(unified) || unified.startsWith('/')
  const joined = isAbs ? unified : `${rootN}/${unified.replace(/^\/+/, '')}`
  const abs = foldPath(joined)
  if (!abs) return null
  const a = abs.toLowerCase()
  const r = rootN.toLowerCase()
  // Windows 盘符大小写可能不一致，比较忽略大小写
  if (a !== r && !a.startsWith(r + '/')) return null
  return abs
}

export interface FileRefTarget {
  abs: string
  line?: number
  endLine?: number
  exists: boolean
}

function resolveTarget(raw: string, root: string): { abs: string; line?: number; endLine?: number } | null {
  if (!root) return null
  const parsed = parseFileRef(raw)
  if (!parsed || !looksLikeFile(parsed.path)) return null
  const abs = resolveInWorkspace(parsed.path, root)
  if (!abs) return null
  return { abs, line: parsed.line, endLine: parsed.endLine }
}

/**
 * 把一段正文文本解析成可跳转目标；不存在（或不像路径 / 越界 / 无工作区）时返回 null。
 * exists 为 false 表示「还没校验完或确实不存在」——调用方一律按普通文本渲染即可。
 */
export function useFileRefTarget(raw: string): FileRefTarget | null {
  useSyncExternalStore(subscribe, getVersion, getVersion)
  const target = useMemo(() => resolveTarget(raw, workspaceRoot), [raw, workspaceRoot])
  const abs = target?.abs
  useEffect(() => {
    if (abs) ensureChecked(abs)
  }, [abs])
  if (!target) return null
  return { ...target, exists: existsCache.get(target.abs)?.exists === true }
}

/** 工作区相对路径（仅用于提示文案）。 */
function displayPath(abs: string): string {
  const a = abs.replace(/\\/g, '/')
  const r = workspaceRoot
  if (r && a.toLowerCase().startsWith(r.toLowerCase() + '/')) return a.slice(r.length + 1)
  return a
}

/** 点击/回车：先确认文件还在（缓存可能陈旧），不在就就地提示、不跳转。 */
export async function openFileRef(abs: string, line?: number, endLine?: number): Promise<void> {
  const fn = opener
  if (!fn) {
    notify('当前没有可用的文件预览面板', 'info')
    return
  }
  let ok = true
  try {
    ok = !!(await window.api.statFile(abs))
  } catch {
    ok = false
  }
  if (!ok) {
    existsCache.set(abs, { exists: false, at: Date.now() })
    emit()
    notify(`文件不存在：${displayPath(abs)}`, 'error')
    return
  }
  fn(abs, line, endLine)
}

/** 拖选文字时不触发跳转：用户是在选内容，不是在点链接。 */
export function isTextSelected(): boolean {
  const sel = window.getSelection()
  return !!sel && !sel.isCollapsed && sel.toString().length > 0
}
