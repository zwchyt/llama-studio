import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useNotificationStore, type ToastType } from '../store/notificationStore'
import { X, CheckCircle, AlertCircle, Info } from 'lucide-react'

const iconMap = {
  error: AlertCircle,
  success: CheckCircle,
  info: Info,
}


/** 单条通知：挂载后下一帧才加 .show，保证从顶部滑入的 transition 能播放。
 *
 *  退场刻意不走「去掉 .show」那条路 —— 那条路会让 toast 沿着进场轨迹向上飞过它上面一条，
 *  多条同时退场时就是一团重叠。改成就地收高：先把当前实高钉成起点，再收到 0，
 *  height / padding / margin 同步收缩，同列后面的通知跟着平滑上移；
 *  收完（高度已是 0）才由 store 从列表移除，此时删 DOM 不会再有任何跳动。 */
function ToastItem({
  id, message, type, exiting, onClose,
}: {
  id: string; message: string; type: ToastType; exiting: boolean; onClose: (id: string) => void
}) {
  const [show, setShow] = useState(false)
  const elRef = useRef<HTMLDivElement>(null)
  const rafRef = useRef(0)
  useEffect(() => {
    // 双 rAF：挂载帧之后再改状态，确保初始 translateY 已被浏览器应用
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = requestAnimationFrame(() => setShow(true))
    })
    return () => cancelAnimationFrame(rafRef.current)
  }, [])

  // 退场收高：layoutEffect 在提交后、绘制前跑，所以起始高度与「收到 0」落在同一帧里，
  // 不会先闪一帧全高再跳。写死实高 → 强制重排 → 写 0，transition 才有可插值的起点。
  useLayoutEffect(() => {
    const el = elRef.current
    if (!exiting || !el) return
    el.style.height = `${el.offsetHeight}px`
    void el.offsetHeight
    el.style.height = '0px'
    el.style.paddingTop = '0px'
    el.style.paddingBottom = '0px'
    el.style.marginBottom = '0px'
    el.style.opacity = '0'
    // 收高过程中不再拦截点击，免得压在下面的界面点不到
    el.style.pointerEvents = 'none'
  }, [exiting])

  const Icon = iconMap[type]
  return (
    <div
      ref={elRef}
      className={`app-toast app-toast--${type}${show ? ' show' : ''}`}
      role={type === 'error' ? 'alert' : 'status'}
    >
      <Icon size={16} style={{ flexShrink: 0 }} />
      <span style={{ flex: 1 }}>{message}</span>
      <button
        onClick={() => onClose(id)}
        style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', padding: 0, opacity: 0.6, flexShrink: 0 }}
        aria-label="关闭通知"
      >
        <X size={14} />
      </button>
    </div>
  )
}

export default function ToastContainer() {
  const toasts = useNotificationStore(s => s.toasts)
  const removeToast = useNotificationStore(s => s.removeToast)

  return (
    <div className="app-toast-host">
      {toasts.map(toast => (
        <ToastItem
          key={toast.id}
          id={toast.id}
          message={toast.message}
          type={toast.type}
          exiting={!!toast.exiting}
          onClose={removeToast}
        />
      ))}
    </div>
  )
}
