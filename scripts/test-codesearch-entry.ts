// 认知地图 + 混合检索的离线验收脚本（stub electron，直接驱动 IPC 处理器）
import { registerCodeMapIpc } from '../src/main/services/codeMapService'
import { registerRetrievalIpc } from '../src/main/services/retrievalService'

registerCodeMapIpc(process.cwd())
registerRetrievalIpc()

const handlers = (globalThis as Record<string, unknown>).__ipcHandlers as Map<string, (...a: unknown[]) => unknown>
const call = (n: string, ...a: unknown[]): any => handlers.get(n)!(null, ...a)
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

async function main(): Promise<void> {
  const dir = process.cwd()
  const t0 = Date.now()
  call('codemap-build', dir)
  let st = call('codemap-status', dir)
  for (let i = 0; i < 240 && st.state !== 'ready' && st.state !== 'error'; i++) { await sleep(250); st = call('codemap-status', dir) }
  console.log(`[map] state=${st.state} files=${st.filesIndexed}/${st.totalFiles} symbols=${st.symbolCount} fromSnapshot=${st.fromSnapshot} in ${Date.now() - t0}ms`)

  // 符号精确查询
  for (const sym of ['guardContext', 'createToolLedger', 'buildContextPack']) {
    const hits = call('codemap-symbol', dir, sym, 3)
    console.log(`[symbol] ${sym} ->`, hits.map((h: any) => `${h.relPath}:${h.line}(${h.kind})`).join(' | ') || '(无)')
  }
  // 依赖邻居
  const nb = call('codemap-neighbors', dir, 'src/renderer/src/utils/toolLedger.ts')
  console.log(`[neighbors] toolLedger.ts dependsOn=[${nb.dependsOn}] dependedBy=[${nb.dependedBy}]`)

  // 混合检索（含建索引等待）
  const q1 = '哪里处理工具结果截断'
  let r = await call('codesearch-query', dir, q1, 5)
  for (let i = 0; i < 240 && r.status === 'building'; i++) { await sleep(250); r = await call('codesearch-query', dir, q1, 5) }
  console.log(`[search] "${q1}" status=${r.status} low=${r.lowConfidence} chunks=${r.indexedChunks}`)
  for (const h of r.results) console.log(`  - ${h.relPath}:${h.startLine}-${h.endLine} ${h.symbol}(${h.kind}) s=${h.score}`)

  const q2 = 'spinCount 打转熔断'
  const r2 = await call('codesearch-query', dir, q2, 5)
  console.log(`[search] "${q2}" status=${r2.status} low=${r2.lowConfidence}`)
  for (const h of r2.results) console.log(`  - ${h.relPath}:${h.startLine}-${h.endLine} ${h.symbol}(${h.kind}) s=${h.score}`)

  // 乱语用字符码运行时构造，确保该字符串不以字面量存在于任何被索引文件中
  const q3 = String.fromCharCode(0x9b3b, 0x9b4d, 0x9b49, 0x5914, 0x9f49, 0x9f4a) + ' ' + 'wqzjlk'.split('').reverse().join('')
  const r3 = await call('codesearch-query', dir, q3, 5)
  console.log(`[search] "(运行时乱语)" low=${r3.lowConfidence} n=${r3.results.length}（期望 low=true）`)
  process.exit(0)
}
main().catch(e => { console.error(e); process.exit(1) })
