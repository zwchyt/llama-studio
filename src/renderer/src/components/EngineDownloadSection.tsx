import React, { useEffect, useState } from 'react'
import { useStore } from '../store/useStore'
import { shallow } from 'zustand/shallow'
import { RefreshCw, Loader2, Cpu } from 'lucide-react'
import { notify } from '../store/notificationStore'
import { safeCall } from '../utils/safeCall'
import { ENGINE_REPOS } from '../utils/engine'
import AssetVersionSelect from './AssetVersionSelect'

interface Props {
  /** GitHub 仓库（owner/repo），与 llama.cpp / TensorSharp 共用同一条 check-updates / download-release 通道 */
  repo: string
  /** 引擎显示名（徽标 / 按钮文案），如 TurboQuant / BeeLlama */
  engineLabel: string
  /** 区块描述文案（可省略；省略时保留占位高度以对齐同排卡片） */
  description?: React.ReactNode
  /** 卡片内追加的附加区块（如可选 CUDA 运行时下载），渲染在引擎安装控件之后 */
  extra?: React.ReactNode
}

/**
 * 后端引擎发布下载区块（llama.cpp 分支引擎专用）：
 * 检查 GitHub 发布 → 选择平台资产 → 下载并安装到 backend/ 目录。
 * 行为与 TensorSharp 引擎区块一致；版本目录名 = tag + 资产名去掉扩展名，
 * 安装后按目录名（含 turboquant / beellama）自动识别引擎类型。
 */
export default function EngineDownloadSection({ repo, engineLabel, description, extra }: Props) {
  const { setBackends, downloadProgress, setDownloadProgress, engineReleases, setEngineRelease } = useStore(
    s => ({ setBackends: s.setBackends, downloadProgress: s.downloadProgress, setDownloadProgress: s.setDownloadProgress, engineReleases: s.engineReleases, setEngineRelease: s.setEngineRelease }),
    shallow
  )
  // 发布信息由 store 的 engineReleases 提供（启动 10s 后自动检测写入），手动检查结果同样写回 store
  const releaseInfo = engineReleases[repo] ?? null
  // 下载状态由 store 的 downloadProgress 驱动（跨导航切换持久）：
  // 本引擎是否正在下载（downloadProgress.engine 由主进程按资产名推断）
  const dlActive = downloadProgress && (downloadProgress.phase === 'downloading' || downloadProgress.phase === 'extracting' || downloadProgress.phase === 'verifying' || downloadProgress.phase === 'paused') ? downloadProgress : null
  const myEngine = (Object.entries(ENGINE_REPOS).find(([, r]) => r === repo)?.[0] ?? 'llamacpp') as 'llamacpp' | 'tensorsharp' | 'turboquant' | 'beellama' | 'sdcpp' | 'audiocpp' | 'basalt' | 'unsloth'
  const thisBusy = !!dlActive && dlActive.engine === myEngine
  const [checking, setChecking] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [selectedAssetUrl, setSelectedAssetUrl] = useState('')
  // 版本下拉的展开/定位/外部点击关闭全部由 AssetVersionSelect 内部托管（portal + fixed 定位）

  // 检查到发布后默认选中第一个资产
  useEffect(() => {
    if (releaseInfo?.assets?.length && !selectedAssetUrl) {
      setSelectedAssetUrl(releaseInfo.assets[0].downloadUrl)
    }
  }, [releaseInfo, selectedAssetUrl])

  async function handleCheck() {
    setChecking(true)
    try {
      const info = await window.api.checkUpdates(repo)
      setEngineRelease(repo, info)
    } finally {
      setChecking(false)
    }
  }

  async function handleDownload() {
    if (!releaseInfo || !releaseInfo.assets?.length) return
    // 防止与其他引擎下载并发（主进程同一时刻只支持一个后端包下载）
    if (downloadProgress) return
    const asset = releaseInfo.assets.find(a => a.downloadUrl === selectedAssetUrl) || releaseInfo.assets[0]
    setDownloading(true)
    setDownloadProgress(null)
    const res = await safeCall(() => window.api.downloadRelease({
      url: asset.downloadUrl,
      // 版本目录名与 llama.cpp / TensorSharp 统一：tag + 资源名去掉扩展名（如 tqp-v0.3.0-turboquant-plus-…-windows-x64-cuda12.4）
      version: `${releaseInfo.tagName}-${asset.name.replace(/\.(zip|tar\.gz)$/, '')}`,
      assetName: asset.name,
      digest: asset.digest,
      // 显式类型避免 unsloth 的仓库名/exe 与官方 llama.cpp 撞车被误判
      kind: myEngine
    }), `下载 ${engineLabel} 失败`)
    setDownloading(false)
    if (res && res.paused) return
    setDownloadProgress(null)
    if (res && res.success) {
      notify(`${engineLabel} 安装完成`, 'success')
      const backendsData = await safeCall(() => window.api.listBackends(), '刷新后端列表失败')
      if (backendsData) setBackends(backendsData)
      // 安装后立即复查版本状态，让“已是最新”徽标及时生效
      try {
        const info = await window.api.checkUpdates(repo)
        setEngineRelease(repo, info)
      } catch { /* 忽略复查失败 */ }
    } else if (res && !res.success && !res.cancelled) {
      notify(`下载失败：${res.error}`, 'error')
    }
  }

  return (
    <div className="ev2-entry" data-engine={myEngine}>
      <div className="ev2-entry-title"><Cpu /> {engineLabel} 引擎</div>
      <div className="ev2-entry-main">
      <div className="ev-body">
        <p className="ev-desc">
          {description}
        </p>
        {checking ? (
          <div className="flex items-center gap-2 text-sm py-2" style={{ color: 'var(--text-muted)' }}>
            <RefreshCw size={14} className="spin" /> 正在检查 GitHub 发布...
          </div>
        ) : releaseInfo ? (
          releaseInfo.error ? (
            <div className="text-danger text-sm py-2">错误：{releaseInfo.error}</div>
          ) : releaseInfo.noPackage ? (
            <div className="text-sm py-2" style={{ color: 'var(--text-muted)' }}>未检测到适用于当前平台的 {engineLabel} 发布包。</div>
          ) : (
            <div className="ev-release">
              <div>
                <div className="ev-release-name">{releaseInfo.name || releaseInfo.tagName}</div>
                <div className="ev-release-meta">
                  <span className="ev-release-date">发布日期：{new Date(releaseInfo.publishedAt).toLocaleDateString()}</span>
                  {releaseInfo.isNewer === false && <span className="ev-latest">✓ 已安装最新版本</span>}
                </div>
              </div>
              {releaseInfo.isNewer !== false && releaseInfo.assets?.length > 0 && (
                <div className="ev-asset-row">
                  <AssetVersionSelect
                    assets={releaseInfo.assets}
                    value={selectedAssetUrl}
                    onChange={setSelectedAssetUrl}
                    disabled={downloading || !!downloadProgress}
                  />
                  {downloading || thisBusy ? (
                    <button className="btn btn-secondary btn-sm" disabled>
                      <Loader2 size={14} className="spin" /> 下载中...
                    </button>
                  ) : dlActive ? (
                    <button className="btn btn-secondary btn-sm" disabled>其他引擎下载中</button>
                  ) : (
                    <button className="btn btn-primary btn-sm" onClick={handleDownload}>下载并安装</button>
                  )}
                </div>
              )}
            </div>
          )
        ) : (
          <div className="text-sm py-2" style={{ color: 'var(--text-muted)' }}>尚未检查。点击下方按钮查询 {engineLabel} 最新发布。</div>
        )}
        <div className="ev-check-block">
          <button className="btn btn-secondary w-full justify-center" onClick={handleCheck} disabled={checking || downloading}>
            <RefreshCw size={14} className={checking ? 'spin' : ''} /> {releaseInfo ? '重新检查' : `检查 ${engineLabel} 发布`}
          </button>
        </div>
      </div>
      {extra}
      </div>
    </div>
  )
}
