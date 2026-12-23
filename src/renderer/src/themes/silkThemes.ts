// ── 内置「Tender Silk」渐变界面主题 ──
// 配色取自 9 张 Tender Silk 色卡（缺 05/10）：每套四色依次为底色、浅晕、中晕、深调，
// 用于整窗渐变底与界面令牌。纯代码数据，不依赖背景图目录，打包后也能直接用。

export interface SilkTheme {
  /** 主题标识，存进 localStorage 时带 silk: 前缀 */
  id: string
  /** 色卡编号 01-10，用于展示与排序 */
  order: string
  /** 色卡名称 */
  name: string
  /** 四色：底色 / 浅晕 / 中晕 / 深调 */
  colors: [string, string, string, string]
}

export const SILK_VALUE_PREFIX = 'silk:'
/** 「无背景」的持久化标记：与「未选过」区分，未选过时走默认内置主题 */
export const NO_BACKGROUND_VALUE = '__none__'
export const DEFAULT_SILK_ID = 'glacier-rose'

export const SILK_THEMES: SilkTheme[] = [
  { id: 'velvet-rosewater', order: '01', name: 'Velvet Rosewater', colors: ['#FFF7F0', '#F8C7B6', '#D49EB8', '#7D6F98'] },
  { id: 'celadon-breeze', order: '02', name: 'Celadon Breeze', colors: ['#F9FBF7', '#C9E6D8', '#8BBCC4', '#4B718A'] },
  { id: 'apricot-linen', order: '03', name: 'Apricot Linen', colors: ['#FFFBF5', '#FAD7B8', '#DFA594', '#8F6A62'] },
  { id: 'lavender-cloud', order: '04', name: 'Lavender Cloud', colors: ['#FAF8FF', '#DFD3F8', '#AEC4F0', '#6075A8'] },
  { id: 'matcha-dew', order: '06', name: 'Matcha Dew', colors: ['#FAFBF5', '#DCE4C6', '#A7B892', '#5F7154'] },
  { id: 'pearl-horizon', order: '07', name: 'Pearl Horizon', colors: ['#FCFBF8', '#E9DFD3', '#C5BFB9', '#777C87'] },
  { id: 'amber-cream', order: '08', name: 'Amber Cream', colors: ['#FFFBF2', '#F3DCBA', '#D4B08B', '#82644C'] },
  { id: 'champagne-fig', order: '09', name: 'Champagne Fig', colors: ['#FCF8F1', '#EED8BF', '#C9A4A8', '#785A6C'] },
  { id: 'glacier-rose', order: '10', name: 'Glacier Rose', colors: ['#FBF9FC', '#F3D2DB', '#B8CFE8', '#6882A8'] },
]

export function silkValueOf(id: string): string {
  return `${SILK_VALUE_PREFIX}${id}`
}

export function defaultSilkValue(): string {
  return silkValueOf(DEFAULT_SILK_ID)
}

/** 当前选择值若指向一套存在的内置主题就返回它，否则返回 null（图片文件名或无背景） */
export function silkThemeOf(value: string | null): SilkTheme | null {
  if (!value || !value.startsWith(SILK_VALUE_PREFIX)) return null
  const id = value.slice(SILK_VALUE_PREFIX.length)
  return SILK_THEMES.find((t) => t.id === id) ?? null
}

/** 设置页缩略图用渐变色；与 app-background.css 里内置主题的整窗渐变保持同一套公式 */
export function silkGradientCss(colors: readonly [string, string, string, string]): string {
  const [c0, c1, c2, c3] = colors
  return [
    `radial-gradient(125% 105% at 90% 94%, color-mix(in srgb, ${c3} 84%, ${c2}) 0%, color-mix(in srgb, ${c3} 46%, ${c2}) 38%, transparent 74%)`,
    `radial-gradient(105% 95% at 86% 16%, color-mix(in srgb, ${c2} 68%, ${c1}) 0%, transparent 64%)`,
    `radial-gradient(100% 95% at 12% 86%, color-mix(in srgb, ${c1} 86%, ${c2}) 0%, transparent 66%)`,
    `radial-gradient(88% 82% at 16% 14%, ${c0} 0%, transparent 64%)`,
    `linear-gradient(132deg, ${c0} 0%, color-mix(in srgb, ${c1} 76%, ${c2}) 44%, ${c2} 78%, color-mix(in srgb, ${c3} 58%, ${c2}) 100%)`,
  ].join(', ')
}

/** 把主题类与四色变量同步到根节点：CSS 令牌与挂到 body 的浮层都靠它拿到配色 */
export function applySilkTheme(theme: SilkTheme | null): void {
  const root = document.documentElement
  if (theme) {
    root.classList.add('theme-silk')
    theme.colors.forEach((c, i) => root.style.setProperty(`--silk-${i}`, c))
  } else {
    root.classList.remove('theme-silk')
    for (let i = 0; i < 4; i++) root.style.removeProperty(`--silk-${i}`)
  }
}
