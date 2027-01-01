// 原生 WorkspaceIndex 共享注册表（M3/M4）：codeMapService 与 retrievalService 共用同一句柄。
// 原生模块不可用或 LLAMA_STUDIO_INDEX_BACKEND=ts 时 get* 返回 null，两个服务走原 TS 实现。
import { join, resolve, sep } from 'path'
import { watch, type FSWatcher } from 'fs'
import { getNativeIndexEngine, type NativeWorkspaceIndex } from '../native/indexEngine'

const FULL_RESCAN_RATIO = 0.3
const WATCH_DEBOUNCE_MS = 600
const SNAPSHOT_DEBOUNCE_MS = 5000

export interface NativeWorkspaceRuntime {
  dir: string
  idx: NativeWorkspaceIndex
  watcher: FSWatcher | null
  pendingChanges: Set<string>
  debounceTimer: NodeJS.Timeout | null
  snapshotTimer: NodeJS.Timeout | null
  building: boolean
}

let appRoot = ''
const runtimes = new Map<string, NativeWorkspaceRuntime>()

export function setAppRoot(root: string): void {
  appRoot = root
}

function scheduleSnapshot(rt: NativeWorkspaceRuntime): void {
  if (rt.snapshotTimer) return
  rt.snapshotTimer = setTimeout(() => {
    rt.snapshotTimer = null
    try { rt.idx.persistSnapshot() } catch { /* ignore */ }
  }, SNAPSHOT_DEBOUNCE_MS)
}

function startWatcher(rt: NativeWorkspaceRuntime): void {
  if (rt.watcher) return
  try {
    const w = watch(
      rt.dir,
      process.platform === 'win32' ? { recursive: true } : {},
      (_ev, filename) => {
        if (typeof filename !== 'string' || !filename) return
        const rel = filename.split(sep).join('/')
        rt.pendingChanges.add(rel)
        if (rt.debounceTimer) clearTimeout(rt.debounceTimer)
        rt.debounceTimer = setTimeout(() => flushChanges(rt), WATCH_DEBOUNCE_MS)
      }
    )
    w.on('error', () => { void rt.idx.build().catch(() => {}) })
    rt.watcher = w
  } catch { /* 监视不可用时退化为工具写钩子 + 手动 build */ }
}

function flushChanges(rt: NativeWorkspaceRuntime): void {
  rt.debounceTimer = null
  if (rt.pendingChanges.size === 0 || rt.building) {
    if (rt.pendingChanges.size > 0) rt.debounceTimer = setTimeout(() => flushChanges(rt), WATCH_DEBOUNCE_MS)
    return
  }
  const changed = [...rt.pendingChanges]
  rt.pendingChanges.clear()
  const status = rt.idx.status()
  if (status.filesIndexed > 0 && changed.length / status.filesIndexed > FULL_RESCAN_RATIO) {
    rt.building = true
    void rt.idx.build().catch(() => {}).finally(() => { rt.building = false })
    return
  }
  if (rt.idx.applyChanges(changed)) scheduleSnapshot(rt)
}

export function getOrCreateNativeWorkspace(dir: string): NativeWorkspaceRuntime | null {
  const engine = getNativeIndexEngine()
  if (!engine || !appRoot) return null
  const key = resolve(dir)
  const hit = runtimes.get(key)
  if (hit) return hit
  const snapshotDir = join(appRoot, 'Agent session', 'codemap')
  const rt: NativeWorkspaceRuntime = {
    dir: key,
    idx: engine.createWorkspaceIndex(key, snapshotDir),
    watcher: null, pendingChanges: new Set(), debounceTimer: null, snapshotTimer: null, building: false,
  }
  runtimes.set(key, rt)
  return rt
}

export function getNativeWorkspace(dir: string): NativeWorkspaceRuntime | null {
  return runtimes.get(resolve(dir)) ?? null
}

export function buildNativeWorkspace(rt: NativeWorkspaceRuntime): void {
  if (rt.building) return
  rt.building = true
  void rt.idx.build().catch(() => {}).finally(() => {
    rt.building = false
    startWatcher(rt)
  })
}

export function invalidateNativeWorkspace(rt: NativeWorkspaceRuntime, absPaths: string[]): void {
  if (rt.idx.invalidate(absPaths)) scheduleSnapshot(rt)
}

export function disposeNativeWorkspace(dir: string): void {
  const key = resolve(dir)
  const rt = runtimes.get(key)
  if (!rt) return
  if (rt.watcher) { try { rt.watcher.close() } catch { /* ignore */ } rt.watcher = null }
  if (rt.debounceTimer) clearTimeout(rt.debounceTimer)
  if (rt.snapshotTimer) clearTimeout(rt.snapshotTimer)
  try { rt.idx.removeSnapshot() } catch { /* ignore */ }
  runtimes.delete(key)
}

export function disposeAllNativeWorkspaces(): void {
  for (const key of [...runtimes.keys()]) disposeNativeWorkspace(key)
}
