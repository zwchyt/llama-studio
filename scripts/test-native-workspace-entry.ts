// M3/M4 差分测试：原生 WorkspaceIndex（codeMapService + retrievalService）与 TS 实现逐项比对。
// 运行：先 esbuild 打包（alias:electron=./scripts/electron-stub.ts），再 node 执行。
import { spawnSync } from 'child_process'
import { mkdirSync, writeFileSync, existsSync, rmSync, readFileSync, readdirSync, statSync, utimesSync } from 'fs'
import { join } from 'path'
import { registerCodeMapIpc, disposeCodeMaps } from '../src/main/services/codeMapService'
import { registerRetrievalIpc } from '../src/main/services/retrievalService'

const TEST_ROOT = join(process.cwd(), 'scripts', '.test-ws-native-root')
const WS = join(process.cwd(), 'scripts', '.test-ws-native-src')

function setupWorkspace(): void {
  if (existsSync(WS)) rmSync(WS, { recursive: true, force: true })
  mkdirSync(join(WS, 'src'), { recursive: true })
  mkdirSync(join(WS, 'src', 'nested'), { recursive: true })
  mkdirSync(join(WS, 'node_modules', 'pkg'), { recursive: true })
  mkdirSync(join(WS, 'dist'), { recursive: true })
  writeFileSync(join(WS, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0' }))
  writeFileSync(join(WS, 'src', 'index.ts'), [
    "import { alphaBeta } from './alpha'",
    "import { gamma } from './nested/gamma'",
    "const x = require('./alpha')",
    "export function entryPoint(input: string): string { return input }",
    'export class MainController { run() { return 1 } }',
    'export interface Config { id: number }',
    'export type Mode = "a" | "b"',
    'export enum Status { Ok, Err }',
    'export const arrowFn = async (a: number) => a + 1',
    'export const CONST_VALUE = 42',
    'const localOnly = 1',
  ].join('\n'))
  writeFileSync(join(WS, 'src', 'alpha.ts'), [
    "import { gamma } from './nested/gamma'",
    'export function alphaBeta() { return 1 }',
    'function* genValues() { yield 1 }',
  ].join('\n'))
  writeFileSync(join(WS, 'src', 'nested', 'gamma.ts'), 'export function gammaHelper() { return 2 }\n')
  writeFileSync(join(WS, 'src', 'mod.py'), [
    'import os, sys',
    'from collections import OrderedDict',
    '@decorator',
    'def py_func():',
    '    return 1',
    'class PyClass:',
    '    def method(self):',
    '        pass',
  ].join('\n'))
  writeFileSync(join(WS, 'src', 'lib.rs'), 'pub fn rust_fn() -> u32 { 1 }\npub struct RustStruct;\n')
  writeFileSync(join(WS, 'src', 'notes.md'), '# 标题一\n\n量子计算与代码搜索。\n\n```ts\nexport function fenced() {}\n```\n## 标题二\n内容\n')
  writeFileSync(join(WS, 'src', 'style.css'), '.a { color: red; }\n\n.b { color: blue; }\n')
  writeFileSync(join(WS, 'src', '.hidden.ts'), 'export function hiddenFn() {}\n')
  writeFileSync(join(WS, 'node_modules', 'pkg', 'index.ts'), 'export function ignoredFn() {}\n')
  writeFileSync(join(WS, 'dist', 'bundle.js'), 'export function distFn() {}\n')
  writeFileSync(join(WS, 'src', 'big.ts'), 'export const huge = "' + 'x'.repeat(600 * 1024) + '"\n')
  for (let i = 0; i < 12; i++) {
    writeFileSync(join(WS, 'src', `extra_${i}.ts`), `export function extraFn${i}(value: string) { return value + '${i}' }\n`)
  }
  // 固定 mtime：消除两次子进程写文件时间差对 oversize hash 与新鲜度加权的影响
  const FIXED = new Date(1700000000000)
  const fixMtime = (dir: string): void => {
    for (const e of readdirSync(dir)) {
      const p = join(dir, e)
      if (statSync(p).isDirectory()) fixMtime(p)
      else utimesSync(p, FIXED, FIXED)
    }
  }
  fixMtime(WS)
}
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))

async function emit(mode: string): Promise<void> {
  if (existsSync(TEST_ROOT)) rmSync(TEST_ROOT, { recursive: true, force: true })
  setupWorkspace()
  registerCodeMapIpc(TEST_ROOT)
  registerRetrievalIpc()
  const handlers = (globalThis as Record<string, unknown>).__ipcHandlers as Map<string, (...a: unknown[]) => any>
  const call = async (n: string, ...a: unknown[]): Promise<any> => await handlers.get(n)!({}, ...a)

  await call('codemap-build', WS)
  for (let i = 0; i < 200; i++) {
    const st = await call('codemap-status', WS)
    if (st.state === 'ready' || st.state === 'error') break
    await sleep(50)
  }
  const status = await call('codemap-status', WS)
  const syms = ['alphabet', 'gamma', 'entry', 'py_func', 'rust_fn', 'a', 'extra', 'hidden', 'dist']
  const symbolRes: Record<string, unknown> = {}
  for (const s of syms) symbolRes[s] = await call('codemap-symbol', WS, s, 20)
  const skels = ['src/index.ts', 'src/alpha.ts', 'src/mod.py', 'src/notes.md', 'src/big.ts']
  const skeletonRes: Record<string, unknown> = {}
  const neighbors: Record<string, unknown> = {}
  for (const r of skels) {
    skeletonRes[r] = await call('codemap-skeleton', WS, r)
    if (r !== 'src/big.ts') neighbors[r] = await call('codemap-neighbors', WS, r)
  }
  const queries = ['alphaBeta 导入', 'py_func python', '量子计算 代码搜索', 'rust_fn', 'extraFn7', 'zzz 不存在', 'export function entryPoint']
  const searchRes: any[] = []
  for (const q of queries) {
    let r = await call('codesearch-query', WS, q, 8)
    for (let i = 0; i < 200 && r.status === 'building'; i++) { await sleep(50); r = await call('codesearch-query', WS, q, 8) }
    searchRes.push({ q, ...r })
  }
  writeFileSync(join(WS, 'src', 'target.ts'), 'export function newMarkerFn() { return 42 }\n')
  const inv = await call('codemap-invalidate', WS, [join(WS, 'src', 'target.ts')])
  let invSearch = await call('codesearch-query', WS, 'newMarkerFn', 8)
  for (let i = 0; i < 200 && invSearch.status === 'building'; i++) { await sleep(50); invSearch = await call('codesearch-query', WS, 'newMarkerFn', 8) }
  disposeCodeMaps()
  delete status.builtAt
  delete status.fromSnapshot
  writeFileSync(join(process.cwd(), 'scripts', `.test-ws-out-${mode}.json`), JSON.stringify({ status, symbolRes, skeletonRes, neighbors, searchRes, inv, invSearch }, null, 2))
}
function stripVolatile(v: any): any {
  if (Array.isArray(v)) return v.map(stripVolatile)
  if (v && typeof v === 'object') {
    const o: any = {}
    for (const [k, val] of Object.entries(v)) {
      if (k === 'builtAt' || k === 'fromSnapshot' || k === 'mtimeMs') continue
      o[k] = stripVolatile(val)
    }
    return o
  }
  return v
}

async function main(): Promise<void> {
  const flag = process.argv.find(a => a.startsWith('--emit='))
  if (flag) { await emit(flag.slice(7)); return }
  const ts = spawnSync(process.execPath, [__filename, '--emit=ts'], {
    env: { ...process.env, LLAMA_STUDIO_INDEX_BACKEND: 'ts' }, encoding: 'utf-8',
  })
  if (ts.status !== 0) { console.error('TS 子进程失败：', ts.stderr); process.exit(1) }
  const rs = spawnSync(process.execPath, [__filename, '--emit=native'], {
    env: { ...process.env, LLAMA_STUDIO_INDEX_BACKEND: 'auto' }, encoding: 'utf-8',
  })
  if (rs.status !== 0) { console.error('原生子进程失败：', rs.stderr); process.exit(1) }
  // TS 全量建图走 runPool 异步并发池，next.set 的插入顺序取决于任务完成先后（同分时命中顺序不稳定）；
  // 原生按 collectFiles 顺序落图，顺序确定且稳定。因此同分/同前缀集合按关键字段排序后做集合比对，
  // 其余字段（含分数、符号、snippet、imports、快照骨架）仍逐字段严格比对。
  const canonical = (v: any): any => {
    const x = stripVolatile(v)
    for (const arr of Object.values(x.symbolRes as Record<string, any[]>)) {
      arr.sort((p, q) => `${p.relPath}:${p.line}:${p.name}`.localeCompare(`${q.relPath}:${q.line}:${q.name}`))
    }
    for (const nb of Object.values(x.neighbors as Record<string, any>)) {
      nb.dependsOn.sort(); nb.dependedBy.sort()
    }
    // 同分组内 TS 因 runPool 完成顺序不稳定，可能从等价候选中取不同成员；
    // 对同分多条的结果只比对「分数 + 条数」，非同分/单例结果仍逐字段严格比对。
    for (const s of x.searchRes as any[]) {
      const sorted = [...s.results].sort((p: any, q: any) => q.score - p.score
        || `${p.relPath}:${p.startLine}:${p.endLine}:${p.symbol}`.localeCompare(`${q.relPath}:${q.startLine}:${q.endLine}:${q.symbol}`))
      const groups: any[] = []
      for (const item of sorted) {
        const last = groups[groups.length - 1]
        if (last && last.score === item.score) last.count++
        else groups.push({ score: item.score, count: 1, item })
      }
      s.results = groups.map((g) => g.count > 1 ? { score: g.score, count: g.count } : g.item)
    }
    return x
  }
  const a = canonical(JSON.parse(readFileSync(join(process.cwd(), 'scripts', '.test-ws-out-ts.json'), 'utf-8')))
  const b = canonical(JSON.parse(readFileSync(join(process.cwd(), 'scripts', '.test-ws-out-native.json'), 'utf-8')))
  let passed = 0
  let failed = 0
  const report = (ok: boolean, path: string, va?: unknown, vb?: unknown): void => {
    if (ok) passed++
    else {
      failed++
      if (failed <= 25) {
        console.log(`  ✗ ${path}`)
        console.log(`      TS: ${JSON.stringify(va)?.slice(0, 260)}`)
        console.log(`      RS: ${JSON.stringify(vb)?.slice(0, 260)}`)
      }
    }
  }
  const compare = (x: any, y: any, path: string): void => {
    if (JSON.stringify(x) === JSON.stringify(y)) { report(true, path); return }
    if (Array.isArray(x) && Array.isArray(y)) {
      report(x.length === y.length, `${path}.length`, x.length, y.length)
      for (let i = 0; i < Math.min(x.length, y.length); i++) compare(x[i], y[i], `${path}[${i}]`)
      return
    }
    if (x && y && typeof x === 'object' && typeof y === 'object') {
      const keys = new Set([...Object.keys(x), ...Object.keys(y)])
      for (const k of keys) compare(x[k], y[k], `${path}.${k}`)
      return
    }
    report(false, path, x, y)
  }
  compare(a, b, 'root')
  console.log(`\nM3/M4 原生 WorkspaceIndex 差分测试：${failed === 0 ? '全字段一致（' + passed + ' 项根比对通过）' : passed + ' 通过 / ' + failed + ' 失败'}`)
  process.exit(failed === 0 ? 0 : 1)
}
main().catch(e => { console.error(e); process.exit(1) })


