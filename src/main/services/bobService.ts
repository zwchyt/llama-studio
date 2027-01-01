// Bob 3D 工具服务（主进程）：定位 backend/bob/<版本>/ 的 bob 主程序，按工作区沙箱执行
// `bob spec` / `bob eval --json` / 渲染出图。仅主进程可用（依赖本机可执行文件与文件系统）。
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, statSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { registerProcess, killProcessTreeAsync } from './processManager'

export interface BobEvalInput {
  path: string
  out?: string[]
  render?: string
  preview?: boolean
  scene?: boolean
  full?: boolean
}

export interface BobRenderInput {
  path: string
  out?: string
  preview?: boolean
  size?: string
  spp?: number
  fast?: boolean
}

/** 找到最新的 bob 主程序（backend/bob/<版本>/bob-windows-x86_64.exe，按修改时间取最新） */
export function findBobExe(bobRoot: string): string | null {
  if (!existsSync(bobRoot)) return null
  let best: { p: string; m: number } | null = null
  try {
    for (const d of readdirSync(bobRoot, { withFileTypes: true })) {
      if (!d.isDirectory()) continue
      const p = join(bobRoot, d.name, 'bob-windows-x86_64.exe')
      if (!existsSync(p)) continue
      const m = statSync(p).mtimeMs
      if (!best || m > best.m) best = { p, m }
    }
  } catch { /* ignore */ }
  return best?.p ?? null
}

function runProc(
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs: number
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolvePromise) => {
    const proc = spawn(cmd, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    registerProcess(proc, { kind: 'bob' })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let done = false
    const finish = (code: number | null): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolvePromise({ code, stdout, stderr, timedOut })
    }
    const timer = setTimeout(() => {
      timedOut = true
      void killProcessTreeAsync(proc)
    }, timeoutMs)
    proc.stdout?.on('data', (d: Buffer) => { stdout += d.toString('utf-8') })
    proc.stderr?.on('data', (d: Buffer) => { stderr += d.toString('utf-8') })
    proc.on('error', (e) => { stderr += `\n${e.message}`; finish(-1) })
    proc.on('exit', (code) => finish(code))
  })
}

/** 把相对路径解析到工作区内；越界返回 error */
function inWorkspace(workspaceDir: string, raw: string): { abs?: string; rel?: string; error?: string } {
  const base = resolve(workspaceDir || '.')
  const abs = isAbsolute(raw) ? resolve(raw) : resolve(base, raw)
  const rel = relative(base, abs)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return { error: `路径超出当前工作区：${raw}` }
  return { abs, rel }
}

/** 导出/渲染输出目录：统一落在工作区 bob-out/（已 gitignore，不进仓库） */
export const BOB_OUT_DIR = 'bob-out'

function outPath(workspaceDir: string, raw: string): { abs?: string; rel?: string; error?: string } {
  const base = resolve(workspaceDir || '.')
  const s = String(raw ?? '').trim().replace(/^\.\//, '')
  if (!s) return { error: '输出路径不能为空' }
  let abs: string
  if (isAbsolute(s)) abs = resolve(s)
  else if (s === BOB_OUT_DIR || s.startsWith(BOB_OUT_DIR + '/') || s.startsWith(BOB_OUT_DIR + '\\')) abs = resolve(base, s)
  else abs = resolve(base, BOB_OUT_DIR, s)
  const outRoot = resolve(base, BOB_OUT_DIR)
  const rel = relative(outRoot, abs)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    return { error: `输出路径必须位于工作区 ${BOB_OUT_DIR}/ 目录内：${raw}` }
  }
  return { abs, rel: `${BOB_OUT_DIR}/${rel.replace(/\\/g, '/')}` }
}

function parseJsonLine(stdout: string): Record<string, unknown> | null {
  const line = stdout.split(/\r?\n/).map(s => s.trim()).filter(s => s.startsWith('{')).pop()
  if (!line) return null
  try { return JSON.parse(line) as Record<string, unknown> } catch { return null }
}

/** 把 bob eval --json 的结果整理成模型易读的短报告 */
function formatEvalReport(parsed: Record<string, unknown>, written: string[], renderRel?: string): string {
  if (!parsed.ok) {
    return `❌ Bob 校验失败：${String(parsed.error || '未知错误')}`
  }
  const lines: string[] = [`✅ Bob 校验通过（${parsed.elapsed_ms ?? '?'}ms）`]
  const parts = (parsed.parts ?? {}) as Record<string, Record<string, unknown>>
  const names = Object.keys(parts)
  if (names.length > 0) {
    lines.push('部件：')
    for (const n of names) {
      const p = parts[n]
      const wt = p.watertight ? 'ok' : 'NO'
      let s = `- ${n}: F=${p.faces} WT=${wt} vol=${p.volume}`
      if (p.components !== undefined && p.components !== 1) s += ` pieces=${p.components}`
      if (p.genus !== undefined && p.genus !== 0) s += ` genus=${p.genus}`
      if (p.material !== undefined) s += ` mat=${String(p.material)}`
      if (p.boundary_edges !== undefined || p.non_manifold_edges !== undefined) s += ` leaks(NM=${p.non_manifold_edges ?? 0},B=${p.boundary_edges ?? 0})`
      if (p.open_at !== undefined) s += ` open_at=${JSON.stringify(p.open_at)}`
      if (p.bbox_min !== undefined && p.bbox_max !== undefined) s += ` bbox=${JSON.stringify(p.bbox_min)}..${JSON.stringify(p.bbox_max)}`
      if (p.verts !== undefined) s += ` verts=${p.verts} tris=${p.tris ?? '?'}`
      lines.push(s)
    }
  }
  const warnings = parsed.warnings
  if (Array.isArray(warnings) && warnings.length > 0) {
    lines.push('警告（需要修正）：')
    for (const w of warnings) lines.push(`- ${String(w)}`)
  }
  if (written.length > 0) lines.push(`已导出：${written.join('、')}`)
  if (renderRel) lines.push(`已渲染：${renderRel}`)
  return lines.join('\n')
}

/** bob spec [topic]：按需读取语言规范 */
export async function bobSpec(bobRoot: string, topic?: string): Promise<{ ok: boolean; text: string }> {
  const exe = findBobExe(bobRoot)
  if (!exe) return { ok: false, text: '未找到 Bob 主程序（backend/bob/<版本>/bob-windows-x86_64.exe），请先在「后端与引擎」下载。' }
  const args = ['spec']
  if (topic && topic.trim()) args.push(...topic.trim().split(/\s+/).slice(0, 4))
  const r = await runProc(exe, args, dirname(exe), 15000)
  if (r.timedOut) return { ok: false, text: 'bob spec 超时' }
  const out = (r.stdout || r.stderr).trim()
  if (r.code !== 0) return { ok: false, text: `bob spec 失败：${out.slice(0, 800)}` }
  return { ok: true, text: out.length > 12000 ? out.slice(0, 12000) + '\n…（已截断，用 topic 查看具体部分）' : out }
}

/** bob eval --json：校验 .pipe 并可导出 / 渲染 */
export async function bobEval(bobRoot: string, workspaceDir: string, input: BobEvalInput): Promise<{ ok: boolean; text: string }> {
  const exe = findBobExe(bobRoot)
  if (!exe) return { ok: false, text: '未找到 Bob 主程序，请先在「后端与引擎」下载 Bob 3D。' }
  const p = inWorkspace(workspaceDir, String(input.path ?? ''))
  if (!p.abs) return { ok: false, text: p.error! }
  if (!existsSync(p.abs)) return { ok: false, text: `脚本不存在：${input.path}` }
  const args = ['eval', '--json']
  if (input.preview) args.push('--preview')
  if (input.scene) args.push('--scene')
  if (input.full) args.push('--full')
  const written: string[] = []
  const outs = Array.isArray(input.out) ? input.out : input.out ? [input.out] : []
  for (const o of outs) {
    const w = outPath(workspaceDir, String(o))
    if (!w.abs) return { ok: false, text: w.error! }
    mkdirSync(dirname(w.abs), { recursive: true })
    args.push('--out', w.abs)
    written.push(w.rel!)
  }
  let renderRel: string | undefined
  if (input.render) {
    const w = outPath(workspaceDir, String(input.render))
    if (!w.abs) return { ok: false, text: w.error! }
    mkdirSync(dirname(w.abs), { recursive: true })
    args.push('--render', w.abs)
    renderRel = w.rel
  }
  args.push(p.abs)
  const timeout = renderRel && !input.preview ? 180000 : 60000
  const r = await runProc(exe, args, dirname(p.abs), timeout)
  if (r.timedOut) return { ok: false, text: `bob eval 超时（${Math.round(timeout / 1000)}s）` }
  const parsed = parseJsonLine(r.stdout)
  if (!parsed) {
    return { ok: false, text: `bob eval 无 JSON 输出（退出码 ${r.code}）：${(r.stderr || r.stdout).trim().slice(0, 600)}` }
  }
  return { ok: !!parsed.ok, text: formatEvalReport(parsed, written, renderRel) }
}

/** bob eval --render：渲染出图，返回 PNG base64 供图片回灌 */
export async function bobRender(bobRoot: string, workspaceDir: string, input: BobRenderInput): Promise<{ ok: boolean; text: string; imageBase64?: string }> {
  const exe = findBobExe(bobRoot)
  if (!exe) return { ok: false, text: '未找到 Bob 主程序，请先在「后端与引擎」下载 Bob 3D。' }
  const p = inWorkspace(workspaceDir, String(input.path ?? ''))
  if (!p.abs) return { ok: false, text: p.error! }
  if (!existsSync(p.abs)) return { ok: false, text: `脚本不存在：${input.path}` }
  const stem = p.rel!.replace(/\\/g, '/').split('/').pop()!.replace(/\.pipe$/i, '')
  const outRaw = input.out && input.out.trim() ? input.out.trim() : `${BOB_OUT_DIR}/${stem}.png`
  const w = outPath(workspaceDir, outRaw)
  if (!w.abs) return { ok: false, text: w.error! }
  if (!/\.(png|gif|y4m)$/i.test(w.abs)) return { ok: false, text: 'out 必须是 .png / .gif / .y4m' }
  mkdirSync(dirname(w.abs), { recursive: true })
  const args = ['eval', '--json', '--render', w.abs]
  if (input.preview) args.push('--preview')
  if (input.size && /^\d{2,5}x\d{2,5}$/.test(input.size)) args.push('--size', input.size)
  if (typeof input.spp === 'number' && input.spp > 0) args.push('--spp', String(Math.min(512, Math.floor(input.spp))))
  if (input.fast) args.push('--fast')
  args.push(p.abs)
  const timeout = input.preview ? 60000 : 180000
  const r = await runProc(exe, args, dirname(p.abs), timeout)
  if (r.timedOut) return { ok: false, text: `bob 渲染超时（${Math.round(timeout / 1000)}s），可先用 preview:true 或减小 size/spp` }
  const parsed = parseJsonLine(r.stdout)
  if (!parsed || !parsed.ok) {
    const err = parsed && !parsed.ok ? String(parsed.error || '未知错误') : `无 JSON 输出（退出码 ${r.code}）：${(r.stderr || r.stdout).trim().slice(0, 400)}`
    return { ok: false, text: `❌ Bob 渲染失败：${err}` }
  }
  if (!existsSync(w.abs)) return { ok: false, text: `渲染未产出文件：${w.rel}` }
  const buf = readFileSync(w.abs)
  const report = formatEvalReport(parsed, [], w.rel)
  const lines = [report, `渲染文件：${w.rel}（${(buf.length / 1024).toFixed(0)}KB）`]
  const isPng = w.abs.toLowerCase().endsWith('.png') && buf.length <= 6 * 1024 * 1024
  if (isPng && input.preview) lines.push('（preview 预览图 400px/8spp；确认构图后再去掉 preview 出正式图）')
  return { ok: true, text: lines.join('\n'), ...(isPng ? { imageBase64: buf.toString('base64') } : {}) }
}
