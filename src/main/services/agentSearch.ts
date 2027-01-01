// Agent 文件检索公共工具（glob / grep / listDir 共用）与 Grep 执行核心。
// Grep 默认走原生 Rust 内核（Windows x64，napi AsyncTask 在 libuv 线程池执行，不阻塞主进程），
// 原生不可用、或正则/glob 含 Rust regex 不支持的语法时回退到本文件的 JS 实现；
// 两侧遍历顺序（按文件名排序）与输出格式保持一致。
import { readFileSync, readdirSync, statSync } from 'fs'
import { basename, join, relative } from 'path'
import { getNativeIndexEngine } from '../native/indexEngine'
import { recordNativeFallback } from './nativeContract'

export const GLOB_GREP_IGNORE_DIRS = new Set(['.git', 'node_modules'])

// gitignore 单一真源：读取项目根 .gitignore，作为 ListDir/Grep 过滤依据
export interface GitignorePattern { negated: boolean; re: RegExp; anchored: boolean }
const gitignoreCache = new Map<string, { patterns: GitignorePattern[]; mtime: number }>()
export function parseGitignoreLine(line: string): GitignorePattern | null {
  let s = line.trim()
  if (!s || s.startsWith('#')) return null
  let negated = false
  if (s.startsWith('!')) { negated = true; s = s.slice(1).trim() }
  const anchored = s.startsWith('/')
  s = s.replace(/^\/+/, '')
  if (!s) return null
  // 转为正则：支持 ** * ? 并保留 /
  let re = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    if (c === '*') {
      if (s[i + 1] === '*') {
        re += '.*'
        i++
        if (s[i + 1] === '/') i++ // 吃掉 **/ 的斜杠
      } else {
        re += '[^/]*'
      }
    } else if (c === '?') re += '[^/]'
    else if ('+^${}()|[]\\.'.includes(c)) re += '\\' + c
    else re += c
  }
  return { negated, anchored, re: new RegExp('^(?:.*/)?' + re + '(?:/.*)?$') }
}
export function loadGitignorePatterns(root: string): GitignorePattern[] {
  const igPath = join(root, '.gitignore')
  try {
    const st = statSync(igPath)
    const cached = gitignoreCache.get(root)
    if (cached && cached.mtime === st.mtimeMs) return cached.patterns
    const text = readFileSync(igPath, 'utf-8')
    const patterns = text.split('\n').map(parseGitignoreLine).filter((p): p is GitignorePattern => !!p)
    gitignoreCache.set(root, { patterns, mtime: st.mtimeMs })
    return patterns
  } catch { return [] }
}
export function isGitignored(relPath: string, patterns: GitignorePattern[]): boolean {
  if (patterns.length === 0) return false
  const p = relPath.split('\\').join('/')
  let ignored = false
  for (const pat of patterns) {
    if (pat.re.test(p)) ignored = !pat.negated
  }
  return ignored
}

export function escapeRe(s: string): string {
  return s.replace(/[.+^${}()|[\]\\]/g, '\\$&')
}

// 把 glob 模式转换为正则（支持 ** * ? {a,b} [abc]）
export function globToRegExp(pattern: string): RegExp {
  let re = ''
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        re += '.*' // ** 匹配任意（含 /）
        i++
        if (pattern[i + 1] === '/') i++ // 跳过 **/ 中的 /
      } else {
        re += '[^/]*' // * 不匹配 /
      }
    } else if (c === '?') {
      re += '[^/]'
    } else if (c === '{') {
      const end = pattern.indexOf('}', i)
      if (end > i) {
        re += '(' + pattern.slice(i + 1, end).split(',').map(escapeRe).join('|') + ')'
        i = end
      } else {
        re += escapeRe(c)
      }
    } else if (c === '[') {
      const end = pattern.indexOf(']', i)
      if (end > i) {
        let cls = pattern.slice(i + 1, end)
        if (cls[0] === '!') cls = '^' + cls.slice(1)
        re += '[' + cls + ']'
        i = end
      } else {
        re += escapeRe(c)
      }
    } else {
      re += escapeRe(c)
    }
  }
  return new RegExp('^' + re + '$')
}

// 安全读取文本：跳过超大文件与二进制文件（含空字节）
export function readTextSafe(filePath: string, maxBytes: number): string | null {
  try {
    const st = statSync(filePath)
    if (st.size > maxBytes) return null
    const buf = readFileSync(filePath)
    if (buf.includes(0)) return null // 二进制
    return buf.toString('utf8')
  } catch {
    return null
  }
}

export const DEFAULT_MAX_CHARS_PER_LINE = 1000
export const GREP_MAX_BYTES = 5 * 1024 * 1024

export const TYPE_GLOB_MAP: Record<string, string> = {
  py: '*.py', js: '*.js', ts: '*.{ts,tsx}', 'c++': '*.{cpp,cc,cxx}',
  cpp: '*.{cpp,cc,cxx}', cc: '*.{cpp,cc,cxx}', c: '*.{c,h}',
  h: '*.{c,h}', java: '*.java', rs: '*.rs', rust: '*.rs',
  go: '*.go', css: '*.css', html: '*.html', json: '*.json',
  md: '*.md', markdown: '*.md', yaml: '*.{yaml,yml}', yml: '*.{yaml,yml}',
  toml: '*.toml', xml: '*.xml', sql: '*.sql', sh: '*.sh',
  bash: '*.sh', ps1: '*.ps1', powershell: '*.ps1', dockerfile: 'Dockerfile',
  makefile: 'Makefile', gitignore: '.gitignore',
}

// 敏感文件过滤（glob / grep 共用单一名单）：命中的密钥/凭证类文件不进入结果
export const SENSITIVE_FILES = new Set([
  '.env', '.env.local', '.env.development', '.env.production', '.env.example',
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'known_hosts',
  'credentials.json', 'credentials.yml', 'credentials.yaml',
  '.npmrc', '.pypirc', '.netrc', '*.key', '*.pem', '*.p12', '*.pfx', '*.keystore', '*.jks'
])
function matchSimple(name: string, pat: string): boolean {
  if (!pat.includes('*')) return name === pat
  const prefix = pat.slice(0, pat.indexOf('*'))
  const suffix = pat.slice(pat.indexOf('*') + 1)
  return name.startsWith(prefix) && (suffix === '' || name.endsWith(suffix))
}
export function isSensitiveName(name: string): boolean {
  if (SENSITIVE_FILES.has(name)) return true
  return [...SENSITIVE_FILES].some(p => p.includes('*') && matchSimple(name, p))
}

/** 截断过长的行 */
export function trimLine(line: string, maxChars: number): string {
  if (line.length <= maxChars) return line
  return line.slice(0, maxChars) + ` [... truncated ${line.length - maxChars} chars]`
}

export interface GrepCoreOptions {
  root: string
  pattern: string
  globPattern?: string
  outputMode: 'content' | 'files_with_matches' | 'count'
  headLimit: number
  ignoreCase: boolean
  context: number
  showLineNumbers: boolean
  timeoutMs: number
  maxBytes?: number
  cancelId?: number
  onProgress?: (e: { phase: string; processed: number; total?: number | null }) => void
}

export interface GrepCoreResult {
  success: boolean
  content?: string
  numFiles?: number
  truncated?: boolean
  timedOut: boolean
  error?: string
  errorCode?: string
  cancelled?: boolean
}

/** Grep 执行核心：优先原生内核，失败/不支持时回退 JS 实现 */
export async function handleGrepCore(opts: GrepCoreOptions): Promise<GrepCoreResult> {
  const native = getNativeIndexEngine()
  if (native?.grepSearch) {
    try {
      const r = await (opts.onProgress
        ? native.grepSearch({
            root: opts.root,
            pattern: opts.pattern,
            ...(opts.globPattern ? { glob: opts.globPattern } : {}),
            outputMode: opts.outputMode,
            headLimit: opts.headLimit,
            ignoreCase: opts.ignoreCase,
            context: opts.context,
            showLineNumbers: opts.showLineNumbers,
            maxBytes: opts.maxBytes ?? GREP_MAX_BYTES,
            timeoutMs: opts.timeoutMs,
            ...(opts.cancelId != null ? { cancelId: opts.cancelId } : {}),
          }, opts.onProgress)
        : native.grepSearch({
            root: opts.root,
            pattern: opts.pattern,
            ...(opts.globPattern ? { glob: opts.globPattern } : {}),
            outputMode: opts.outputMode,
            headLimit: opts.headLimit,
            ignoreCase: opts.ignoreCase,
            context: opts.context,
            showLineNumbers: opts.showLineNumbers,
            maxBytes: opts.maxBytes ?? GREP_MAX_BYTES,
            timeoutMs: opts.timeoutMs,
            ...(opts.cancelId != null ? { cancelId: opts.cancelId } : {}),
          }))
      if (r && !r.fallback) {
        const base = {
          success: r.success,
          ...(r.content != null ? { content: r.content } : {}),
          ...(r.numFiles != null ? { numFiles: r.numFiles } : {}),
          ...(r.truncated != null ? { truncated: r.truncated } : {}),
          timedOut: r.timedOut === true,
          ...(r.error != null ? { error: r.error } : {}),
          ...(r.errorCode != null ? { errorCode: r.errorCode } : {}),
          ...(r.cancelled != null ? { cancelled: r.cancelled } : {}),
        }
        // 权限拒绝/取消/参数错误：契约规定不回退 TS，直接返回错误
        if (!r.success && r.errorCode && r.errorCode !== 'E_NATIVE_FAILURE') return base
        if (r.success) return base
        recordNativeFallback('grep', 'NATIVE_ERROR')
        return grepJs(opts)
      }
      recordNativeFallback('grep', r?.fallback ? 'UNSUPPORTED_INPUT' : 'NATIVE_ERROR')
    } catch (err) {
      console.warn('[grep] 原生执行失败，回退 JS 实现：', err)
      recordNativeFallback('grep', 'NATIVE_ERROR')
    }
  } else {
    recordNativeFallback('grep', 'ENGINE_UNAVAILABLE')
  }
  return grepJs(opts)
}

/** JS 参考实现（原生不可用/语法不支持时的回退），语义与原 ipc.ts 内实现一致 */
export async function grepJs(opts: GrepCoreOptions): Promise<GrepCoreResult> {
  const root = opts.root
  const mode = opts.outputMode
  const headLimit = opts.headLimit
  const flags = opts.ignoreCase ? 'i' : ''
  let regex: RegExp
  try { regex = new RegExp(opts.pattern, flags) } catch (e) {
    return { success: false, error: `无效正则：${e instanceof Error ? e.message : String(e)}`, timedOut: false }
  }
  const globRe = opts.globPattern ? globToRegExp(opts.globPattern) : null
  const ctx = opts.context
  const showLineNumbers = opts.showLineNumbers
  const maxBytes = opts.maxBytes ?? GREP_MAX_BYTES
  let timedOut = false
  const deadline = Date.now() + opts.timeoutMs
  const checkTimeout = (): boolean => {
    if (!timedOut && Date.now() > deadline) timedOut = true
    return timedOut
  }
  const returnResult = (result: { success: boolean; content?: string; numFiles?: number; truncated?: boolean; error?: string }): GrepCoreResult => {
    return { ...result, timedOut }
  }
  try {
    const files: string[] = []
    const giPatterns = loadGitignorePatterns(root)
    const walk = (dir: string) => {
      if (files.length >= 20000) return
      let entries: any[]
      try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
      entries.sort((a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      for (const e of entries) {
        if (checkTimeout()) return
        const full = join(dir, e.name)
        const rel = relative(root, full).split('\\').join('/')
        if (isGitignored(rel, giPatterns)) continue
        if (e.isDirectory()) {
          if (GLOB_GREP_IGNORE_DIRS.has(e.name)) continue
          walk(full)
        } else if (e.isFile()) {
          if (globRe && !globRe.test(rel)) continue
          if (isSensitiveName(e.name)) continue
          files.push(full)
        }
      }
    }
    const rootStat = statSync(root)
    if (rootStat.isFile()) {
      if ((!globRe || globRe.test(basename(root))) && !isSensitiveName(basename(root))) files.push(root)
    } else {
      walk(root)
    }
    if (timedOut) {
      return returnResult({
        success: true,
        content: '搜索超时，返回部分结果。请缩小搜索范围或使用更具体的参数。',
        numFiles: 0,
        truncated: true
      })
    }

    const processLimit = headLimit === 0 ? Infinity : headLimit + 1

    if (mode === 'files_with_matches') {
      const matched: string[] = []
      for (const f of files) {
        if (checkTimeout()) break
        if (headLimit !== 0 && matched.length >= processLimit) break
        const text = readTextSafe(f, maxBytes)
        if (text === null) continue
        if (text.split('\n').some(l => regex.test(l))) matched.push(f)
      }
      const truncated = headLimit !== 0 && matched.length > headLimit
      const items = headLimit === 0 ? matched : matched.slice(0, headLimit)
      return returnResult({
        success: true,
        numFiles: items.length,
        truncated,
        content: items.length ? `Found ${items.length} file(s):\n${items.join('\n')}${truncated ? '\n(结果已截断)' : ''}` : 'No files found.'
      })
    }

    if (mode === 'count') {
      const lines: string[] = []
      let total = 0
      for (const f of files) {
        if (checkTimeout()) break
        if (headLimit !== 0 && lines.length >= processLimit) break
        const text = readTextSafe(f, maxBytes)
        if (text === null) continue
        const c = text.split('\n').filter(l => regex.test(l)).length
        if (c > 0) { lines.push(`${f}:${c}`); total += c }
      }
      const truncated = headLimit !== 0 && lines.length > headLimit
      const items = headLimit === 0 ? lines : lines.slice(0, headLimit)
      return returnResult({
        success: true,
        numFiles: items.length,
        truncated,
        content: `Found ${total} matches across ${items.length} file(s):\n${items.join('\n')}${truncated ? '\n(结果已截断)' : ''}`
      })
    }

    const outLines: string[] = []
    let fileCount = 0
    for (const f of files) {
      if (checkTimeout()) break
      if (headLimit !== 0 && outLines.length >= processLimit) break
      const text = readTextSafe(f, maxBytes)
      if (text === null) continue
      const fileLines = text.split('\n')
      const wanted = new Set<number>()
      for (let i = 0; i < fileLines.length; i++) {
        if (regex.test(fileLines[i]!)) {
          for (let j = Math.max(0, i - ctx); j <= Math.min(fileLines.length - 1, i + ctx); j++) wanted.add(j)
        }
      }
      if (wanted.size === 0) continue
      fileCount++
      const sorted = [...wanted].sort((a, b) => a - b)
      for (const idx of sorted) {
        const line = trimLine(fileLines[idx]!, DEFAULT_MAX_CHARS_PER_LINE)
        outLines.push(showLineNumbers ? `${f}:${idx + 1}:${line}` : `${f}:${line}`)
      }
      if (headLimit !== 0 && outLines.length >= processLimit) break
    }
    const truncated = headLimit !== 0 && outLines.length > headLimit
    const items = headLimit === 0 ? outLines : outLines.slice(0, headLimit)
    return returnResult({
      success: true,
      numFiles: fileCount,
      truncated,
      content: items.length ? `${items.join('\n')}${truncated ? '\n(结果已截断)' : ''}` : 'No matches found.'
    })
  } catch (e) {
    return returnResult({ success: false, error: `搜索失败：${e instanceof Error ? e.message : String(e)}` })
  }
}
