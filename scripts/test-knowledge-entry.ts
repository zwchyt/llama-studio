// 本地知识库 RAG 离线验收：stub electron，直接驱动 knowledgeService 的 IPC 处理器
// 运行方式（工作区根目录）：
//   npx esbuild "scripts/test-knowledge-entry.ts" --bundle --platform=node --format=cjs \
//     --outfile=scripts/.test-knowledge.cjs --alias:electron=./scripts/electron-stub.ts
//   node scripts/.test-knowledge.cjs
import { join } from 'path'
import { rmSync, existsSync } from 'fs'
import { registerKnowledgeIpc } from '../src/main/services/knowledgeService'
import type { KnowledgeBaseMeta, KnowledgeHit } from '../src/shared/types'

const TEST_ROOT = join(process.cwd(), 'scripts', '.test-kb-root')
if (existsSync(TEST_ROOT)) rmSync(TEST_ROOT, { recursive: true, force: true })

registerKnowledgeIpc(TEST_ROOT)
const handlers = (globalThis as Record<string, unknown>).__ipcHandlers as Map<string, (...a: unknown[]) => unknown>
const call = async <T>(name: string, ...args: unknown[]): Promise<T> =>
  (await handlers.get(name)!({}, ...args)) as T

// ── 断言辅助 ──
let passed = 0
let failed = 0
function ok(cond: boolean, msg: string): void {
  if (cond) { passed++; console.log(`  ✓ ${msg}`) }
  else { failed++; console.log(`  ✗ ${msg}`) }
}

// ── 造中英混合长文本（三个主题各成一档，关键词互不重叠）──
const quantumBody =
  '量子计算 quantum computing 利用量子叠加 superposition 与量子纠缠 entanglement 实现并行运算，量子比特 qubit 是其基本单元。' +
  'Shor 算法可分解大整数威胁 RSA 密码，Grover 算法加速搜索。超导 superconducting 与离子阱 ion trap 是主流实现，' +
  '量子纠错 error correction 是走向容错计算 fault tolerant 的关键难题。'
const cookingBody =
  '意大利面 pasta 的经典做法需要番茄 tomato、橄榄油 olive oil、大蒜与罗勒 basil。先把水煮沸加盐，下面条煮到弹牙 al dente，' +
  '同时用平底锅炒香蒜末与番茄酱汁 sauce。起锅前拌入帕玛森芝士 parmesan 与黑胡椒，一道地中海风味料理 recipe 就完成了。'
const footballBody =
  '足球 football 比赛每队十一名球员，目标是把皮球射入对方球门 goal。中场 midfielder 负责组织进攻，前锋 striker 专注射门 shooting，' +
  '后卫 defender 保护球门，守门员 goalkeeper 是最后一道防线。越位 offside 与角球 corner kick、任意球 free kick 是常见战术。'

// quantum 文档拉长到 8 段，确保产生多个分块；其余两档单段（约 1 块）
const quantumText = Array.from({ length: 8 }, (_, i) => `【量子专题 第${i + 1}节】${quantumBody}`).join('\n\n')

async function main(): Promise<void> {
  // 1) 建库
  const created = await call<{ success: boolean; meta: KnowledgeBaseMeta }>('knowledge-create', '验收知识库')
  ok(created.success && !!created.meta?.id, 'knowledge-create 成功并返回 meta')
  const kbId = created.meta.id

  // 2) 添加文档
  const addQ = await call<{ success: boolean; chunkCount: number; meta: KnowledgeBaseMeta }>(
    'knowledge-add-doc', kbId, { name: 'quantum.md', text: quantumText })
  const addC = await call<{ success: boolean; chunkCount: number }>(
    'knowledge-add-doc', kbId, { name: 'cooking.md', text: cookingBody })
  const addF = await call<{ success: boolean; chunkCount: number; meta: KnowledgeBaseMeta }>(
    'knowledge-add-doc', kbId, { name: 'football.md', text: footballBody })
  ok(addQ.success && addC.success && addF.success, '三篇文档均添加成功')
  console.log(`    quantum=${addQ.chunkCount} 块, cooking=${addC.chunkCount} 块, football=${addF.chunkCount} 块`)

  // 3) 分块数合理：长文档拆成多块且不失控；短文档约 1 块
  ok(addQ.chunkCount >= 2 && addQ.chunkCount <= 12, `长文档分块数合理（${addQ.chunkCount} 落在 2..12）`)
  ok(addC.chunkCount >= 1 && addC.chunkCount <= 3, `短文档 cooking 分块数合理（${addC.chunkCount}）`)
  ok(addF.meta.docCount === 3, `库内文档数为 3（实际 ${addF.meta.docCount}）`)

  // 4) 检索命中排序：各主题查询应命中对应文档
  const q1 = await call<{ hits: KnowledgeHit[]; lowConfidence: boolean }>(
    'knowledge-query', kbId, 'quantum computing 量子纠缠 qubit', 4)
  ok(q1.hits.length > 0 && q1.hits[0].docName === 'quantum.md' && !q1.lowConfidence,
    `量子查询 top1=${q1.hits[0]?.docName}(score=${q1.hits[0]?.score}) 命中 quantum.md 且高置信`)

  const q2 = await call<{ hits: KnowledgeHit[]; lowConfidence: boolean }>(
    'knowledge-query', kbId, '意大利面 pasta 番茄 basil', 4)
  ok(q2.hits.length > 0 && q2.hits[0].docName === 'cooking.md' && !q2.lowConfidence,
    `烹饪查询 top1=${q2.hits[0]?.docName}(score=${q2.hits[0]?.score}) 命中 cooking.md 且高置信`)

  const q3 = await call<{ hits: KnowledgeHit[]; lowConfidence: boolean }>(
    'knowledge-query', kbId, '足球 goalkeeper 越位 offside', 4)
  ok(q3.hits.length > 0 && q3.hits[0].docName === 'football.md' && !q3.lowConfidence,
    `足球查询 top1=${q3.hits[0]?.docName}(score=${q3.hits[0]?.score}) 命中 football.md 且高置信`)

  // 5) 乱词低置信：运行时构造、确保不出现在任一文档中的乱语
  const garbage = 'zxqwlk plmnbv ' + String.fromCharCode(0x9b3b, 0x9b4d, 0x9f49, 0x9f4a)
  const qg = await call<{ hits: KnowledgeHit[]; lowConfidence: boolean }>('knowledge-query', kbId, garbage, 4)
  ok(qg.lowConfidence, `乱词查询判为低置信（lowConfidence=${qg.lowConfidence}, hits=${qg.hits.length}）`)

  // 6) 同名去重：再次添加 cooking.md，文档数应保持 3（替换而非新增）
  const dup = await call<{ success: boolean; meta: KnowledgeBaseMeta }>(
    'knowledge-add-doc', kbId, { name: 'cooking.md', text: cookingBody })
  ok(dup.success && dup.meta.docCount === 3, `同名文档去重：docCount 仍为 3（实际 ${dup.meta.docCount}）`)

  // 7) 删除文档：移除 football 后，足球查询不再命中 football.md
  const got = await call<{ docs: Array<{ id: string; name: string }> }>('knowledge-get', kbId)
  const footballId = got.docs.find(d => d.name === 'football.md')?.id
  ok(!!footballId, '通过 knowledge-get 取到 football.md 的 docId')
  const del = await call<{ success: boolean; meta: KnowledgeBaseMeta }>('knowledge-delete-doc', kbId, footballId)
  ok(del.success && del.meta.docCount === 2, `删除后 docCount 为 2（实际 ${del.meta.docCount}）`)
  const q3b = await call<{ hits: KnowledgeHit[]; lowConfidence: boolean }>(
    'knowledge-query', kbId, '足球 goalkeeper 越位 offside', 4)
  ok(!q3b.hits.some(h => h.docName === 'football.md'), '删除后足球查询不再命中 football.md')

  // 8) 列表与删除库
  const list = await call<KnowledgeBaseMeta[]>('knowledge-list')
  ok(list.length === 1 && list[0].id === kbId, `knowledge-list 返回 1 个库（实际 ${list.length}）`)
  const delKb = await call<{ success: boolean }>('knowledge-delete', kbId)
  const list2 = await call<KnowledgeBaseMeta[]>('knowledge-list')
  ok(delKb.success && list2.length === 0, '删除知识库后列表为空')

  // 收尾
  if (existsSync(TEST_ROOT)) rmSync(TEST_ROOT, { recursive: true, force: true })
  console.log(`\n结果：${passed} 通过 / ${failed} 失败`)
  process.exit(failed === 0 ? 0 : 1)
}
main().catch(e => { console.error(e); process.exit(1) })
