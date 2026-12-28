import type { BobToolDefinition } from './types'
import { BOB_LIVE_TOOL_NAME, BOB_LIVE_PROMPT_SNIPPET, BOB_LIVE_GUIDELINES } from './constants'

export const definition: BobToolDefinition = {
  name: BOB_LIVE_TOOL_NAME,
  description:
    'Open the interactive 3D live preview (bob-live) for a .pipe script in the in-app browser preview panel. ' +
    'The page shows the model in 3D (rotate / zoom) and rebuilds automatically whenever the script is saved. ' +
    'Requires Python 3.8+ and the bob-live components; pass stop:true to stop the preview.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '.pipe script path relative to the workspace.' },
      stop: { type: 'boolean', description: 'true = stop the live preview process for this script.' },
    },
    required: ['path']
  }
}

export const promptSnippet = BOB_LIVE_PROMPT_SNIPPET
export const promptGuidelines = BOB_LIVE_GUIDELINES
