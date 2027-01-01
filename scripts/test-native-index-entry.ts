// 原生索引内核差分测试（M1）：原生 Rust 输出必须与 TS 黄金实现逐字节一致。
// 运行：
//   npx esbuild "scripts/test-native-index-entry.ts" --bundle --platform=node --format=cjs --outfile=scripts/.test-native-index.cjs
//   node scripts/.test-native-index.cjs
import { readFileSync, existsSync } from 'fs'
import { join } from 'path'
import { tokenize } from '../src/main/services/retrievalService'
import { tokenizeTs, chunkText, chunkTextTs, deriveChunkTitle, deriveChunkTitleTs, type KnowledgeChunkOptions } from '../src/main/services/textCore'
import { getNativeIndexEngine, getNativeIndexLoadError } from '../src/main/native/indexEngine'

let passed = 0
let failed = 0
const failures: string[] = []
function ok(cond: boolean, msg: string): void {
  if (cond) passed++
  else {
    failed++
    failures.push(msg)
    if (failures.length <= 30) console.log('  ✗ ' + msg)
  }
}
// 硬切/截断可能把代理对劈成孤立代理项；Rust String 只能输出 U+FFFD（已文档化的唯一允许差异）
function norm(s: string): string {
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = i + 1 < s.length ? s.charCodeAt(i + 1) : 0
      if (n >= 0xdc00 && n <= 0xdfff) { out += s[i]! + s[i + 1]!; i++ } else out += '\ufffd'
    } else if (c >= 0xdc00 && c <= 0xdfff) out += '\ufffd'
    else out += s[i]!
  }
  return out
}
function eqArr(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => norm(v) === b[i])
}
function diffInfo(ts: string[], rs: string[]): string {
  let i = 0
  while (i < ts.length && i < rs.length && ts[i] === rs[i]) i++
  const cut = (s: string | undefined) => (s === undefined ? '<无>' : s.length > 60 ? s.slice(0, 60) + '…' : s)
  return `len ts=${ts.length} rs=${rs.length}，首个差异 @${i}：ts=${cut(JSON.stringify(ts[i]))} rs=${cut(JSON.stringify(rs[i]))}`
}

// 差分测试同时校验 wrapper 的原生分发路径
process.env.LLAMA_STUDIO_NATIVE_TEXT = 'all'
const native = getNativeIndexEngine()
ok(!!native, `原生模块加载成功${native ? '' : '（' + getNativeIndexLoadError() + '）'}`)
if (!native) {
  console.log(`原生模块未加载：${getNativeIndexLoadError()}`)
  process.exit(1)
}

// ── 1) 分词差分 ──
const TOKEN_CASES = [
  '', 'a', 'A', 'ab', '$', '$foo', '_foo', '__foo__', 'foo_bar', 'fooBarBaz', 'HTMLParser', 'foo2Bar', 'v2Api',
  'git commit --amend -m "msg"', 'well-known', '--amend', '-m', '---foo', '--x', '-a-b', 'x-y --z',
  '量子计算 quantum computing 利用量子叠加', '量子', '量子纠缠 qubit', '中文abc中文', '😀 emoji_test 混合🎉文本',
  'a__b___c', 'const x = fooBar.baz_qux(1, 2)', '--flag=value', 'CamelCase_with_UP_And-More', '　全角空格　测试　',
  'C:\\Users\\name\\file_name.ts', 'foo$Bar Baz$', '123 456 7890', 'a-b-c --a-b-c',
]
for (const t of TOKEN_CASES) {
  const ts = tokenizeTs(t)
  const rs = native.tokenize(t)
  ok(eqArr(ts, rs), `tokenize 不一致（${JSON.stringify(t.slice(0, 30))}）：${diffInfo(ts, rs)}`)
  ok(eqArr(tokenize(t), rs), `tokenize 包装函数未走原生（${JSON.stringify(t.slice(0, 20))}）`)
}
// ── 2) 分块 / 标题差分（真实语料 + 合成语料 + 全模式）──
const readIf = (rel: string): string | null => {
  const p = join(process.cwd(), rel)
  return existsSync(p) ? readFileSync(p, 'utf-8') : null
}
const synthetic = [
  '# 标题一\n\n第一段：量子计算 quantum computing 利用叠加 superposition。第二段！包含 English words 与中文。\n\n',
  '## 二级标题\n内容 A\n  缩进续行 one\ntwoThree camelCase\n\n### 三级\n' + '这是一句很长的中文句子，用来测试按句末标点拆分逻辑；'.repeat(40),
  '第1章 简介\n' + 'Paragraph text with many words. '.repeat(80) + '\n\n(2) 小节标题\n内容',
  '```ts\nconst x = 1\n  const y = 2\n```\n\n~~~\nnot closed fence\n~~~\n# 标题二\n正文',
  '---\npart one\n---\npart two\n---\n',
  'export function foo(a: string) {\n  return a\n}\n\nexport const bar = async () => {\n  return 1\n}\n\nclass Baz {\n  method() {}\n}\n',
  'def foo():\n    return 1\n\n@decorator\ndef bar():\n    pass\n\nclass Q:\n    def m(self):\n        pass\n',
  'a\n   \n\t tabbed\n  indented\nplain\n\n\n   spaced   \n',
  '😀 emoji 开头 😀\n第二行 with $var and --flag\n' + 'x'.repeat(2500),
  '单行超长无标点' + '字'.repeat(5000),
  '第 1 章\n第一章 开始\n一、甲\n（三）乙\n3. 丙\n(4)丁',
  '#  \n# a\n##  ok  \n###### six\n####### seven\n#无空格',
].filter(Boolean)
const corpusFiles = ['README.md', 'src/main/services/knowledgeService.ts', 'src/main/services/retrievalService.ts', 'src/main/services/codeMapService.ts', 'package.json', '项目修改分析规范.md']
const texts: { name: string; text: string }[] = [
  ...corpusFiles.map(f => ({ name: f, text: readIf(f) })).filter((x): x is { name: string; text: string } => x.text !== null),
  ...synthetic.map((t, i) => ({ name: `syn#${i}`, text: t })),
]
const optionMatrix: { label: string; opts: KnowledgeChunkOptions }[] = [
  { label: 'default', opts: {} },
  { label: 'auto-200', opts: { mode: 'auto', size: 200 } },
  { label: 'auto-300', opts: { mode: 'auto', size: 300 } },
  { label: 'auto-337', opts: { mode: 'auto', size: 337 } },
  { label: 'auto-4000', opts: { mode: 'auto', size: 4000 } },
  { label: 'auto-clamp-low', opts: { mode: 'auto', size: 50 } },
  { label: 'auto-clamp-high', opts: { mode: 'auto', size: 99999 } },
  { label: 'auto-zero', opts: { mode: 'auto', size: 0 } },
  { label: 'single', opts: { mode: 'single' } },
  { label: 'heading', opts: { mode: 'heading' } },
  { label: 'heading-300', opts: { mode: 'heading', size: 300 } },
  { label: 'delim-default', opts: { mode: 'delim' } },
  { label: 'delim-custom', opts: { mode: 'delim', delimiter: '---' } },
  { label: 'code-css', opts: { mode: 'code', lang: 'css' } },
  { label: 'code-ts', opts: { mode: 'code', lang: 'ts', size: 200 } },
  { label: 'code-py', opts: { mode: 'code', lang: 'py', size: 200 } },
  { label: 'manual', opts: { mode: 'manual', ranges: [[1, 2], [4, 99], [3], [0, 0], [7, 5]] as unknown as number[][] } },
  { label: 'manual-bad', opts: { mode: 'manual', ranges: 'x' as unknown as number[][] } },
]
for (const { name, text } of texts) {
  for (const { label, opts } of optionMatrix) {
    const ts = chunkTextTs(text, opts)
    let rs: string[] = []
    let err = ''
    try {
      rs = native.chunkText(text, JSON.stringify(opts))
    } catch (e) {
      err = e instanceof Error ? e.message : String(e)
    }
    ok(!err && eqArr(ts, rs), `chunkText[${name}][${label}] 不一致${err ? ' 抛错：' + err : '：' + diffInfo(ts, rs)}`)
    if (!err) ok(eqArr(chunkText(text, opts), rs), `chunkText 包装函数未走/偏离原生[${name}][${label}]`)
  }
  const tt = deriveChunkTitleTs(text)
  const tr = native.deriveChunkTitle(text)
  ok(norm(tt) === tr, `deriveChunkTitle[${name}] 不一致：ts=${JSON.stringify(tt)} rs=${JSON.stringify(tr)}`)
  ok(deriveChunkTitle(text) === tr, `deriveChunkTitle 包装函数偏离原生[${name}]`)
}
// ── 3) 随机差分（固定种子，可复现）──
let seed = 0x9e3779b9
const rnd = (): number => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const pick = <T,>(a: T[]): T => a[Math.floor(rnd() * a.length)]!
const PIECES = [
  'foo', 'BarBaz', 'snake_case_name', 'qux2', '$var', '_x', '--amend', '-m', '--long-flag', 'well-known', '123', '45',
  '量子', '计算', '量子纠缠', '中', '中文abc', '混合English测试', '😀', '🎉', ' ', '  ', '\t', '\n', '\n\n', '\r\n', '\r',
  '# 标题', '## 二级标题 ', '###### 六级', '####### 七级', '第1章 开始', '第一章', '（2）小节', '3. 条目', '一、甲',
  'export function foo() {', 'export const bar = () => {', 'const x = 1', 'def f():', '@decorator', 'class C:', 'function* gen()',
  '```ts', '~~~', '```', '。', '！', '？', '；', ';', '.', '!', '?', ',', '、', ':', '：', '(', ')', '（', '）', '=', '=>', '"', "'", '`', '---', '\u3000', '\ufeff', '\u2028',
]
const genText = (maxLen: number): string => {
  let s = ''
  const n = 1 + Math.floor(rnd() * 40)
  for (let i = 0; i < n && s.length < maxLen; i++) s += pick(PIECES)
  return s
}
const FUZZ_N = 220
const FUZZ_MODES = ['auto', 'heading', 'delim', 'single', 'code', 'manual'] as const
for (let round = 0; round < FUZZ_N; round++) {
  const text = genText(1200)
  const a = tokenizeTs(text)
  const b = native.tokenize(text)
  ok(eqArr(a, b), `fuzz#${round} tokenize 不一致：${diffInfo(a, b)}`)
  const mode = FUZZ_MODES[round % FUZZ_MODES.length]!
  const size = 200 + Math.floor(rnd() * 900)
  const opts: KnowledgeChunkOptions = { mode, size }
  if (mode === 'code') opts.lang = pick(['py', 'ts', 'jsx', 'css'])
  if (mode === 'delim') opts.delimiter = pick(['---', '\n\n', '。', '##'])
  if (mode === 'manual') {
    opts.ranges = Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => [1 + Math.floor(rnd() * 20), 1 + Math.floor(rnd() * 30)])
  }
  const ts = chunkTextTs(text, opts)
  const rs = native.chunkText(text, JSON.stringify(opts))
  ok(eqArr(ts, rs), `fuzz#${round} chunkText(${JSON.stringify({ mode, size, lang: opts.lang, delimiter: opts.delimiter })}) 不一致：${diffInfo(ts, rs)}\n    text=${JSON.stringify(text.slice(0, 160))}`)
  const ta = deriveChunkTitleTs(text)
  const tb = native.deriveChunkTitle(text)
  ok(norm(ta) === tb, `fuzz#${round} deriveChunkTitle 不一致：ts=${JSON.stringify(ta)} rs=${JSON.stringify(tb)} text=${JSON.stringify(text.slice(0, 120))}`)
}

console.log(`\n原生索引内核差分测试：${passed} 通过 / ${failed} 失败（语料 ${texts.length} 份，选项 ${optionMatrix.length} 组，随机 ${FUZZ_N} 轮）`)
if (failed > 0) {
  console.log('前 10 条失败：')
  for (const f of failures.slice(0, 10)) console.log('  - ' + f)
}
process.exit(failed === 0 ? 0 : 1)






