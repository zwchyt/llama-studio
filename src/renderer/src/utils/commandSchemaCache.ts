import type { CommandsSchema, EngineKind } from '../../../shared/types'

/** 启动参数 schema 的跨组件共享缓存。
 *  8 个引擎的 schema 文件都不大，打开参数设置时一次性并行预热，
 *  切换引擎直接命中内存，不会因第一次 IPC 读文件而卡顿一下。
 */
const cache = new Map<string, CommandsSchema>()
const inflight = new Map<string, Promise<CommandsSchema | null>>()
const listeners = new Set<() => void>()

function keyOf(backendName: string, paramSet: Exclude<EngineKind, 'other'>): string {
  return `${backendName}::${paramSet}`
}

function notify(): void {
  for (const fn of listeners) fn()
}

export function subscribeSchemaCache(fn: () => void): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

export function getCachedSchema(backendName: string, paramSet: Exclude<EngineKind, 'other'>): CommandsSchema | null {
  return cache.get(keyOf(backendName, paramSet)) ?? null
}

export function loadSchema(backendName: string, paramSet: Exclude<EngineKind, 'other'>): Promise<CommandsSchema | null> {
  const key = keyOf(backendName, paramSet)
  const hit = cache.get(key)
  if (hit) return Promise.resolve(hit)
  const pending = inflight.get(key)
  if (pending) return pending
  const p = window.api.getCommands(backendName, paramSet)
    .then((cmds) => {
      if (cmds) { cache.set(key, cmds); notify() }
      return cmds
    })
    .catch(() => null)
    .finally(() => { inflight.delete(key) })
  inflight.set(key, p)
  return p
}

/** 并行预热多个「后端 + 参数集」组合（已缓存的自动跳过） */
export function preloadSchemas(entries: Array<[string, Exclude<EngineKind, 'other'>]>): void {
  for (const [backendName, paramSet] of entries) void loadSchema(backendName, paramSet)
}
