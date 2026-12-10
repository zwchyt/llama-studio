// ╔══════════════════════════════════════════════════════════════════════════════╗
// ║ 区域：useChatTipClamp —— 胶囊悬停预览卡的会话区定位钳制                      ║
// ╚══════════════════════════════════════════════════════════════════════════════╝
// 预览卡（.chat-inline-chip-tip）经 createPortal 挂到 body —— 必须如此，输入区 /
// 消息区的 overflow 会把它裁掉。但 portal 只解决「不被裁」，不解决「越界」：
// 卡片 fixed 定位、只按视口收边，窄会话栏里锚点靠右时，右半会伸出 .agent-code-chat
// 的右边框，盖住右侧文件树 / 预览面板。
//
// 这里在卡片渲染后实测宽高，把卡片整体钳回会话区矩形内：
//  · 水平：左缘贴锚点，但不得越过宿主左右边框；宿主比卡片还窄时按可用宽度限宽；
//  · 垂直：默认在锚点上方（CSS translateY(-100%)），上方放不下翻到下方，
//    下方也放不下就按宿主底边收边。
// 没有会话区（独立使用时）退回视口钳制。
//
// 首帧（测量前）按旧逻辑落在锚点左上；useLayoutEffect 在浏览器绘制前完成修正，
// 所以看不到跳动。

import { useLayoutEffect, useState } from 'react'
import type { CSSProperties, RefObject } from 'react'

/** 触发胶囊的位置：rect = 胶囊视口矩形，host = 会话区（.agent-code-chat）视口矩形 */
export type ChatTipAnchor = { rect: DOMRect; host: DOMRect | null }

/** 与 .chat-inline-chip-tip 的 max-width 对齐 */
const CARD_MAX_W = 420
/** 卡片与宿主 / 视口边缘的最小留白 */
const EDGE = 8

export function useChatTipClamp(
  anchor: ChatTipAnchor | null,
  cardRef: RefObject<HTMLElement | null>,
): CSSProperties {
  // 记录「测的是哪一个锚点」，锚点一换就丢弃旧坐标，避免跨胶囊残留一帧错位
  const [pos, setPos] = useState<{ anchor: ChatTipAnchor; left: number; top: number; above: boolean } | null>(null)

  useLayoutEffect(() => {
    const card = cardRef.current
    if (!anchor || !card) return

    const measure = (): void => {
      const r = card.getBoundingClientRect()
      const host = anchor.host
      const leftBound = (host ? host.left : 0) + EDGE
      const rightBound = (host ? host.right : window.innerWidth) - EDGE
      const topBound = (host ? host.top : 0) + EDGE
      const bottomBound = (host ? host.bottom : window.innerHeight) - EDGE

      // 水平：锚点左缘 → 不越右界；宿主左界兜底（宽度已被 maxWidth 限住，必然放得下）
      const left = Math.max(leftBound, Math.min(anchor.rect.left, rightBound - r.width))
      // 垂直：top 是卡片底边（CSS translateY(-100%)）；上方放不下就翻到锚点下方
      const above = anchor.rect.top - EDGE - r.height >= topBound
      const top = above
        ? anchor.rect.top - EDGE
        : Math.max(topBound, Math.min(anchor.rect.bottom + EDGE, bottomBound - r.height))

      setPos(prev =>
        prev && prev.anchor === anchor && prev.left === left && prev.top === top && prev.above === above
          ? prev
          : { anchor, left, top, above }
      )
    }

    measure()
    // 卡里的代码高亮 / 公式 / 图片可能在首帧后才定尺寸：尺寸一变就重新钳，
    // 否则卡片变宽后右缘又会探出会话区（ResizeObserver 只看尺寸，改 left/top 不会触发）。
    const ro = new ResizeObserver(measure)
    ro.observe(card)
    return () => ro.disconnect()
  }, [anchor, cardRef])

  if (!anchor) return {}
  const clamped = pos && pos.anchor === anchor ? pos : null
  const host = anchor.host
  // 宿主比 420px 还窄时（会话栏被拖得很小 / 窗口收窄），按可用宽度限宽，保证左右都能放下
  const maxWidth = host ? Math.max(EDGE * 2, Math.min(CARD_MAX_W, host.width - EDGE * 2)) : undefined
  return {
    left: clamped ? clamped.left : Math.max(EDGE, Math.min(anchor.rect.left, window.innerWidth - CARD_MAX_W)),
    top: clamped ? clamped.top : anchor.rect.top - EDGE,
    ...(maxWidth != null ? { maxWidth } : {}),
    ...(clamped && !clamped.above ? { transform: 'none' } : {}),
  }
}
