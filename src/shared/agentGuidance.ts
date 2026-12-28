// Agent 模式注入系统提示的内置指引（主进程与渲染层共用，单一事实来源）。
// 主进程在 createSession 时将其 append 到系统提示（见 piAgentBridge/manager.ts）；
// 渲染层在「上下文构成」估算中用同一份文本计算其 token 占用。

export const PI_TOOL_GUIDANCE: string[] = [
  '## 任务计划（TodoWrite）',
  '- 多步任务用 TodoWrite 建任务清单（merge:true 增量更新，id 稳定）。',
  '- 每完成一步更新 status；阻塞用 in_progress + notes。',
  '## 读取策略（先定位 → 再开窗 → 最后才整读）',
  '- 默认动作：先用 Ripgrep/Grep（output_mode: content、带行号、context 3~5 行）直接取答案。',
  '  「改一处 / 查一处」这类任务通常到此就够，不要为了"看上下文"再整读文件。',
  '- 已知行号再 Read 开窗：传 offset/limit 只读目标区间（如 offset=120 limit=60）。',
  '  不确定路径先 Glob；想先知道文件多大、有哪些文件，用 ListDir（带大小）。',
  '- 只有「整体理解 / 重构 / 审阅 / 通读全篇」才允许整读；禁止顺序翻页式通读大文件。',
  '- Read 不传 limit = 最多 2000 行，小文件会被整读；要只读片段必须显式传 offset/limit。',
  '- 禁止用 Bash 的 type/cat/findstr 读文件（检索需要接管道加工的情形见下面「Bash 规范」）。',
  '## 避免重复读取（省上下文）',
  '- 同一文件同一区间本会话已读过就不要再读；命中读取缓存时工具会明确提示。',
  '- 刚 Edit/Write 过的文件不要整读确认：改动区间已在工具结果里给出。',
  '  确需更大范围时用 Read 的 offset/limit 只读目标区间，不要整文件重读。',
  '## Bash 规范',
  '- 默认 120s 超时；下载/构建显式传更大 timeout（npm install 600）。',
  '- 长驻进程（dev server/watch）禁止直接跑——写脚本让用户手动执行。',
  '- 检索要接管道二次加工（排序/去重/计数/批量筛选）时，用 Bash 的 grep 一步做完，别先 Grep 拿原始命中再自己数：',
  '  例 `grep -rn "foo" src --include=*.ts | sort | uniq -c`、`git diff --name-only | xargs grep -l "bar"`。',
  '- 只是看命中在哪，仍用 Ripgrep/Grep：给绝对路径+行号、能接 Read 开窗、不起进程（bash 里没有捆绑的 rg；Git Bash 的启动开销常比小范围搜索本身还大）。',
  '## 图片：内联的别去读，磁盘的才用工具',
  '- 用户在本轮消息里**直接附加 / 粘贴 / 拖入**的图片已经内联在对话里，你直接就能看到——不要再调 view_image 去读它。',
  '- view_image 只用于读**工作区磁盘上**的图片文件，且被限制在工作区内；工作区外的路径会直接失败。',
]

// ===== 图表输出路由（始终在系统提示词中，模型根据用户消息自选路径）=====
// ⚠️ 语法示例**不在提示词里**：原五块（Mermaid DSL / Chart 围栏 / Mermaid JSON / SVG）
// 合计 8,971 字符 ≈ 4,970 token，占编码模式初始加载的 48%，而绝大多数编码任务用不到。
// 现已移到知识库文档（docs/chart-syntax-kb.md，导入应用的资料库即可）：模型需要画图时
// 先 knowledge_search 检索对应图表类型的示例，再照示例输出。
// 这里只保留三件事：路由（哪种意图用哪种围栏）、去哪找语法、检索不到时怎么办。
export const PI_CHART_ROUTING: string[] = [
  '## 图表输出（语法查知识库，不要凭记忆写）',
  '- 需要图表时：先 knowledge_list 看有哪些知识库、再用 knowledge_overview 选中存放图表语法文档的库，然后 knowledge_search 检索该图表类型的**示例**（关键词直接用类型名，如 flowchart / sequenceDiagram / gantt / 雷达图 / 折线图 / svg 图标）；检索只在已选库内进行，排名第一块的正文会自动附在目录末尾，拿到示例后**严格照它的语法输出**。',
  '- 路由：描述「结构 / 关系 / 流程」→ ```mermaid；描述「数值 / 数据」→ ```chart；需要「交互 / 复杂类型（地图 / 关系图 / 热力图 / 桑基图）」→ ```echarts（输出 ECharts 的 option JSON；普通数值统计图仍用 ```chart）；需要「统计图表（箱线图 / 置信带 / 回归 / 分面小倍数）」→ ```vegalite（输出 Vega-Lite 的 spec JSON）；描述「外观 / 形状」→ ```svg；要「结构化 spec」',
  '- ```chart / ```svg 的 spec 形状是本项目特有的，**必须以知识库里的示例为准**；若 knowledge_search 不可用（未配置知识库）或检索不到示例：不要猜 spec，改用 markdown 表格或普通代码块，并提示用户把图表语法文档导入资料库。',
  '- ```mermaid 是通用语法，检索不到示例时可用你已知的标准 mermaid 语法。',
  '- 图表直接在对话里输出，不要用 Write / Bash 创建图表文件。',
  '- ⚠️ 图表围栏（```mermaid / ```chart / ```echarts / ```vegalite / ```svg）必须写在**最终正文回复**里，绝不要写进 thinking / 推理内容中——推理通道的文字只用于思考，不会被渲染成图表，放进去用户只会看到一段代码块。先在推理里想清楚，再把完整围栏输出到正文。',
  '- ⚠️ 绝不输出图表库的组件代码（Recharts / Chart.js / ECharts 的 JSX 或 JS）——那段代码不会被执行，用户只会看到一段文本。',
]

// ===== 文件引用规范（正文里的路径会被渲染成可点击的跳转入口）=====
// 渲染层识别这些写法（见 renderer/src/markdown/fileRefs.ts）：点击打开右侧预览，带行号就
// 定位并高亮。没有这条规范，模型只会用自然语言说「agent-code.css 第 9124 行」，用户还得
// 自己翻文件——所以格式必须显式要求。
// 只认三类：反引号里的路径、markdown 链接、围栏 info 的来源段。正文裸路径**不识别**
// （避免把普通单词变成链接），所以提示词里要强调「用反引号包住」。
export const PI_FILE_REF_GUIDANCE: string[] = [
  '## 文件引用（正文里的路径可点击跳转）',
  '- 提到工作区文件时，用反引号包住**相对工作区根**的路径：`src/renderer/foo.ts`。',
  '- 要定位就带行号：`src/renderer/foo.ts:42`；行范围写 `src/renderer/foo.ts:42-60`',
  '  （`#L42` / `#L42-L60` 同样识别）。点击打开右侧预览并高亮对应行（范围只高亮起始行）。',
  '- 输出某个文件的一段代码时，在围栏开头（三个反引号之后）写「语言 + 空格 + 路径:行号」，',
  '  例如 `ts src/renderer/foo.ts:42`。用户点代码块或头部的来源标签即可跳过去。',
  '- 路径必须相对工作区根，不写盘符或绝对路径；不写不存在的路径——只有真实存在的引用',
  '  才会变成可点击，写错就退化成普通文本。',
  '- 只在确实指向具体文件时写，不要给普通名词硬套路径来「制造」链接。',
]

// ===== 3D 建模（Bob）路由 =====
// 语法与示例都在知识库「Bob-3D建模使用参考」里，这里只写路由与调用方式，不塞规范正文。
export const PI_BOB_ROUTING: string[] = [
  '## 3D 建模（Bob）',
  '- 用户要做 3D 模型、3D 打印件、GLB/STL/OBJ/3MF 导出或 3D 渲染图时：先用 knowledge_list → knowledge_overview 选「Bob-3D建模使用参考」库，再 knowledge_search 检索对应规范与示例（关键词如「快速上手」「基础形状」「材质灯光」「示例」），严格照示例写 .pipe 脚本。',
  '- Bob 可执行文件在应用根目录 backend/bob/<版本>/（如 backend/bob/v1.3.3/）：bob-windows-x86_64.exe（主程序）、bob-gpu-windows-x86_64.exe（GPU 渲染）、bob-fbx-windows-x86_64.exe（FBX 导出）；PATH 里没有 bob 时用完整路径调用。',
  '- 流程：用 Write 把 .pipe 写到工作区 bob-out/（已 gitignore，不进仓库）→ bob_eval(path) 校验，修到无警告且 WT=ok → bob_live(path) 在内置浏览器面板看 3D 实时预览（可旋转/保存自动更新；不可用时用 bob_render(path, preview:true) 看静态图）→ 需要成图或导出再 bob_render / bob_eval(path, out:["model.glb"])；输出统一落在 bob-out/ 下。',
  '- 最终交付前再调用一次 bob_live(path)，确保 3D 实时预览面板是打开状态（用户可能中途关掉面板）。',
  '- 语法不确定用 bob_spec(topic) 按需查规范（如 materials/scene/anim/rig/gear），不要一次拉全量；也可用 Bash 直接调 backend/bob/<版本>/bob-windows-x86_64.exe。',
]

export const AGENT_SYSTEM_GUIDANCE = [...PI_TOOL_GUIDANCE, ...PI_CHART_ROUTING, ...PI_BOB_ROUTING, ...PI_FILE_REF_GUIDANCE]

// 纯聊天模式的系统提示词：整段**替换** pi 的默认提示词（不是追加）。
// 必须替换——pi 的默认提示词是给编码 agent 写的，里面有两句会直接误导模型：
//   「You are an expert coding assistant operating inside pi, a coding agent harness.
//     You help users by reading files, executing commands, editing code, and writing new files.」
//   「In addition to the tools above, you may have access to other custom tools depending on the project.」
// 即使 tools 传空数组、Available tools 显示成 (none)，这两句仍在，
// 模型读完就会以为自己能调工具（这就是纯聊天模式下模型仍然「知道」有工具的原因）。
export const PLAIN_CHAT_SYSTEM_PROMPT =
  'You are a helpful assistant. Answer the user directly and concisely.'
