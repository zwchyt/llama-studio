import { BOB_LIVE_TOOL_NAME, BOB_LIVE_GUIDELINES } from './constants'

export function getBobLivePrompt(): string {
  return `# ${BOB_LIVE_TOOL_NAME} 工具\n${BOB_LIVE_GUIDELINES.map(g => `- ${g}`).join('\n')}`
}
