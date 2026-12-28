import type { BobToolDefinition } from './types'
import { BOB_EVAL_TOOL_NAME, BOB_EVAL_PROMPT_SNIPPET, BOB_EVAL_GUIDELINES } from './constants'

export const definition: BobToolDefinition = {
  name: BOB_EVAL_TOOL_NAME,
  description:
    'Validate a Bob .pipe script and export models. Runs `bob eval --json` on a .pipe file in the workspace and returns ' +
    'per-part checks (faces, watertight WT, volume, bbox, genus, warnings) plus written file paths. ' +
    'Fix warnings / WT=NO and rerun until clean before final output. Use `out` to export .glb/.stl/.obj/.3mf (add scene:true for all parts).',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '.pipe script path relative to the workspace (or absolute inside it).' },
      out: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional export paths; relative paths are placed under the workspace bob-out/ folder (e.g. ["model.glb"] -> bob-out/model.glb); types: glb/stl/obj/3mf/step.'
      },
      render: { type: 'string', description: 'Optional PNG path to render in the same run, placed under bob-out/ (e.g. "preview.png" -> bob-out/preview.png).' },
      preview: { type: 'boolean', description: 'true = fast 400px/8spp render (use to check composition quickly).' },
      scene: { type: 'boolean', description: 'true = export/report all parts (default: only the last part is written by out).' },
      full: { type: 'boolean', description: 'true = include extra exact fields (verts, tris, surface_area).' },
    },
    required: ['path']
  }
}

export const promptSnippet = BOB_EVAL_PROMPT_SNIPPET
export const promptGuidelines = BOB_EVAL_GUIDELINES
