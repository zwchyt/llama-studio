/**
 * Markdown 安全揭示：把「揭示到 target」收敛到不会闪现半截语法的最大偏移。
 *
 * 规则（保守策略，宁短暂按住不闪错）：
 *   · 围栏代码块内（``` / ~~~）逐字安全，直接放行；
 *   · 未换行的表格行（| 开头）按住到行首，等换行；
 *   · 未闭合的行内代码 `、链接 [label](url、强调 ** / * / __ / _ 按住到开启处；
 *   · ASCII 单词不在半截处上屏（中文逐字不受影响）；
 *   · 调用方在「到达安静超过 hold 时长」时可传 allowPartial 释放，避免永久卡字。
 */

const WORD_CHAR = /[A-Za-z0-9]/

function lineStartOf(text: string, pos: number): number {
  return text.lastIndexOf('\n', pos - 1) + 1
}

/** cut 是否处于未闭合的围栏代码块内。 */
export function isInsideFence(text: string, cut: number): boolean {
  let idx = 0
  let open = false
  while (idx < cut) {
    const nl = text.indexOf('\n', idx)
    const end = nl < 0 || nl > cut ? cut : nl
    const line = text.slice(idx, end).trimStart()
    if (line.startsWith('```') || line.startsWith('~~~')) open = !open
    if (nl < 0 || nl >= cut) break
    idx = nl + 1
  }
  return open
}

/** 返回行内最早一个未闭合强调标记的起点下标；没有返回 -1。 */
function unclosedEmphasis(line: string): number {
  const singles: number[] = []
  const doubles: number[] = []
  let i = 0
  while (i < line.length) {
    const c = line[i]
    if (c === '*' || c === '_') {
      let n = 1
      while (i + n < line.length && line[i + n] === c) n++
      const prev = i > 0 ? line[i - 1] : ''
      const next = i + n < line.length ? line[i + n] : ''
      // 单个 * / _ 夹在字母数字之间不算强调（2*3、snake_case 不误判）
      if (n === 1 && WORD_CHAR.test(prev) && WORD_CHAR.test(next)) {
        i += n
        continue
      }
      if (n >= 2) doubles.push(i)
      else singles.push(i)
      i += n
      continue
    }
    i++
  }
  let earliest = -1
  if (singles.length % 2 === 1) earliest = singles[singles.length - 1]
  if (doubles.length % 2 === 1) {
    const d = doubles[doubles.length - 1]
    earliest = earliest < 0 ? d : Math.min(earliest, d)
  }
  return earliest
}

/** 行内语法检查：当前行到 cut 为止是否没有未闭合的行内/表格语法。 */
function lineSafe(text: string, cut: number): boolean {
  const start = lineStartOf(text, cut)
  const line = text.slice(start, cut)
  if (/^\s*\|/.test(line)) return false
  let ticks = 0
  for (let i = 0; i < line.length; i++) if (line[i] === '`') ticks++
  if (ticks % 2 === 1) return false
  const lb = line.lastIndexOf('[')
  if (lb >= 0) {
    const after = line.slice(lb)
    const rb = after.indexOf(']')
    if (rb < 0) return false
    if (after[rb + 1] === '(' && after.indexOf(')', rb) < 0) return false
  }
  if (unclosedEmphasis(line) >= 0) return false
  return true
}

/** 供测试使用：cut 处（不含词边界约束）是否不会闪现半截 Markdown 语法。 */
export function isMarkdownSafe(text: string, cut: number): boolean {
  if (cut <= 0) return true
  if (isInsideFence(text, cut)) return true
  return lineSafe(text, cut)
}

/**
 * 计算 ≤ target 的最大安全揭示偏移。
 * allowTable / allowInline（到达安静超时）分别释放被按住的表格行 / 行内未闭合片段，
 * 避免永久卡字；正常流式（未超时）一律按住到语法闭合。
 */
export function markdownSafeCut(text: string, target: number, allowTable: boolean, allowInline: boolean): number {
  const len = text.length
  const cut = Math.max(0, Math.min(len, Math.floor(target)))
  if (cut === 0) return 0
  if (isInsideFence(text, cut)) return cut

  const start = lineStartOf(text, cut)
  const line = text.slice(start, cut)
  if (/^\s*\|/.test(line)) return allowTable ? cut : start
  if (allowInline) return cut

  let back = cut

  let ticks = 0
  let lastTick = -1
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '`') { ticks++; lastTick = i }
  }
  if (ticks % 2 === 1 && lastTick >= 0) back = Math.min(back, start + lastTick)

  const lb = line.lastIndexOf('[')
  if (lb >= 0) {
    const after = line.slice(lb)
    const rb = after.indexOf(']')
    if (rb < 0) back = Math.min(back, start + lb)
    else if (after[rb + 1] === '(' && after.indexOf(')', rb) < 0) back = Math.min(back, start + lb)
  }

  const em = unclosedEmphasis(line)
  if (em >= 0) back = Math.min(back, start + em)

  // ASCII 单词边界：不在半截单词处上屏（中文逐字放行）
  if (back === cut) {
    const prev = text[cut - 1] ?? ''
    const next = cut < len ? text[cut] : ''
    const midWord = WORD_CHAR.test(prev) && (cut === len || WORD_CHAR.test(next))
    if (midWord) {
      let w = cut
      while (w > 0 && cut - w < 24 && WORD_CHAR.test(text[w - 1] ?? '')) w--
      back = w
    }
  }
  return Math.max(0, back)
}
