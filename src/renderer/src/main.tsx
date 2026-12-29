// 必须排在 react-dom 之前：ReactDOM 在模块求值阶段就读 __REACT_DEVTOOLS_GLOBAL_HOOK__，
// 晚一步就拦不住「Download the React DevTools」提示（见该文件内的说明）。
import './devtools-silence'
// 基础样式必须排在 App 之前：App 的传递依赖（theme-dark / sidebar / titlebar 等）
// 会在模块求值阶段注入各自的样式，global.css 排在后面就会反过来盖住它们。
import './styles/global.css'
import ReactDOM from 'react-dom/client'
import App from './App'
import AppErrorBoundary from './components/AppErrorBoundary'
import ToastContainer from './components/ToastContainer'
import { notify } from './store/notificationStore'
import './styles/fonts.css'
import './store/fontStore' // 启动时应用已保存的字体预设（模块副作用）

// 全局兜底：捕获未处理的 Promise rejection（防止 IPC 裸 await 导致界面卡死）
window.addEventListener('unhandledrejection', (e) => {
  console.error('[unhandledrejection]', e.reason)
  const msg = e.reason instanceof Error ? e.reason.message : String(e.reason)
  notify(`未捕获的错误：${msg}`, 'error')
  e.preventDefault()
})

// 脚本级异常兜底：接不住的是渲染错误（那些由 AppErrorBoundary 接管），
// 这里管事件回调 / 定时器 / 模块求值阶段抛出的同步异常——否则用户只会看到"点了没反应"。
// 用冒泡阶段监听：资源加载失败（图片 404 等）不冒泡到 window，不会误报成界面异常。
//
// ResizeObserver 循环提示是浏览器的良性告警：同一帧内的 RO 回调又改了尺寸，
// 浏览器把未送达的通知顺延到下一帧重发，界面本身不受影响。它是布局阶段的
// 引擎告警（没有 e.error），不是脚本异常，不应弹「界面异常」吓用户。
// 文案随 Chromium 版本有两种：新版为 "loop completed with undelivered notifications"，
// 旧版为 "loop limit exceeded"。
function isResizeObserverLoopError(message: string): boolean {
  return (
    message.includes('ResizeObserver loop completed with undelivered notifications') ||
    message.includes('ResizeObserver loop limit exceeded')
  )
}

window.addEventListener('error', (e) => {
  if (isResizeObserverLoopError(e.message || '')) return
  console.error('[window.error]', e.error ?? e.message)
  notify(`界面异常：${e.message || '未知错误'}`, 'error')
})

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
    <ToastContainer />
  </>
)
