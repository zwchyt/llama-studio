import React, { useEffect, useState } from 'react'
import { useStore } from '../store/useStore'
import { shallow } from 'zustand/shallow'
import { Box, Loader2, RefreshCw, Trash2 } from 'lucide-react'
import { notify } from '../store/notificationStore'
import { safeCall } from '../utils/safeCall'

const BOB_REPO = 'bndrwe/bob'

const BOB_EXES = [
  { name: 'bob-windows-x86_64.exe', label: '主程序', hint: '建模 / 渲染 / 导出' },
  { name: 'bob-gpu-windows-x86_64.exe', label: 'GPU 渲染', hint: 'GPU 加速路径追踪' },
  { name: 'bob-fbx-windows-x86_64.exe', label: 'FBX 导出', hint: '含骨骼与动画片段' },
]

type BobFileState = { exists: boolean; size?: number; sha256?: string }
type BobVersion = { version: string; legacy?: boolean; files: Record<string, BobFileState> }

/** Bob 3D 工具下载卡片：按版本下载三个 exe 到 backend/bob/<版本>/，支持本地自检与删除旧版本 */
export default function BobDownloadSection() {
  const { downloadProgress, setDownloadProgress, engineReleases, setEngineRelease } = useStore(
    s => ({ downloadProgress: s.downloadProgress, setDownloadProgress: s.setDownloadProgress, engineReleases: s.engineReleases, setEngineRelease: s.setEngineRelease }),
    shallow
  )
  const releaseInfo = engineReleases[BOB_REPO] ?? null
  const latestTag = releaseInfo?.tagName || ''
  const [versions, setVersions] = useState<BobVersion[]>([])
  const [checking, setChecking] = useState(false)
  const [busyName, setBusyName] = useState<string | null>(null)
  const [pendingDelete, setPendingDelete] = useState<string | null>(null)
  const [live, setLive] = useState<{ files: { py: boolean; html: boolean; mcp: boolean }; python: { ok: boolean; version?: string } } | null>(null)
  const [liveBusy, setLiveBusy] = useState(false)
  const [liveScript, setLiveScript] = useState('')
  const [liveUrl, setLiveUrl] = useState('')
  const [liveStarting, setLiveStarting] = useState(false)

  const refreshStatus = async () => {
    const res = await safeCall(() => window.api.bobStatus(), '读取 Bob 状态失败')
    if (res?.versions) setVersions(res.versions)
  }

  const checkRelease = async () => {
    setChecking(true)
    try {
      const info = await window.api.checkUpdates(BOB_REPO)
      setEngineRelease(BOB_REPO, info)
      await refreshStatus()
    } finally {
      setChecking(false)
    }
  }

  const refreshLive = async () => {
    const res = await safeCall(() => window.api.bobLiveStatus(), '读取 bob-live 状态失败')
    if (res?.files) setLive({ files: res.files, python: res.python })
  }

  const downloadLive = async () => {
    setLiveBusy(true)
    try {
      const res = await safeCall(() => window.api.bobLiveDownload(), '下载预览组件失败')
      if (res?.success) notify('bob-live 预览组件下载完成', 'success')
      else if (res && !res.success) notify(`下载失败：${res.error}`, 'error')
      await refreshLive()
    } finally {
      setLiveBusy(false)
    }
  }

  const startLive = async () => {
    const script = liveScript.trim()
    if (!script) return
    setLiveStarting(true)
    try {
      const res = await safeCall(() => window.api.bobLiveStart(script), '启动预览失败')
      if (res?.ok && res.url) {
        setLiveUrl(res.url)
        notify('实时预览已启动', 'success')
      } else if (res && !res.ok) {
        notify(`启动失败：${res.error}`, 'error')
      }
    } finally {
      setLiveStarting(false)
    }
  }

  const stopLive = async () => {
    await safeCall(() => window.api.bobLiveStop(liveScript.trim()), '停止预览失败')
    setLiveUrl('')
  }

  // 优先用项目内置浏览器面板打开（Agent Code 视图的预览区）；不可用时退回系统浏览器
  const openLive = async () => {
    if (!liveUrl) return
    const res = await safeCall(() => window.api.piAgent.browserShow({ type: 'url', url: liveUrl, title: 'Bob 实时预览' }), '打开预览失败')
    if (res?.ok) {
      notify('已在内置浏览器预览中打开（切到 Agent Code 查看）', 'success')
    } else {
      await safeCall(() => window.api.openExternal(liveUrl), '打开浏览器失败')
    }
  }

  useEffect(() => {
    void checkRelease()
    void refreshLive()
  }, [])

  const dlActive = downloadProgress && (downloadProgress.phase === 'downloading' || downloadProgress.phase === 'extracting' || downloadProgress.phase === 'verifying' || downloadProgress.phase === 'paused') ? downloadProgress : null

  const latestFiles = versions.find(v => v.version === latestTag)?.files ?? {}

  const download = async (name: string) => {
    const asset = releaseInfo?.assets?.find(a => a.name === name)
    if (!asset || dlActive || !latestTag) return
    setBusyName(name)
    setDownloadProgress(null)
    const res = await safeCall(() => window.api.downloadRelease({
      url: asset.downloadUrl,
      version: latestTag,
      assetName: asset.name,
      digest: asset.digest,
    }), `下载 ${name} 失败`)
    setBusyName(null)
    if (res && res.paused) return
    setDownloadProgress(null)
    if (res && res.success) {
      notify(`${name} 下载完成（${latestTag}）`, 'success')
      await refreshStatus()
    } else if (res && !res.success && !res.cancelled) {
      notify(`下载失败：${res.error}`, 'error')
    }
  }

  const removeVersion = async (version: string) => {
    setPendingDelete(null)
    const res = await safeCall(() => window.api.bobDeleteVersion(version), '删除失败')
    if (res?.success) {
      notify(`已删除 ${version}`, 'success')
      await refreshStatus()
    } else if (res && !res.success) {
      notify(`删除失败：${res.error}`, 'error')
    }
  }

  return (
    <div className="ev2-entry" data-engine="bob">
      <div className="ev2-entry-title"><Box /> Bob 3D</div>
      <div className="ev2-entry-main">
      <p className="ev-desc">3D 建模 / 渲染引擎，按版本下载 exe 到 backend/bob/&lt;版本&gt;/。</p>
      {releaseInfo?.error ? (
        <div className="text-danger text-sm">错误：{releaseInfo.error}</div>
      ) : (
        <div className="ev-bob-list">
          {BOB_EXES.map(x => {
            const local = latestFiles[x.name]
            const has = !!local?.exists
            const asset = releaseInfo?.assets?.find(a => a.name === x.name)
            const hasDigest = !!asset?.digest
            const upToDate = has && hasDigest && local?.sha256 === asset?.digest
            const hasUpdate = has && hasDigest && !upToDate
            const busy = busyName === x.name || (dlActive?.name === x.name)
            return (
              <div className="ev-bob-row" key={x.name}>
                <div className="ev-bob-info">
                  <span className="ev-bob-label">
                    {x.label}
                    {has ? (
                      hasUpdate
                        ? <span className="ev-latest ev-bob-update"> ✓ 已安装 · 有更新</span>
                        : <span className="ev-latest"> ✓ 已安装{upToDate ? ' · 已是最新' : ''}</span>
                    ) : (
                      <span className="ev-bob-missing"> 未安装</span>
                    )}
                  </span>
                  <span className="ev-bob-hint">{x.hint}{asset ? ` · ${(asset.size / 1024 / 1024).toFixed(1)}MB` : ''}</span>
                </div>
                {busy ? (
                  <button className="btn btn-secondary btn-sm" disabled><Loader2 size={13} className="spin" /> 下载中</button>
                ) : !asset || !latestTag ? (
                  <button className="btn btn-secondary btn-sm" disabled>{checking ? '检查中…' : has ? '已安装' : '未获取'}</button>
                ) : has && !hasUpdate ? (
                  <button className="btn btn-secondary btn-sm" disabled>已安装</button>
                ) : dlActive ? (
                  <button className="btn btn-secondary btn-sm" disabled>下载中</button>
                ) : (
                  <button className="btn btn-primary btn-sm" onClick={() => download(x.name)}>
                    {hasUpdate ? '更新' : '下载'}
                  </button>
                )}
              </div>
            )
          })}
        </div>
      )}
      {versions.length > 0 && (
        <div className="ev-bob-versions">
          {versions.map(v => {
            const total = Object.values(v.files).reduce((s, f) => s + (f.exists ? (f.size ?? 0) : 0), 0)
            const isLatest = !!latestTag && v.version === latestTag
            return (
              <div className="ev-bob-ver-row" key={v.version}>
                <span className="ev-bob-ver-name">
                  {v.version}
                  {isLatest && <span className="ev-latest"> · 最新</span>}
                  {v.legacy && <span className="ev-bob-missing"> · 旧结构</span>}
                </span>
                <span className="ev-bob-ver-size">{(total / 1024 / 1024).toFixed(1)} MB</span>
                {isLatest ? (
                  <span className="ev-bob-ver-tag">当前</span>
                ) : pendingDelete === v.version ? (
                  <span className="ev-bob-ver-actions">
                    <button className="btn btn-danger btn-sm" onClick={() => removeVersion(v.version)}>确认</button>
                    <button className="btn btn-ghost btn-sm" onClick={() => setPendingDelete(null)}>取消</button>
                  </span>
                ) : (
                  <button className="btn btn-ghost btn-sm ev-bob-del" onClick={() => setPendingDelete(v.version)} title="删除该版本">
                    <Trash2 size={12} /> 删除
                  </button>
                )}
              </div>
            )
          })}
        </div>
      )}
      <div className="ev-bob-live">
        <div className="ev-bob-live-head">
          <span className="ev-bob-live-title">实时预览 bob-live</span>
          {live && (
            <span className="ev-bob-live-state">
              {(live.files.py && live.files.html && live.files.mcp) ? '组件已就绪' : '组件未下载'}
              {' · '}
              {live.python.ok ? (live.python.version || 'Python') : '未检测到 Python'}
            </span>
          )}
        </div>
        {live && ((live.files.py && live.files.html && live.files.mcp) ? (
          !live.python.ok ? (
            <span className="ev-bob-missing">需要 Python 3.8+ 才能使用实时预览</span>
          ) : liveUrl ? (
            <div className="ev-bob-live-run">
              <span className="ev-bob-live-url" title={liveUrl}>{liveUrl}</span>
              <button className="btn btn-primary btn-sm" onClick={openLive}>打开预览</button>
              <button className="btn btn-ghost btn-sm" onClick={stopLive}>停止</button>
            </div>
          ) : (
            <div className="ev-bob-live-run">
              <input
                className="ev-bob-input"
                placeholder=".pipe 路径（如 demo.pipe）"
                value={liveScript}
                onChange={e => setLiveScript(e.target.value)}
              />
              <button className="btn btn-primary btn-sm" onClick={startLive} disabled={liveStarting || !liveScript.trim()}>
                {liveStarting ? '启动中…' : '启动'}
              </button>
            </div>
          )
        ) : (
          <button className="btn btn-secondary btn-sm" onClick={downloadLive} disabled={liveBusy}>
            {liveBusy ? '下载中…' : '下载预览组件（3 个文件）'}
          </button>
        ))}
      </div>
      <div className="ev-bob-foot">
        <span className="ev-bob-ver">{latestTag ? `最新 ${latestTag}` : ''}</span>
        <button className="btn btn-ghost btn-sm" onClick={checkRelease} disabled={checking || !!dlActive}>
          <RefreshCw size={12} className={checking ? 'spin' : ''} /> 自检 / 检查发布
        </button>
      </div>
      </div>
    </div>
  )
}
