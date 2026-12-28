export const BOB_EVAL_TOOL_NAME = 'bob_eval'
export const BOB_EVAL_PROMPT_SNIPPET = 'Bob 3D: validate a .pipe script (eval --json) and export GLB/STL/OBJ/3MF.'
export const BOB_EVAL_GUIDELINES: string[] = [
  '## 3D 建模（Bob）工具用法',
  '- 先用 Write 把 .pipe 写进工作区，再 bob_eval(path) 校验；有 warnings 或 WT=NO 就改脚本重跑，直到无警告且全部 watertight。',
  '- 脚本和输出统一放工作区 bob-out/（已 gitignore，不进仓库）：Write 到 bob-out/mug.pipe；导出 bob_eval(path, out:["mug.glb"])（支持 .glb/.stl/.obj/.3mf/.step），out 相对路径自动落在 bob-out/ 下；多部件要全部导出加 scene:true（默认 --out 只导出最后一个部件）。',
  '- 看效果：优先 bob_live(path) 在内置浏览器面板打开 3D 实时预览（可旋转、保存自动更新）；预览不可用或需要静态图时用 bob_render(path, preview:true) 快速预览（400px/8spp），满意后再 bob_render(path) 出正式图（默认输出到 bob-out/，图会自动附在结果里）。',
  '- 语法不确定时用 bob_spec(topic) 查规范（如 materials / scene / anim / rig / gear），不要凭记忆猜；路径一律相对工作区。',
  '- 也可用 Bash 直接调用 backend/bob/<版本>/bob-windows-x86_64.exe（PATH 里没有 bob 时用完整路径）。',
]
