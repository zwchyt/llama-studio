// M3/M4 基准：原生 WorkspaceIndex vs TS codeMapService/retrievalService（冷建图 / 符号查询 / 代码搜索 / 增量失效）。
// 运行：先 esbuild 打包（alias:electron=./scripts/electron-stub.ts），再 node 执行。
import { spawnSync } from 'child_process'
import { mkdirSync, writeFileSync, existsSync, rmSync, readFileSync, utimesSync } from 'fs'
import { join } from 'path'
import { registerCodeMapIpc, disposeCodeMaps } from '../src/main/services/codeMapService'
import { registerRetrievalIpc } from '../src/main/services/retrievalService'

const ROOT = process.cwd()
const WS = join(ROOT, 'scripts', '.bench-ws-src')

function setup(): void {
  if (existsSync(WS)) rmSync(WS, { recursive: true, force: true })
  mkdirSync(join(WS, 'src'), { recursive: true })
  const FIXED = new Date(1700000000000)
  for (let i = 0; i < 500; i++) {
    const dir = join(WS, 'src', `g${i % 10}`)
    mkdirSync(dir, { recursive: true })
    const body = [
      `import { helper${(i + 1) % 500} } from '../g${((i + 1) % 500) % 10}/mod_${(i + 1) % 500}'`,
      `export interface Config${i} { id: number; name: string }`,
      `export function computeScore${i}(input: string): number {`,
      `  const tokens = input.split(' ')`,
      `  return tokens.length + ${i}`,
      `}`,
      `export class Service${i} {`,
      `  run(query: string) { return query.trim() }`,
      `}`,
    ].join('\n')
    const p = join(dir, `mod_${i}.ts`)
    writeFileSync(p, body)
    utimesSync(p, FIXED, FIXED)
  }
}
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))

async function emit(mode: string): Promise<void> {
  const snapRoot = join(ROOT, 'scripts', `.bench-ws-root-${mode}`)
  if (existsSync(snapRoot)) rmSync(snapRoot, { recursive: true, force: true })
  setup()
  registerCodeMapIpc(snapRoot)
  registerRetrievalIpc()
  const handlers = (globalThis as Record<string, unknown>).__ipcHandlers as Map<string, (...a: unknown[]) => any>
  const call = async (n: string, ...a: unknown[]): Promise<any> => await handlers.get(n)!({}, ...a)

  let t0 = performance.now()
  await call('codemap-build', WS)
  for (let i = 0; i < 400; i++) {
    const st = await call('codemap-status', WS)
    if (st.state === 'ready' || st.state === 'error') break
    await sleep(20)
  }
  const mapMs = performance.now() - t0

  t0 = performance.now()
  for (let i = 0; i < 50; i++) await call('codemap-symbol', WS, `computeScore${i % 50}`, 10)
  const symbolMs = (performance.now() - t0) / 50

  const q = 'computeScore 逻辑单元 检索 参数'
  t0 = performance.now()
  let r = await call('codesearch-query', WS, q, 8)
  for (let i = 0; i < 400 && r.status === 'building'; i++) { await sleep(20); r = await call('codesearch-query', WS, q, 8) }
  const firstSearchMs = performance.now() - t0

  const qs = ['computeScore 参数', 'Service run query', 'Config interface id', 'computeScore42', '不存在 乱语 qxzw']
  t0 = performance.now()
  for (let i = 0; i < 40; i++) await call('codesearch-query', WS, qs[i % qs.length], 8)
  const searchMs = (performance.now() - t0) / 40

  const target = join(WS, 'src', 'g0', 'mod_0.ts')
  writeFileSync(target, 'export function brandNewInjectedSymbol() { return 999 }\n')
  t0 = performance.now()
  await call('codemap-invalidate', WS, [target])
  let inv = await call('codesearch-query', WS, 'brandNewInjectedSymbol', 8)
  for (let i = 0; i < 200 && inv.status === 'building'; i++) { await sleep(20); inv = await call('codesearch-query', WS, 'brandNewInjectedSymbol', 8) }
  const invalidateMs = performance.now() - t0
  const hit = inv.results.some((x: any) => x.symbol.includes('brandNewInjectedSymbol'))
  disposeCodeMaps()
  const out = { mapMs, symbolMs, firstSearchMs, searchMs, invalidateMs, hit, chunks: r.indexedChunks }
  writeFileSync(join(ROOT, 'scripts', `.bench-ws-out-${mode}.json`), JSON.stringify(out))
}
async function main(): Promise<void> {
  const flag = process.argv.find(a => a.startsWith('--emit='))
  if (flag) { await emit(flag.slice(7)); return }
  const fmt = (ms: number): string => (ms < 1 ? `${(ms * 1000).toFixed(0)}µs` : `${ms.toFixed(1)}ms`)
  const med = (xs: number[]): number => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)]!
  const ts: any[] = [], rs: any[] = []
  for (let round = 0; round < 3; round++) {
    for (const mode of ['ts', 'native'] as const) {
      const p = spawnSync(process.execPath, [__filename, `--emit=${mode}`], {
        env: { ...process.env, LLAMA_STUDIO_INDEX_BACKEND: mode === 'ts' ? 'ts' : 'auto' },
        encoding: 'utf-8',
      })
      if (p.status !== 0) { console.error(`${mode} 子进程失败：`, p.stderr); process.exit(1) }
      const data = JSON.parse(readFileSync(join(ROOT, 'scripts', `.bench-ws-out-${mode}.json`), 'utf-8'))
      if (!data.hit) { console.error(`${mode} 失效后未命中新符号`); process.exit(1) }
      (mode === 'ts' ? ts : rs).push(data)
    }
  }
  console.log(`\n[代码地图 / 代码搜索] 500 个 TS 文件，${rs[0].chunks} 个索引块，3 轮交替取中位数`)
  const row = (name: string, k: string): void => {
    const a = med(ts.map(x => x[k])), b = med(rs.map(x => x[k]))
    console.log(`  ${name.padEnd(32)} TS ${fmt(a).padStart(9)} | Rust ${fmt(b).padStart(9)} | 提速 ${(a / Math.max(b, 1e-6)).toFixed(2)}×`)
  }
  row('codemap-build（冷建图）', 'mapMs')
  row('codemap-symbol（50 次均值）', 'symbolMs')
  row('codesearch 首查（含建索引）', 'firstSearchMs')
  row('codesearch-query（40 次均值）', 'searchMs')
  row('codemap-invalidate + 检索新符号', 'invalidateMs')
}
main().catch(e => { console.error(e); process.exit(1) })


