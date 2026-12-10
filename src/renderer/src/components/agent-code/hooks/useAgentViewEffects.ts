// ╔══════════════════════════════════════════════════════════════════════════════╗
// ║ 区域：useAgentViewEffects —— 与 DOM 布局相关的副作用（跳行 / 测高）             ║
// ╚══════════════════════════════════════════════════════════════════════════════╝
// 搬移自 AgentCodeView.tsx 的两段 effect（逻辑与注释未变）：
//   1. 预览跳行：内容渲染完成后把目标行滚到中间并短暂高亮（仅代码预览有效）
//   2. 输入框区域测高：写入 CSS 变量 --chat-input-h，使浮动按钮精确浮在输入框上方
//
// 依赖注入采用「整域透传」：preview / scroll 直接传各 hook 的返回值。
// chatInputAreaRef 由调用方持有（同一 ref 也作为 props 传给布局组件）。
//
// ── 历史说明（原文件遗留注释，保留备查）──
// 测量计划卡片（agent-task-card-inline）高度，写入 CSS 变量 --task-card-h。
// 卡片是 absolute 浮层、脱离文档流，展开时会向上遮挡消息区；
// 把其高度作为 .chat-messages 的底部预留空间，消息区即可上移、不被遮挡。
// 卡片关闭（taskModalOpen=false）或收起时高度记为 0。
// 跟降策略：
//  - 收缩方向（收起/关闭动画）scrollHeight 减小，此处用「实时」贴底判断跟降，避免误判；
//  - 展开方向 scrollHeight 增大，实时判断会误判为离底，故不由这里滚，交由按钮 onClick 的双 rAF 兜底；
//  - 非用户触发的高度变化（如模型刷新计划项）守 atBottom，避免打断用户向上翻看。
// 注：上述 --task-card-h 写入逻辑在当前代码中已不存在（无 CSS 消费方），
// 原注释随本次搬移一并归档于此，避免信息丢失。

import React, { useEffect } from 'react'
import { PREVIEW_LIMITS } from './useAgentPreviewTabs'
import type { useAgentPreviewTabs } from './useAgentPreviewTabs'
import type { useAgentScroll } from './useAgentScroll'

export function useAgentViewEffects({
  preview, scroll, chatInputAreaRef,
}: {
  preview: ReturnType<typeof useAgentPreviewTabs>
  scroll: ReturnType<typeof useAgentScroll>
  chatInputAreaRef: React.RefObject<HTMLDivElement | null>
}) {
  const { openTabs, activeTabPath, previewJumpRef, setPreviewHighlight, loadMorePreview } = preview
  const { chatScrollRef } = scroll

  // ── 历史说明（原文件遗留注释，保留备查）──
  // 终端面板：首次真正切换到 terminal 模式后才挂载并常驻——挂载必然发生在可见容器内
  // （xterm open 于 display:none 容器会拿到失真尺寸）；此后面板级切换只切 CSS hidden，
  // 不卸载 xterm 实例，切回时不重建、不触发 replay 回放大段 backlog（避免界面卡顿）
  // 注：该挂载逻辑现由 useAgentUiState 的 terminalMounted effect 承担，此注释仅备查。

  // 注：曾有「侧栏可见性跟随预览标签」的联动 effect（开标签收侧栏、关完自动展开），
  // 已按用户反馈移除——预览的打开/关闭不再触碰会话侧栏，其开合完全由用户控制
  // （顶栏左上角开关 / 双击顶栏），收起就保持收起。

  // 内容渲染完成后执行跳转：把目标行滚到中间并短暂高亮。仅对代码预览有效（Markdown 无行结构）。
  // 依赖收窄为 activeTabPath + 目标 tab 本身（test.md 9.11）：openTabs 整数组作依赖时，
  // 任何一个标签的内容更新都会重跑本 effect；find 取到的 tab 对象在别的标签变化时引用不变，
  // 只有目标标签自己加载/换内容才会触发重跑。
  //
  // 这里只负责「把目标行告诉预览」：滚动与高亮由 MonacoEditor 完成
  // （revealLinesInCenterIfOutsideViewport + 整行装饰；带 end 时装饰跨整段）。
  // 旧实现在这里用 getElementById('agent-preview-line-N') 找行元素，但预览早已换成
  // Monaco 渲染、那个 id 不存在了——`if (!el) return` 每次都在这里提前返回，
  // 于是跳行永远停在文件开头、连高亮都没设上。
  const jumpTab = openTabs.find(t => t.path === activeTabPath)
  useEffect(() => {
    if (!activeTabPath) return
    const jump = previewJumpRef.current.get(activeTabPath)
    if (!jump) return
    const tab = jumpTab
    if (!tab || tab.loading || tab.content == null) return

    // 目标行在未加载区间（预览默认只读前 128KB，大文件的行数远不止于此）：
    // 先把文件整份加载，加载完 tab 变化会重跑本 effect 再跳。
    // 不这么做的话，Monaco 拿不到那一行 —— 旧实现在这里直接崩（getLineMaxColumn 越界抛异常，
    // effect 异常掀掉整棵树，全屏白）。Monaco 侧现已夹取行号兜底，但那样只能跳到末尾，
    // 所以仍然优先把内容取全。
    const loadedLines = tab.content.split('\n').length
    if (jump.start > loadedLines && tab.truncated) {
      const loadedBytes = tab.loadedBytes ?? 0
      // 已到单次加载上限 / 正在加载中就不再请求，避免死循环（超 4MB 的文件只能跳到末尾）
      if (!tab.loadingMore && loadedBytes < PREVIEW_LIMITS.HARD) {
        void loadMorePreview(activeTabPath, true)
        return
      }
    }

    previewJumpRef.current.delete(activeTabPath)
    // 等一帧让 Monaco 完成挂载/换内容，再把目标行交出去。
    // 先清空、隔一帧再设：连续两次跳到同一处时值相同，不这样拆开 React 会合并成一次
    // 无变化的更新，Monaco 的 reveal effect 就不会重跑。
    requestAnimationFrame(() => {
      setPreviewHighlight(null)
      requestAnimationFrame(() => {
        setPreviewHighlight({ start: jump.start, end: jump.end })
        setTimeout(() => setPreviewHighlight(null), 1600)
      })
    })
  }, [activeTabPath, jumpTab, loadMorePreview])

  // 测量输入框区域高度，写入 CSS 变量，使浮动按钮精确浮在输入框上方
  useEffect(() => {
    const el = chatInputAreaRef.current
    if (!el) return
    const apply = () => {
      const root = chatScrollRef.current?.closest('.agent-code-chat') as HTMLElement | null
      if (root) root.style.setProperty('--chat-input-h', `${el.offsetHeight}px`)
    }
    apply()
    const ro = new ResizeObserver(apply)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
}
