import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { parseDocument } from 'yaml'
import {
  Bot,
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  FileCode2,
  FileText,
  GitBranch,
  Info,
  LoaderCircle,
  RefreshCw,
  Save,
  Search,
  Settings2,
  ShieldCheck,
  Workflow as WorkflowIcon,
} from 'lucide-react'
import type {
  AgentDocument,
  CompiledWorkflow,
  MarkdownDocument,
  ProjectConfigurationView,
  RenderResult,
  WorkflowDocument,
} from '../../shared/configuration.ts'
import type {
  ProviderCatalog,
  ProviderView,
} from '../../shared/providers.ts'
import { ApiError, ErrorBox, api } from './views.tsx'
import './configuration.css'

interface ProviderList {
  providers: ProviderView[]
}

type Selection =
  | { kind: 'agent'; id: string }
  | { kind: 'prompt'; id: string }
  | { kind: 'workflow'; id: string }

interface AgentModelDraft {
  providerId: string
  modelId: string
  effort: string
}

interface AgentAutoModelDraft {
  enabled: boolean
  capabilities: string[]
  contextLengthTokens: string
  maxOutputTokens: string
  budgetUsdPerRun: string
  maxUsdPerRequest: string
  preferFast: boolean
}

const capabilityOptions = ['reasoning', 'coding', 'vision', 'tool-use', 'long-context', 'fast']

function selectionKey(selection: Selection) {
  return `${selection.kind}:${selection.id}`
}

function documentKey(kind: Selection['kind'], id: string) {
  return `${kind}:${id}`
}

function hasSelection(view: ProjectConfigurationView, selection?: Selection) {
  if (!selection) return false
  if (selection.kind === 'agent') return view.agents.some((item) => item.definition.id === selection.id)
  if (selection.kind === 'prompt') return view.prompts.some((item) => item.path === selection.id)
  return view.workflows.some((item) => item.definition.id === selection.id)
}

function firstSelection(view: ProjectConfigurationView): Selection | undefined {
  if (view.agents[0]) return { kind: 'agent', id: view.agents[0].definition.id }
  if (view.prompts[0]) return { kind: 'prompt', id: view.prompts[0].path }
  if (view.workflows[0]) return { kind: 'workflow', id: view.workflows[0].definition.id }
  return undefined
}

function shortRevision(value?: string) {
  return value ? value.slice(0, 10) : '尚未保存'
}

function messageOf(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback
}

function conflictOf(error: unknown) {
  return error instanceof ApiError && (error.statusCode === 409 || error.code === 'configuration_conflict')
}

function agentModel(source: string): AgentModelDraft | undefined {
  try {
    const document = parseDocument(source, {
      prettyErrors: false,
      uniqueKeys: true,
      strict: true,
      schema: 'core',
    })
    if (document.errors.length || document.warnings.length) return undefined
    const value = document.toJS({ maxAliasCount: 20 }) as unknown
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
    const model = (value as Record<string, unknown>).model
    if (!model || typeof model !== 'object' || Array.isArray(model)) return undefined
    const fields = model as Record<string, unknown>
    if (typeof fields.providerId !== 'string' || typeof fields.modelId !== 'string') return undefined
    return {
      providerId: fields.providerId,
      modelId: fields.modelId,
      effort: typeof fields.effort === 'string' ? fields.effort : '',
    }
  } catch {
    return undefined
  }
}

function updateAgentModel(source: string, patch: Partial<AgentModelDraft>) {
  try {
    const document = parseDocument(source, {
      prettyErrors: false,
      uniqueKeys: true,
      strict: true,
      schema: 'core',
    })
    if (document.errors.length || document.warnings.length) return undefined
    if (patch.providerId !== undefined) document.setIn(['model', 'providerId'], patch.providerId)
    if (patch.modelId !== undefined) document.setIn(['model', 'modelId'], patch.modelId)
    if (patch.effort !== undefined) {
      if (patch.effort.trim()) document.setIn(['model', 'effort'], patch.effort.trim())
      else document.deleteIn(['model', 'effort'])
    }
    return document.toString({ lineWidth: 0 })
  } catch {
    return undefined
  }
}

function parseAgentAutoModel(source: string): AgentAutoModelDraft | undefined {
  try {
    const document = parseDocument(source, {
      prettyErrors: false,
      uniqueKeys: true,
      strict: true,
      schema: 'core',
    })
    if (document.errors.length || document.warnings.length) return undefined
    const value = document.toJS({ maxAliasCount: 20 }) as unknown
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
    const record = value as Record<string, unknown>
    const autoModel =
      record.autoModel && typeof record.autoModel === 'object' && !Array.isArray(record.autoModel)
        ? record.autoModel as Record<string, unknown>
        : {}
    const text = (field: unknown) => (typeof field === 'number' && Number.isFinite(field) ? String(field) : '')
    const capabilities = Array.isArray(autoModel.capabilities)
      ? autoModel.capabilities.filter((item): item is string =>
          typeof item === 'string' && capabilityOptions.includes(item),
        )
      : []
    return {
      enabled: record.modelPolicy === 'auto',
      capabilities,
      contextLengthTokens: text(autoModel.contextLengthTokens),
      maxOutputTokens: text(autoModel.maxOutputTokens),
      budgetUsdPerRun: text(autoModel.budgetUsdPerRun),
      maxUsdPerRequest: text(autoModel.maxUsdPerRequest),
      preferFast: autoModel.preferFast === true,
    }
  } catch {
    return undefined
  }
}

function updateAgentAutoModel(source: string, patch: Partial<AgentAutoModelDraft>) {
  try {
    const current = parseAgentAutoModel(source)
    const next: AgentAutoModelDraft = {
      enabled: current?.enabled ?? false,
      capabilities: current?.capabilities ?? [],
      contextLengthTokens: current?.contextLengthTokens ?? '',
      maxOutputTokens: current?.maxOutputTokens ?? '',
      budgetUsdPerRun: current?.budgetUsdPerRun ?? '',
      maxUsdPerRequest: current?.maxUsdPerRequest ?? '',
      preferFast: current?.preferFast ?? false,
      ...patch,
    }
    const document = parseDocument(source, {
      prettyErrors: false,
      uniqueKeys: true,
      strict: true,
      schema: 'core',
    })
    if (document.errors.length || document.warnings.length) return undefined
    if (!next.enabled) {
      document.deleteIn(['modelPolicy'])
      document.deleteIn(['autoModel'])
      return document.toString({ lineWidth: 0 })
    }
    const positiveInteger = (value: string) => {
      const parsed = Number(value)
      return value.trim() && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
    }
    const positiveNumber = (value: string) => {
      const parsed = Number(value)
      return value.trim() && Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
    }
    const autoModel: Record<string, unknown> = {}
    if (next.capabilities.length) autoModel.capabilities = next.capabilities
    const contextLengthTokens = positiveInteger(next.contextLengthTokens)
    if (contextLengthTokens !== undefined) autoModel.contextLengthTokens = contextLengthTokens
    const maxOutputTokens = positiveInteger(next.maxOutputTokens)
    if (maxOutputTokens !== undefined) autoModel.maxOutputTokens = maxOutputTokens
    const budgetUsdPerRun = positiveNumber(next.budgetUsdPerRun)
    if (budgetUsdPerRun !== undefined) autoModel.budgetUsdPerRun = budgetUsdPerRun
    const maxUsdPerRequest = positiveNumber(next.maxUsdPerRequest)
    if (maxUsdPerRequest !== undefined) autoModel.maxUsdPerRequest = maxUsdPerRequest
    if (next.preferFast) autoModel.preferFast = true
    document.setIn(['modelPolicy'], 'auto')
    document.setIn(['autoModel'], autoModel)
    return document.toString({ lineWidth: 0 })
  } catch {
    return undefined
  }
}

function routePath(path: string) {
  return path.split('/').map(encodeURIComponent).join('/')
}

function defaultPreviewValue(name: string, projectPath: string) {
  if (name === 'project.path') return projectPath
  if (name === 'task.title') return '构建可验证的示例任务'
  if (name === 'run.id') return 'preview'
  if (name === 'node.id') return 'plan'
  return ''
}

function Loading() {
  return (
    <div className="panel empty-line">
      <LoaderCircle className="spin" />
      正在读取项目 Agent 与工作流配置…
    </div>
  )
}

function DocumentButton({
  current,
  icon,
  title,
  detail,
  onClick,
}: {
  current: boolean
  icon: ReactNode
  title: string
  detail: string
  onClick: () => void
}) {
  return (
    <button className="cfg-doc" aria-current={current} onClick={onClick}>
      {icon}
      <span>
        <b>{title}</b>
        <small>{detail}</small>
      </span>
      <ChevronRight className="cfg-doc-arrow" />
    </button>
  )
}

export function ConfigurationWorkspace({
  projectId,
  projectPath,
  csrf,
}: {
  projectId: string
  projectPath: string
  csrf: string
}) {
  const [view, setView] = useState<ProjectConfigurationView>()
  const [providers, setProviders] = useState<ProviderView[]>([])
  const [providerError, setProviderError] = useState('')
  const [selection, setSelection] = useState<Selection>()
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(true)
  const [working, setWorking] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [conflict, setConflict] = useState(false)
  const [catalog, setCatalog] = useState<ProviderCatalog>()
  const [catalogError, setCatalogError] = useState('')
  const [catalogQuery, setCatalogQuery] = useState('')
  const [catalogWorking, setCatalogWorking] = useState('')
  const [preview, setPreview] = useState<RenderResult>()
  const [previewError, setPreviewError] = useState('')
  const [previewValues, setPreviewValues] = useState<Record<string, string>>({})
  const [previewAgentId, setPreviewAgentId] = useState('')
  const [previewWorking, setPreviewWorking] = useState(false)
  const [validation, setValidation] = useState<CompiledWorkflow>()
  const [validationError, setValidationError] = useState('')
  const catalogRequest = useRef(0)

  async function refreshView(quiet = false, discardDrafts = false) {
    if (!quiet) setLoading(true)
    try {
      const next = await api<ProjectConfigurationView>(
        `projects/${encodeURIComponent(projectId)}/configuration`,
      )
      setView(next)
      setSelection((current) =>
        hasSelection(next, current) ? current : firstSelection(next),
      )
      if (discardDrafts) setDrafts({})
      return next
    } catch (cause) {
      setError(messageOf(cause, '无法读取项目配置'))
      return undefined
    } finally {
      if (!quiet) setLoading(false)
    }
  }

  useEffect(() => {
    let active = true
    void (async () => {
      const next = await api<ProjectConfigurationView>(
        `projects/${encodeURIComponent(projectId)}/configuration`,
      ).catch((cause) => {
        if (active) setError(messageOf(cause, '无法读取项目配置'))
        return undefined
      })
      if (!active) return
      if (next) {
        setView(next)
        setSelection(firstSelection(next))
      }
      setLoading(false)
    })()
    void api<ProviderList>('providers')
      .then((value) => {
        if (active) {
          setProviders(value.providers)
          setProviderError('')
        }
      })
      .catch((cause) => {
        if (active) setProviderError(messageOf(cause, '无法读取供应商列表'))
      })
    return () => {
      active = false
    }
  }, [projectId])

  const selectedAgent: AgentDocument | undefined =
    selection?.kind === 'agent'
      ? view?.agents.find((item) => item.definition.id === selection.id)
      : undefined
  const selectedPrompt: MarkdownDocument | undefined =
    selection?.kind === 'prompt'
      ? view?.prompts.find((item) => item.path === selection.id)
      : undefined
  const selectedWorkflow: WorkflowDocument | undefined =
    selection?.kind === 'workflow'
      ? view?.workflows.find((item) => item.definition.id === selection.id)
      : undefined
  const selectedSource = selectedAgent?.source ?? selectedPrompt?.source ?? selectedWorkflow?.source ?? ''
  const key = selection ? documentKey(selection.kind, selection.id) : ''
  const content = key && drafts[key] !== undefined ? drafts[key] : selectedSource
  const dirty = !!key && content !== selectedSource
  const selectedRevision = selectedAgent?.revision ?? selectedPrompt?.revision ?? selectedWorkflow?.revision
  const model = selectedAgent ? agentModel(content) : undefined
  const autoModel = selectedAgent ? parseAgentAutoModel(content) : undefined
  const providerId = model?.providerId ?? ''
  const provider = providers.find((item) => item.id === providerId)
  const filteredModels = (catalog?.models ?? []).filter((item) => {
    const query = catalogQuery.trim().toLowerCase()
    return !query || item.id.toLowerCase().includes(query) ||
      (item.displayName ?? '').toLowerCase().includes(query)
  })
  const modelIsListed = !!model && !!catalog?.models.some((item) => item.id === model.modelId)
  const promptAgents = selectedPrompt && view
    ? view.agents.filter((item) => item.definition.prompt.file === selectedPrompt.path)
    : []
  const activePreviewAgent = promptAgents.some(
    (item) => item.definition.id === previewAgentId,
  ) ? previewAgentId : promptAgents[0]?.definition.id ?? ''
  const activeLevels = validation?.levels ?? selectedWorkflow?.levels

  useEffect(() => {
    if (selection?.kind !== 'agent' || !providerId) {
      setCatalog(undefined)
      setCatalogError('')
      return
    }
    const request = ++catalogRequest.current
    setCatalog(undefined)
    setCatalogError('')
    setCatalogQuery('')
    void api<ProviderCatalog>(`providers/${encodeURIComponent(providerId)}/models`)
      .then((value) => {
        if (request === catalogRequest.current) setCatalog(value)
      })
      .catch((cause) => {
        if (request === catalogRequest.current)
          setCatalogError(messageOf(cause, '无法读取模型目录'))
      })
  }, [selection?.kind, selection?.id, providerId])

  useEffect(() => {
    setPreview(undefined)
    setPreviewError('')
    setValidation(undefined)
    setValidationError('')
    if (selectedPrompt) {
      setPreviewValues(
        Object.fromEntries(
          selectedPrompt.variables.map((name) => [
            name,
            defaultPreviewValue(name, projectPath),
          ]),
        ),
      )
    }
  }, [selection?.kind, selection?.id, selectedPrompt?.revision, projectPath])

  function choose(next: Selection) {
    setSelection(next)
    setError('')
    setNotice('')
    setConflict(false)
  }

  function edit(value: string) {
    if (!key) return
    setDrafts({ ...drafts, [key]: value })
    setError('')
    setNotice('')
    setConflict(false)
  }

  function patchModel(patch: Partial<AgentModelDraft>) {
    const next = updateAgentModel(content, patch)
    if (next !== undefined) edit(next)
  }

  function patchAutoModel(patch: Partial<AgentAutoModelDraft>) {
    const next = updateAgentAutoModel(content, patch)
    if (next !== undefined) edit(next)
  }

  async function saveDocument() {
    if (!view || !selection || !key || working) return
    setWorking('save')
    setError('')
    setNotice('')
    setConflict(false)
    try {
      const body = { content, revision: selectedRevision }
      if (selection.kind === 'agent') {
        await api<AgentDocument>(
          `projects/${encodeURIComponent(projectId)}/configuration/agents/${encodeURIComponent(selection.id)}`,
          csrf,
          body,
          'PUT',
        )
      } else if (selection.kind === 'prompt') {
        await api<MarkdownDocument>(
          `projects/${encodeURIComponent(projectId)}/configuration/prompts/${routePath(selection.id)}`,
          csrf,
          body,
          'PUT',
        )
      } else {
        await api<WorkflowDocument>(
          `projects/${encodeURIComponent(projectId)}/configuration/workflows/${encodeURIComponent(selection.id)}`,
          csrf,
          body,
          'PUT',
        )
      }
      const nextDrafts = { ...drafts }
      delete nextDrafts[key]
      setDrafts(nextDrafts)
      setNotice('配置已保存。新建任务会使用新的配置快照；已有任务保持启动时的版本。')
      await refreshView(true)
    } catch (cause) {
      setConflict(conflictOf(cause))
      setError(messageOf(cause, '保存配置失败'))
    } finally {
      setWorking('')
    }
  }

  async function reloadAfterConflict() {
    setError('')
    setNotice('')
    setConflict(false)
    await refreshView(false, true)
  }

  async function refreshModels() {
    if (!providerId || catalogWorking) return
    setCatalogWorking('refresh')
    setCatalogError('')
    try {
      const next = await api<ProviderCatalog>(
        `providers/${encodeURIComponent(providerId)}/models/refresh`,
        csrf,
        {},
      )
      setCatalog(next)
    } catch (cause) {
      setCatalogError(messageOf(cause, '刷新模型目录失败'))
    } finally {
      setCatalogWorking('')
    }
  }

  async function registerManualModel() {
    const modelId = model?.modelId.trim() ?? ''
    if (!provider || !modelId || catalogWorking) return
    setCatalogWorking('manual')
    setCatalogError('')
    try {
      const next = await api<ProviderCatalog>(
        `providers/${encodeURIComponent(provider.id)}/models`,
        csrf,
        { revision: provider.revision, modelId },
      )
      setCatalog(next)
    } catch (cause) {
      setCatalogError(messageOf(cause, '登记手工模型失败'))
    } finally {
      setCatalogWorking('')
    }
  }

  async function validateWorkflow() {
    if (!content.trim() || working) return
    setWorking('validate')
    setValidation(undefined)
    setValidationError('')
    try {
      setValidation(
        await api<CompiledWorkflow>(
          `projects/${encodeURIComponent(projectId)}/configuration/workflows/validate`,
          csrf,
          { content },
        ),
      )
    } catch (cause) {
      setValidationError(messageOf(cause, '工作流校验失败'))
    } finally {
      setWorking('')
    }
  }

  async function renderPreview() {
    if (!selectedPrompt || !activePreviewAgent || previewWorking) return
    setPreviewWorking(true)
    setPreviewError('')
    setPreview(undefined)
    try {
      const variables = Object.fromEntries(
        selectedPrompt.variables.map((name) => [name, previewValues[name] ?? '']),
      )
      setPreview(
        await api<RenderResult>(
          `projects/${encodeURIComponent(projectId)}/configuration/render`,
          csrf,
          { agentId: activePreviewAgent, variables },
        ),
      )
    } catch (cause) {
      setPreviewError(messageOf(cause, '渲染 Prompt 失败'))
    } finally {
      setPreviewWorking(false)
    }
  }

  if (loading && !view) return <Loading />
  if (!view) return <ErrorBox message={error || '项目配置暂时不可用'} />

  return (
    <section className="panel cfg-shell" aria-label="Agent 与工作流配置">
      <div className="cfg-nav">
        <div className="cfg-nav-head">
          <span className="tile purple"><Settings2 /></span>
          <div>
            <h3>Agent 工作流</h3>
            <small className="mono">revision {shortRevision(view.revision)}</small>
          </div>
        </div>
        <div className="cfg-owned">
          <ShieldCheck />
          <span>这里只编辑项目规则与模型绑定，不显示或保存 API Key。凭据由供应商页面的系统凭据库单独管理。</span>
        </div>
        <div className="cfg-group">
          <h4><Bot />Agent<span>{view.agents.length}</span></h4>
          {view.agents.map((item) => (
            <DocumentButton
              key={item.path}
              current={selection?.kind === 'agent' && selection.id === item.definition.id}
              icon={<Bot />}
              title={item.definition.displayName}
              detail={`${item.definition.id} · ${item.definition.model.providerId}`}
              onClick={() => choose({ kind: 'agent', id: item.definition.id })}
            />
          ))}
        </div>
        <div className="cfg-group">
          <h4><FileText />Prompt<span>{view.prompts.length}</span></h4>
          {view.prompts.map((item) => (
            <DocumentButton
              key={item.path}
              current={selection?.kind === 'prompt' && selection.id === item.path}
              icon={<FileText />}
              title={item.path.replace(/^prompts\//, '')}
              detail={`${item.variables.length} 个变量`}
              onClick={() => choose({ kind: 'prompt', id: item.path })}
            />
          ))}
        </div>
        <div className="cfg-group">
          <h4><WorkflowIcon />Workflow<span>{view.workflows.length}</span></h4>
          {view.workflows.map((item) => (
            <DocumentButton
              key={item.path}
              current={selection?.kind === 'workflow' && selection.id === item.definition.id}
              icon={<GitBranch />}
              title={item.definition.displayName}
              detail={`${item.definition.nodes.length} 个节点`}
              onClick={() => choose({ kind: 'workflow', id: item.definition.id })}
            />
          ))}
        </div>
      </div>

      <div className="cfg-main">
        {view.diagnostics.length > 0 && (
          <div className="cfg-diagnostics" role="alert">
            <CircleAlert />
            <div>
              <b>发现 {view.diagnostics.length} 项配置诊断</b>
              {view.diagnostics.map((item, index) => (
                <p key={`${item.path}:${index}`}><code>{item.path}</code>{item.message}</p>
              ))}
            </div>
          </div>
        )}
        <ErrorBox message={error} />
        {notice && (
          <div className="cfg-notice" role="status">
            <CheckCircle2 />{notice}
          </div>
        )}
        {conflict && (
          <div className="cfg-conflict" role="alert">
            <CircleAlert />
            <div className="grow">另一个窗口已经保存了这份配置。重新载入最新版本后再应用你的修改。</div>
            <button onClick={() => void reloadAfterConflict()}>重新载入</button>
          </div>
        )}

        {!selection || (!selectedAgent && !selectedPrompt && !selectedWorkflow) ? (
          <div className="panel empty-line">
            <Info />当前没有可编辑的有效配置。请先修复左侧列出的诊断。
          </div>
        ) : selectedAgent ? (
          <div className="cfg-editor">
            <div className="cfg-heading">
              <div>
                <span className="tile purple"><Bot /></span>
                <div>
                  <h3>{selectedAgent.definition.displayName}</h3>
                  <p><code>{selectedAgent.path}</code></p>
                </div>
              </div>
              <span className="cfg-revision">revision {shortRevision(selectedAgent.revision)}</span>
            </div>
            <div className="cfg-two-column">
              <section className="cfg-card grow">
                <div className="cfg-card-head">
                  <div><h4><FileCode2 />Agent YAML</h4><small>完整定义 Agent 的运行时、权限、Prompt 与限制。</small></div>
                  <button
                    className="primary"
                    disabled={!!working || !dirty}
                    onClick={() => void saveDocument()}
                  >
                    {working === 'save' ? <LoaderCircle className="spin" /> : <Save />}
                    {dirty ? '保存 Agent' : '已保存'}
                  </button>
                </div>
                <textarea
                  className="mono cfg-code"
                  aria-label={`${selectedAgent.definition.id} Agent YAML`}
                  spellCheck={false}
                  value={content}
                  onChange={(event) => edit(event.target.value)}
                />
              </section>

              <section className="cfg-card cfg-model-card">
                <div className="cfg-card-head">
                  <div><h4><Settings2 />独立模型绑定</h4><small>每个 Agent 可选择不同供应商、模型与推理强度。</small></div>
                </div>
                {!model ? (
                  <div className="cfg-inline-warning"><CircleAlert />先修正左侧 YAML，模型控件才能安全改写配置。</div>
                ) : (
                  <div className="cfg-model-form">
                    <label htmlFor="cfg-provider">供应商</label>
                    {providers.length ? (
                      <select
                        id="cfg-provider"
                        value={model.providerId}
                        onChange={(event) => patchModel({ providerId: event.target.value })}
                      >
                        {!providers.some((item) => item.id === model.providerId) && (
                          <option value={model.providerId}>{model.providerId}（当前引用）</option>
                        )}
                        {providers.map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.displayName} · {item.id}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <div className="cfg-empty-inline">
                        <span>尚未接入供应商。</span>
                        <button onClick={() => { location.hash = 'providers' }}>添加中转站</button>
                      </div>
                    )}
                    {provider && (
                      <div className={'cfg-provider-state ' + (provider.credential.configured ? 'ready' : 'missing')}>
                        {provider.credential.configured ? <CheckCircle2 /> : <CircleAlert />}
                        <span>
                          {provider.credential.configured ? 'API Key 已配置' : 'API Key 尚未配置'}
                          {' · '}{provider.baseUrl}
                        </span>
                      </div>
                    )}
                    {providerError && <ErrorBox message={providerError} />}

                    <label className="cfg-policy-toggle">
                      <input
                        type="checkbox"
                        checked={autoModel?.enabled ?? false}
                        onChange={(event) => patchAutoModel({ enabled: event.target.checked })}
                      />
                      <span>
                        自动智能分配模型
                        <small>由本机模型规划器按能力、上下文、预算和速度确定性选择。</small>
                      </span>
                    </label>
                    {autoModel?.enabled && (
                      <div className="cfg-policy-fields">
                        <label>所需能力</label>
                        <div className="cfg-check-list">
                          {capabilityOptions.map((capability) => (
                            <label key={capability}>
                              <input
                                type="checkbox"
                                checked={autoModel.capabilities.includes(capability)}
                                onChange={(event) => {
                                  const capabilities = event.target.checked
                                    ? [...autoModel.capabilities, capability]
                                    : autoModel.capabilities.filter((item) => item !== capability)
                                  patchAutoModel({ capabilities })
                                }}
                              />
                              {capability}
                            </label>
                          ))}
                        </div>
                        <label htmlFor="cfg-auto-context">上下文长度上限（tokens）</label>
                        <input
                          id="cfg-auto-context"
                          type="number"
                          min={1}
                          step={1}
                          value={autoModel.contextLengthTokens}
                          onChange={(event) => patchAutoModel({ contextLengthTokens: event.target.value })}
                        />
                        <label htmlFor="cfg-auto-output">输出长度上限（tokens）</label>
                        <input
                          id="cfg-auto-output"
                          type="number"
                          min={1}
                          step={1}
                          value={autoModel.maxOutputTokens}
                          onChange={(event) => patchAutoModel({ maxOutputTokens: event.target.value })}
                        />
                        <label htmlFor="cfg-auto-budget">单次运行预算（USD）</label>
                        <input
                          id="cfg-auto-budget"
                          type="number"
                          min={0}
                          step="0.01"
                          value={autoModel.budgetUsdPerRun}
                          onChange={(event) => patchAutoModel({ budgetUsdPerRun: event.target.value })}
                        />
                        <label htmlFor="cfg-auto-request">单次请求上限（USD）</label>
                        <input
                          id="cfg-auto-request"
                          type="number"
                          min={0}
                          step="0.01"
                          value={autoModel.maxUsdPerRequest}
                          onChange={(event) => patchAutoModel({ maxUsdPerRequest: event.target.value })}
                        />
                        <label className="cfg-policy-toggle">
                          <input
                            type="checkbox"
                            checked={autoModel.preferFast}
                            onChange={(event) => patchAutoModel({ preferFast: event.target.checked })}
                          />
                          <span>优先速度<small>关闭时按质量优先，同质量再比较成本。</small></span>
                        </label>
                        <small className="cfg-hint">
                          显式的节点模型或运行请求模型仍会覆盖自动规划。下面的静态模型仅作为回退配置。
                        </small>
                      </div>
                    )}

                    <label htmlFor="cfg-model-search">搜索模型目录</label>
                    <div className="cfg-search">
                      <Search />
                      <input
                        id="cfg-model-search"
                        placeholder="按模型 ID 或名称筛选"
                        value={catalogQuery}
                        onChange={(event) => setCatalogQuery(event.target.value)}
                      />
                      <button
                        aria-label="刷新模型目录"
                        title="从供应商重新获取模型目录"
                        disabled={!providerId || !!catalogWorking}
                        onClick={() => void refreshModels()}
                      >
                        {catalogWorking === 'refresh' ? <LoaderCircle className="spin" /> : <RefreshCw />}
                        刷新
                      </button>
                    </div>
                    <small className="cfg-hint">
                      {catalog
                        ? `模型目录共 ${catalog.models.length} 个，当前筛选 ${filteredModels.length} 个。`
                        : catalogError || (providerId ? '正在读取模型目录…' : '请选择供应商。')}
                    </small>

                    <label htmlFor="cfg-model-id">模型 ID</label>
                    <input
                      id="cfg-model-id"
                      className="mono"
                      list="cfg-model-options"
                      spellCheck={false}
                      placeholder="从目录选择，或手工输入模型 ID"
                      value={model.modelId}
                      onChange={(event) => patchModel({ modelId: event.target.value })}
                    />
                    <datalist id="cfg-model-options">
                      {filteredModels.map((item) => (
                        <option key={item.id} value={item.id}>{item.displayName ?? item.source}</option>
                      ))}
                    </datalist>

                    {provider && catalog && model.modelId.trim() && !modelIsListed && (
                      <div className="cfg-inline-warning">
                        <CircleAlert />
                        <span>该模型不在供应商目录中。运行前需要登记为手工模型。</span>
                        <button
                          disabled={!!catalogWorking}
                          onClick={() => void registerManualModel()}
                        >
                          {catalogWorking === 'manual' ? <LoaderCircle className="spin" /> : null}
                          登记模型
                        </button>
                      </div>
                    )}

                    <label htmlFor="cfg-effort">推理强度</label>
                    <input
                      id="cfg-effort"
                      list="cfg-effort-options"
                      spellCheck={false}
                      maxLength={30}
                      placeholder="可留空，或填写供应商支持的值"
                      value={model.effort}
                      onChange={(event) => patchModel({ effort: event.target.value })}
                    />
                    <datalist id="cfg-effort-options">
                      {['low', 'medium', 'high'].map((value) => <option key={value} value={value} />)}
                    </datalist>
                    <small className="cfg-hint">模型和推理强度会直接写入当前 Agent YAML。保存后，新任务启动时冻结此选择。</small>
                  </div>
                )}
              </section>
            </div>
          </div>
        ) : selectedPrompt ? (
          <div className="cfg-editor">
            <div className="cfg-heading">
              <div>
                <span className="tile sky"><FileText /></span>
                <div>
                  <h3>{selectedPrompt.path.replace(/^prompts\//, '')}</h3>
                  <p><code>{selectedPrompt.path}</code></p>
                </div>
              </div>
              <span className="cfg-revision">revision {shortRevision(selectedPrompt.revision)}</span>
            </div>
            <div className="cfg-two-column">
              <section className="cfg-card grow">
                <div className="cfg-card-head">
                  <div><h4><FileText />Prompt Markdown</h4><small>使用 <code>{'{{ variable.name }}'}</code> 读取受控工作流变量。</small></div>
                  <button
                    className="primary"
                    disabled={!!working || !dirty}
                    onClick={() => void saveDocument()}
                  >
                    {working === 'save' ? <LoaderCircle className="spin" /> : <Save />}
                    {dirty ? '保存 Prompt' : '已保存'}
                  </button>
                </div>
                <textarea
                  className="mono cfg-code"
                  aria-label={`${selectedPrompt.path} Prompt Markdown`}
                  spellCheck={false}
                  value={content}
                  onChange={(event) => edit(event.target.value)}
                />
                <div className="cfg-variable-row">
                  <b>已保存版本使用的变量</b>
                  {selectedPrompt.variables.length ? selectedPrompt.variables.map((name) => (
                    <code key={name}>{name}</code>
                  )) : <span>无可变变量</span>}
                  {dirty && <small>保存后会重新提取变量列表。</small>}
                </div>
              </section>

              <section className="cfg-card cfg-preview-card">
                <div className="cfg-card-head">
                  <div><h4><Info />Prompt 预览</h4><small>由配置服务用真实模板规则渲染。</small></div>
                </div>
                {dirty && (
                  <div className="cfg-inline-warning"><CircleAlert />请先保存 Prompt，再预览最终指令。</div>
                )}
                {!promptAgents.length ? (
                  <div className="cfg-inline-warning"><CircleAlert />还没有有效 Agent 引用这个 Prompt。</div>
                ) : (
                  <div className="cfg-preview-form">
                    <label htmlFor="cfg-preview-agent">预览 Agent</label>
                    <select
                      id="cfg-preview-agent"
                      value={activePreviewAgent}
                      onChange={(event) => setPreviewAgentId(event.target.value)}
                    >
                      {promptAgents.map((item) => (
                        <option key={item.definition.id} value={item.definition.id}>
                          {item.definition.displayName} · {item.definition.model.modelId}
                        </option>
                      ))}
                    </select>
                    {selectedPrompt.variables.map((name) => (
                      <label key={name}>
                        <code>{name}</code>
                        <input
                          value={previewValues[name] ?? ''}
                          placeholder="填写预览值"
                          onChange={(event) => setPreviewValues({
                            ...previewValues,
                            [name]: event.target.value,
                          })}
                        />
                      </label>
                    ))}
                    <button
                      className="primary"
                      disabled={dirty || previewWorking || !activePreviewAgent}
                      onClick={() => void renderPreview()}
                    >
                      {previewWorking ? <LoaderCircle className="spin" /> : <CheckCircle2 />}
                      渲染最终 Prompt
                    </button>
                    <ErrorBox message={previewError} />
                    {preview && (
                      <div className="cfg-rendered">
                        <div><b>渲染结果</b><code>{shortRevision(preview.renderedRevision)}</code></div>
                        <pre>{preview.rendered}</pre>
                      </div>
                    )}
                  </div>
                )}
              </section>
            </div>
          </div>
        ) : selectedWorkflow ? (
          <div className="cfg-editor">
            <div className="cfg-heading">
              <div>
                <span className="tile mint"><WorkflowIcon /></span>
                <div>
                  <h3>{selectedWorkflow.definition.displayName}</h3>
                  <p><code>{selectedWorkflow.path}</code></p>
                </div>
              </div>
              <span className="cfg-revision">revision {shortRevision(selectedWorkflow.revision)}</span>
            </div>
            <div className="cfg-two-column">
              <section className="cfg-card grow">
                <div className="cfg-card-head">
                  <div><h4><GitBranch />Workflow DAG</h4><small>节点会引用有效 Agent、Schema 和上游输入。</small></div>
                  <div className="actions">
                    <button disabled={!!working || !content.trim()} onClick={() => void validateWorkflow()}>
                      {working === 'validate' ? <LoaderCircle className="spin" /> : <CheckCircle2 />}
                      校验 DAG
                    </button>
                    <button
                      className="primary"
                      disabled={!!working || !dirty}
                      onClick={() => void saveDocument()}
                    >
                      {working === 'save' ? <LoaderCircle className="spin" /> : <Save />}
                      {dirty ? '保存 Workflow' : '已保存'}
                    </button>
                  </div>
                </div>
                <textarea
                  className="mono cfg-code"
                  aria-label={`${selectedWorkflow.definition.id} Workflow YAML`}
                  spellCheck={false}
                  value={content}
                  onChange={(event) => edit(event.target.value)}
                />
                <ErrorBox message={validationError} />
                {validation && (
                  <div className="cfg-notice" role="status">
                    <CheckCircle2 />DAG 校验通过：{validation.nodeCount} 个节点、{validation.edges.length} 条依赖。
                  </div>
                )}
              </section>

              <section className="cfg-card cfg-dag-card">
                <div className="cfg-card-head">
                  <div>
                    <h4><GitBranch />{validation ? '校验后的并行层级' : '当前生效的并行层级'}</h4>
                    <small>同一层级的节点互不依赖，可以并行派发。</small>
                  </div>
                </div>
                {activeLevels ? (
                  <ol className="cfg-levels">
                    {activeLevels.map((level, index) => (
                      <li key={index}>
                        <span>Level {index + 1}</span>
                        <div>
                          {level.map((id) => {
                            const node = validation
                              ? undefined
                              : selectedWorkflow.definition.nodes.find((item) => item.id === id)
                            return (
                              <button
                                key={id}
                                onClick={() => {
                                  const agentId = node?.agent
                                  if (agentId) choose({ kind: 'agent', id: agentId })
                                }}
                                disabled={!node?.agent}
                                title={node?.agent ? `打开 Agent ${node.agent}` : id}
                              >
                                <code>{id}</code>
                                {node && <small>{node.title} · {node.agent}</small>}
                              </button>
                            )
                          })}
                        </div>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <div className="cfg-empty-inline">保存一个有效 Workflow 后显示 DAG 层级。</div>
                )}
              </section>
            </div>
          </div>
        ) : null}
      </div>
    </section>
  )
}
