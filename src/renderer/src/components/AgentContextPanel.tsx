// 输入框上下文按钮的紧凑弹出：按参考图显示「上下文用量 + 构成」，
// 不含底部上下文切换滑杆。完整监视仍在右侧 F6 工作区。

import React from 'react'
import type { AgentProject, AgentSession } from '../../../shared/types'
import { useBubbleTip } from './useBubbleTip'
import { fmtTok, useAgentContextStats } from './agent-code/hooks/useAgentContextStats'
// windowPct 由 useAgentContextStats 统一提供，F6 监视面板共用同一口径。

interface AgentContextPanelProps {
  templateId: string | null
  startedAt?: number
  session?: AgentSession
  project?: AgentProject
  onClose?: () => void
}

const LABEL_OF: Record<string, string> = {
  system: '系统提示词',
  tools: '工具及智能体',
  history: '对话消息',
  memory: '记忆压缩',
  other: '其他',
}

export default function AgentContextPanel({ templateId, startedAt, session, project, onClose }: AgentContextPanelProps) {
  const { tipHandlers: tip, tipNode } = useBubbleTip()
  const { nCtx, used, displayTotal, categories, windowPct, windowTok } = useAgentContextStats({
    templateId, startedAt, session, project,
  })
  // 模型未运行时服务端 metrics 为 0，但下方构成是本地估算出来的：
  // 这时顶部也用同一份估算总量来算，避免「下面有数据、上面 0.0%」。
  // 窗口统一由 hook 给出（实测 n_ctx > 端点手填 > 128k 兜底），两处面板一致。
  const hasLiveMetrics = nCtx > 0 && used > 0
  const totalTok = hasLiveMetrics ? used : displayTotal
  // 口径与 F6 监视面板完全一致（windowPct 由同一 hook 提供，分母统一为上下文窗口）
  const shownPct = windowPct(totalTok)

  return (
    <div className="agent-card-ctx ctxp ctxp--compact">
      {tipNode}
      <div className="cpop-head">
        <b>上下文用量</b>
        {onClose && (
          <button className="cpop-x" onClick={onClose} type="button" aria-label="关闭上下文用量">×</button>
        )}
      </div>

      <div className="cpop-total">
        <div className="cpop-pct">{shownPct.toFixed(1)}<small>%</small></div>
        <span className="cpop-sub">已使用 {fmtTok(totalTok)} / {fmtTok(windowTok)}</span>
      </div>
      <div className="cpop-bar">
        {categories.filter(c => c.tokens > 0).map(c => (
          <i
            key={c.key}
            style={{ width: `${windowPct(c.tokens)}%`, background: c.color }}
            {...tip(`${c.label}：${c.tokens.toLocaleString()} token · 占窗口 ${windowPct(c.tokens).toFixed(1)}%`)}
          />
        ))}
      </div>

      <div className="cpop-list">
        {displayTotal > 0 ? categories.map(c => (
          <div key={c.key} className="cpop-row">
            <span className="cpop-dot" style={{ background: c.color }} />
            <span className="cpop-name" {...tip(`${c.label}：${c.tokens.toLocaleString()} token · 占窗口 ${windowPct(c.tokens).toFixed(1)}%`)}>{LABEL_OF[c.key] ?? c.label}</span>
            <span className="cpop-pctcol">{windowPct(c.tokens).toFixed(1)}%</span>
          </div>
        )) : (
          <div className="cpop-empty">暂无会话内容</div>
        )}
      </div>
    </div>
  )
}
