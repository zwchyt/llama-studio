import React, { Component } from 'react'
import { AlertTriangle } from 'lucide-react'

interface State {
  error: Error | null
}

/** 全局渲染错误兜底。
 *
 *  此前项目里只有 ModelMonitoringView 有局部 CardErrorBoundary，其它页面一旦在渲染期抛错，
 *  React 会把整棵树卸载成空白屏，而 toast 只接得住异步错误、接不住渲染错误。
 *  这里给 App 外面套一层，出错时给一张可读的卡片，而不是白屏。 */
export default class AppErrorBoundary extends Component<{ children: React.ReactNode }, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('[render error]', error, info.componentStack)
  }

  render() {
    const { error } = this.state
    if (!error) return this.props.children

    return (
      <div
        style={{
          position: 'fixed', inset: 0, zIndex: 'var(--z-modal)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          padding: 24, background: 'var(--bg-solid)',
        }}
      >
        <div
          style={{
            width: '100%', maxWidth: 560,
            background: 'var(--surface-solid)',
            border: '1px solid var(--border-strong)',
            borderRadius: 'var(--radius)',
            padding: '22px 24px',
            boxShadow: 'var(--shadow-lg)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
            <AlertTriangle size={18} style={{ color: 'var(--danger)', flexShrink: 0 }} />
            <span style={{ fontSize: 15, fontWeight: 600, color: 'var(--text)' }}>界面出错了</span>
          </div>
          <p style={{ margin: '0 0 10px', fontSize: 13, lineHeight: 1.6, color: 'var(--text-secondary)' }}>
            某个组件在渲染时抛出异常，这一屏已被就地接管。可以先重试；如果反复出现，重新加载即可恢复。
          </p>
          <pre
            style={{
              margin: '0 0 16px', padding: '10px 12px',
              background: 'var(--danger-surface)',
              border: '1px solid var(--danger-line)',
              borderRadius: 'var(--radius-sm)',
              color: 'var(--text)', fontSize: 12, lineHeight: 1.6,
              whiteSpace: 'pre-wrap', wordBreak: 'break-word',
              maxHeight: 160, overflow: 'auto',
            }}
          >
            {error.message || String(error)}
          </pre>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button className="btn btn-ghost" onClick={() => this.setState({ error: null })}>重试</button>
            <button className="btn btn-primary" onClick={() => window.location.reload()}>重新加载</button>
          </div>
        </div>
      </div>
    )
  }
}
