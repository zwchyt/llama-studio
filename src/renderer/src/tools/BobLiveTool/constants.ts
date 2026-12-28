export const BOB_LIVE_TOOL_NAME = 'bob_live'
export const BOB_LIVE_PROMPT_SNIPPET = 'Bob 3D: open the interactive 3D live preview (bob-live) in the in-app browser panel.'
export const BOB_LIVE_GUIDELINES: string[] = [
  '- 校验通过后可用 bob_live(path) 在内置浏览器面板打开 3D 实时预览（可旋转/缩放，保存 .pipe 后自动更新），比 bob_render 的静态图更直观；需要静态成图仍用 bob_render。',
  '- 预览需要 Python 3.8+ 和 backend/bob/live 组件；不可用时会返回原因，此时改用 bob_render 出图。',
  '- 最终交付前再调用一次 bob_live(path)，确保内置浏览器预览面板处于打开状态（用户可能中途关掉了面板）；同一脚本重复调用会复用已有服务，只重新打开面板，不会重启。',
  '- 停止预览传 stop:true。',
]
