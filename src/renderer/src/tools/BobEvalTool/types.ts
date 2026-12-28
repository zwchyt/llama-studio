export interface BobEvalInput {
  path: string
  out?: string[]
  render?: string
  preview?: boolean
  scene?: boolean
  full?: boolean
}

/** 工具定义形状（与 OpenAI function 定义一致；不依赖渲染层注册中心，主进程可直接引用） */
export interface BobToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
}
