// 知识库 BM25 索引（TS 黄金实现 / 原生不可用时的回退）：
// 与 native/index-engine/src/knowledge.rs 逐字段等价，差分测试见 scripts/test-native-kb-entry.ts。
import type { KnowledgeHit } from '../../shared/types'
import { deriveChunkTitleTs, tokenizeTs } from './textCore'

const BM25_K1 = 1.2
const BM25_B = 0.75
const QUERY_TERM_KEEP = 12
const PHRASE_BOOST_MAX = 3.0
const ADJACENCY_GAP = 4
const ADJACENCY_PAIR_MAX = 8
const ADJACENCY_CANDIDATES = 64
const FUSION_SCALE = 6.0
const RELATIVE_NOISE_RATIO = 0.15
const MIN_HIT_SCORE = 1.0
const LOW_CONFIDENCE_SCORE = 3.0
const LOW_CONFIDENCE_COVERAGE = 0.4
const LOW_IDF_AVG = 0.5
const DOMINANT_MARGIN = 2.0
const DOMINANT_MIN_SCORE = 1.0
const MATCHED_TERM_KEEP = 8
const SUGGEST_TERM_COUNT = 4

export interface KbChunkInput {
  docId: string
  docName: string
  ordinal: number
  text: string
  title: string
}

export interface KbIndexTs {
  chunks: { docId: string; docName: string; ordinal: number; text: string; title: string; tf: Map<string, number>; len: number }[]
  df: Map<string, number>
  totalLen: number
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function buildPhraseMatchers(query: string): RegExp[] {
  const words = query.trim().split(/\s+/).filter(Boolean).slice(0, ADJACENCY_PAIR_MAX + 1)
  if (words.length === 0) return []
  if (words.length === 1) {
    const w = words[0]!
    return w.length >= 4 ? [new RegExp(escapeRe(w), 'i')] : []
  }
  const res: RegExp[] = []
  for (let i = 0; i + 1 < words.length && res.length < ADJACENCY_PAIR_MAX; i++) {
    res.push(new RegExp(`${escapeRe(words[i]!)}[^A-Za-z0-9]{0,${ADJACENCY_GAP}}${escapeRe(words[i + 1]!)}`, 'i'))
  }
  return res
}

export function buildKbIndexTs(chunks: readonly KbChunkInput[]): KbIndexTs {
  const idx: KbIndexTs = { chunks: [], df: new Map(), totalLen: 0 }
  for (const c of chunks) {
    const headTokens = tokenizeTs(c.title ?? '')
    const tokens = [...tokenizeTs(c.text), ...headTokens]
    const tf = new Map<string, number>()
    for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1)
    idx.chunks.push({ docId: c.docId, docName: c.docName, ordinal: c.ordinal, text: c.text, title: c.title ?? '', tf, len: tokens.length })
    idx.totalLen += tokens.length
    for (const term of tf.keys()) idx.df.set(term, (idx.df.get(term) ?? 0) + 1)
  }
  return idx
}
export function searchKbTs(idx: KbIndexTs, query: string, limit: number, docId?: string): { hits: KnowledgeHit[]; lowConfidence: boolean; suggestedQuery: string } {
  const qTokens = tokenizeTs(query)
  if (qTokens.length === 0) return { hits: [], lowConfidence: true, suggestedQuery: '' }
  const N = idx.chunks.length
  if (N === 0) return { hits: [], lowConfidence: true, suggestedQuery: '' }
  const avgdl = idx.totalLen / N || 1
  const phraseRes = buildPhraseMatchers(query)

  const qIdf = new Map<string, number>()
  const qTerms = new Set(qTokens)
  for (const term of qTerms) {
    const df = idx.df.get(term) ?? 0
    if (df <= 0) continue
    qIdf.set(term, Math.log(1 + (N - df + 0.5) / (df + 0.5)))
  }
  if (qIdf.size === 0) return { hits: [], lowConfidence: true, suggestedQuery: '' }
  const effective = qIdf.size > QUERY_TERM_KEEP
    ? new Set([...qIdf.entries()].sort((a, b) => b[1] - a[1]).slice(0, QUERY_TERM_KEEP).map(([t]) => t))
    : new Set(qIdf.keys())
  let qIdfTotal = 0
  for (const term of effective) qIdfTotal += qIdf.get(term) ?? 0

  const scored: { i: number; score: number; coverage: number; adjacent: number }[] = []
  for (let i = 0; i < N; i++) {
    const c = idx.chunks[i]
    if (docId && c.docId !== docId) continue
    let score = 0
    let matchedIdf = 0
    for (const term of effective) {
      const tf = c.tf.get(term)
      if (!tf) continue
      const idf = qIdf.get(term) ?? 0
      matchedIdf += idf
      score += idf * (tf * (BM25_K1 + 1)) / (tf + BM25_K1 * (1 - BM25_B + BM25_B * c.len / avgdl))
    }
    if (score <= 0) continue
    scored.push({ i, score, coverage: qIdfTotal > 0 ? matchedIdf / qIdfTotal : 0, adjacent: 0 })
  }
  scored.sort((a, b) => b.score - a.score)
  if (phraseRes.length > 0) {
    let boosted = false
    for (let k = 0; k < Math.min(scored.length, ADJACENCY_CANDIDATES); k++) {
      const s = scored[k]!
      const c = idx.chunks[s.i]!
      let hitPairs = 0
      for (const re of phraseRes) if (re.test(c.text)) hitPairs++
      if (hitPairs === 0) continue
      s.adjacent = hitPairs / phraseRes.length
      s.score *= 1 + PHRASE_BOOST_MAX * s.adjacent
      boosted = true
    }
    if (boosted) scored.sort((a, b) => b.score - a.score)
  }
  const bestScore = scored[0]?.score ?? 0
  const avgIdf = effective.size > 0 ? qIdfTotal / effective.size : 0
  const noDiscrimination = avgIdf < LOW_IDF_AVG && bestScore < MIN_HIT_SCORE
  const cutoff = noDiscrimination
    ? bestScore * RELATIVE_NOISE_RATIO
    : Math.max(bestScore * RELATIVE_NOISE_RATIO, MIN_HIT_SCORE)
  const missingIdf = Math.log(1 + (N + 0.5) / 0.5)
  let qIdfFull = qIdfTotal
  for (const term of qTerms) if (!qIdf.has(term)) qIdfFull += missingIdf
  const libQuality = Math.min(1, bestScore / FUSION_SCALE)
  const hits: KnowledgeHit[] = []
  for (const { i, score, adjacent } of scored) {
    if (hits.length >= limit) break
    if (score < cutoff) break
    const c = idx.chunks[i]
    const matched = [...effective]
      .filter(t => c.tf.has(t))
      .sort((a, b) => (qIdf.get(b) ?? 0) - (qIdf.get(a) ?? 0))
      .slice(0, MATCHED_TERM_KEEP)
    let matchedIdfFull = 0
    for (const term of effective) if (c.tf.has(term)) matchedIdfFull += qIdf.get(term) ?? 0
    hits.push({
      docName: c.docName, ordinal: c.ordinal, text: c.text, title: c.title || deriveChunkTitleTs(c.text),
      score: Math.round(score * 100) / 100, matched,
      ...(adjacent > 0 ? { adjacent: Math.round(adjacent * 100) / 100 } : {}),
      fusionWeight: qIdfFull > 0 ? Math.round((matchedIdfFull / qIdfFull) * libQuality * 1000) / 1000 : 0,
    })
  }
  const runnerUpScore = scored[1]?.score ?? 0
  const dominant = runnerUpScore > 0
    && bestScore >= DOMINANT_MIN_SCORE
    && bestScore / runnerUpScore >= DOMINANT_MARGIN
  const weakAbsolute = bestScore < LOW_CONFIDENCE_SCORE
    || (scored[0]?.coverage ?? 0) < LOW_CONFIDENCE_COVERAGE
  const lowConfidence = hits.length === 0 || (weakAbsolute && !dominant)
  const suggestedQuery = noDiscrimination
    ? ''
    : [...effective]
      .sort((a, b) => (qIdf.get(b) ?? 0) - (qIdf.get(a) ?? 0))
      .slice(0, SUGGEST_TERM_COUNT)
      .join(' ')
  return { hits, lowConfidence, suggestedQuery }
}

