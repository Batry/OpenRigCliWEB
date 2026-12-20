import { useEffect, useRef, useState, type FormEvent } from 'react'
import {
  CheckCircle2,
  CircleAlert,
  Database,
  FlaskConical,
  KeyRound,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Server,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from 'lucide-react'
import type {
  CredentialStoreInfo,
  ProviderCatalog,
  ProviderProtocol,
  ProviderTestResult,
  ProviderView,
} from '../../shared/providers.ts'
import { ApiError, Badge, Dialog, ErrorBox, api } from './views.tsx'

interface ProviderList {
  providers: ProviderView[]
  credentialStore: CredentialStoreInfo
}

interface EditorDraft {
  providerId?: string
  revision?: string
  displayName: string
  protocol: ProviderProtocol
  baseUrl: string
  allowInsecureHttp: boolean
}

const protocolName: Record<ProviderProtocol, string> = {
  'openai-compatible': 'OpenAI-compatible',
  'anthropic-compatible': 'Anthropic-compatible',
}

const errorLabels: Record<string, string> = {
  auth_failed: '401 · API Key 无效或已过期',
  permission_denied: '403 · 当前账号无权访问',
  catalog_unavailable: '404 · 未提供兼容的模型目录接口',
  model_not_found: '404 · 未找到该模型',
  rate_limited: '429 · 供应商限流',
  timeout: '请求超时',
  timeout_outcome_unknown: '请求超时 · 结果未知，可能已经计费',
  protocol_mismatch: '协议或响应格式不匹配',
  parameter_unsupported: '400 / 422 · 模型不接受该最小请求参数',
  redirect_blocked: '重定向已阻止',
  dns_failed: '无法解析域名',
  tls_failed: 'HTTPS 证书或 TLS 协商失败',
  credential_missing: '尚未配置 API Key',
  credential_store_unavailable: '系统凭据库不可用',
  upstream_failed: '供应商暂时不可用',
  conflict: '配置已被其他窗口修改',
  invalid_request: '请求内容无效',
  invalid_url: 'Base URL 无效',
  insecure_http: '远程 HTTP 需要显式确认风险',
}

function dateTime(value?: string) {
  return value && Number.isFinite(Date.parse(value))
    ? new Date(value).toLocaleString('zh-CN', { hour12: false })
    : '尚未验证'
}

function isLoopbackHostname(hostname: string) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host === '::1') return true
  if (!/^127(?:\.\d{1,3}){3}$/.test(host)) return false
  return host.split('.').every((part) => Number(part) >= 0 && Number(part) <= 255)
}

function isRemoteHttp(value: string) {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' && !isLoopbackHostname(url.hostname)
  } catch {
    return false
  }
}

function proofLabel(code: string) {
  return errorLabels[code] ?? code
}

function CredentialStoreNotice({ store }: { store: CredentialStoreInfo }) {
  return (
    <div className={'provider-store ' + (store.secure ? 'secure' : 'weak')}>
      {store.secure ? <ShieldCheck /> : <ShieldAlert />}
      <div>
        <b>{store.secure ? '系统安全存储' : store.available ? '较弱文件保护' : '凭据库不可用'}</b>
        <small>{store.message}</small>
      </div>
    </div>
  )
}

function TestResult({ result }: { result: ProviderTestResult }) {
  return (
    <div className={'provider-test-result ' + (result.ok ? 'success' : 'failure')} role="status">
      {result.ok ? <CheckCircle2 /> : <CircleAlert />}
      <div className="grow">
        <b>{result.ok ? '连接测试通过' : proofLabel(result.code)}</b>
        <small>{result.message}</small>
        {!result.ok && result.code !== 'ok' && <code>{result.code}</code>}
        {result.retryAfter !== undefined && <small>建议 {result.retryAfter} 秒后重试</small>}
      </div>
    </div>
  )
}

export function Providers({ csrf, onChanged }: { csrf: string; onChanged?: () => void }) {
  const [list, setList] = useState<ProviderList>()
  const [selectedId, setSelectedId] = useState('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [editor, setEditor] = useState<EditorDraft>()
  const [editorError, setEditorError] = useState('')
  const [catalog, setCatalog] = useState<ProviderCatalog>()
  const [query, setQuery] = useState('')
  const [manualModel, setManualModel] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [testResult, setTestResult] = useState<ProviderTestResult>()
  const catalogRequest = useRef(0)

  const selected = list?.providers.find((provider) => provider.id === selectedId)

  async function loadProviders(preferredId?: string) {
    try {
      const value = await api<ProviderList>('providers')
      setList(value)
      setSelectedId((current) => {
        const wanted = preferredId ?? current
        if (value.providers.some((provider) => provider.id === wanted)) return wanted
        return value.providers[0]?.id ?? ''
      })
      return value
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法读取供应商配置')
      return undefined
    } finally {
      setLoading(false)
    }
  }

  async function loadCatalog(providerId = selectedId, text = query) {
    if (!providerId) {
      setCatalog(undefined)
      return
    }
    const request = ++catalogRequest.current
    try {
      const value = await api<ProviderCatalog>(
        `providers/${encodeURIComponent(providerId)}/models${text.trim() ? `?query=${encodeURIComponent(text.trim())}` : ''}`,
      )
      if (request === catalogRequest.current) setCatalog(value)
    } catch (cause) {
      if (request === catalogRequest.current) {
        setError(cause instanceof Error ? cause.message : '无法读取模型目录')
      }
    }
  }

  useEffect(() => {
    void loadProviders()
  }, [])

  useEffect(() => {
    setCatalog(undefined)
    setTestResult(undefined)
    setApiKey('')
    setManualModel('')
    if (!selectedId) return
    const timer = setTimeout(() => void loadCatalog(selectedId, query), query.trim() ? 180 : 0)
    return () => clearTimeout(timer)
  }, [selectedId, query])

  function resetMessages() {
    setError('')
    setNotice('')
  }

  async function recoverConflict(cause: unknown) {
    if (!(cause instanceof ApiError) || cause.statusCode !== 409 || cause.code !== 'conflict') return false
    const refreshed = await loadProviders()
    const revision = cause.revision ? `（最新修订 ${cause.revision}）` : ''
    setError(`${cause.message}${revision}。已载入最新配置，请确认后重试。`)
    return !!refreshed
  }

  async function saveProvider(event: FormEvent) {
    event.preventDefault()
    if (!editor) return
    if (isRemoteHttp(editor.baseUrl) && !editor.allowInsecureHttp) {
      setEditorError('远程明文 HTTP 会暴露 API Key，必须勾选风险确认后才能保存')
      return
    }
    setEditorError('')
    setBusy('editor')
    resetMessages()
    try {
      const payload = {
        displayName: editor.displayName,
        protocol: editor.protocol,
        baseUrl: editor.baseUrl,
        allowInsecureHttp: editor.allowInsecureHttp,
      }
      const saved = await api<ProviderView>(
        editor.providerId ? `providers/${encodeURIComponent(editor.providerId)}` : 'providers',
        csrf,
        payload,
        editor.providerId ? 'PATCH' : 'POST',
        editor.revision ? { 'if-match': editor.revision } : {},
      )
      setEditor(undefined)
      setNotice(editor.providerId ? '供应商配置已保存，旧模型缓存已失效' : '供应商已添加，请继续配置 API Key')
      await loadProviders(saved.id)
      setCatalog(undefined)
      onChanged?.()
    } catch (cause) {
      if (await recoverConflict(cause)) setEditor(undefined)
      else setEditorError(cause instanceof Error ? cause.message : '无法保存供应商')
    } finally {
      setBusy('')
    }
  }

  async function saveCredential(event: FormEvent) {
    event.preventDefault()
    if (!selected || !apiKey) return
    setBusy('credential')
    resetMessages()
    try {
      await api<ProviderView>(
        `providers/${encodeURIComponent(selected.id)}/credential`,
        csrf,
        { apiKey },
        'PUT',
        { 'if-match': selected.revision },
      )
      setApiKey('')
      setCatalog(undefined)
      setNotice('API Key 已安全保存；页面不会再次显示完整内容')
      await loadProviders(selected.id)
      await loadCatalog(selected.id, query)
      onChanged?.()
    } catch (cause) {
      setApiKey('')
      if (!(await recoverConflict(cause))) setError(cause instanceof Error ? cause.message : '无法保存 API Key')
    } finally {
      setBusy('')
    }
  }

  async function deleteCredential() {
    if (!selected || !window.confirm(`删除“${selected.displayName}”的 API Key？`)) return
    setBusy('credential')
    resetMessages()
    try {
      await api<ProviderView>(
        `providers/${encodeURIComponent(selected.id)}/credential`,
        csrf,
        undefined,
        'DELETE',
        { 'if-match': selected.revision },
      )
      setCatalog(undefined)
      setNotice('API Key 已从凭据库删除')
      await loadProviders(selected.id)
      await loadCatalog(selected.id, query)
      onChanged?.()
    } catch (cause) {
      if (!(await recoverConflict(cause))) setError(cause instanceof Error ? cause.message : '无法删除 API Key')
    } finally {
      setBusy('')
    }
  }

  async function removeProvider() {
    if (!selected || !window.confirm(`删除供应商“${selected.displayName}”及其凭据和模型缓存？`)) return
    setBusy('delete')
    resetMessages()
    try {
      await api(
        `providers/${encodeURIComponent(selected.id)}`,
        csrf,
        undefined,
        'DELETE',
        { 'if-match': selected.revision },
      )
      setNotice('供应商已删除')
      setCatalog(undefined)
      await loadProviders()
      onChanged?.()
    } catch (cause) {
      if (!(await recoverConflict(cause))) setError(cause instanceof Error ? cause.message : '无法删除供应商')
    } finally {
      setBusy('')
    }
  }

  async function refreshModels() {
    if (!selected) return
    setBusy('refresh')
    resetMessages()
    try {
      const value = await api<ProviderCatalog>(
        `providers/${encodeURIComponent(selected.id)}/models/refresh`,
        csrf,
        {},
      )
      setCatalog(value)
      setNotice(`模型目录已刷新，共发现 ${value.models.filter((model) => model.source === 'provider').length} 个供应商模型`)
      await loadProviders(selected.id)
      onChanged?.()
    } catch (cause) {
      await loadCatalog(selected.id, query)
      if (!(await recoverConflict(cause))) setError(cause instanceof Error ? cause.message : '无法刷新模型目录')
    } finally {
      setBusy('')
    }
  }

  async function addManualModel(event: FormEvent) {
    event.preventDefault()
    if (!selected || !manualModel.trim()) return
    setBusy('manual')
    resetMessages()
    try {
      const value = await api<ProviderCatalog>(
        `providers/${encodeURIComponent(selected.id)}/models`,
        csrf,
        { modelId: manualModel.trim() },
        'POST',
        { 'if-match': selected.revision },
      )
      setCatalog(value)
      setManualModel('')
      setNotice('手工模型已加入该供应商')
      onChanged?.()
    } catch (cause) {
      if (!(await recoverConflict(cause))) setError(cause instanceof Error ? cause.message : '无法添加手工模型')
      else await loadCatalog(selectedId, query)
    } finally {
      setBusy('')
    }
  }

  async function test(kind: 'metadata' | 'model', model?: string) {
    if (!selected) return
    setBusy(kind === 'model' ? `model:${model}` : 'metadata')
    resetMessages()
    setTestResult(undefined)
    try {
      const result = await api<ProviderTestResult>(
        `providers/${encodeURIComponent(selected.id)}/test`,
        csrf,
        { kind, ...(model ? { model } : {}) },
      )
      setTestResult(result)
      if (kind === 'metadata') await loadCatalog(selected.id, query)
      await loadProviders(selected.id)
      onChanged?.()
    } catch (cause) {
      if (!(await recoverConflict(cause))) setError(cause instanceof Error ? cause.message : '无法执行连接测试')
    } finally {
      setBusy('')
    }
  }

  function openEditor(provider?: ProviderView) {
    setEditorError('')
    setEditor(
      provider
        ? {
            providerId: provider.id,
            revision: provider.revision,
            displayName: provider.displayName,
            protocol: provider.protocol,
            baseUrl: provider.baseUrl,
            allowInsecureHttp: provider.allowInsecureHttp,
          }
        : {
            displayName: '',
            protocol: 'openai-compatible',
            baseUrl: '',
            allowInsecureHttp: false,
          },
    )
  }

  const remoteHttp = !!editor && isRemoteHttp(editor.baseUrl)

  return (
    <>
      <section className="panel providers-panel">
        <div className="panel-head">
          <h2>
            <Server />
            模型供应商
            {list && <span className="count">{list.providers.length}</span>}
          </h2>
          <div className="row">
            <button className="link" disabled={loading} onClick={() => void loadProviders(selectedId)}>
              <RefreshCw className={loading ? 'spin' : ''} />
              重新读取
            </button>
            <button className="primary" onClick={() => openEditor()}>
              <Plus />
              添加供应商
            </button>
          </div>
        </div>
        {list && <CredentialStoreNotice store={list.credentialStore} />}
        <ErrorBox message={error} />
        {notice && (
          <div className="provider-notice" role="status">
            <CheckCircle2 />
            {notice}
          </div>
        )}
        {loading && !list ? (
          <div className="empty-line">
            <LoaderCircle className="spin" />
            正在读取供应商配置…
          </div>
        ) : list?.providers.length ? (
          <div className="providers-layout">
            <div className="provider-list" aria-label="供应商列表">
              {list.providers.map((provider) => (
                <button
                  key={provider.id}
                  className={provider.id === selectedId ? 'provider-choice selected' : 'provider-choice'}
                  onClick={() => {
                    resetMessages()
                    setSelectedId(provider.id)
                  }}
                >
                  <span className="tile purple">
                    <Server />
                  </span>
                  <span className="grow">
                    <b>{provider.displayName}</b>
                    <small>{protocolName[provider.protocol]}</small>
                    <small className="mono">{provider.baseUrl}</small>
                  </span>
                  <span className={'credential-dot ' + (provider.credential.configured ? 'ready' : '')}>
                    {provider.credential.configured ? 'Key 已配置' : '缺少 Key'}
                  </span>
                </button>
              ))}
            </div>

            {selected && (
              <div className="provider-detail">
                <div className="provider-title">
                  <div className="grow">
                    <h3>{selected.displayName}</h3>
                    <small className="mono">{selected.baseUrl}</small>
                  </div>
                  <button className="icon" title="编辑供应商" aria-label="编辑供应商" onClick={() => openEditor(selected)}>
                    <Pencil />
                  </button>
                  <button
                    className="icon danger"
                    title="删除供应商"
                    aria-label="删除供应商"
                    disabled={!!busy}
                    onClick={() => void removeProvider()}
                  >
                    {busy === 'delete' ? <LoaderCircle className="spin" /> : <Trash2 />}
                  </button>
                </div>

                <div className="provider-facts">
                  <div>
                    <span>协议</span>
                    <b>{protocolName[selected.protocol]}</b>
                  </div>
                  <div>
                    <span>目录适配器</span>
                    <code>{selected.catalogAdapter}</code>
                  </div>
                  <div>
                    <span>最近验证</span>
                    <b>{dateTime(selected.credential.lastVerifiedAt)}</b>
                  </div>
                  <div>
                    <span>配置修订</span>
                    <code>{selected.revision}</code>
                  </div>
                </div>

                <section className="provider-section">
                  <div className="provider-section-head">
                    <div>
                      <h4>
                        <KeyRound />
                        API Key
                      </h4>
                      <small>密钥只写入本机凭据库，供应商配置、模型缓存和 API 响应均不包含明文。</small>
                    </div>
                    <Badge status={selected.credential.configured ? 'ok' : 'warning'} />
                  </div>
                  <div className="credential-state">
                    <div>
                      <b>{selected.credential.configured ? `已配置 ${selected.credential.mask}` : '尚未配置 API Key'}</b>
                      <small>修订 {selected.credential.revision ?? 0} · 更换 Key 后旧模型缓存失效</small>
                    </div>
                    {selected.credential.configured && (
                      <button
                        disabled={!!busy}
                        onClick={() => void deleteCredential()}
                      >
                        <Trash2 />
                        删除 Key
                      </button>
                    )}
                  </div>
                  <form className="credential-form" onSubmit={(event) => void saveCredential(event)}>
                    <input
                      type="password"
                      aria-label="API Key"
                      autoComplete="new-password"
                      spellCheck={false}
                      placeholder={selected.credential.configured ? '输入新的 API Key 以替换' : '输入 API Key'}
                      value={apiKey}
                      onChange={(event) => setApiKey(event.target.value)}
                      disabled={!!busy || !list.credentialStore.available}
                    />
                    <button
                      className="primary"
                      disabled={!!busy || !apiKey || !list.credentialStore.available}
                      type="submit"
                    >
                      {busy === 'credential' ? <LoaderCircle className="spin" /> : <KeyRound />}
                      {selected.credential.configured ? '替换 Key' : '保存 Key'}
                    </button>
                  </form>
                  {!list.credentialStore.available && (
                    <ErrorBox message={list.credentialStore.message} />
                  )}
                </section>

                <section className="provider-section">
                  <div className="provider-section-head">
                    <div>
                      <h4>
                        <Database />
                        模型目录
                        {catalog && <span className="count">{catalog.models.length}</span>}
                      </h4>
                      <small>
                        {catalog?.refreshedAt
                          ? `上次刷新 ${dateTime(catalog.refreshedAt)}`
                          : '尚未从供应商读取模型目录'}
                        {catalog?.stale ? ' · 缓存已过期，可重新刷新' : ''}
                      </small>
                    </div>
                    <div className="row wrap">
                      <button disabled={!!busy || !selected.credential.configured} onClick={() => void test('metadata')}>
                        {busy === 'metadata' ? <LoaderCircle className="spin" /> : <FlaskConical />}
                        测试目录连接
                      </button>
                      <button
                        className="primary"
                        disabled={!!busy || !selected.credential.configured}
                        onClick={() => void refreshModels()}
                      >
                        {busy === 'refresh' ? <LoaderCircle className="spin" /> : <RefreshCw />}
                        刷新模型
                      </button>
                    </div>
                  </div>
                  {testResult && <TestResult result={testResult} />}
                  {catalog?.lastError && (
                    <div className="provider-catalog-error" role="status">
                      <CircleAlert />
                      <div>
                        <b>{proofLabel(catalog.lastError.code)}</b>
                        <small>{catalog.lastError.message}</small>
                        {catalog.lastError.retryAfter !== undefined && (
                          <small>建议 {catalog.lastError.retryAfter} 秒后重试</small>
                        )}
                      </div>
                    </div>
                  )}
                  <label className="search provider-search">
                    <Search />
                    <input
                      placeholder="按模型 ID 或显示名称筛选"
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                    />
                  </label>
                  <div className="model-list">
                    {catalog?.models.length ? (
                      catalog.models.map((model) => (
                        <div className="model-row" key={model.id}>
                          <div className="grow">
                            <div className="model-name">
                              <code>{model.id}</code>
                              <span className={'model-source ' + model.source}>
                                {model.source === 'provider' ? '供应商目录' : '手工添加'}
                              </span>
                            </div>
                            {model.displayName && <small>{model.displayName}</small>}
                            <small>
                              {[
                                model.contextWindow ? `上下文 ${model.contextWindow.toLocaleString()}` : '',
                                model.maxOutputTokens ? `输出上限 ${model.maxOutputTokens.toLocaleString()}` : '',
                                model.capabilities?.length ? model.capabilities.join(' · ') : '',
                              ]
                                .filter(Boolean)
                                .join(' · ') || '供应商未声明上下文或能力信息'}
                            </small>
                          </div>
                          <button
                            disabled={!!busy || !selected.credential.configured}
                            onClick={() => void test('model', model.id)}
                            title="向该模型发送显式的最小测试请求"
                          >
                            {busy === `model:${model.id}` ? <LoaderCircle className="spin" /> : <FlaskConical />}
                            最小请求
                          </button>
                        </div>
                      ))
                    ) : (
                      <div className="empty-line">
                        <Database />
                        {catalog?.lastError
                          ? '目录暂不可用，可重试、筛选或手工添加模型 ID'
                          : query
                            ? '没有匹配的模型'
                            : '刷新目录，或在下方添加已知模型 ID'}
                      </div>
                    )}
                  </div>
                  <form className="manual-model" onSubmit={(event) => void addManualModel(event)}>
                    <div className="grow">
                      <label htmlFor="manual-model">手工模型 ID</label>
                      <small>适用于不提供模型目录接口但接受生成请求的兼容中转站。</small>
                    </div>
                    <input
                      id="manual-model"
                      className="mono"
                      spellCheck={false}
                      maxLength={200}
                      placeholder="例如 gpt-5.2"
                      value={manualModel}
                      onChange={(event) => setManualModel(event.target.value)}
                    />
                    <button disabled={!!busy || !manualModel.trim()} type="submit">
                      {busy === 'manual' ? <LoaderCircle className="spin" /> : <Plus />}
                      添加模型
                    </button>
                  </form>
                </section>
              </div>
            )}
          </div>
        ) : list ? (
          <div className="provider-empty">
            <span className="tile purple">
              <Server />
            </span>
            <div className="grow">
              <h3>接入自己的模型中转站</h3>
              <p>填写兼容协议的 Base URL 和 API Key，读取模型目录并验证最小请求。每个供应商都单独保存修订和缓存。</p>
            </div>
            <button className="primary" onClick={() => openEditor()}>
              <Plus />
              添加第一个供应商
            </button>
          </div>
        ) : null}
      </section>

      {editor && (
        <Dialog title={editor.providerId ? '编辑供应商' : '添加供应商'} close={() => !busy && setEditor(undefined)}>
          <form className="provider-editor" onSubmit={(event) => void saveProvider(event)}>
            <fieldset disabled={busy === 'editor'}>
              <label>
                显示名称
                <input
                  required
                  maxLength={80}
                  placeholder="例如，公司模型中转站"
                  value={editor.displayName}
                  onChange={(event) => setEditor({ ...editor, displayName: event.target.value })}
                />
              </label>
              <label>
                API 协议
                <select
                  value={editor.protocol}
                  onChange={(event) =>
                    setEditor({ ...editor, protocol: event.target.value as ProviderProtocol })
                  }
                >
                  <option value="openai-compatible">OpenAI-compatible</option>
                  <option value="anthropic-compatible">Anthropic-compatible</option>
                </select>
              </label>
              <label>
                Base URL
                <input
                  required
                  className="mono"
                  inputMode="url"
                  spellCheck={false}
                  placeholder="https://relay.example.com/v1"
                  value={editor.baseUrl}
                  onChange={(event) =>
                    setEditor({
                      ...editor,
                      baseUrl: event.target.value,
                      allowInsecureHttp: event.target.value === editor.baseUrl ? editor.allowInsecureHttp : false,
                    })
                  }
                />
                <small>
                  填写中转站 API 根路径。目录与最小请求会分别追加协议路径，例如 <code>/models</code> 或 <code>/messages</code>。
                </small>
              </label>
              {remoteHttp && (
                <div className="http-warning" role="alert">
                  <ShieldAlert />
                  <div>
                    <b>远程明文 HTTP 会暴露 API Key</b>
                    <small>凭据和模型请求可能被同一网络中的设备读取。只应在可信内网或受控隧道中使用。</small>
                    <label className="check-label">
                      <input
                        type="checkbox"
                        checked={editor.allowInsecureHttp}
                        onChange={(event) =>
                          setEditor({ ...editor, allowInsecureHttp: event.target.checked })
                        }
                      />
                      我已了解风险，并允许连接此 HTTP 地址
                    </label>
                  </div>
                </div>
              )}
              <ErrorBox message={editorError} />
              <div className="actions">
                <button type="button" disabled={busy === 'editor'} onClick={() => setEditor(undefined)}>
                  取消
                </button>
                <button className="primary" type="submit" disabled={busy === 'editor'}>
                  {busy === 'editor' ? <LoaderCircle className="spin" /> : <CheckCircle2 />}
                  {editor.providerId ? '保存修改' : '添加供应商'}
                </button>
              </div>
            </fieldset>
          </form>
        </Dialog>
      )}
    </>
  )
}
