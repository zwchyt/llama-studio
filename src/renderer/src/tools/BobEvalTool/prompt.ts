import { BOB_EVAL_TOOL_NAME, BOB_EVAL_GUIDELINES } from './constants'

export function getBobEvalPrompt(): string {
  return `# ${BOB_EVAL_TOOL_NAME} 工具\n${BOB_EVAL_GUIDELINES.map(g => `- ${g}`).join('\n')}`
}
