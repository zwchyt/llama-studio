import React, { useState, useMemo, useRef, useCallback, useEffect, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { useStore } from '../store/useStore'
import { shallow } from 'zustand/shallow'
import { LockIcon, SearchIcon, CopyIcon, CheckIcon } from '@animateicons/react/lucide'
import { Plus, Minus } from 'lucide-react'
import EngineParamsPicker, { type PickerFilter } from './EngineParamsPicker'
import { visibleArgsForEngine, defaultVisibleArgsForEngine } from '../utils/visibleParams'
import { getCachedSchema, loadSchema, preloadSchemas, subscribeSchemaCache } from '../utils/commandSchemaCache'
import type { CommandParam, Template, TemplateArgs, EngineKind } from '../../../shared/types'
import { iconComponents } from '../utils/iconMap'
import { ENGINE_LABELS, paramSetOf, ALL_ENGINES } from '../utils/engine'
import { switchParamSetArgs, syncArgsByParamSet } from '../utils/defaultTemplate'
import CustomSelect from './CustomSelect'
import ModelFileSelect from './ModelFileSelect'
import { useBubbleTip } from './useBubbleTip'
// 参数编辑器样式（.cmd-* / .toggle*），与 CmdParamsEditor 共用同一份（同一套 UI 的两个入口）。
// 原先寄存在 models.css 里，已迁到自己的文件。
import '../styles/params-editor.css'

const FEATURED_ARGS = ['--ctx-size', '--gpu-layers', '--threads', '--batch-size', '--flash-attn']
// stable-diffusion.cpp 参数集的「主要设置」推荐参数（仅保留核心生成参数，其余在各自分类中）
const FEATURED_ARGS_SDCPP = ['--steps', '--cfg-scale', '--sampling-method', '--scheduler', '--width', '--height', '--seed', '--batch-count', '--negative-prompt', '--strength', '--hires']

interface Props {
  templateId: string
  args: TemplateArgs
  onClose: () => void
  cardName: string
}

export default function ParamsModal({ templateId, args, onClose, cardName }: Props) {
  const { engineVisibleParams, setEngineVisibleParams, toggleEngineVisibleParam, cards, imageModels, chatTemplates, paramTooltipEnabled, backends, activeBackendByKind, setActiveBackend, models } = useStore(s => ({ engineVisibleParams: s.engineVisibleParams, setEngineVisibleParams: s.setEngineVisibleParams, toggleEngineVisibleParam: s.toggleEngineVisibleParam, cards: s.cards, imageModels: s.imageModels, chatTemplates: s.chatTemplates, paramTooltipEnabled: s.paramTooltipEnabled, backends: s.backends, activeBackendByKind: s.activeBackendByKind, setActiveBackend: s.setActiveBackend, models: s.models }), shallow)
  // stable-diffusion.cpp 图像生成组件下拉数据源（来自设置里的 sd 模型文件夹）
  const sdVaeModels = models.filter(m => m.sdRole === 'vae')
  const sdLlmModels = models.filter(m => m.sdRole === 'llm')
  const updateCard = useStore(s => s.updateCard)
  const setChatTemplates = useStore(s => s.setChatTemplates)
  const [activeTab, setActiveTab] = useState('主要设置')
  const [searchQuery, setSearchQuery] = useState('')
  const [hoveredParam, setHoveredParam] = useState<string | null>(null)
  const [tooltipPos, setTooltipPos] = useState<{ x: number; y: number } | null>(null)
  const [copiedParam, setCopiedParam] = useState<string | null>(null)
  const [closing, setClosing] = useState(false)
  const [pickerFilter, setPickerFilter] = useState<PickerFilter | null>(null)
  const copyArgsIconRef = useRef<{ startAnimation: () => void; stopAnimation: () => void }>(null)
  const copyAllIconRef = useRef<{ startAnimation: () => void; stopAnimation: () => void }>(null)
  const tabIconRefs = useRef<Record<string, { startAnimation: () => void; stopAnimation: () => void }>>({})
  // 原生 title 换自定义气泡（与导航栏同款，见 useBubbleTip；disabled 按钮包 span，return 里放一次 {tipNode}）
  const { tipHandlers: tip, tipNode } = useBubbleTip()

  const card = cards.find(c => c.template.id === templateId)
  const isRunning = card?.status === 'running'
  const disabled = isRunning
  // 参数集：模板里手动选择的优先，未选时按后端类型默认；切换按钮在下方
  const [paramSet, setParamSet] = useState(() => {
    const b = backends.find(x => x.name === card?.template.backendVersion)
    return paramSetOf(card?.template.paramSet ?? b?.kind)
  })

  // 预览跟随参数集选择（切换参数集时 exe 标志和参数形态同步切换）
  const isTensorSharp = paramSet === 'tensorsharp'
  const isSdcpp = paramSet === 'sdcpp'
  const isAudiocpp = paramSet === 'audiocpp'
  const isBasalt = paramSet === 'basalt'
  // “主要设置”tab 只对 llama.cpp 系引擎与 stable-diffusion.cpp 摘取常用核心参数；
  // 其他引擎（TensorSharp / audio.cpp）直接按各自分类展示，避免出现只有零星参数的“主要设置”
  const isLlamaFamily = paramSet === 'llamacpp' || paramSet === 'turboquant' || paramSet === 'beellama'
  // 预览 exe 跟随参数集：参数集决定命令格式，与实际后端 exe 无关
  const backendExe = isTensorSharp ? 'TensorSharp.Server.Host.exe' : isSdcpp ? 'sd-server' : isAudiocpp ? 'audiocpp_server.exe' : 'llama-server'
  const activeArgs = args

  // debounce save: 合并高频写入，400ms 内只触发一次 IPC
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingSaveRef = useRef<Partial<Template> | null>(null)

  const flushSave = useCallback(() => {
    if (!pendingSaveRef.current) return
    const { cards } = useStore.getState()
    const card = cards.find(c => c.template.id === templateId)
    if (card) {
      window.api.saveTemplate({ ...card.template, ...pendingSaveRef.current })
    }
    pendingSaveRef.current = null
  }, [templateId])

  // 组件卸载或关闭时确保落盘
  useEffect(() => () => { flushSave() }, [flushSave])

  // 读取共享缓存（同步命中，切换引擎无需等待 IPC）；缺失时按需加载
  const backendName = card?.template.backendVersion ?? ''
  const activeSchema = useSyncExternalStore(
    subscribeSchemaCache,
    () => getCachedSchema(backendName, paramSet),
    () => null
  )
  useEffect(() => { void loadSchema(backendName, paramSet) }, [backendName, paramSet])
  // 弹窗打开时并行预热全部引擎的 schema，保证后续切换引擎零等待
  useEffect(() => {
    const entries: Array<[string, Exclude<EngineKind, 'other'>]> = [[backendName, paramSet]]
    for (const e of ALL_ENGINES) {
      entries.push([backends.find(b => b.kind === e)?.name ?? '', e])
    }
    preloadSchemas(entries)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // 当前参数集允许的参数名集合（用于预览过滤：只显示属于当前参数集的参数）
  const allowedArgs = useMemo(() => {
    if (!activeSchema) return new Set<string>()
    const s = new Set<string>()
    for (const cat of activeSchema.categories) {
      for (const cmd of cat.commands || []) {
        if (cmd.arg) s.add(cmd.arg)
        if (cmd.short) s.add(cmd.short)
      }
    }
    return s
  }, [activeSchema])
  // 当前引擎在参数设置里允许显示的参数（null = 全部显示）
  const visibleSet = useMemo(() => {
    const list = visibleArgsForEngine(engineVisibleParams, paramSet)
    return list === null ? null : new Set(list)
  }, [engineVisibleParams, paramSet])
  const isVisible = (arg: string) => visibleSet === null || visibleSet.has(arg)

  // 切换参数集：更新显示 + 切换活跃后端 + 切换后端版本 + 保存到模板。
  // 目标引擎后端未安装时也持久化参数集选择（否则关闭弹窗后切换丢失，与编辑模板界面不同步）
  const handleParamSetChange = useCallback((next: 'llamacpp' | 'tensorsharp' | 'turboquant' | 'beellama' | 'sdcpp' | 'audiocpp' | 'basalt' | 'unsloth') => {
    if (next === paramSet) return
    setParamSet(next)
    // 同步切换活跃后端到对应引擎 + 更新模板后端版本
    // 优先使用该引擎记住的当前版本，未记住时再取第一个匹配版本
    const targetBackend = activeBackendByKind[next] ?? backends.find(b => b.kind === next)
    const nextPort = next === 'tensorsharp' ? 5000 : next === 'sdcpp' ? 1234 : next === 'audiocpp' ? 8088 : 8080
    const { cards } = useStore.getState()
    const card = cards.find(c => c.template.id === templateId)
    if (card) {
      // 切换引擎：先把当前引擎的自定义参数存入 argsByParamSet[当前引擎]，
      // 再取出目标引擎已保存的参数（没有则用该引擎默认）。回切时可恢复各自自定义值。
      const filename = ((card.template.modelPath ?? '').split(/[/\\]/).pop() || '')
      const { args: nextArgs, argsByParamSet: nextByParamSet } = switchParamSetArgs(paramSet, card.template.args ?? {}, card.template.argsByParamSet, next, filename)
      const patch: Partial<Template> = { paramSet: next, serverPort: nextPort, args: nextArgs, argsByParamSet: nextByParamSet }
      if (targetBackend) {
        setActiveBackend(targetBackend)
        patch.backendVersion = targetBackend.name
      }
      updateCard(templateId, patch)
      pendingSaveRef.current = patch
    }
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    saveTimerRef.current = setTimeout(flushSave, 400)
  }, [paramSet, backends, activeBackendByKind, setActiveBackend, templateId, updateCard, flushSave])

  useEffect(() => {
    window.api.listChatTemplates().then(setChatTemplates).catch(() => {})
  }, [])

  // 关闭动画结束（或兜底定时器）后真正卸载；closedRef 防止重复调用
  const closedRef = useRef(false)
  const doClose = useCallback(() => {
    if (closedRef.current) return
    closedRef.current = true
    onClose()
  }, [onClose])

  // 点击遮罩 / 关闭按钮 / Esc：先播放关闭动画，结束后再真正卸载
  const handleClose = useCallback(() => {
    setClosing(true)
    // 兜底：万一 animationend 未触发（动画被中断/替换等），
    // 定时强制卸载，避免透明遮罩残留在 DOM 中挡住界面交互
    window.setTimeout(doClose, 220)
  }, [doClose])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (pickerFilter) { setPickerFilter(null); return }
      handleClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [handleClose, pickerFilter])

  const handleUpdate = useCallback((argName: string, value: any) => {
    const { cards } = useStore.getState()
    const card = cards.find(c => c.template.id === templateId)
    if (!card) return
    // 写入模板 args（参数集已按引擎专属文件加载，这里只记录用户修改的值）
    const latestArgs = card?.template.args || {}
    const newArgs = { ...latestArgs }
    if (value === null || value === false || value === '') {
      delete newArgs[argName]
    } else {
      newArgs[argName] = value
    }
    // 同步到该引擎独立存储，来回切换引擎不丢自定义参数
    const nextByParamSet = syncArgsByParamSet(paramSet, newArgs, card.template.argsByParamSet)
    updateCard(templateId, { args: newArgs, argsByParamSet: nextByParamSet })

    // debounce 持久化
    pendingSaveRef.current = { args: newArgs, argsByParamSet: nextByParamSet }
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    saveTimerRef.current = setTimeout(flushSave, 400)
  }, [templateId, updateCard, flushSave, paramSet])

  const tabs = useMemo(() => {
    if (!activeSchema) return []
    const allCmds: CommandParam[] = []
    activeSchema.categories.forEach(cat => allCmds.push(...cat.commands))
    const featuredList = isSdcpp ? FEATURED_ARGS_SDCPP : (isLlamaFamily ? FEATURED_ARGS : [])
    const featured = allCmds
      .filter(c => featuredList.includes(c.arg) && isVisible(c.arg))
      .sort((a, b) => featuredList.indexOf(a.arg) - featuredList.indexOf(b.arg))
    const tabList: { name: string; icon: React.ElementType | null; commands: CommandParam[] }[] = []
    if (featured.length > 0) {
      tabList.push({ name: '主要设置', icon: iconComponents['Star'] ?? null, commands: featured })
    }
    for (const cat of activeSchema.categories) {
      const filtered = cat.commands.filter(cmd => isVisible(cmd.arg) && cmd.arg !== '--model' && cmd.arg !== '--diffusion-model' && cmd.arg !== '--port' && cmd.arg !== '--listen-port' && cmd.arg !== '--urls')
      if (filtered.length > 0) {
        tabList.push({ name: cat.name, icon: iconComponents[cat.icon] ?? null, commands: filtered })
      }
    }
    return tabList
  }, [activeSchema, isSdcpp, isLlamaFamily, visibleSet])

  // 无“主要设置”tab（如 audio.cpp / TensorSharp）时，默认选中第一个分类
  useEffect(() => {
    if (tabs.length > 0 && !tabs.some(t => t.name === activeTab)) {
      setActiveTab(tabs[0].name)
    }
  }, [tabs, activeTab])

  const currentCommands = useMemo(() => {
    if (!activeSchema) return []
    if (searchQuery) {
      const q = searchQuery.toLowerCase()
      const results: CommandParam[] = []
      for (const cat of activeSchema.categories) {
        for (const cmd of cat.commands) {
          if (!isVisible(cmd.arg)) continue
          if (cmd.arg === '--model' || cmd.arg === '--diffusion-model' || cmd.arg === '--port' || cmd.arg === '--urls') continue
          if (
            cmd.label.toLowerCase().includes(q) ||
            cmd.arg.toLowerCase().includes(q) ||
            (cmd.short && cmd.short.toLowerCase().includes(q))
          ) {
            results.push(cmd)
          }
        }
      }
      return results
    }
    const activeTabData = tabs.find(t => t.name === activeTab)
    if (!activeTabData && tabs.length > 0) return tabs[0].commands
    return activeTabData?.commands ?? []
  }, [activeSchema, searchQuery, activeTab, tabs, visibleSet])

  const cmdPreviewItems = useMemo(() => {
    const items: { id: string; label: string; value?: string; fullText: string }[] = []
    const finalModelPath = card?.template.modelPath
    if (finalModelPath) {
      // stable-diffusion.cpp 的扩散模型用 --diffusion-model（Z-Image 等 GGUF 必须，-m 识别不了）
      const modelFlag = isTensorSharp || isBasalt ? '--model' : isSdcpp ? '--diffusion-model' : '-m'
      items.push({ id: 'model', label: modelFlag, value: `"${finalModelPath}"`, fullText: `${modelFlag} "${finalModelPath}"` })
    }
    Object.entries(activeArgs).forEach(([key, val]) => {
      // 只显示当前参数集允许的参数（避免另一引擎的参数残留在预览里）
      if (!allowedArgs.has(key)) return
      if (val === true) {
        items.push({ id: key, label: key, fullText: key })
      } else if (val !== false && val !== null && val !== '') {
        items.push({ id: key, label: key, value: String(val), fullText: `${key} ${val}` })
      }
    })
    // TensorSharp 监听地址固定 http://0.0.0.0:5000，无端口参数，预览不显示端口项；
    // stable-diffusion.cpp 的 sd-server 端口参数是 --listen-port（默认 1234）
    const finalPort = card?.template.serverPort
    if (finalPort && !isTensorSharp && activeArgs['--port'] === undefined) {
      const portFlag = isSdcpp ? '--listen-port' : '--port'
      items.push({ id: portFlag, label: portFlag, value: String(finalPort), fullText: `${portFlag} ${finalPort}` })
    }
    return items
  }, [activeArgs, card, isTensorSharp, isSdcpp, isBasalt, allowedArgs])

  const fullCommand = useMemo(() => {
    let cmd = backendExe
    cmdPreviewItems.forEach(item => {
      cmd += ` ${item.fullText}`
    })
    return cmd
  }, [cmdPreviewItems, backendExe])

  const handleCopyAll = async () => {
    await navigator.clipboard.writeText(fullCommand)
    setCopiedParam('__all__')
    setTimeout(() => setCopiedParam(null), 1500)
  }

  // 只复制参数部分（去掉 llama-server 与 -m "模型路径" 开头）
  const argsOnly = useMemo(
    () => cmdPreviewItems
      .filter(item => item.id !== 'model')
      .map(item => item.fullText)
      .join(' '),
    [cmdPreviewItems]
  )
  const handleCopyArgs = async () => {
    await navigator.clipboard.writeText(argsOnly)
    setCopiedParam('__args__')
    setTimeout(() => setCopiedParam(null), 1500)
  }

  const renderCommand = (cmd: CommandParam) => {
    const rawVal = activeArgs[cmd.arg]
    const isActive = rawVal !== undefined && rawVal !== false && rawVal !== ''
    const val = rawVal ?? (cmd.type === 'boolean' ? false : '')
    const displayVal: string | number = val === false || val === null || val === true ? '' : val
    return (
      <div
          key={cmd.arg}
          className={`cmd-row ${isActive ? 'active-param' : ''} ${cmd.type === 'text' ? 'cmd-row-full' : ''}`}
        >
          <div
            className="cmd-label-group"
            onMouseEnter={(e) => {
              const rect = e.currentTarget.getBoundingClientRect()
              setHoveredParam(cmd.arg)
              setTooltipPos({ x: rect.left, y: rect.bottom + 4 })
            }}
            onMouseLeave={() => { setHoveredParam(null); setTooltipPos(null) }}
          >
            <div className="cmd-label">{cmd.label}</div>
            <div className="cmd-arg">{cmd.short ? `${cmd.short}, ` : ''}{cmd.arg}</div>
          </div>
        <div className="cmd-input-group">
          {cmd.type === 'boolean' && (
            <div className="toggle-wrap">
              <label className="toggle" style={disabled ? { opacity: 0.45, cursor: 'not-allowed' } : {}}>
                <input type="checkbox" checked={!!val} onChange={(e) => handleUpdate(cmd.arg, e.target.checked)} disabled={disabled} aria-label={cmd.arg} />
                <span className="toggle-track"></span>
                <span className="toggle-thumb"></span>
              </label>
            </div>
          )}
          {cmd.type === 'number' && (
            <div className="num-input-wrap">
              <button className="num-btn" onClick={() => handleUpdate(cmd.arg, Math.max((cmd.min ?? -Infinity), (Number(val) || 0) - 1))} disabled={disabled}>-</button>
              <input
                type="number" className="cmd-input num" value={displayVal} placeholder={cmd.default?.toString()} min={cmd.min} max={cmd.max} step="any"
                onChange={(e) => handleUpdate(cmd.arg, e.target.value === '' ? '' : Number(e.target.value))}
                disabled={disabled}
              />
              <button className="num-btn" onClick={() => handleUpdate(cmd.arg, Math.min((cmd.max ?? Infinity), (Number(val) || 0) + 1))} disabled={disabled}>+</button>
            </div>
          )}
          {cmd.type === 'string' && cmd.arg === '--mmproj' && (
            <ModelFileSelect
              className="cmd-select-mmproj"
              value={displayVal}
              onChange={(v) => handleUpdate(cmd.arg, v)}
              items={imageModels}
              defaultLabel="不指定"
              disabled={disabled}
              ariaLabel="--mmproj"
            />
          )}
          {cmd.type === 'string' && cmd.arg === '--vae' && (
            <ModelFileSelect
              className="cmd-select-vae"
              value={displayVal}
              onChange={(v) => handleUpdate(cmd.arg, v)}
              items={sdVaeModels}
              defaultLabel="不指定"
              disabled={disabled}
              ariaLabel="--vae"
            />
          )}
          {cmd.type === 'string' && cmd.arg === '--llm' && (
            <ModelFileSelect
              className="cmd-select-llm"
              value={displayVal}
              onChange={(v) => handleUpdate(cmd.arg, v)}
              items={sdLlmModels}
              defaultLabel="不指定"
              disabled={disabled}
              ariaLabel="--llm"
            />
          )}
          {cmd.type === 'string' && cmd.arg === '--chat-template-file' && (
            <ModelFileSelect
              className="cmd-select-chat-template"
              value={displayVal}
              onChange={(v) => handleUpdate(cmd.arg, v)}
              items={chatTemplates}
              defaultLabel="Default"
              disabled={disabled}
              ariaLabel="--chat-template-file"
            />
          )}
          {cmd.type === 'string' && cmd.arg !== '--mmproj' && cmd.arg !== '--chat-template-file' && cmd.arg !== '--vae' && cmd.arg !== '--llm' && (
            <input type="text" className="cmd-input" value={displayVal} placeholder={cmd.placeholder || cmd.default?.toString()} onChange={(e) => handleUpdate(cmd.arg, e.target.value)} disabled={disabled} />
          )}
          {cmd.type === 'select' && (
            <CustomSelect
              value={displayVal}
              onChange={(v) => handleUpdate(cmd.arg, v)}
              options={[
                { value: '', label: 'Default' },
                ...(cmd.options?.map(opt => ({ value: opt, label: opt })) || [])
              ]}
              disabled={disabled}
              aria-label={cmd.arg}
            />
          )}
        </div>
        {cmd.type === 'text' && (
          <textarea className="cmd-textarea" value={displayVal} placeholder={cmd.placeholder} onChange={(e) => handleUpdate(cmd.arg, e.target.value)} disabled={disabled} />
        )}
      </div>
    )
  }

  if (!activeSchema) {
    return (
      <div
        className={`modal-overlay modal-overlay--plain${closing ? ' closing' : ''}`}
        onClick={handleClose}
        onContextMenu={(e) => {
          // 在输入框/文本域/下拉等可编辑元素上保留原生右键菜单，不关闭
          const t = e.target as HTMLElement
          if (t.closest('input, textarea, select, [contenteditable="true"]')) return
          e.preventDefault()
          handleClose()
        }}
      >
        <div className="modal modal-params" onClick={e => e.stopPropagation()} onAnimationEnd={(e) => { if (closing && e.target === e.currentTarget) doClose() }}>
          <div className="modal-header">
            <div>
              <h2 className="modal-title">参数设置</h2>
              <div className="param-modal-subtitle">{cardName}</div>
            </div>
          </div>
          <div className="modal-body">
            <div className="text-muted text-sm">正在加载该引擎的启动参数…</div>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div
      className={`modal-overlay modal-overlay--plain${closing ? ' closing' : ''}`}
      onClick={handleClose}
      onContextMenu={(e) => {
        // 在输入框/文本域/下拉等可编辑元素上保留原生右键菜单，不关闭
        const t = e.target as HTMLElement
        if (t.closest('input, textarea, select, [contenteditable="true"]')) return
        e.preventDefault()
        handleClose()
      }}
    >
      <div className="modal modal-params" onClick={e => e.stopPropagation()} onAnimationEnd={(e) => { if (closing && e.target === e.currentTarget) doClose() }}>
        <div className="modal-header">
          <div>
            <h2 className="modal-title">参数设置</h2>
            <div className="param-modal-subtitle">{cardName}</div>
          </div>
        </div>

        <div className="modal-body param-modal-body">
          {tipNode}
          {disabled && (
            <div className="param-locked-banner">
              <LockIcon size={13} className="nav-animate-icon" style={{ flexShrink: 0, opacity: 0.7 }} />
              参数已锁定：模型正在运行，请先停止后再修改。
            </div>
          )}

          <div className="param-set-row" style={{ margin: '0 20px 16px', display: 'flex', alignItems: 'center', gap: 10 }}>
            <div className="launch-mode-row" style={{ flex: 1, marginBottom: 0 }}>
              {ALL_ENGINES.map(e => {
                const installed = backends.some(b => b.kind === e)
                return (
                  <span key={e} style={{ display: 'inline-flex' }} {...(!installed ? tip(`${ENGINE_LABELS[e]} 尚未安装，可在设置中下载`) : {})}>
                  <button
                    type="button"
                    className={`launch-mode-btn ${paramSet === e ? 'active' : ''}`}
                    onClick={() => handleParamSetChange(e)}
                    disabled={disabled || !installed}
                  >
                    {ENGINE_LABELS[e]}
                  </button>
                  </span>
                )
              })}
            </div>
          </div>

          <div style={{ margin: '0 20px 16px', display: 'flex', alignItems: 'center', gap: 10 }}>
            <div className="params-search-box" style={{ margin: 0, flex: 1, minWidth: 0 }}>
              <SearchIcon size={16} className="nav-animate-icon" style={{ color: 'var(--text-muted)' }} />
              <input
                type="text"
                className="form-input"
                placeholder="搜索参数..."
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
              />
            </div>
            <div className="param-manage-actions">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={disabled}
                onClick={() => setPickerFilter('not-added')}
                title="从该引擎的全部启动参数中选择要显示的项"
              >
                <Plus size={12} /> 添加参数
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={disabled}
                onClick={() => setPickerFilter('added')}
                title="取消已显示的参数（不会删除已填写的值）"
              >
                <Minus size={12} /> 取消参数
              </button>
            </div>
          </div>

          {!searchQuery && tabs.length > 0 && (
            <div className="param-tabs">
              {tabs.map(tab => {
                const IconComp = tab.icon
                return (
                  <button
                    key={tab.name}
                    className={`param-tab ${activeTab === tab.name ? 'active' : ''}`}
                    onClick={() => setActiveTab(tab.name)}
                    onMouseEnter={() => tabIconRefs.current[tab.name]?.startAnimation?.()}
                    onMouseLeave={() => tabIconRefs.current[tab.name]?.stopAnimation?.()}
                  >
                    {IconComp && React.createElement(IconComp, {
                      ref: (el: any) => {
                        if (el) tabIconRefs.current[tab.name] = el
                      },
                      size: 14,
                      className: 'nav-animate-icon'
                    })}
                    {tab.name}
                  </button>
                )
              })}
            </div>
          )}

          <div
            className="param-content"
            style={disabled ? { opacity: 0.55, pointerEvents: 'none', userSelect: 'none' } : {}}
          >
            {currentCommands.length === 0 ? (
              <div className="text-center py-6 text-sm text-muted">
                {visibleSet && visibleSet.size === 0 ? '当前引擎尚未显示任何参数，点击上方「添加参数」选择。' : '无匹配参数。'}
              </div>
            ) : (
              <div className="cmd-grid" key={activeTab}>
                {currentCommands.map(renderCommand)}
              </div>
            )}
          </div>
        </div>

        <div className="params-preview">
          <div className="params-preview-header">
            <span>Preview</span>
            <div style={{ display: 'flex', gap: 8 }}>
              <button className="cmd-copy-all-btn" onClick={handleCopyArgs} onMouseEnter={() => copyArgsIconRef.current?.startAnimation()} onMouseLeave={() => copyArgsIconRef.current?.stopAnimation()}>
                {copiedParam === '__args__' ? <CheckIcon size={12} className="nav-animate-icon" /> : <CopyIcon ref={copyArgsIconRef} size={12} className="nav-animate-icon" />}
                {copiedParam === '__args__' ? '已复制' : '复制参数'}
              </button>
              <button className="cmd-copy-all-btn" onClick={handleCopyAll} onMouseEnter={() => copyAllIconRef.current?.startAnimation()} onMouseLeave={() => copyAllIconRef.current?.stopAnimation()}>
                {copiedParam === '__all__' ? <CheckIcon size={12} className="nav-animate-icon" /> : <CopyIcon ref={copyAllIconRef} size={12} className="nav-animate-icon" />}
                {copiedParam === '__all__' ? '已复制' : '复制全部'}
              </button>
            </div>
          </div>
          <div className="cmd-preview">
            <span className="cmd-preview-base">{backendExe}</span>
            {cmdPreviewItems.map((item) => (
              <span
                key={item.id}
                className="cmd-preview-item-wrap"
                onMouseEnter={() => setHoveredParam(item.id)}
                onMouseLeave={() => setHoveredParam(null)}
              >
                <span className="cmd-preview-item">
                  {' '}
                  <span className="arg">{item.label}</span>
                  {item.value && <> <span className="val">{item.value}</span></>}
                </span>
              </span>
            ))}
          </div>
          {paramTooltipEnabled && hoveredParam && tooltipPos && createPortal((() => {
            const desc = currentCommands.find(c => c.arg === hoveredParam)?.description
            return desc ? (
              <div
                className="tooltip visible"
                style={{ position: 'fixed', left: tooltipPos.x, top: tooltipPos.y, zIndex: 10000 }}
              >
                {desc}
              </div>
            ) : null
          })(), document.body)}
        </div>
      </div>
      {pickerFilter && (
        <EngineParamsPicker
          engine={paramSet}
          schema={activeSchema}
          visibleArgs={visibleArgsForEngine(engineVisibleParams, paramSet)}
          initialFilter={pickerFilter}
          onToggle={arg => toggleEngineVisibleParam(paramSet, arg)}
          onReset={() => setEngineVisibleParams(paramSet, defaultVisibleArgsForEngine(paramSet))}
          onClose={() => setPickerFilter(null)}
        />
      )}
    </div>
  )
}
