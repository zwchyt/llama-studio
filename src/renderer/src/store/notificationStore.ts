import { create } from 'zustand'

export type ToastType = 'success' | 'error' | 'info'

interface Toast {
  id: string
  message: string
  type: ToastType
  /** 退场标记：为 true 时组件播放向上收回动画，动画结束后才真正从列表移除 */
  exiting?: boolean
}

interface NotificationState {
  toasts: Toast[]
  addToast: (message: string, type: ToastType, duration?: number) => void
  removeToast: (id: string) => void
}

/** 退场动画时长（ms），需与 .app-toast 的 transition 时长（320ms）对齐。
 *  多留 20ms 余量：收高动画由组件的 layoutEffect 起播，比 store 置位晚一帧，
 *  余量保证删 DOM 时高度已经收完，不会把最后一帧掐掉。 */
const EXIT_MS = 340

export const useNotificationStore = create<NotificationState>((set, get) => ({
  toasts: [],
  addToast: (message, type, duration) => {
    const id = crypto.randomUUID()
    set((s) => ({ toasts: [...s.toasts, { id, message, type }] }))
    setTimeout(() => get().removeToast(id), duration ?? 3500)
  },
  // 不立即删除，先标记退场；等动画播完再真正移除，避免闪烁式消失
  removeToast: (id) => {
    const cur = get().toasts.find(t => t.id === id)
    if (!cur || cur.exiting) return
    set((s) => ({ toasts: s.toasts.map(t => (t.id === id ? { ...t, exiting: true } : t)) }))
    setTimeout(() => set((s) => ({ toasts: s.toasts.filter(t => t.id !== id) })), EXIT_MS)
  },
}))

export function notify(msg: string, type: ToastType = 'info', duration?: number) {
  useNotificationStore.getState().addToast(msg, type, duration)
}
