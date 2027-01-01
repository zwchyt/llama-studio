// 原生 Rust/TS 差分测试统一入口（CI 可跑）：打包各 test-*-entry.ts 并顺序执行。
// 用法：node scripts/run-native-tests.mjs [过滤关键字...]
// 注意：scripts/ 下另有 test-stress-entry.ts、test-vram-entry.ts、bench-index-entry.ts、
// bench-workspace-entry.ts 四个手工压测/基准入口，不纳入差分测试套件，需按各文件头部命令单独运行。
import { buildSync } from 'esbuild'
import { spawnSync } from 'node:child_process'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TESTS = [
  { name: 'native-index', entry: 'scripts/test-native-index-entry.ts', out: 'scripts/.test-native-index.cjs' },
  { name: 'native-kb', entry: 'scripts/test-native-kb-entry.ts', out: 'scripts/.test-native-kb.cjs' },
  { name: 'codesearch', entry: 'scripts/test-codesearch-entry.ts', out: 'scripts/.test-codesearch.cjs' },
  { name: 'native-workspace', entry: 'scripts/test-native-workspace-entry.ts', out: 'scripts/.test-native-ws.cjs' },
  { name: 'knowledge', entry: 'scripts/test-knowledge-entry.ts', out: 'scripts/.test-knowledge.cjs' },
]

const filters = process.argv.slice(2)
const selected = filters.length > 0 ? TESTS.filter(t => filters.some(f => t.name.includes(f))) : TESTS
let failed = 0
for (const t of selected) {
  console.log(`\n=== [${t.name}] ${t.entry} ===`)
  buildSync({
    entryPoints: [resolve(root, t.entry)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: resolve(root, t.out),
    alias: { electron: resolve(root, 'scripts/electron-stub.ts') },
    logLevel: 'error',
  })
  const r = spawnSync(process.execPath, [resolve(root, t.out)], { cwd: root, stdio: 'inherit' })
  if (r.status !== 0) { failed++; console.error(`✗ ${t.name} 失败（exit=${r.status}）`) }
}
console.log(`\n差分测试完成：${selected.length - failed}/${selected.length} 通过`)
process.exit(failed === 0 ? 0 : 1)
