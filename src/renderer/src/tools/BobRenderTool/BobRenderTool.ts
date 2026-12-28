import type { BobToolDefinition } from './types'
import { BOB_RENDER_TOOL_NAME, BOB_RENDER_PROMPT_SNIPPET, BOB_RENDER_GUIDELINES } from './constants'

export const definition: BobToolDefinition = {
  name: BOB_RENDER_TOOL_NAME,
  description:
    'Render a Bob .pipe script to an image (PNG/GIF/Y4M) with path tracing and attach the picture to the conversation. ' +
    'Use preview:true first (400px, 8spp, fast) to check composition; omit preview for the final render. ' +
    'Optional size "WxH", spp, fast (raster, no ray tracing), out path (default: same folder as the .pipe, .png).',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '.pipe script path relative to the workspace.' },
      out: { type: 'string', description: 'Output image path (.png/.gif/.y4m); relative paths are placed under workspace bob-out/. Default: bob-out/<script>.png.' },
      preview: { type: 'boolean', description: 'true = 400px/8spp fast preview.' },
      size: { type: 'string', description: 'Optional render size "WxH", e.g. "960x540".' },
      spp: { type: 'number', description: 'Optional samples per pixel (higher = cleaner, slower).' },
      fast: { type: 'boolean', description: 'true = raster fast mode (no ray tracing, no motion/lens blur, no snow/rain). Only for quick drafts.' },
    },
    required: ['path']
  }
}

export const promptSnippet = BOB_RENDER_PROMPT_SNIPPET
export const promptGuidelines = BOB_RENDER_GUIDELINES
