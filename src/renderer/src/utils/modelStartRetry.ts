// 模型启动端口冲突自动恢复：向主进程要一个可绑定的空闲端口，并改写 args 中的端口参数。
// 供 ModelCard 与 useAgentModelControl 两条启动路径共用，避免重复实现。

export function isPortConflictError(msg: string | undefined): boolean {
  if (!msg) return false
  return /端口.*(占用|响应|冲突)|address already in use|EADDRINUSE|port.*in use/i.test(msg)
}

/** TensorSharp 硬编码监听 5000 端口，不接受端口参数，不能做端口冲突重试 */
export function isFixedPortEngine(paramSet?: string, kind?: string): boolean {
  return (paramSet ?? kind) === 'tensorsharp'
}

export async function resolveFreePortRetry(
  currentPort: number,
  args: string[],
  portFlag: '--port' | '--listen-port' = '--port'
): Promise<{ port: number; args: string[] } | null> {
  const res = await window.api.findFreePort(currentPort + 1).catch(() => null)
  if (!res?.success || !res.port) return null
  const nextPort = res.port
  const nextArgs = [...args]
  const flags = portFlag === '--listen-port' ? ['--listen-port', '--port'] : ['--port', '--listen-port']
  let replaced = false
  for (let i = 0; i < nextArgs.length - 1; i++) {
    if (flags.includes(nextArgs[i])) {
      nextArgs[i + 1] = String(nextPort)
      replaced = true
    }
  }
  if (!replaced) nextArgs.push(portFlag, String(nextPort))
  return { port: nextPort, args: nextArgs }
}
