// 统一子进程生命周期管理：所有长生命周期/一次性子进程都经这里登记与终止。
// - Windows 下优先走原生 Job Object（整棵进程树原子终止；主进程退出/崩溃时 KILL_ON_JOB_CLOSE 兜底）；
// - 原生不可用/未托管时回退 taskkill /T /F（Windows）或进程组信号（POSIX）；
// - 应用退出前由 terminateAllProcesses 统一等待清理完成，避免漏杀。
import { spawn, type ChildProcess } from 'child_process'
import { getNativeIndexEngine } from '../native/indexEngine'

export type ManagedKind = 'model' | 'benchmark' | 'tts' | 'stt' | 'bob' | 'bob-live' | 'tool'

interface ManagedEntry {
  proc: ChildProcess
  kind: ManagedKind
  port?: number
  managed: boolean
}

const registry = new Map<number, ManagedEntry>()

/** 登记并托管刚 spawn 的子进程；自然退出时自动从注册表移除并释放托管句柄 */
export function registerProcess(proc: ChildProcess | null | undefined, meta: { kind: ManagedKind; port?: number }): void {
  const pid = proc?.pid
  if (!proc || !pid) return
  const native = getNativeIndexEngine()
  let managed = false
  try { managed = native?.manageProcess ? native.manageProcess(pid) : false } catch { managed = false }
  registry.set(pid, { proc, kind: meta.kind, port: meta.port, managed })
  proc.once('exit', () => {
    registry.delete(pid)
    if (managed) { try { native?.releaseProcess?.(pid) } catch { /* ignore */ } }
  })
}

/** 终止子进程及其整棵进程树：原生 Job Object 优先，失败回退 taskkill /T /F 或 POSIX 信号 */
export function killProcessTreeAsync(proc: ChildProcess): Promise<void> {
  const pid = proc.pid
  if (pid === undefined) return Promise.resolve()
  const alreadyExited = (): boolean => proc.exitCode !== null || proc.signalCode !== null
  if (alreadyExited()) return Promise.resolve()
  const waitExit = (ms: number): Promise<void> => new Promise((resolve) => {
    if (alreadyExited()) { resolve(); return }
    let done = false
    const finish = (): void => { if (!done) { done = true; clearTimeout(timer); resolve() } }
    const timer = setTimeout(finish, ms)
    proc.once('exit', finish)
  })
  const native = getNativeIndexEngine()
  if (native?.terminateProcessTree) {
    try {
      if (native.terminateProcessTree(pid)) return waitExit(1000)
    } catch { /* 回退原路径 */ }
  }
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      let done = false
      const finish = (): void => { if (!done) { done = true; clearTimeout(timer); resolve() } }
      const timer = setTimeout(finish, 5000)
      try {
        const child = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true })
        child.on('exit', finish)
        child.on('error', finish)
      } catch { finish() }
    })
  }
  try { process.kill(-pid, 'SIGKILL') } catch { try { process.kill(pid, 'SIGKILL') } catch { /* ignore */ } }
  return Promise.resolve()
}

function waitExit(proc: ChildProcess, ms: number): Promise<void> {
  return new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) { resolve(); return }
    let done = false
    const finish = (): void => { if (!done) { done = true; clearTimeout(timer); resolve() } }
    const timer = setTimeout(finish, ms)
    proc.once('exit', finish)
  })
}

/** 应用退出前：统一终止所有登记进程并等待（最长 timeoutMs），避免主进程先退出导致漏杀 */
export async function terminateAllProcesses(timeoutMs = 2500): Promise<void> {
  const entries = [...registry.values()]
  if (entries.length === 0) return
  let nativeHandled = 0
  const native = getNativeIndexEngine()
  if (native?.terminateAllManaged) {
    try { nativeHandled = native.terminateAllManaged() } catch { nativeHandled = 0 }
  }
  const work = nativeHandled > 0
    ? Promise.all(entries.map((e) => waitExit(e.proc, 1000)))
    : Promise.all(entries.map((e) => killProcessTreeAsync(e.proc).catch(() => {})))
  await Promise.race([work, new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))])
  // 兜底：原生未覆盖且仍存活的进程再走统一终止
  for (const e of registry.values()) {
    if (e.proc.exitCode === null && e.proc.signalCode === null) {
      await killProcessTreeAsync(e.proc).catch(() => {})
    }
  }
  registry.clear()
}

/** 当前仍登记在册的进程数（诊断/测试用） */
export function managedProcessCount(): number {
  return registry.size
}
