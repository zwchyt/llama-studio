export const BOB_RENDER_TOOL_NAME = 'bob_render'
export const BOB_RENDER_PROMPT_SNIPPET = 'Bob 3D: render a .pipe to PNG and see the picture (preview:true first).'
export const BOB_RENDER_GUIDELINES: string[] = [
  '- 渲染前先用 bob_eval 校验到无警告；构图不确定先用 preview:true，满意再出正式图。',
  '- 正式图较大/较慢时可传 size:"960x540"、spp:32；用户只要快速草图才用 fast:true。',
  '- 输出图默认写到工作区 bob-out/<脚本名>.png；指定位置传 out:"a.png"（相对路径自动落在 bob-out/ 下，禁止写到 bob-out 之外）。',
]
