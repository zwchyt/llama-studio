// M4 全链路压测（离线）：贫瘠上下文 + 超长会话 + 失效→检索闭环
// 覆盖三系统协同：①认知地图/检索（阶段 3.3 失效链路） ②上下文预算与请求前机械兜底
// （4096 贫瘠场景，shared/contextGuard） ③压缩边界的越界钳制。
// 运行方式（工作区根目录）：
//   npx esbuild "scripts/test-stress-entry.ts" --bundle --platform=node --format=cjs \
//     --outfile=scripts/.test-stress.cjs --alias:electron=./scripts/electron-stub.ts \
//     --alias:lucide-react=./scripts/lucide-stub.cjs
//   node scripts/.test-stress.cjs
import { join } from 'path'
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'fs'
import { registerCodeMapIpc, disposeCodeMaps } from '../src/main/services/codeMapService'
import { registerRetrievalIpc } from '../src/main/services/retrievalService'
import {
  computeContextBudget, coveredPrefixCount,
} from '../src/renderer/src/utils/contextBudget'
import {
  guardContext, totalContextTokens, type GuardableMessage,
} from '../src/shared/contextGuard'
import type { AgentMessage, CodeMapStatus, CodeSearchResponse } from '../src/shared/types'

const TEST_ROOT = join(process.cwd(), 'scripts', '.test-stress-root')  // 快照落盘根
const WS = join(process.cwd(), 'scripts', '.test-stress-ws')           // 模拟工作区
for (const d of [TEST_ROOT, WS]) if (existsSync(d)) rmSync(d, { recursive: true, force: true })

registerCodeMapIpc(TEST_ROOT)
registerRetrievalIpc()
const handlers = (globalThis as Record<string, unknown>).__ipcHandlers as Map<string, (...a: unknown[]) => unknown>
const call = async <T>(name: string, ...args: unknown[]): Promise<T> => await handlers.get(name)!({}, ...args) as T

let passed = 0
let failed = 0
function check(name: string, cond: boolean, detail = ''): void {
  if (cond) { passed++; console.log(`  ✅ ${name}`) }
  else { failed++; console.log(`  ❌ ${name} ${detail}`) }
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

async function main(): Promise<void> {
  // ════════ A. 失效 → 检索闭环（阶段 3.3 验收） ════════
  console.log('\n[A] 认知地图失效 → 检索可见性闭环')
  // 造一个 30 文件的模拟工作区（含 import 链与独特符号）
  mkdirSync(join(WS, 'src'), { recursive: true })
  for (let i = 0; i < 30; i++) {
    const imp = i > 0 ? `import { alphaOmegaFn${i - 1} } from './mod_${i - 1}'\n` : ''
    writeFileSync(join(WS, 'src', `mod_${i}.ts`),
      `${imp}// 模块 ${i}：参数校验与请求分发\nexport function alphaOmegaFn${i}(input: string): string {\n  return input + '${i}'\n}\n`, 'utf-8')
  }
  const targetAbs = join(WS, 'src', 'target.ts')
  writeFileSync(targetAbs, `// 初始版本：占位模块\nexport function placeholderEntry(): number {\n  return 1\n}\n`, 'utf-8')

  await call<CodeMapStatus>('codemap-build', WS)
  let st = await call<CodeMapStatus>('codemap-status', WS)
  for (let i = 0; i < 100 && st.state !== 'ready'; i++) { await sleep(100); st = await call<CodeMapStatus>('codemap-status', WS) }
  check('地图构建 ready（31 文件）', st.state === 'ready' && st.filesIndexed === 31, JSON.stringify(st))

  // 首查触发检索索引构建，轮询到 ready
  let q = await call<CodeSearchResponse>('codesearch-query', WS, 'alphaOmegaFn7', 8)
  for (let i = 0; i < 100 && q.status !== 'ready'; i++) { await sleep(100); q = await call<CodeSearchResponse>('codesearch-query', WS, 'alphaOmegaFn7', 8) }
  check('检索索引就绪且命中已知符号', q.status === 'ready' && q.results.some(h => h.relPath === 'src/mod_7.ts'), JSON.stringify(q.results.slice(0, 2)))

  // 修改文件：写入新符号 → 工具写钩子同步失效 → 立即检索应可见（阶段 3.3：2 秒内）
  const t0 = Date.now()
  writeFileSync(targetAbs, `// 新版本：量子路由分发器\nexport function zephyrQuantumRouter(path: string): string {\n  return 'route:' + path\n}\n`, 'utf-8')
  await call('codemap-invalidate', WS, [targetAbs])
  let hitNew = false
  let elapsed = 0
  for (let i = 0; i < 20 && !hitNew; i++) {
    const r = await call<CodeSearchResponse>('codesearch-query', WS, 'zephyrQuantumRouter', 8)
    hitNew = r.status === 'ready' && r.results.some(h => h.relPath === 'src/target.ts' && h.symbol.includes('zephyrQuantumRouter'))
    elapsed = Date.now() - t0
    if (!hitNew) await sleep(100)
  }
  check(`修改文件后新符号检索可见（${elapsed}ms）`, hitNew && elapsed < 2000, `elapsed=${elapsed}ms`)

  // 删除文件 → 失效 → 旧块立即摘除，不再返回
  rmSync(targetAbs)
  await call('codemap-invalidate', WS, [targetAbs])
  let gone = false
  for (let i = 0; i < 20 && !gone; i++) {
    const r = await call<CodeSearchResponse>('codesearch-query', WS, 'zephyrQuantumRouter', 8)
    gone = !r.results.some(h => h.relPath === 'src/target.ts')
    if (!gone) await sleep(100)
  }
  check('删除文件后旧块不再返回（删查即摘除）', gone)

  // 无关乱语查询（运行时构造，避免测试文件自污染）→ 低置信
  const gibberish = [0x9b3b, 0x9b45, 0x4e2011, 0x9c37].map(c => String.fromCharCode(c % 0x9fff)).join('') + 'qxzvkw'
  const low = await call<CodeSearchResponse>('codesearch-query', WS, gibberish, 8)
  check('无关乱语查询判定低置信', low.lowConfidence === true, JSON.stringify({ low: low.lowConfidence, n: low.results.length }))

  // 造超长会话：每轮 user + assistant(toolCall) + 一条约 8000 字符的 toolResult（pi 的消息
  // 形状）。区间互不重叠（Lines 递增），不会触发「旧 Read 折叠」分支，测的就是截断这条路。
  const mkTurn = (i: number): GuardableMessage[] => ([
    { role: 'user', content: `第 ${i} 轮请求：请分析模块 ${i % 7} 的实现并总结要点`, timestamp: 1 },
    {
      role: 'assistant', timestamp: 1,
      content: [{ type: 'toolCall', id: `c${i}`, name: 'Read', arguments: { file_path: `src/f${i % 7}.ts` } } as never]
    },
    {
      role: 'toolResult', toolCallId: `c${i}`, toolName: 'Read', isError: false, timestamp: 1,
      content: [{ type: 'text', text: `File: src/f${i % 7}.ts\nLines: ${i * 400 + 1}-${(i + 1) * 400} of 24000\n\n` + `const data_${i} = 'x'\n`.repeat(400) }]
    },
  ])
  const mkCtx = (rounds: number): GuardableMessage[] => [
    { role: 'system', content: '系统提示：' + '规则。'.repeat(100), timestamp: 1 },
    ...Array.from({ length: rounds }, (_, i) => mkTurn(i)).flat(),
  ]
  const longMsgs = mkCtx(60)
  const origTok = totalContextTokens(longMsgs)

  // 场景 1：预算够得着（12 轮，降到原始的六成）—— 该压回预算，且从最旧的开始砍、最新的保全
  const twelve = mkCtx(12)
  const okBudget = Math.floor(totalContextTokens(twelve) * 0.6)
  const g1 = guardContext(twelve, okBudget)
  const t1 = g1.filter(m => m.role === 'toolResult').map(m => (m.content as Array<{ text: string }>)[0].text)
  check(`可达预算下压回线内（used=${totalContextTokens(g1)} ≤ ${okBudget}）`, totalContextTokens(g1) <= okBudget)
  check('兜底不丢消息（条数不变，配对完整）', g1.length === twelve.length, `${twelve.length} -> ${g1.length}`)
  check('从最旧的开始砍（首条已被截断）', t1[0]!.includes('为节省上下文已省略'), `len=${t1[0]!.length}`)
  check('最新一条工具结果完整保留', t1[t1.length - 1]!.includes('const data_11'))
  check('不就地改写原数组（pi 的会话状态保持原文）',
    (twelve[3]!.content as Array<{ text: string }>)[0].text.includes('const data_0'))
  check('幂等（同一原文再裁一次结果一致）',
    JSON.stringify(guardContext(twelve, okBudget).filter(m => m.role === 'toolResult').map(m => (m.content as Array<{ text: string }>)[0].text))
    === JSON.stringify(t1))

  // 场景 2：预算低于「所有工具结果的地板之和」（4096 上下文 + 60 轮读取）—— 机械兜底到这里
  // 就触底了。它的契约是「在不破坏配对的前提下把内容体积压到地板」，把条目数量本身降下来
  // 是压缩的职责（pi 按真实用量触发，把早期整段换成一条摘要）。这里如实验收这个边界。
  const budget = computeContextBudget(4096)
  check(`4096 下预算合理（512 < ${budget} < 4096）`, budget > 512 && budget < 4096)
  const g2 = guardContext(longMsgs, budget)
  const t2 = g2.filter(m => m.role === 'toolResult').map(m => (m.content as Array<{ text: string }>)[0].text)
  const used2 = totalContextTokens(g2)
  check(`触底场景仍大幅瘦身（${origTok} → ${used2} tok）`, used2 < origTok * 0.4)
  check('触底后每条结果都在地板附近', t2.every(x => x.length <= 2300), `maxLen=${Math.max(...t2.map(x => x.length))}`)
  check('触底场景依旧不丢消息', g2.length === longMsgs.length)

  // 重要性折叠：同文件被后续整读覆盖时，旧结果折叠为占位；分段读取互不误杀
  const dupReads: GuardableMessage[] = [
    { role: 'user', content: '开始', timestamp: 1 },
    ...[0, 1, 2].flatMap((k): GuardableMessage[] => ([
      {
        role: 'assistant', timestamp: 1,
        content: [{ type: 'toolCall', id: `r${k}`, name: 'Read', arguments: {} } as never]
      },
      {
        role: 'toolResult', toolCallId: `r${k}`, toolName: 'Read', isError: false, timestamp: 1,
        content: [{ type: 'text', text: `File: src/same.ts\nLines: 1-${k === 2 ? 400 : 200} of 400\n\n` + `line content ${k}\n`.repeat(60) }]
      },
    ])),
  ]
  // 折叠只在超预算时发生，所以预算取原始用量的一半
  const foldedMsgs = guardContext(dupReads, Math.floor(totalContextTokens(dupReads) * 0.5))
  const folded = foldedMsgs.filter(m => m.role === 'toolResult').map(m => (m.content as Array<{ text: string }>)[0].text)
  check('被后续整读覆盖的旧 Read 折叠为占位',
    folded[0]!.includes('旧版内容已省略') && folded[1]!.includes('旧版内容已省略'))
  check('最新那份 Read 保留全文', folded[2]!.includes('line content 2'))
  // 分段读取（1-100 与 201-300）互不包含，一条都不该被折叠成占位
  const segReads: GuardableMessage[] = [
    { role: 'user', content: '分段读', timestamp: 1 },
    ...[1, 201].flatMap((from, k): GuardableMessage[] => ([
      { role: 'assistant', timestamp: 1, content: [{ type: 'toolCall', id: `s${k}`, name: 'Read', arguments: {} } as never] },
      {
        role: 'toolResult', toolCallId: `s${k}`, toolName: 'Read', isError: false, timestamp: 1,
        content: [{ type: 'text', text: `File: src/seg.ts\nLines: ${from}-${from + 99} of 400\n\n` + `seg ${k} content\n`.repeat(60) }]
      },
    ])),
  ]
  const segFolded = guardContext(segReads, Math.floor(totalContextTokens(segReads) * 0.5))
    .filter(m => m.role === 'toolResult').map(m => (m.content as Array<{ text: string }>)[0].text)
  check('分段读取互不误杀（没有一条变成占位）',
    !segFolded.some(t => t.includes('旧版内容已省略')) && segFolded[1]!.includes('seg 1 content'))

  // 压缩边界钳制：pi 事件换算出的 coveredCount 若越界（「重新生成」截掉了尾部）不能翻车
  const memMsgs = [
    { id: 'm1', role: 'user', content: 'a' }, { id: 'm2', role: 'assistant', content: 'b' },
  ] as unknown as AgentMessage[]
  check('coveredCount 越界被钳到消息数', coveredPrefixCount({ summary: 'S', coveredCount: 9, updatedAt: 1 }, memMsgs) === 2)
  check('无 memory 时边界为 0', coveredPrefixCount(undefined, memMsgs) === 0)

  // 性能：300 轮兜底裁剪耗时
  const huge: GuardableMessage[] = [{ role: 'system', content: 'sys', timestamp: 1 }, ...Array.from({ length: 300 }, (_, i) => mkTurn(i)).flat()]
  const tB = Date.now()
  guardContext(huge, budget)
  const trimMs = Date.now() - tB
  check(`300 轮兜底裁剪耗时可接受（${trimMs}ms < 2000ms）`, trimMs < 2000)

  // ════════ 收尾 ════════
  disposeCodeMaps()
  await sleep(200) // 等 watcher 完全释放句柄后再删目录
  for (const d of [TEST_ROOT, WS]) { try { rmSync(d, { recursive: true, force: true }) } catch { /* Windows 句柄延迟释放，残留由下次运行清理 */ } }
  console.log(`\n结果：${passed} 通过 / ${failed} 失败`)
  process.exit(failed > 0 ? 1 : 0)
}

main().catch(e => { console.error('压测异常：', e); disposeCodeMaps(); process.exit(1) })
