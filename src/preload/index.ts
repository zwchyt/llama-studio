import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { electronAPI } from '@electron-toolkit/preload'
import type { ThinkingLevel, ReleaseInfo, AgentProject, ChatSession, CommandsSchema, Template, TodoUpdate, ProbeTarget, RemoteEndpoint, ModelEndpoint } from '../shared/types'

// ⚠️ 单监听通道契约：下方 fullApi 中所有 on* 方法均为 removeAllListeners(channel) + on(...)
// 的「单监听替换」语义——同通道重复注册会顶掉前一个监听者，而非累积（这也是 detach 后
// 旧监听器最多滞留一个、下次注册自愈的原因）。多个消费者需要同一事件时，必须自行聚合到
// 一个监听器，或另开独立通道（参照 AgentTrajectoryPanel 改走 trajectory-read 轮询的设计）。
const fullApi = {
  printToPDF: (html: string) => ipcRenderer.invoke('print-to-pdf', html),
  savePng: (dataUrl: string) => ipcRenderer.invoke('save-png', dataUrl),
  captureRegion: (rect: { x: number; y: number; width: number; height: number }) => ipcRenderer.invoke('capture-region', rect),
  // ── Edge TTS（聊天朗读）：合成返回 audio data URL，音色列表用于设置界面下拉 ──
  edgeTtsSynthesize: (opts: { text: string; voice: string; rate?: number; pitch?: number }) => ipcRenderer.invoke('edge-tts-synthesize', opts),
  edgeTtsVoices: () => ipcRenderer.invoke('edge-tts-voices'),
  listModels: () => ipcRenderer.invoke('list-models'),
  listModelsRefresh: () => ipcRenderer.invoke('list-models-refresh'),
  deleteModel: (filePath: string) => ipcRenderer.invoke('delete-model', filePath),
  renameModel: (oldPath: string, newName: string) => ipcRenderer.invoke('rename-model', oldPath, newName),
  startModelDownload: (opts: { url: string; filename: string; repoId?: string; modelFolder?: string }) => ipcRenderer.invoke('start-model-download', opts),
  pauseModelDownload: (id: string) => ipcRenderer.invoke('pause-model-download', id),
  resumeModelDownload: (id: string) => ipcRenderer.invoke('resume-model-download', id),
  cancelModelDownload: (id: string) => ipcRenderer.invoke('cancel-model-download', id),
  retryModelDownload: (id: string) => ipcRenderer.invoke('retry-model-download', id),
  listModelDownloads: () => ipcRenderer.invoke('list-model-downloads'),
  onModelDownloadProgress: (cb: (data: { id: string; filename: string; percent: number; receivedBytes: number; totalBytes: number; speed: number; phase: string; destPath: string; repoId?: string }) => void) => {
    ipcRenderer.removeAllListeners('model-download-progress')
    ipcRenderer.on('model-download-progress', (_e, data) => cb(data))
  },
  removeModelDownloadListener: () => ipcRenderer.removeAllListeners('model-download-progress'),
  listBackends: () => ipcRenderer.invoke('list-backends'),
  onBackendsUpdated: (cb: (backends: unknown) => void) => {
    ipcRenderer.removeAllListeners('backends-updated')
    ipcRenderer.on('backends-updated', (_e, data) => cb(data))
  },
  removeBackendsUpdatedListener: () => ipcRenderer.removeAllListeners('backends-updated'),
  deleteBackend: (name: string) => ipcRenderer.invoke('delete-backend', name),
  getCommands: (backendName: string, paramSet?: 'llamacpp' | 'tensorsharp' | 'turboquant' | 'beellama' | 'sdcpp' | 'audiocpp' | 'basalt' | 'unsloth') => ipcRenderer.invoke('get-commands', backendName, paramSet),
  saveBackendCommands: (backendName: string, schema: CommandsSchema, paramSet?: 'llamacpp' | 'tensorsharp' | 'turboquant' | 'beellama' | 'sdcpp' | 'audiocpp' | 'basalt' | 'unsloth') => ipcRenderer.invoke('save-backend-commands', backendName, schema, paramSet),
  listTemplates: () => ipcRenderer.invoke('list-templates'),
  // ── 外部端点表（endpoints.json）：地址/协议/key/模型名集中一处，卡片只引用 ──
  listModelEndpoints: () => ipcRenderer.invoke('list-model-endpoints'),
  saveModelEndpoint: (endpoint: ModelEndpoint) => ipcRenderer.invoke('save-model-endpoint', endpoint),
  deleteModelEndpoint: (id: string) => ipcRenderer.invoke('delete-model-endpoint', id),
  saveTemplate: (template: Template) => ipcRenderer.invoke('save-template', template),
  deleteTemplate: (id: string) => ipcRenderer.invoke('delete-template', id),
  importTemplate: () => ipcRenderer.invoke('import-template'),
  exportTemplate: (template: Template) => ipcRenderer.invoke('export-template', template),
  checkFileExists: (filePath: string) => ipcRenderer.invoke('check-file-exists', filePath),
  pickModelFile: () => ipcRenderer.invoke('pick-model-file'),
  runModel: (opts: { id: string; backendPath: string; exe: string; args: string[]; openBrowser: boolean; port: number; paramSet?: 'llamacpp' | 'tensorsharp' | 'turboquant' | 'beellama' | 'sdcpp' | 'audiocpp' | 'basalt' | 'unsloth'; kind?: 'llamacpp' | 'tensorsharp' | 'turboquant' | 'beellama' | 'sdcpp' | 'audiocpp' | 'basalt' | 'unsloth' }) => ipcRenderer.invoke('run-model', opts),
  stopModel: (id: string) => ipcRenderer.invoke('stop-model', id),
  // ── 接管本机已运行的服务 / 连接远程端点 ──
  // probe 只读（本机端口或远程 URL 二选一）；attach 只对本机端口有意义（把端口登记进
  // 主进程运行表，指标采集与 Token 记账才不断链），远程卡不 attach。
  probeEndpoint: (target: ProbeTarget) => ipcRenderer.invoke('probe-endpoint', target),
  attachEndpoint: (id: string, port: number) => ipcRenderer.invoke('attach-endpoint', id, port),
  detachEndpoint: (id: string) => ipcRenderer.invoke('detach-endpoint', id),
  onModelError: (cb: (data: { id: string; error: string }) => void) => {
    ipcRenderer.removeAllListeners('model-error')
    ipcRenderer.on('model-error', (_e, data) => cb(data))
  },
  removeModelErrorListener: () => ipcRenderer.removeAllListeners('model-error'),
  onModelDiagnosis: (cb: (data: { id: string; code: number | null; severity: string; title: string; cause: string; recommendations: string[]; evidence: string; logExcerpt?: { lines: string[]; start: number; errorLine: number } }) => void) => {
    ipcRenderer.removeAllListeners('model-diagnosis')
    ipcRenderer.on('model-diagnosis', (_e, data) => cb(data))
  },
  removeModelDiagnosisListener: () => ipcRenderer.removeAllListeners('model-diagnosis'),
  checkUpdates: (repo?: string) => ipcRenderer.invoke('check-updates', repo),
  downloadRelease: (opts: { url: string; version: string; assetName: string; digest?: string; kind?: 'llamacpp' | 'tensorsharp' | 'turboquant' | 'beellama' | 'sdcpp' | 'audiocpp' | 'basalt' | 'unsloth' }) => ipcRenderer.invoke('download-release', opts),
  bobStatus: () => ipcRenderer.invoke('bob-status') as Promise<{ dir: string; versions: Array<{ version: string; legacy?: boolean; files: Record<string, { exists: boolean; size?: number; sha256?: string }> }> }>,
  bobDeleteVersion: (version: string) => ipcRenderer.invoke('bob-delete-version', version) as Promise<{ success: boolean; error?: string }>,
  bobLiveStatus: () => ipcRenderer.invoke('bob-live-status') as Promise<{ dir: string; files: { py: boolean; html: boolean; mcp: boolean }; python: { ok: boolean; cmd: string[]; version?: string } }>,
  bobLiveDownload: () => ipcRenderer.invoke('bob-live-download') as Promise<{ success: boolean; error?: string }>,
  bobLiveStart: (scriptPath: string) => ipcRenderer.invoke('bob-live-start', scriptPath) as Promise<{ ok: boolean; url?: string; pid?: number; error?: string }>,
  bobLiveStop: (scriptPath?: string) => ipcRenderer.invoke('bob-live-stop', scriptPath) as Promise<{ success: boolean }>,
  installSdCudart: (opts: { url: string; assetName: string; backendName: string; digest?: string }) => ipcRenderer.invoke('install-sd-cudart', opts),
  checkSdCudartInstalled: (backendName: string) => ipcRenderer.invoke('check-sd-cudart-installed', backendName),
  onSdCudartProgress: (cb: (data: { phase: string; percent: number; received?: number; total?: number; speed?: number }) => void) => {
    ipcRenderer.removeAllListeners('sd-cudart-progress')
    ipcRenderer.on('sd-cudart-progress', (_e, data) => cb(data))
  },
  removeSdCudartProgressListener: () => ipcRenderer.removeAllListeners('sd-cudart-progress'),
  cancelBackendDownload: () => ipcRenderer.invoke('cancel-backend-download'),
  pauseBackendDownload: () => ipcRenderer.invoke('pause-backend-download'),
  resumeBackendDownload: () => ipcRenderer.invoke('resume-backend-download'),
  onDownloadProgress: (callback: (data: { percent: number; phase: string; received?: number; total?: number; engine?: 'tensorsharp' | 'llamacpp' | 'turboquant' | 'beellama' | 'sdcpp' | 'audiocpp' | 'basalt' | 'unsloth'; name?: string; speed?: number; note?: string; chunks?: Array<'idle' | 'active' | 'done'> }) => void) => {
    ipcRenderer.removeAllListeners('download-progress')
    ipcRenderer.on('download-progress', (_event, data) => callback(data))
  },
  removeDownloadListener: () => ipcRenderer.removeAllListeners('download-progress'),
  getEngineReleasesCache: () => ipcRenderer.invoke('get-engine-releases-cache'),
  setEngineReleasesCache: (cache: Record<string, ReleaseInfo> | null, checkedAt: number | null) => ipcRenderer.invoke('set-engine-releases-cache', cache, checkedAt),
  // ── 应用自身更新 ──
  checkAppUpdate: () => ipcRenderer.invoke('check-app-update'),
  downloadAppUpdate: (opts: { url: string; assetName: string; digest?: string }) => ipcRenderer.invoke('download-app-update', opts),
  cancelAppDownload: () => ipcRenderer.invoke('cancel-app-download'),
  installAppUpdate: (opts: { installerPath: string }) => ipcRenderer.invoke('install-app-update', opts),
  onAppDownloadProgress: (callback: (data: { percent: number; phase: string; received?: number; total?: number }) => void) => {
    ipcRenderer.removeAllListeners('app-download-progress')
    ipcRenderer.on('app-download-progress', (_event, data) => callback(data))
  },
  removeAppDownloadListener: () => ipcRenderer.removeAllListeners('app-download-progress'),
  hfSearch: (query: string, opts?: { sort?: string; library?: string; limit?: number; offset?: number }) => ipcRenderer.invoke('hf-search', query, opts),
  hfGetFiles: (repoId: string) => ipcRenderer.invoke('hf-get-files', repoId),
  hfModelInfo: (repoId: string) => ipcRenderer.invoke('hf-model-info', repoId),
  hfDownloadModel: (opts: { repoId: string; filename: string; downloadUrl: string }) => ipcRenderer.invoke('hf-download-model', opts),
  hfOpenModelsDir: () => ipcRenderer.invoke('hf-open-models-dir'),
  msSearch: (query: string, opts?: { sort?: string; library?: string; limit?: number; page?: number }) => ipcRenderer.invoke('ms-search', query, opts),
  msGetFiles: (repoId: string) => ipcRenderer.invoke('ms-get-files', repoId),
  msModelInfo: (repoId: string) => ipcRenderer.invoke('ms-model-info', repoId),
  msModelAvatar: (repoId: string) => ipcRenderer.invoke('ms-model-avatar', repoId),
  hfModelAvatar: (author: string) => ipcRenderer.invoke('hf-model-avatar', author),
  msDownloadModel: (opts: { repoId: string; filename: string; downloadUrl: string }) => ipcRenderer.invoke('ms-download-model', opts),
  msOpenModelsDir: () => ipcRenderer.invoke('ms-open-models-dir'),
  onHfDownloadProgress: (callback: (data: { percent: number; phase: string; filename: string; destPath: string }) => void) => {
    ipcRenderer.removeAllListeners('hf-download-progress')
    ipcRenderer.on('hf-download-progress', (_event, data) => callback(data))
  },
  removeHfDownloadListener: () => ipcRenderer.removeAllListeners('hf-download-progress'),
  openFolder: (path: string) => ipcRenderer.invoke('open-folder', path),
  selectDirectory: () => ipcRenderer.invoke('select-directory'),
  selectFiles: () => ipcRenderer.invoke('select-files'),
  listDrives: () => ipcRenderer.invoke('list-drives'),
  getPaths: () => ipcRenderer.invoke('get-paths'),
  listExternalModelFolders: () => ipcRenderer.invoke('list-external-model-folders'),
  addExternalModelFolder: () => ipcRenderer.invoke('add-external-model-folder'),
  removeExternalModelFolder: (folder: string) => ipcRenderer.invoke('remove-external-model-folder', folder),
  // ── 图片模型 ──
  listImageModels: () => ipcRenderer.invoke('list-image-models'),
  listImageModelsRefresh: () => ipcRenderer.invoke('list-image-models-refresh'),
  listImageModelFolders: () => ipcRenderer.invoke('list-image-model-folders'),
  addImageModelFolder: () => ipcRenderer.invoke('add-image-model-folder'),
  removeImageModelFolder: (folder: string) => ipcRenderer.invoke('remove-image-model-folder', folder),
  // ── 语音合成模型 ──
  listTtsModelFolders: () => ipcRenderer.invoke('list-tts-model-folders'),
  addTtsModelFolder: () => ipcRenderer.invoke('add-tts-model-folder'),
  removeTtsModelFolder: (folder: string) => ipcRenderer.invoke('remove-tts-model-folder', folder),
  listAsrModelFolders: () => ipcRenderer.invoke('list-asr-model-folders'),
  addAsrModelFolder: () => ipcRenderer.invoke('add-asr-model-folder'),
  removeAsrModelFolder: (folder: string) => ipcRenderer.invoke('remove-asr-model-folder', folder),
  listOcrModelFolders: () => ipcRenderer.invoke('list-ocr-model-folders'),
  addOcrModelFolder: () => ipcRenderer.invoke('add-ocr-model-folder'),
  removeOcrModelFolder: (folder: string) => ipcRenderer.invoke('remove-ocr-model-folder', folder),
  // ── stable-diffusion.cpp 模型文件夹（扩散模型 / VAE / LLM 文本编码器）──
  listSdModelFolders: () => ipcRenderer.invoke('list-sd-model-folders'),
  addSdModelFolder: (kind: 'model' | 'vae' | 'llm') => ipcRenderer.invoke('add-sd-model-folder', kind),
  removeSdModelFolder: (kind: 'model' | 'vae' | 'llm', folder: string) => ipcRenderer.invoke('remove-sd-model-folder', kind, folder),
  listChatTemplates: () => ipcRenderer.invoke('list-chat-templates'),
  listChatTemplatesRefresh: () => ipcRenderer.invoke('list-chat-templates'),
  openExternal: (url: string) => ipcRenderer.invoke('open-external', url),
  fetchBinaryUrl: (url: string) => ipcRenderer.invoke('browser-fetch-binary', url) as Promise<{ ok: boolean; contentType?: string; base64?: string; finalUrl?: string; error?: string }>,
  probePdfUrl: (url: string) => ipcRenderer.invoke('browser-probe-pdf', url) as Promise<{ pdf: boolean; ok: boolean }>,
  getMetricsPolling: () => ipcRenderer.invoke('get-metrics-polling'),
  setMetricsPolling: (enabled: boolean) => ipcRenderer.invoke('set-metrics-polling', enabled),
  getUiSettings: () => ipcRenderer.invoke('get-ui-settings'),
  setUiSetting: (key: string, value: boolean | string) => ipcRenderer.invoke('set-ui-setting', key, value),
  openChatWindow: (port: number) => ipcRenderer.invoke('open-chat-window', port),
  waitForServer: (port: number) => ipcRenderer.invoke('wait-for-server', port),
  fetchServerEndpoint: (port: number, endpoint: string) => ipcRenderer.invoke('fetch-server-endpoint', port, endpoint),
  sdapiRequest: (opts: { port: number; path: string; method?: 'GET' | 'POST'; body?: unknown }) => ipcRenderer.invoke('sdapi-request', opts),
  onModelLog: (cb: (data: { id: string; stream: string; text: string }) => void) => {
    ipcRenderer.removeAllListeners('model-log')
    ipcRenderer.on('model-log', (_e, data) => cb(data))
  },
  removeModelLogListener: () => ipcRenderer.removeAllListeners('model-log'),
  onModelReady: (cb: (data: { id: string; url: string }) => void) => {
    ipcRenderer.removeAllListeners('model-ready')
    ipcRenderer.on('model-ready', (_e, data) => cb(data))
  },
  removeModelReadyListener: () => ipcRenderer.removeAllListeners('model-ready'),
  getMetrics: () => ipcRenderer.invoke('get-metrics'),
  getRunningProcesses: () => ipcRenderer.invoke('get-running-processes'),
  getModelLogs: (id: string) => ipcRenderer.invoke('get-model-logs', id),
  // 图表测试页预设：读取项目根目录 chart-presets/<分组>/ 下的原生文件（用户可自行增删）
  getChartPresets: () => ipcRenderer.invoke('get-chart-presets'),
  renderD2: (code: string) => ipcRenderer.invoke('render-d2', code),
  // 直接挑一个磁盘上的图表文件读取内容（返回 { canceled } 或 { path, name, code }）
  pickChartFile: (group: 'mermaid' | 'recharts' | 'svg') => ipcRenderer.invoke('pick-chart-file', group),
  onMetricsUpdate: (callback: (data: Record<string, unknown>) => void) => {
    ipcRenderer.removeAllListeners('metrics-update')
    ipcRenderer.on('metrics-update', (_event, data) => callback(data))
  },
  removeMetricsUpdateListener: () => ipcRenderer.removeAllListeners('metrics-update'),
  // 系统级资源指标（GPU/CPU/内存/显存）：常驻广播，与模型是否运行无关
  onSystemMetricsUpdate: (callback: (data: Record<string, unknown>) => void) => {
    ipcRenderer.removeAllListeners('system-metrics-update')
    ipcRenderer.on('system-metrics-update', (_event, data) => callback(data))
  },
  removeSystemMetricsListener: () => ipcRenderer.removeAllListeners('system-metrics-update'),
  // 主动查询模型最新 /slots 指标（返回 n_decoded 原值；无运行进程返回 null）：
  // agent 输出结束时刻以此为准快照最终解码数，保证与端点当前值一致（不依赖广播周期）
  queryMetricsNow: (id: string) => ipcRenderer.invoke('query-metrics-now', id),
  listGlobalAgents: () => ipcRenderer.invoke('list-global-agents'),
  launchAgent: (cmd: string, cwd: string) => ipcRenderer.invoke('launch-agent', { cmd, cwd }),
  installAgent: (pkg: string) => ipcRenderer.invoke('install-agent', { pkg }),
  updateAgent: (pkg: string) => ipcRenderer.invoke('update-agent', { pkg }),
  checkAgentUpdates: (installed: { pkg: string; version: string }[]) => ipcRenderer.invoke('check-agent-updates', installed),
  // ── 原生聊天 ──
  listChatSessions: () => ipcRenderer.invoke('list-chat-sessions'),
  saveChatSession: (session: ChatSession) => ipcRenderer.invoke('save-chat-session', session),
  deleteChatSession: (id: string) => ipcRenderer.invoke('delete-chat-session', id),
  listTokenUsage: () => ipcRenderer.invoke('list-token-usage'),
  clearTokenUsage: () => ipcRenderer.invoke('clear-token-usage'),
  chatStream: (opts: { streamId: string; port: number; body: Record<string, unknown> }) => ipcRenderer.invoke('chat-completion-stream', opts),
  chatCompletion: (opts: { port: number; endpoint?: RemoteEndpoint; body: Record<string, unknown> }) => ipcRenderer.invoke('chat-completion', opts),
  getServerProps: (port: number) => ipcRenderer.invoke('server-props', port),
  getStrataConfig: (modelId?: string) => ipcRenderer.invoke('strata-config', modelId) as Promise<{ ok: boolean; contextWindow?: number; vision?: boolean; model?: string; configPath?: string }>,
  saveChatImage: (dataUrl: string) => ipcRenderer.invoke('save-chat-image', dataUrl),
  readChatImage: (ref: string) => ipcRenderer.invoke('read-chat-image', ref),
  saveImages: (opts: { images: string[]; mode?: string; seed?: number; steps?: number; cfg?: number; width?: number; height?: number; prompt?: string; negativePrompt?: string; sampler?: string; scheduler?: string; model?: string }) => ipcRenderer.invoke('save-images', opts),
  readImagegenImage: (name: string) => ipcRenderer.invoke('read-imagegen-image', name),
  loadImagegenHistory: () => ipcRenderer.invoke('load-imagegen-history'),
  saveImagegenHistory: (items: unknown[]) => ipcRenderer.invoke('save-imagegen-history', items),
  loadImagegenPresets: () => ipcRenderer.invoke('load-imagegen-presets'),
  saveImagegenPresets: (data: { pos?: Array<{ id: string; tag: string; cn: string; group: string }>; neg?: Array<{ id: string; tag: string; cn: string; group: string }> }) => ipcRenderer.invoke('save-imagegen-presets', data),
  deleteImagegenImages: (names: string[]) => ipcRenderer.invoke('delete-imagegen-images', names),
  abortChatStream: (streamId: string) => ipcRenderer.invoke('chat-stream-abort', streamId),
  onChatStreamChunk: (callback: (data: { streamId: string; delta?: string; done: boolean; error?: string; usage?: { promptTokens: number; completionTokens: number }; msFirstToken?: number; decodeTokS?: number; toolCalls?: Array<{ id: string; function: { name: string; arguments: string } }>; toolCallsProgress?: Array<{ name: string }>; finishReason?: string }) => void) => {
    ipcRenderer.removeAllListeners('chat-stream-chunk')
    ipcRenderer.on('chat-stream-chunk', (_event, data) => callback(data))
  },
  removeChatStreamListener: () => ipcRenderer.removeAllListeners('chat-stream-chunk'),
  // ── Agent Code 文件树浏览 ──
  buildFileTree: (dir: string, maxDepth?: number) => ipcRenderer.invoke('build-file-tree', dir, maxDepth),
  expandFileTree: (dir: string, limit?: number) => ipcRenderer.invoke('expand-file-tree', dir, limit),
  listFlatFiles: (dir: string, opts?: { maxDepth?: number; maxFiles?: number }) => ipcRenderer.invoke('list-flat-files', dir, opts),
  listDir: (dirPath: string) => ipcRenderer.invoke('list-dir', dirPath),

  // ── Agent Code 工作台 文件操作 ──
  readFile: (filePath: string, opts?: { maxBytes?: number; raw?: boolean }) => ipcRenderer.invoke('read-file', filePath, opts),
  readFileBase64: (filePath: string, opts?: { maxBytes?: number }) => ipcRenderer.invoke('read-file-base64', filePath, opts),
  statFile: (filePath: string) => ipcRenderer.invoke('stat-file', filePath) as Promise<{ mtimeMs: number; size: number } | null>,
  getFilePath: (file: File) => webUtils.getPathForFile(file),
  writeFile: (filePath: string, content: string) => ipcRenderer.invoke('write-file', filePath, content),
  writeTempFile: (fileName: string, base64: string) => ipcRenderer.invoke('write-temp-file', fileName, base64),
  glob: (opts: { pattern: string; path: string; limit?: number }) => ipcRenderer.invoke('glob', opts),
  grep: (opts: { pattern: string; path: string; glob?: string; output_mode?: string; head_limit?: number; '-i'?: boolean; context?: number; '-n'?: boolean; type?: string }) => ipcRenderer.invoke('grep', opts),
  // ── Agent Code 工作台 文件树自动刷新（目录监听）──
  startAgentFileWatch: (dir: string) => ipcRenderer.invoke('start-agent-file-watch', dir),
  stopAgentFileWatch: () => ipcRenderer.invoke('stop-agent-file-watch'),
  // 多订阅：返回退订函数。此前这里先 removeAllListeners 再 on，等于「最后一个订阅者赢」，
  // 且任一订阅者卸载时会把别人的监听一起删掉（文件树与预览列都要监听同一个事件）。
  onAgentFileChanged: (cb: (data: { dir: string; filename: string }) => void) => {
    const handler = (_e: unknown, data: { dir: string; filename: string }) => cb(data)
    ipcRenderer.on('agent-file-changed', handler)
    return () => { ipcRenderer.removeListener('agent-file-changed', handler) }
  },
  removeAgentFileListeners: () => {
    ipcRenderer.removeAllListeners('agent-file-changed')
  },
  // ── Agent Code 工作台 项目持久化 ──
  loadAgentProjects: () => ipcRenderer.invoke('load-agent-projects'),
  saveAgentProjects: (projects: AgentProject[], opts?: { gcScope?: string[] }) => ipcRenderer.invoke('save-agent-projects', projects, opts),
  deleteAgentSession: (sessionId: string) => ipcRenderer.invoke('delete-agent-session', { sessionId }),
  exportAgentSession: (sessionId: string) => ipcRenderer.invoke('export-agent-session', { sessionId }),
  importAgentSession: (projectId: string) => ipcRenderer.invoke('import-agent-session', { projectId }),
  deletePath: (targetPath: string, recursive: boolean) => ipcRenderer.invoke('delete-path', targetPath, recursive),
  renamePath: (fromPath: string, newName: string) => ipcRenderer.invoke('rename-path', fromPath, newName),
  gitChanges: (dir: string) => ipcRenderer.invoke('git-changes', dir),
  gitStageFile: (dir: string, path: string) => ipcRenderer.invoke('git-stage-file', dir, path),
  gitUnstageFile: (dir: string, path: string) => ipcRenderer.invoke('git-unstage-file', dir, path),
  gitDiscardFile: (dir: string, path: string) => ipcRenderer.invoke('git-discard-file', dir, path),
  gitStageAll: (dir: string) => ipcRenderer.invoke('git-stage-all', dir),
  gitUnstageAll: (dir: string) => ipcRenderer.invoke('git-unstage-all', dir),
  gitDiscardAll: (dir: string) => ipcRenderer.invoke('git-discard-all', dir),
  gitListBranches: (dir: string) => ipcRenderer.invoke('git-list-branches', dir),
  gitCheckoutBranch: (dir: string, branch: string) => ipcRenderer.invoke('git-checkout-branch', dir, branch),
  gitLog: (dir: string, limit?: number) => ipcRenderer.invoke('git-log', dir, limit),
  gitCommitDiff: (dir: string, hash: string) => ipcRenderer.invoke('git-commit-diff', dir, hash),
  setAgentWorkspace: (dir: string) => ipcRenderer.invoke('set-agent-workspace', dir),

  // ── 认知地图（codeMapService）──
  codemapBuild: (dir: string) => ipcRenderer.invoke('codemap-build', dir),
  codemapStatus: (dir: string) => ipcRenderer.invoke('codemap-status', dir),
  codemapSymbol: (dir: string, name: string, limit?: number) => ipcRenderer.invoke('codemap-symbol', dir, name, limit),
  codemapSkeleton: (dir: string, relPath: string) => ipcRenderer.invoke('codemap-skeleton', dir, relPath),
  codemapNeighbors: (dir: string, relPath: string) => ipcRenderer.invoke('codemap-neighbors', dir, relPath),
  codemapInvalidate: (dir: string, absPaths: string[]) => ipcRenderer.invoke('codemap-invalidate', dir, absPaths),
  // ── 代码混合检索（retrievalService）──
  codesearchQuery: (dir: string, query: string, limit?: number) => ipcRenderer.invoke('codesearch-query', dir, query, limit),
  // ── 本地知识库 RAG（knowledgeService）──
  knowledgeList: () => ipcRenderer.invoke('knowledge-list'),
  knowledgeCreate: (name: string) => ipcRenderer.invoke('knowledge-create', name),
  knowledgeSetSummary: (id: string, text: string) => ipcRenderer.invoke('knowledge-set-summary', id, text),
  knowledgeSetDocSummary: (kbId: string, docId: string, patch: { summaryOneLine?: string; keywords?: string[]; fullSummary?: string }) => ipcRenderer.invoke('knowledge-set-doc-summary', kbId, docId, patch),
  knowledgeDelete: (id: string) => ipcRenderer.invoke('knowledge-delete', id),
  knowledgeGet: (kbId: string) => ipcRenderer.invoke('knowledge-get', kbId),
  knowledgeAddDoc: (kbId: string, doc: { name: string; text: string; chunking?: { mode?: 'auto' | 'heading' | 'delim' | 'single' | 'manual' | 'code'; size?: number; delimiter?: string; ranges?: number[][]; lang?: string } }) => ipcRenderer.invoke('knowledge-add-doc', kbId, doc),
  knowledgeDeleteDoc: (kbId: string, docId: string) => ipcRenderer.invoke('knowledge-delete-doc', kbId, docId),
  knowledgeQuery: (kbId: string, query: string, limit?: number) => ipcRenderer.invoke('knowledge-query', kbId, query, limit),
  knowledgeQueryAll: (query: string, limit?: number) => ipcRenderer.invoke('knowledge-query-all', query, limit),
  knowledgeToolCall: (name: string, args: Record<string, unknown>) => ipcRenderer.invoke('knowledge-tool-call', name, args),
  knowledgeDocContent: (kbId: string, docId: string) => ipcRenderer.invoke('knowledge-doc-content', kbId, docId),
  knowledgeExport: (kbId: string) => ipcRenderer.invoke('knowledge-export', kbId),
  knowledgeImport: (json: string) => ipcRenderer.invoke('knowledge-import', json),
  knowledgeRename: (kbId: string, name: string) => ipcRenderer.invoke('knowledge-rename', kbId, name),
  knowledgeRenameDoc: (kbId: string, docId: string, name: string) => ipcRenderer.invoke('knowledge-rename-doc', kbId, docId, name),

  // ── Agent Code 任务清单（Todo / Task）──
  agentTodoWrite: (sessionId: string, input: { merge: boolean; todos: TodoUpdate[] }) => ipcRenderer.invoke('agent-todo-write', sessionId, input),
  agentTaskGet: (sessionId: string, taskId: string) => ipcRenderer.invoke('agent-task-get', sessionId, taskId),
  agentTaskList: (sessionId: string) => ipcRenderer.invoke('agent-task-list', sessionId),
  // ── 工具调用（网络搜索）──
  webSearch: (query: string) => ipcRenderer.invoke('web-search', query),
  webSearchBing: (query: string) => ipcRenderer.invoke('web-search-bing', query),
  fetchWebpage: (url: string) => ipcRenderer.invoke('fetch-webpage', url),
  // 站点图标：主进程抓取 + 磁盘缓存，返回 data URL；取不到时回 { error }，由渲染进程
  // 回退到「域名首字母 + 哈希底色」的圆形色块（见 WebSearchResults）
  fetchFavicon: (host: string) => ipcRenderer.invoke('fetch-favicon', host),

  // ── 终端控制台 ──
  terminalCreate: (opts: { cwd?: string; cols?: number; rows?: number; ownerKey?: string }) => ipcRenderer.invoke('terminal:create', opts),
  terminalInput: (id: string, data: string) => ipcRenderer.invoke('terminal:input', { id, data }),
  terminalResize: (id: string, cols: number, rows: number) => ipcRenderer.invoke('terminal:resize', { id, cols, rows }),
  terminalKill: (id: string) => ipcRenderer.invoke('terminal:kill', { id }),
  terminalExec: (opts: { command: string; cwd?: string }) => ipcRenderer.invoke('terminal:exec', opts),
  onTerminalData: (cb: (d: { id: string; data: string }) => void) => {
    ipcRenderer.removeAllListeners('terminal:data')
    ipcRenderer.on('terminal:data', (_e, d) => cb(d))
  },
  onTerminalExited: (cb: (d: { id: string; exitCode: number }) => void) => {
    ipcRenderer.removeAllListeners('terminal:exited')
    ipcRenderer.on('terminal:exited', (_e, d) => cb(d))
  },
  onTerminalTitle: (cb: (d: { id: string; title: string }) => void) => {
    ipcRenderer.removeAllListeners('terminal:title')
    ipcRenderer.on('terminal:title', (_e, d) => cb(d))
  },
  removeTerminalListeners: () => {
    ipcRenderer.removeAllListeners('terminal:data')
    ipcRenderer.removeAllListeners('terminal:exited')
    ipcRenderer.removeAllListeners('terminal:title')
  },
  // ── OCR ──
  ocrStream: (opts: { streamId: string; port: number; image: string; prompt: string }) => ipcRenderer.invoke('ocr-stream', opts),
  abortOcrStream: (streamId: string) => ipcRenderer.invoke('ocr-stream-abort', streamId),
  onOcrChunk: (cb: (data: { streamId: string; delta?: string; done: boolean; error?: string }) => void) => {
    ipcRenderer.removeAllListeners('ocr-chunk')
    ipcRenderer.on('ocr-chunk', (_e, data) => cb(data))
  },
  removeOcrListeners: () => {
    ipcRenderer.removeAllListeners('ocr-chunk')
  },
  // ── 性能测试 ──
  runBenchmark: (opts: { id: string; backendPath: string; exe: string; args: string[] }) => ipcRenderer.invoke('run-benchmark', opts),
  stopBenchmark: (id: string) => ipcRenderer.invoke('stop-benchmark', id),
  onBenchmarkLog: (cb: (data: { id: string; stream: string; text: string }) => void) => {
    ipcRenderer.removeAllListeners('benchmark-log')
    ipcRenderer.on('benchmark-log', (_e, data) => cb(data))
  },
  removeBenchmarkLogListener: () => ipcRenderer.removeAllListeners('benchmark-log'),
  onBenchmarkDone: (cb: (data: { id: string; code: number | null }) => void) => {
    ipcRenderer.removeAllListeners('benchmark-done')
    ipcRenderer.on('benchmark-done', (_e, data) => cb(data))
  },
  removeBenchmarkDoneListener: () => ipcRenderer.removeAllListeners('benchmark-done'),
  onBenchmarkError: (cb: (data: { id: string; error: string }) => void) => {
    ipcRenderer.removeAllListeners('benchmark-error')
    ipcRenderer.on('benchmark-error', (_e, data) => cb(data))
  },
  removeBenchmarkErrorListener: () => ipcRenderer.removeAllListeners('benchmark-error'),
  // ── 模型工具（GGUF 检查器 / Token 可视化 / 显存计算器）──
  readGgufMeta: (path: string) => ipcRenderer.invoke('read-gguf-meta', path),
  // ── 模型自定义 Logo（Agent Code 模型列表；图片存 logos/ 目录）──
  setModelLogo: (templateId: string) => ipcRenderer.invoke('set-model-logo', templateId),
  getModelLogos: () => ipcRenderer.invoke('get-model-logos'),
  getModelLogoImage: (fileName: string) => ipcRenderer.invoke('get-model-logo-image', fileName),
  removeModelLogo: (templateId: string) => ipcRenderer.invoke('remove-model-logo', templateId),
  getModelCapabilities: () => ipcRenderer.invoke('get-model-capabilities'),
  saveModelCapabilities: (templateId: string, caps: { thinking: boolean; tools: boolean; vision: boolean }) => ipcRenderer.invoke('save-model-capabilities', templateId, caps),
  // ── 界面背景图（整窗背景；图片存 src/renderer/public/backgrounds 目录，图片不入库）──
  getBackgroundsDir: () => ipcRenderer.invoke('get-backgrounds-dir'),
  openBackgroundsDir: () => ipcRenderer.invoke('open-backgrounds-dir'),
  deleteBackground: (fileName: string) => ipcRenderer.invoke('delete-background', fileName),
  listBackgrounds: () => ipcRenderer.invoke('list-backgrounds'),
  importBackground: () => ipcRenderer.invoke('import-background'),
  getBackgroundImage: (fileName: string) => ipcRenderer.invoke('get-background-image', fileName),
  getBackgroundThumb: (fileName: string) => ipcRenderer.invoke('get-background-thumb', fileName),
  tokenizeText: (opts: { port?: number; backendPath?: string; modelPath?: string; text: string }) => ipcRenderer.invoke('tokenize-text', opts),
  fitParams: (opts: { backendPath: string; modelPath: string; ctxSize?: number; kvType?: string }) => ipcRenderer.invoke('fit-params', opts),
  getGpuVram: () => ipcRenderer.invoke('get-gpu-vram'),
  analyzeTemplate: (opts: { backendPath: string; template: string }) => ipcRenderer.invoke('analyze-template', opts),
  // ── 本地 TTS ──
  ttsGenerate: (opts: { id: string; backendPath: string; modelPath: string; vocoderPath?: string; text: string; lang?: string; speakerFile?: string; mmprojPath?: string; qwen3?: boolean }) => ipcRenderer.invoke('tts-generate', opts),
  ttsStop: (id: string) => ipcRenderer.invoke('tts-stop', id),
  // ── 本地语音转写（llama-mtmd-cli，无需 whisper.cpp）──
  sttTranscribe: (opts: { id: string; backendPath: string; modelPath: string; mmprojPath: string; audioPath: string; prompt?: string }) => ipcRenderer.invoke('stt-transcribe', opts),
  sttStop: (id: string) => ipcRenderer.invoke('stt-stop', id),
  // ── 窗口控制 ──
  windowMinimize: () => ipcRenderer.invoke('window-minimize'),
  windowMaximize: () => ipcRenderer.invoke('window-maximize'),
  windowClose: () => ipcRenderer.invoke('window-close'),
  windowSetMinWidth: (width: number) => ipcRenderer.invoke('window-set-min-width', width),
  // ── pi-agent（pi SDK 驱动的 agent 会话）──
  piAgent: {
    create: (opts: { sessionId: string; port: number; endpoint?: RemoteEndpoint; cwd: string; contextWindow?: number; contextBudget?: number; contextImportanceFold?: boolean; compactionReserveTokens?: number; compactionKeepRecentTokens?: number; maxOutputTokens?: number; knowledgeBaseId?: string; plainChat?: boolean; chatTools?: string[]; searchEnabled?: boolean; searchProvider?: 'ddg' | 'bing'; vision?: boolean; projectSystemPrompt?: string; history?: Array<{ role: 'user' | 'assistant'; content: string; toolCalls?: Array<{ id: string; name: string; args: string; result?: string }>; attachments?: Array<{ type: string; dataUrl?: string; content?: string }> }> }) => ipcRenderer.invoke('pi-agent-create', opts),
    warmup: () => ipcRenderer.invoke('pi-agent-warmup'),
    prompt: (sessionId: string, text: string, images?: Array<{ type: 'image'; data: string; mimeType: string }>) => ipcRenderer.invoke('pi-agent-prompt', sessionId, text, images),
    steer: (sessionId: string, text: string, images?: Array<{ type: 'image'; data: string; mimeType: string }>) => ipcRenderer.invoke('pi-agent-steer', sessionId, text, images),
    followUp: (sessionId: string, text: string, images?: Array<{ type: 'image'; data: string; mimeType: string }>) => ipcRenderer.invoke('pi-agent-follow-up', sessionId, text, images),
    clearQueue: (sessionId: string) => ipcRenderer.invoke('pi-agent-clear-queue', sessionId),
    compact: (sessionId: string, customInstructions?: string) =>
      ipcRenderer.invoke('pi-agent-compact', sessionId, customInstructions) as Promise<{ success: boolean; summary?: string; error?: string }>,
    abort: (sessionId: string) => ipcRenderer.invoke('pi-agent-abort', sessionId),
    dispose: (sessionId: string) => ipcRenderer.invoke('pi-agent-dispose', sessionId),
    // view_image 工具用：把工作区里的一张图片读成 base64（校验/边界/大小上限都在主进程）
    readImage: (filePath: string) =>
      ipcRenderer.invoke('read-image', filePath) as Promise<
        { ok: true; base64: string; mimeType: string; bytes: number; path: string } | { ok: false; error: string }
      >,
    setThinkingLevel: (sessionId: string, level: ThinkingLevel) => ipcRenderer.invoke('pi-agent-set-thinking-level', sessionId, level),
    list: () => ipcRenderer.invoke('pi-agent-list'),
    onEvent: (cb: (sessionId: string, event: unknown) => void) => {
      ipcRenderer.removeAllListeners('pi-agent-event')
      ipcRenderer.on('pi-agent-event', (_e, sessionId, event) => cb(sessionId, event))
    },
    onAsk: (cb: (id: number, questions: Array<{ question: string; options?: string[]; allowFreeform?: boolean }>) => void) => {
      ipcRenderer.removeAllListeners('pi-agent-ask')
      ipcRenderer.on('pi-agent-ask', (_e, id, questions) => cb(id, questions))
    },
    askResolve: (id: number, result: string) => ipcRenderer.invoke('pi-agent-ask-resolve', id, result),
    onApprove: (cb: (id: number, req: { toolName: string; args: Record<string, unknown> }) => void) => {
      ipcRenderer.removeAllListeners('pi-agent-approve')
      ipcRenderer.on('pi-agent-approve', (_e, id, req) => cb(id, req))
    },
    approveResolve: (id: number, approved: boolean) => ipcRenderer.invoke('pi-agent-approve-resolve', id, approved),
    // ── 浏览器预览（browser_show 导航指令 / 回执，当前预览页 guest id）──
    onBrowser: (cb: (id: number, cmd: { kind: 'file' | 'html' | 'url'; url: string; title?: string }) => void) => {
      ipcRenderer.removeAllListeners('pi-agent-browser')
      ipcRenderer.on('pi-agent-browser', (_e, id, cmd) => cb(id, cmd))
    },
    browserResolve: (id: number, result: Record<string, unknown>) => ipcRenderer.invoke('pi-agent-browser-resolve', id, result),
    browserSetGuest: (id: number | null) => ipcRenderer.invoke('pi-agent-browser-guest', id),
    browserShow: (input: { type: 'file' | 'html' | 'url'; path?: string; html?: string; url?: string; title?: string; page?: number }) => ipcRenderer.invoke('pi-agent-browser-show', input),
    browserSetPdfView: (active: boolean, rect?: { x: number; y: number; w: number; h: number }) => ipcRenderer.invoke('pi-agent-browser-pdf-view', active, rect),
    browserCapture: (opts: { fullPage: boolean }) => ipcRenderer.invoke('pi-agent-browser-capture', opts),
    undo: (sessionId: string, toolCallId: string) => ipcRenderer.invoke('pi-agent-undo', sessionId, toolCallId),
    // ── 轨迹台账（事件流落盘的查询侧；read 支持 fromSeq 增量）──
    trajectoryList: () => ipcRenderer.invoke('pi-agent-trajectory-list') as Promise<{ sessionId: string; bytes: number; mtimeMs: number }[]>,
    trajectoryRead: (sessionId: string, fromSeq: number) => ipcRenderer.invoke('pi-agent-trajectory-read', sessionId, fromSeq),
    trajectoryClear: (sessionId: string) => ipcRenderer.invoke('pi-agent-trajectory-clear', sessionId)
  },
}

const chatApi = {
  openExternal: (url: string) => ipcRenderer.invoke('open-external', url),
  waitForServer: (port: number) => ipcRenderer.invoke('wait-for-server', port),
  getFilePath: (file: File) => webUtils.getPathForFile(file),
}

// ── 按窗口分流：chat 窗口只暴露最小 API 集（openExternal/waitForServer/getFilePath）──
const isChatWindow = process.argv.includes('--window-mode=chat')

const api = isChatWindow ? chatApi : fullApi

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electron', electronAPI)
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error('[preload] contextBridge.exposeInMainWorld 失败:', error,
      'isChatWindow=', isChatWindow)
  }
}
// （contextIsolation=false 时的裸挂载 fallback 已删除：主窗口 sandbox:true 强制开启
// contextIsolation、chat 窗口亦显式 contextIsolation:true，该分支不可达；且裸挂载 api
// 到 window 会绕过 contextBridge 的原型链隔离，属不安全死代码）
