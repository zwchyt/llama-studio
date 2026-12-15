import React from 'react'

// 思考段正文：展开后直接显示完整思考内容，不做预览截断、不限高（高度随内容自适应）。
// 流式阶段用纯文本呈现（保留换行），完成态交给 Markdown 渲染。
export const ThinkTextContent = React.memo(function ThinkTextContent({ text, streaming, renderMarkdown }: {
  text: string
  streaming?: boolean
  mounted?: boolean
  renderMarkdown: (text: string) => React.ReactNode
}) {
  if (streaming) {
    return <div className="agent-think-stream">{text}</div>
  }
  return <>{renderMarkdown(text)}</>
})
