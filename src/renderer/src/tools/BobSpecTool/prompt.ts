import { BOB_SPEC_TOOL_NAME, BOB_SPEC_PROMPT_SNIPPET } from './constants'

export function getBobSpecPrompt(): string {
  return `# ${BOB_SPEC_TOOL_NAME} 工具\n${BOB_SPEC_PROMPT_SNIPPET}`
}
