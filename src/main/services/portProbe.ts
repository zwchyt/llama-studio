// OS 级端口探测：能成功 bind 才算可用（可发现非 HTTP 占用者；HTTP 探测只认已就绪服务）。
// 优先走原生 Rust 实现（probePortBindable / findFreePort），不可用或异常时回退 JS net 实现。
import nodeNet from 'net'
import { getNativeIndexEngine } from '../native/indexEngine'
import { recordNativeFallback } from './nativeContract'

function bindOnce(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = nodeNet.createServer()
    let settled = false
    const done = (ok: boolean): void => {
      if (settled) return
      settled = true
      try { srv.close() } catch { /* ignore */ }
      resolve(ok)
    }
    srv.once('error', () => done(false))
    srv.listen({ port, host }, () => done(true))
  })
}

export async function isPortBindable(port: number): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false
  const native = getNativeIndexEngine()
  if (native?.probePortBindable) {
    try { return native.probePortBindable(port) } catch { recordNativeFallback('portProbe.bindable', 'NATIVE_ERROR') }
  }
  // 同时试回环与通配地址：引擎可能监听 0.0.0.0，也可能被 0.0.0.0 上的其他进程占用
  return (await bindOnce('127.0.0.1', port)) && (await bindOnce('0.0.0.0', port))
}

export async function findBindablePort(startPort: number, maxTries = 50): Promise<number> {
  const start = Math.max(1, Math.min(65535, Math.floor(Number(startPort)) || 8080))
  const native = getNativeIndexEngine()
  if (native?.findFreePort) {
    try { return native.findFreePort(start, maxTries) } catch { recordNativeFallback('portProbe.findFree', 'NATIVE_ERROR') }
  }
  let p = start
  for (let i = 0; i < maxTries && p <= 65535; i++, p++) {
    if (await isPortBindable(p)) return p
  }
  return 0
}
