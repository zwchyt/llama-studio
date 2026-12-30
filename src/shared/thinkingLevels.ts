// 思考档位与 llama.cpp 模板的映射（主进程 / 渲染层共用）：
// 从 /props.chat_template 解析模型真正支持的思考档位，供下拉框只展示可用档位，
// 同时给 pi 的 thinkingLevelMap 提供「档位 → 模板取值」映射。

import { THINKING_LEVELS, type ThinkingLevel } from './types'

/** 档位 → 模板取值（如 Spark 模板：low→'low'、medium→'high'） */
export type EffortMap = Partial<Record<Exclude<ThinkingLevel, 'off'>, string>>

/** 档位到模板取值的偏好顺序（模板取值可能只有 high/low 或 low/medium/high） */
const EFFORT_PREF: Array<[Exclude<ThinkingLevel, 'off'>, string[]]> = [
  ['minimal', ['minimal', 'low']],
  ['low', ['low', 'minimal']],
  ['medium', ['medium', 'high', 'low']],
  ['high', ['high', 'medium']],
  ['xhigh', ['xhigh', 'high', 'medium']],
  ['max', ['max', 'xhigh', 'high']]
]

/**
 * 解析 chat_template 支持的思考档位：
 *   · 模板声明 reasoning_effort → 可用档位 = off + 模板允许值（如 off/low/high），
 *     并给出 effortMap；
 *   · 模板只有 enable_thinking（无档位变量）→ 仅开/关两档（off/high）；
 *   · 两者都没有 → 只有 off（不可思考）。
 */
export function parseChatTemplateThinking(template: string): { levels: ThinkingLevel[]; effortMap?: EffortMap } {
  const tpl = template || ''
  const hasEffort = tpl.includes('reasoning_effort')
  const hasEnable = tpl.includes('enable_thinking')
  if (!hasEffort) {
    return { levels: hasEnable ? ['off', 'high'] : ['off'] }
  }
  const allowed = new Set<string>()
  const re = /(?:resolved_)?reasoning_effort\s+(?:not\s+)?in\s*[\(\[]([^\)\]]*)[\)\]]/g
  let m: RegExpExecArray | null
  while ((m = re.exec(tpl)) !== null) {
    for (const q of m[1].match(/['"]([a-zA-Z]+)['"]/g) ?? []) allowed.add(q.slice(1, -1).toLowerCase())
  }
  if (allowed.size === 0) {
    allowed.add('low')
    allowed.add('high')
  }
  const effortMap: EffortMap = {}
  for (const [level, prefs] of EFFORT_PREF) {
    const pick = prefs.find(v => allowed.has(v))
    if (pick) effortMap[level] = pick
  }
  const levels: ThinkingLevel[] = ['off', ...THINKING_LEVELS.filter(l => l !== 'off' && allowed.has(l))]
  if (levels.length <= 1) {
    return { levels: hasEnable ? ['off', 'high'] : ['off'] }
  }
  return { levels, effortMap }
}

/** 把档位收敛到可用集合内（不在集合里就选最近的：先向后、再向前） */
export function clampThinkingLevel(level: ThinkingLevel, levels: readonly ThinkingLevel[]): ThinkingLevel {
  if (!levels.length) return level
  if (levels.includes(level)) return level
  const idx = THINKING_LEVELS.indexOf(level)
  for (let i = idx; i < THINKING_LEVELS.length; i++) {
    if (levels.includes(THINKING_LEVELS[i])) return THINKING_LEVELS[i]
  }
  for (let i = idx - 1; i >= 0; i--) {
    if (levels.includes(THINKING_LEVELS[i])) return THINKING_LEVELS[i]
  }
  return levels[0]
}
