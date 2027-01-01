// Rust/TS 统一工具契约支撑：错误码、回退原因、回退统计与统一信封。
// 生产默认走 Rust；TS 仅在 ENGINE_UNAVAILABLE / UNSUPPORTED_INPUT / NATIVE_ERROR / ENV_FORCE_TS 时回退，
// 且每次回退都会计数（getNativeFallbackStats 可观测），禁止静默降级。

import { getNativeIndexEngine } from '../native/indexEngine'

export type NativeErrorCode =
  | 'E_INVALID_ARG'
  | 'E_UNSUPPORTED_INPUT'
  | 'E_TIMEOUT'
  | 'E_CANCELLED'
  | 'E_PERMISSION_DENIED'
  | 'E_NOT_FOUND'
  | 'E_NATIVE_FAILURE'
  | 'E_INTERNAL'

export type FallbackReason =
  | 'ENGINE_UNAVAILABLE'
  | 'UNSUPPORTED_INPUT'
  | 'NATIVE_ERROR'
  | 'ENV_FORCE_TS'

export interface NativeOpMeta {
  backend: 'rust' | 'ts'
  fallbackReason?: FallbackReason
  elapsedMs: number
}

export type NativeOpResult<T> =
  | { ok: true; data: T; meta: NativeOpMeta }
  | { ok: false; error: { code: NativeErrorCode; message: string }; meta: NativeOpMeta }

const fallbackStats = new Map<string, Partial<Record<FallbackReason, number>>>()

/** 记录一次 TS 回退（供诊断/健康看板；正常生产路径不应持续增长） */
export function recordNativeFallback(op: string, reason: FallbackReason): void {
  let row = fallbackStats.get(op)
  if (!row) { row = {}; fallbackStats.set(op, row) }
  row[reason] = (row[reason] ?? 0) + 1
}

export function getNativeFallbackStats(): Record<string, Partial<Record<FallbackReason, number>>> {
  const out: Record<string, Partial<Record<FallbackReason, number>>> = {}
  for (const [op, row] of fallbackStats) out[op] = { ...row }
  return out
}

export function resetNativeFallbackStats(): void {
  fallbackStats.clear()
}

export function errorCodeOf(err: unknown): NativeErrorCode {
  const msg = err instanceof Error ? err.message : String(err)
  if (/E_PERMISSION_DENIED|访问被拒绝/.test(msg)) return 'E_PERMISSION_DENIED'
  if (/E_CANCELLED|取消/.test(msg)) return 'E_CANCELLED'
  if (/E_TIMEOUT|超时/.test(msg)) return 'E_TIMEOUT'
  if (/E_NOT_FOUND|不存在/.test(msg)) return 'E_NOT_FOUND'
  if (/E_INVALID_ARG|非法|无效/.test(msg)) return 'E_INVALID_ARG'
  return 'E_NATIVE_FAILURE'
}

/** 构造统一响应信封（内部工具/新接口使用；既有 IPC 返回结构保持不变以兼容渲染层） */
export function okEnvelope<T>(data: T, meta: Omit<NativeOpMeta, 'backend'> & { backend?: 'rust' | 'ts' }): NativeOpResult<T> {
  return { ok: true, data, meta: { backend: meta.backend ?? 'rust', ...(meta.fallbackReason ? { fallbackReason: meta.fallbackReason } : {}), elapsedMs: meta.elapsedMs } }
}

export function errEnvelope<T = never>(code: NativeErrorCode, message: string, meta: Omit<NativeOpMeta, 'backend'> & { backend?: 'rust' | 'ts' }): NativeOpResult<T> {
  return { ok: false, error: { code, message }, meta: { backend: meta.backend ?? 'rust', ...(meta.fallbackReason ? { fallbackReason: meta.fallbackReason } : {}), elapsedMs: meta.elapsedMs } }
}

/** 请求取消一个在册的原生长任务（配合各 op 的 cancelId 使用） */
export function cancelNativeOperation(cancelId: number): boolean {
  const engine = getNativeIndexEngine()
  if (!engine?.cancelNativeOp) return false
  try { return engine.cancelNativeOp(cancelId) } catch { return false }
}
