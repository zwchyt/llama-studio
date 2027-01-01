// 显存估算纯函数离线验收：vramEstimate 无外部依赖，直接断言权重/KV/GQA/精度/能放几层
// 运行方式（工作区根目录）：
//   npx esbuild "scripts/test-vram-entry.ts" --bundle --platform=node --format=cjs --outfile=scripts/.test-vram.cjs
//   node scripts/.test-vram.cjs
import { estimateVram, maxGpuLayers, maxContext, cpuSideBytes, weightBytesFromBpw, QUANT_BPW, canEstimate, GIB, KV_TYPE_BYTES } from '../src/renderer/src/utils/vramEstimate'

let passed = 0, failed = 0
function ok(cond: boolean, msg: string): void {
  if (cond) { passed++; console.log(`  ✓ ${msg}`) }
  else { failed++; console.log(`  ✗ ${msg}`) }
}
const near = (a: number, b: number, tol = 0.02): boolean => Math.abs(a - b) <= Math.abs(b) * tol

// ── 基准：Llama2-7B 风格（MHA）Q4_K_M ──
const LLAMA7B = {
  fileSizeBytes: 4.37 * GIB,
  nLayer: 32, nEmbd: 4096, nHead: 32, nHeadKv: 32,
  ctxSize: 4096, kvBytesPerElem: KV_TYPE_BYTES.f16,
}

function main(): void {
  // 1) 每 token KV：2(K+V)×层×头×头维×字节 = 2×32×32×128×2 = 524288 B = 512KB
  const full = estimateVram({ ...LLAMA7B, nGpuLayers: -1 })
  ok(full.perTokenKvBytes === 524288, `每 token KV = 512KB（实际 ${(full.perTokenKvBytes / 1024).toFixed(0)}KB）`)

  // 2) KV 总量 @4096 ≈ 2GB（Llama2-7B 已知值）
  ok(near(full.kvTotalBytes, 2 * GIB), `KV @4096 ≈ 2GB（实际 ${(full.kvTotalBytes / GIB).toFixed(2)}GB）`)

  // 3) 权重全量 = 文件大小
  ok(full.weightsGpuBytes === LLAMA7B.fileSizeBytes, '全量卸载权重 = 文件大小')

  // 4) 总需求合理：权重 4.37 + KV 2.0 + 预留 ≈ 6.4~7.2GB
  const totalGb = full.totalGpuBytes / GIB
  ok(totalGb > 6.3 && totalGb < 7.3, `全量总需求落在 6.3~7.3GB（实际 ${totalGb.toFixed(2)}GB）`)

  // 5) GQA 降 KV：nHeadKv 8 应为 32 的 1/4
  const gqa = estimateVram({ ...LLAMA7B, nHeadKv: 8, nGpuLayers: -1 })
  ok(near(gqa.kvTotalBytes, full.kvTotalBytes / 4), `GQA(nHeadKv=8) KV 为 MHA 的 1/4（实际 ${(gqa.kvTotalBytes / full.kvTotalBytes).toFixed(3)}）`)

  // 6) KV 精度：q8_0 减半、q4_0 四分之一
  const q8 = estimateVram({ ...LLAMA7B, kvBytesPerElem: KV_TYPE_BYTES.q8_0, nGpuLayers: -1 })
  const q4 = estimateVram({ ...LLAMA7B, kvBytesPerElem: KV_TYPE_BYTES.q4_0, nGpuLayers: -1 })
  ok(near(q8.kvTotalBytes, full.kvTotalBytes / 2), `Q8_0 KV 减半（实际 ${(q8.kvTotalBytes / full.kvTotalBytes).toFixed(3)}）`)
  ok(near(q4.kvTotalBytes, full.kvTotalBytes / 4), `Q4_0 KV 四分之一（实际 ${(q4.kvTotalBytes / full.kvTotalBytes).toFixed(3)}）`)

  // 7) 上下文线性：ctx 翻倍 → KV 翻倍
  const ctx8k = estimateVram({ ...LLAMA7B, ctxSize: 8192, nGpuLayers: -1 })
  ok(near(ctx8k.kvTotalBytes, full.kvTotalBytes * 2), `ctx 8192 KV 为 4096 的 2 倍（实际 ${(ctx8k.kvTotalBytes / full.kvTotalBytes).toFixed(2)}）`)

  // 8) 部分卸载：ngl=16（半层）权重约为全量一半
  const half = estimateVram({ ...LLAMA7B, nGpuLayers: 16 })
  ok(near(half.weightsGpuBytes, full.weightsGpuBytes / 2), `半层卸载权重 ≈ 全量一半（实际 ${(half.weightsGpuBytes / full.weightsGpuBytes).toFixed(2)}）`)
  ok(half.gpuLayers === 16, 'ngl=16 被正确采纳')

  // 9) maxGpuLayers：预算充足→全部；预算极小→0；边界处 rec 装得下而 rec+1 装不下
  const base = { fileSizeBytes: LLAMA7B.fileSizeBytes, nLayer: 32, nEmbd: 4096, nHead: 32, nHeadKv: 32, ctxSize: 4096, kvBytesPerElem: KV_TYPE_BYTES.f16 }
  ok(maxGpuLayers(base, 24 * GIB) === 32, '24GB 预算 → 可全量 32 层')
  ok(maxGpuLayers(base, 0.1 * GIB) === 0, '0.1GB 预算 → 0 层（纯 CPU）')
  const budget = 4 * GIB
  const rec = maxGpuLayers(base, budget)
  ok(rec > 0 && rec < 32, `4GB 预算 → 部分卸载（rec=${rec}）`)
  const atRec = estimateVram({ ...base, nGpuLayers: rec }).totalGpuBytes
  const atRec1 = estimateVram({ ...base, nGpuLayers: rec + 1 }).totalGpuBytes
  ok(atRec <= budget && atRec1 > budget, `边界正确：ngl=${rec} 装得下、ngl=${rec + 1} 装不下`)

  // 10) canEstimate 缺字段判否
  ok(canEstimate(LLAMA7B) === true, 'canEstimate 完整元数据 → true')
  ok(canEstimate({ fileSizeBytes: 1, nLayer: 0, nEmbd: 4096, nHead: 32 }) === false, 'canEstimate 缺层数 → false')

  // 11) maxContext 反解：解出的 ctx 应恰好装得下、+256 后装不下；预算连权重都放不下 → 0
  const { ctxSize: _c, ...noCtx } = base
  const mc = maxContext({ ...noCtx, nGpuLayers: -1 }, 8 * GIB)
  ok(mc > 0, `8GB 预算全量载入最大 ctx = ${mc}`)
  const atMc = estimateVram({ ...noCtx, ctxSize: mc, nGpuLayers: -1 }).totalGpuBytes
  const overMc = estimateVram({ ...noCtx, ctxSize: mc + 256, nGpuLayers: -1 }).totalGpuBytes
  ok(atMc <= 8 * GIB && overMc > 8 * GIB, `反解边界正确：ctx=${mc} 装得下、ctx=${mc + 256} 装不下`)
  ok(maxContext({ ...noCtx, nGpuLayers: -1 }, 2 * GIB) === 0, '2GB 预算连权重都放不下 → maxContext = 0')

  // 12) cpuSideBytes：半层卸载时 CPU 侧 ≈ 权重一半 + KV 一半；全量卸载时 = 0
  const cpuHalf = cpuSideBytes(half)
  ok(near(cpuHalf, (LLAMA7B.fileSizeBytes + full.kvTotalBytes) / 2), `半层卸载 CPU 侧 ≈ (权重+KV)/2（实际 ${(cpuHalf / GIB).toFixed(2)}GB）`)
  ok(cpuSideBytes(full) === 0, '全量卸载 CPU 侧 = 0')

  // 13) 量化 what-if：7B 模型 Q4_K_M 估算体积应接近真实文件大小；bpw 单调递增
  const P7B = 6.74e9
  const q4km = weightBytesFromBpw(P7B, QUANT_BPW.find(q => q.name === 'Q4_K_M')!.bpw)
  ok(near(q4km, LLAMA7B.fileSizeBytes, 0.15), `Q4_K_M 估算体积≈真实文件（估 ${(q4km / GIB).toFixed(2)}GB vs 实 4.37GB）`)
  const sizes = QUANT_BPW.map(q => weightBytesFromBpw(P7B, q.bpw))
  ok(sizes.every((v, i) => i === 0 || v > sizes[i - 1]), 'QUANT_BPW 体积随 bpw 单调递增')
  const f16 = weightBytesFromBpw(P7B, 16)
  ok(near(f16, P7B * 2), 'F16 体积 = 参数量×2 字节')

  console.log(`\n结果：${passed} 通过 / ${failed} 失败`)
  process.exit(failed === 0 ? 0 : 1)
}
main()
