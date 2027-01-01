// M2 差分测试：原生 KbIndex 的索引与 BM25 输出必须与 kbIndexTs.ts 逐字段一致。
// 运行：先 esbuild 打包（alias:electron=./scripts/electron-stub.ts），再 node 执行。
import { readFileSync, existsSync } from 'fs'
import { join } from 'path'
import { buildKbIndexTs, searchKbTs, type KbChunkInput } from '../src/main/services/kbIndexTs'
import { deriveChunkTitleTs, chunkTextTs } from '../src/main/services/textCore'
import { getNativeIndexEngine } from '../src/main/native/indexEngine'

const native = getNativeIndexEngine()
if (!native) { console.error('原生模块未加载'); process.exit(1) }

let passed = 0
let failed = 0
const failures: string[] = []
function ok(cond: boolean, msg: string): void {
  if (cond) passed++
  else { failed++; failures.push(msg); if (failures.length <= 20) console.log('  ✗ ' + msg) }
}

// 把 TS 侧孤立代理项折成 U+FFFD（与 Rust from_utf16_lossy 对齐）
const norm = (s: string): string => {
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
const files = ['README.md', 'src/main/services/knowledgeService.ts', 'src/main/services/retrievalService.ts', 'src/main/services/codeMapService.ts', 'src/main/services/textCore.ts', 'package.json']
const chunks: KbChunkInput[] = []
for (const rel of files) {
  const p = join(process.cwd(), rel)
  if (!existsSync(p)) continue
  const pieces = chunkTextTs(readFileSync(p, 'utf-8'), { mode: 'auto', size: 400 })
  pieces.forEach((text, idx) => chunks.push({ docId: `doc:${rel}`, docName: rel, ordinal: idx + 1, text, title: deriveChunkTitleTs(text) }))
}
const synthetic = [
  '量子计算 quantum computing 利用叠加 superposition。Shor 算法 --amend -m。',
  '意大利面 pasta 番茄 tomato 橄榄油 olive oil；C++ regex (a|b)+ [test]。',
  '足球 football goalkeeper 越位 offside；项目修改分析规范.md 中英文混合。',
  'git commit --amend -m "fix"，CodeSearch BM25 idf k1 b 参数 词序 短语加权。',
  'Python def foo(): pass；Rust fn bar() {}；TypeScript export function baz() {}。',
  '这是一段重复常见词测试：模型 模型 模型 参数 参数 后端 后端 下载 下载。',
]
synthetic.forEach((text, i) => chunks.push({ docId: `syn:${i}`, docName: `syn${i}.md`, ordinal: 1, text, title: deriveChunkTitleTs(text) }))
// 额外制造无标题块与含 emoji 的块，覆盖 deriveChunkTitle 兜底与孤立代理项
chunks.push({ docId: 'syn:emoji', docName: 'emoji.md', ordinal: 1, text: '😀🎉量子与模型的混合块😀🎉 ' + 'x'.repeat(100), title: '' })

const tsIdx = buildKbIndexTs(chunks)
const rsIdx = native.createKbIndex()
ok(rsIdx.build(chunks) === chunks.length, '原生 build 块数一致')
ok(rsIdx.chunkCount() === chunks.length, '原生 chunkCount 一致')
for (const c of chunks) ok(rsIdx.hasDoc(c.docId), `hasDoc(${c.docId})`)
ok(!rsIdx.hasDoc('missing-doc'), 'hasDoc 不存在文档返回 false')
const QUERIES = [
  '', 'quantum', 'Quantum computing 量子叠加', 'git commit --amend -m',
  '意大利面 pasta 番茄 basil', '足球 goalkeeper 越位 offside',
  'C++ regex (a|b)+ [test]', '模型 参数 后端', '模型 模型 模型 模型 模型 模型',
  'tralala qxzwj 不存在的词', 'backend parameter cache ' + '模型 参数 '.repeat(12),
  'electron vite typescript react electron-builder',
  'def foo Python', 'fn bar Rust', 'export function baz',
  '😀 量子 emoji', '量子计算', '词序 短语 加权 idf',
  'README.md', 'quant', 'MODEL', 'cos', 'the and of to in',
]
const docIds = ['doc:README.md', 'syn:0', 'syn:emoji', 'missing']
for (const q of QUERIES) {
  const limits = q ? [1, 3, 8, 12] : [8]
  for (const limit of limits) {
    for (const docId of q ? [undefined, ...docIds] : [undefined]) {
      const ts = searchKbTs(tsIdx, q, limit, docId)
      const rs = rsIdx.search(q, limit, docId ?? null)
      const tag = `q=${JSON.stringify(q.slice(0, 28))} limit=${limit} doc=${docId ?? '-'}`
      ok(norm(ts.suggestedQuery) === rs.suggestedQuery, `${tag} suggestedQuery 不一致：ts=${JSON.stringify(ts.suggestedQuery)} rs=${JSON.stringify(rs.suggestedQuery)}`)
      ok(ts.lowConfidence === rs.lowConfidence, `${tag} lowConfidence 不一致：ts=${ts.lowConfidence} rs=${rs.lowConfidence}`)
      ok(ts.hits.length === rs.hits.length, `${tag} hits 数量不一致：ts=${ts.hits.length} rs=${rs.hits.length}`)
      const n = Math.min(ts.hits.length, rs.hits.length)
      for (let i = 0; i < n; i++) {
        const a = ts.hits[i]!, b = rs.hits[i]!
        const hitOk = a.docName === b.docName && a.ordinal === b.ordinal && a.score === b.score
          && a.fusionWeight === b.fusionWeight && norm(a.text) === b.text && norm(a.title) === b.title
          && a.matched.length === b.matched.length && a.matched.every((t, k) => t === b.matched[k])
          && (a.adjacent ?? 0) === (b.adjacent ?? 0)
        ok(hitOk, `${tag} hit#${i} 不一致：ts=${JSON.stringify({ name: a.docName, ordinal: a.ordinal, score: a.score, fw: a.fusionWeight, adj: a.adjacent, matched: a.matched })} rs=${JSON.stringify({ name: b.docName, ordinal: b.ordinal, score: b.score, fw: b.fusionWeight, adj: b.adjacent, matched: b.matched })}`)
      }
    }
  }
}
console.log(`\nM2 原生 KbIndex 差分测试：${passed} 通过 / ${failed} 失败（${chunks.length} 块，${QUERIES.length} 组查询）`)
if (failed > 0) for (const f of failures.slice(0, 10)) console.log('  - ' + f)
process.exit(failed === 0 ? 0 : 1)


