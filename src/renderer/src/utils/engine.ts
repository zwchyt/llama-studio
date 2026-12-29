import type { EngineKind } from '../../../shared/types'

/** 全部可选引擎（参数集切换按钮的固定顺序） */
export const ALL_ENGINES: Exclude<EngineKind, 'other'>[] = ['llamacpp', 'tensorsharp', 'turboquant', 'beellama', 'sdcpp', 'audiocpp', 'basalt', 'unsloth']

/** 全部后端引擎身份（含 other），用于按真实引擎分组 */
export const ALL_BACKEND_KINDS: EngineKind[] = [...ALL_ENGINES, 'other']

/** 引擎显示名（用于徽章 / 标签 / 下拉项） */
export const ENGINE_LABELS: Record<Exclude<EngineKind, 'other'>, string> = {
  llamacpp: 'llama.cpp',
  tensorsharp: 'TensorSharp',
  turboquant: 'TurboQuant',
  beellama: 'BeeLlama',
  sdcpp: 'stable-diffusion.cpp',
  audiocpp: 'audio.cpp',
  basalt: 'Basalt',
  unsloth: 'Unsloth'
}

/** 引擎的 GitHub 发布仓库（启动后自动检测新版本用，与设置页各下载区块一致） */
export const ENGINE_REPOS: Record<Exclude<EngineKind, 'other'>, string> = {
  llamacpp: 'ggml-org/llama.cpp',
  tensorsharp: 'zhongkaifu/TensorSharp',
  turboquant: 'TheTom/llama-cpp-turboquant',
  beellama: 'Anbeeld/beellama.cpp',
  sdcpp: 'leejet/stable-diffusion.cpp',
  audiocpp: '0xShug0/audio.cpp',
  basalt: 'jesdga95/basalt',
  unsloth: 'unslothai/llama.cpp'
}

/** 将后端类型归一化为可用的参数集名：'other'（无法识别的 exe）按 llama.cpp 行为处理 */
export function paramSetOf(kind: EngineKind | undefined | null): Exclude<EngineKind, 'other'> {
  return kind === 'tensorsharp' || kind === 'turboquant' || kind === 'beellama' || kind === 'sdcpp' || kind === 'audiocpp' || kind === 'basalt' || kind === 'unsloth' ? kind : 'llamacpp'
}

/** 后端的真实引擎身份：未识别（undefined）按 'other' 处理，用于按引擎分组，区别于参数集归一化 paramSetOf */
export function engineKindOf(kind: EngineKind | undefined | null): EngineKind {
  return kind ?? 'other'
}
