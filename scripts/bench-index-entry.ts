// 基准：TS 黄金实现 vs 原生 Rust 内核（M1：tokenize / chunkText / deriveChunkTitle）
// 运行：先 esbuild 打包为 cjs（见 scripts/test-native-index-entry.ts 头部命令），再 node 执行。
import { readFileSync, existsSync, rmSync } from 'fs'
import { join } from 'path'
import { tokenizeTs, chunkTextTs, deriveChunkTitleTs } from '../src/main/services/textCore'
import { getNativeIndexEngine, resetNativeIndexEngineForTest } from '../src/main/native/indexEngine'
import { registerKnowledgeIpc } from '../src/main/services/knowledgeService'
import { buildKbIndexTs, searchKbTs, type KbChunkInput } from '../src/main/services/kbIndexTs'

const native = getNativeIndexEngine()
if (!native) { console.error('原生模块未加载，无法对比'); process.exit(1) }

function bench(fn: () => void, iters: number): number {
  fn(); fn()
  const t0 = performance.now()
  for (let i = 0; i < iters; i++) fn()
  return (performance.now() - t0) / iters
}
const fmt = (ms: number): string => (ms < 1 ? `${(ms * 1000).toFixed(0)}µs` : `${ms.toFixed(1)}ms`)
function row(name: string, tsMs: number, rsMs: number, bytes: number): void {
  console.log(`  ${name.padEnd(30)} TS ${fmt(tsMs).padStart(8)} | Rust ${fmt(rsMs).padStart(8)} | 提速 ${(tsMs / Math.max(rsMs, 1e-6)).toFixed(2)}×${bytes ? ` | ${(bytes / 1024 / 1024 / (rsMs / 1000)).toFixed(0)} MB/s` : ''}`)
}
const read = (rel: string): string => {
  const p = join(process.cwd(), rel)
  return existsSync(p) ? readFileSync(p, 'utf-8') : ''
}
const md = read('README.md')
const tsSrc = read('src/main/services/knowledgeService.ts')
const mix = [md, tsSrc, read('src/main/services/retrievalService.ts'), read('src/main/services/codeMapService.ts')].join('\n\n')
const repeatTo = (s: string, bytes: number): string => {
  let out = ''
  while (out.length < bytes) out += s + '\n\n'
  return out
}
const docAuto = repeatTo(md || mix, 3_000_000)
const docHeading = repeatTo(md || mix, 3_000_000)
const docCode = repeatTo(tsSrc || mix, 2_000_000)
const docToken = repeatTo(mix, 2_000_000)

console.log(`\n[微基准] 语料：auto=${docAuto.length.toLocaleString()} 字符，token=${docToken.length.toLocaleString()} 字符`)
const tTokTs = bench(() => tokenizeTs(docToken), 6)
const tTokRs = bench(() => native.tokenize(docToken), 6)
row('tokenize（2MB 混合代码/文档）', tTokTs, tTokRs, docToken.length)

for (const [label, text, opts] of [
  ['chunkText auto（3MB）', docAuto, { mode: 'auto' as const, size: 1000 }],
  ['chunkText auto size=300', docAuto, { mode: 'auto' as const, size: 300 }],
  ['chunkText heading（3MB）', docHeading, { mode: 'heading' as const }],
  ['chunkText code ts（2MB 源码）', docCode, { mode: 'code' as const, lang: 'ts' }],
]) {
  const tsMs = bench(() => chunkTextTs(text, opts), 3)
  const rsMs = bench(() => (native.chunkTextUtf16 ? native.chunkTextUtf16(text, JSON.stringify(opts)) : native.chunkText(text, JSON.stringify(opts))), 3)
  row(label, tsMs, rsMs, text.length)
}
const chunks = chunkTextTs(docAuto, { mode: 'auto', size: 300 }).slice(0, 400)
const tTitleTs = bench(() => { for (const c of chunks) deriveChunkTitleTs(c) }, 3)
const tTitleRs = bench(() => { for (const c of chunks) (native.deriveChunkTitleUtf16 ? native.deriveChunkTitleUtf16(c) : native.deriveChunkTitle(c)) }, 3)
row(`deriveChunkTitle ×${chunks.length}`, tTitleTs, tTitleRs, 0)

// ── M2 微基准：KbIndex build / search（同一批分块）──
const kbChunks: KbChunkInput[] = chunkTextTs(docAuto, { mode: 'auto', size: 1000 })
  .map((text, i) => ({ docId: 'doc', docName: 'bench.md', ordinal: i + 1, text, title: deriveChunkTitleTs(text) }))
const kbTsIdx = buildKbIndexTs(kbChunks)
const kbRsIdx = native.createKbIndex()
const bTs = bench(() => buildKbIndexTs(kbChunks), 3)
const bRs = bench(() => { const idx = native.createKbIndex(); idx.build(kbChunks) }, 3)
row(`KbIndex build（${kbChunks.length} 块）`, bTs, bRs, docAuto.length)
const qBench = '模型 下载 后端 参数 配置'
row('KbIndex search（BM25）', bench(() => searchKbTs(kbTsIdx, qBench, 8), 30), bench(() => kbRsIdx.search(qBench, 8), 30), 0)
// ── 端到端：知识库入库 / 首查建索引 / 重复查询（TS vs 原生）──
async function runKb(backend: 'ts' | 'rust') {
  process.env.LLAMA_STUDIO_INDEX_BACKEND = backend
  resetNativeIndexEngineForTest()
  const root = join(process.cwd(), 'scripts', `.bench-kb-${backend}`)
  if (existsSync(root)) rmSync(root, { recursive: true, force: true })
  registerKnowledgeIpc(root)
  const handlers = (globalThis as Record<string, unknown>).__ipcHandlers as Map<string, (...a: unknown[]) => unknown>
  const call = async <T,>(n: string, ...a: unknown[]): Promise<T> => (await handlers.get(n)!({}, ...a)) as T
  const created = await call<{ meta: { id: string } }>('knowledge-create', 'bench-' + backend)
  const kbId = created.meta.id
  let t0 = performance.now()
  const add = await call<{ chunkCount: number }>('knowledge-add-doc', kbId, { name: 'bench.md', text: docAuto })
  const addMs = performance.now() - t0
  t0 = performance.now()
  const r1 = await call<{ hits: unknown[] }>('knowledge-query', kbId, '模型 下载 后端 参数 配置', 8)
  const firstQueryMs = performance.now() - t0
  const qs = ['模型 下载 后端', '知识库 检索 分块', 'agent 工具 调用', '流式 渲染 markdown']
  t0 = performance.now()
  for (let i = 0; i < 40; i++) await call('knowledge-query', kbId, qs[i % qs.length], 8)
  const queryAvgMs = (performance.now() - t0) / 40
  await call('knowledge-delete', kbId)
  rmSync(root, { recursive: true, force: true })
  return { addMs, firstQueryMs, queryAvgMs, chunkCount: add.chunkCount, hits: r1.hits.length }
}
;(async () => {
  const med = (xs: number[]): number => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)]!
  const tsRuns = [], rustRuns = []
  for (let r = 0; r < 3; r++) {
    rustRuns.push(await runKb('rust'))
    tsRuns.push(await runKb('ts'))
  }
  const pick = (runs: typeof tsRuns, k: 'addMs' | 'firstQueryMs' | 'queryAvgMs') => med(runs.map(x => x[k]))
  console.log(`\n[端到端] 3 轮交替取中位数；文档 ${docAuto.length.toLocaleString()} 字符，分块 ${rustRuns[0]!.chunkCount} 块，首查命中 ${rustRuns[0]!.hits} 条`)
  row('knowledge-add-doc（分块）', pick(tsRuns, 'addMs'), pick(rustRuns, 'addMs'), docAuto.length)
  row('knowledge-query 首查（建索引）', pick(tsRuns, 'firstQueryMs'), pick(rustRuns, 'firstQueryMs'), 0)
  row('knowledge-query 平均（40 次）', pick(tsRuns, 'queryAvgMs'), pick(rustRuns, 'queryAvgMs'), 0)
})().catch((e) => { console.error(e); process.exit(1) })



