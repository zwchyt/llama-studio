import type { BobToolDefinition } from './types'
import { BOB_SPEC_TOOL_NAME, BOB_SPEC_PROMPT_SNIPPET } from './constants'

export const definition: BobToolDefinition = {
  name: BOB_SPEC_TOOL_NAME,
  description:
    'Read the Bob 3D modeling language reference (`bob spec`). No topic = the core language (~1200 tokens); ' +
    'topic = one name or topic such as "materials", "scene", "anim", "rig", "sculta", "cli", "all", or a single keyword like "gear". ' +
    'Use when writing or fixing a .pipe script and the knowledge base does not cover the exact syntax.',
  parameters: {
    type: 'object',
    properties: {
      topic: { type: 'string', description: 'Optional topic or keyword(s), e.g. materials, scene, anim, rig, gear, cli, all. Omit for the core language.' }
    }
  }
}

export const promptSnippet = BOB_SPEC_PROMPT_SNIPPET
