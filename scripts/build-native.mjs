// 构建 Windows x64 原生索引内核（napi-rs）：cargo build --release 后把 DLL 重命名为 .node。
//
// 用法：
//   npm run build:native                       # release 构建（package 脚本会自动执行）
//   node scripts/build-native.mjs --debug      # debug 构建（编译更快）
//   node scripts/build-native.mjs --optional   # 缺少 cargo 时只告警不失败
//
// 产物：
//   native/index-engine/llama-studio-index.node    开发态加载
//   resources/native/llama-studio-index.node       打包用（electron-builder: resources → resources）
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const crateDir = join(root, 'native', 'index-engine')
const args = process.argv.slice(2)
const debug = args.includes('--debug')
const optional = args.includes('--optional')
const profile = debug ? 'debug' : 'release'

function fail(msg) {
  console.error(`[build-native] ${msg}`)
  process.exit(optional ? 0 : 1)
}

if (process.platform !== 'win32') {
  fail(`原生索引内核仅支持 Windows x64（当前平台：${process.platform}），将自动使用 TS 回退实现。`)
}

const probe = spawnSync('cargo', ['--version'], { stdio: 'ignore' })
if (probe.error || probe.status !== 0) {
  fail('未找到 cargo（需要 Windows 上的 Rust 工具链，例如 rustup + MSVC Build Tools）。')
}

if (!existsSync(join(crateDir, 'Cargo.toml'))) fail(`找不到 crate：${crateDir}`)

console.log(`[build-native] cargo build ${debug ? '' : '--release'} (win32-x64)`)
const build = spawnSync('cargo', ['build', ...(debug ? [] : ['--release']), '--manifest-path', join(crateDir, 'Cargo.toml')], {
  stdio: 'inherit',
})
if (build.status !== 0) fail(`cargo build 失败（exit=${build.status}）`)

const built = join(crateDir, 'target', profile, 'llama_studio_index.dll')
if (!existsSync(built)) fail(`未找到 DLL 产物：${built}`)

const devOut = join(crateDir, 'llama-studio-index.node')
copyFileSync(built, devOut)

const resDir = join(root, 'resources', 'native')
mkdirSync(resDir, { recursive: true })
const resOut = join(resDir, 'llama-studio-index.node')
copyFileSync(built, resOut)

const kb = (p) => (statSync(p).size / 1024).toFixed(1) + ' KB'
console.log(`[build-native] ✓ ${devOut} (${kb(devOut)})`)
console.log(`[build-native] ✓ ${resOut} (${kb(resOut)})`)
