import { BOB_RENDER_TOOL_NAME, BOB_RENDER_GUIDELINES } from './constants'

export function getBobRenderPrompt(): string {
  return `# ${BOB_RENDER_TOOL_NAME} 工具\n${BOB_RENDER_GUIDELINES.map(g => `- ${g}`).join('\n')}`
}
