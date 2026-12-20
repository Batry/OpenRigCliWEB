import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const OPENAI_KEY = 'sk-e2e-only-openai-4d8f1c7a'
const ANTHROPIC_KEY = 'sk-e2e-only-anthropic-9b3e6a2d'

type FailureMode = 'normal' | 'rate-limited' | 'catalog-missing'

interface JsonResult {
  status: number
  headers: Headers
  body: any
  text: string
}

function reply(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
    ...headers,
  })
  res.end(payload)
}

async function requestJson(req: IncomingMessage) {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, any>
}

function listen(server: Server) {
  return new Promise<number>((resolvePort, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      const address = server.address()
      if (!address || typeof address === 'string') return reject(new Error('无法取得假供应商端口'))
      resolvePort(address.port)
    })
  })
}

function close(server: Server) {
  return new Promise<void>((resolveClose, reject) => {
    server.close((error) => (error ? reject(error) : resolveClose()))
    server.closeAllConnections()
  })
}

async function freePort() {
  const server = createServer()
  const port = await listen(server)
  await close(server)
  return port
}

function filesUnder(root: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) files.push(...filesUnder(path))
    else files.push(path)
  }
  return files
}

class Client {
  readonly responses: string[] = []
  cookie = ''
  csrf = ''

  constructor(private readonly origin: string) {}

  async bootstrap() {
    const response = await fetch(`${this.origin}/api/dashboard`)
    const text = await response.text()
    this.responses.push(text)
    assert.equal(response.status, 200)
    const setCookie = response.headers.get('set-cookie')
    assert.ok(setCookie)
    this.cookie = setCookie.split(';', 1)[0]
    this.csrf = JSON.parse(text).csrf
    return this
  }

  async read(path: string): Promise<JsonResult> {
    return this.request('GET', path)
  }

  async mutate(method: string, path: string, body?: unknown, revision?: string): Promise<JsonResult> {
    return this.request(method, path, body, revision)
  }

  private async request(
    method: string,
    path: string,
    body?: unknown,
    revision?: string,
  ): Promise<JsonResult> {
    const headers: Record<string, string> = { cookie: this.cookie }
    if (method !== 'GET') {
      headers.origin = this.origin
      headers['x-csrf-token'] = this.csrf
    }
    if (revision) headers['if-match'] = revision
    if (body !== undefined) headers['content-type'] = 'application/json'
    const response = await fetch(`${this.origin}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    this.responses.push(text)
    return {
      status: response.status,
      headers: response.headers,
      body: text ? JSON.parse(text) : undefined,
      text,
    }
  }
}

async function startOpenAI() {
  let mode: FailureMode = 'normal'
  let pagedRequests = 0
  let generationRequests = 0
  let rejectedAuthRequests = 0

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const authorized = req.headers.authorization === `Bearer ${OPENAI_KEY}`
      if (!authorized) {
        rejectedAuthRequests += 1
        return reply(res, 401, { error: { message: 'invalid API key' } })
      }
      if (req.method === 'GET' && (url.pathname === '/openai/v1/models' || url.pathname === '/openai-next/v1/models')) {
        if (mode === 'rate-limited')
          return reply(res, 429, { error: { message: 'slow down' } }, { 'retry-after': '17' })
        if (mode === 'catalog-missing') return reply(res, 404, { error: { message: 'models disabled' } })
        if (url.pathname === '/openai-next/v1/models')
          return reply(res, 200, {
            object: 'list',
            data: [{ id: 'openai-next-alpha', display_name: 'Next Alpha', context_length: 65536 }],
            has_more: false,
          })

        pagedRequests += 1
        const after = url.searchParams.get('after')
        if (!after)
          return reply(res, 200, {
            object: 'list',
            data: [
              { id: 'openai-beta', display_name: 'Beta' },
              { id: 'openai-alpha', display_name: 'Alpha' },
            ],
            has_more: true,
            last_id: 'cursor-page-2',
          })
        if (after !== 'cursor-page-2') return reply(res, 400, { error: { message: 'unknown cursor' } })
        return reply(res, 200, {
          object: 'list',
          data: [
            { id: 'openai-beta', display_name: 'Beta duplicate' },
            { id: 'openai-gamma', display_name: 'Gamma', max_completion_tokens: 8192 },
          ],
          has_more: false,
        })
      }
      if (req.method === 'POST' && (url.pathname === '/openai/v1/chat/completions' || url.pathname === '/openai-next/v1/chat/completions')) {
        const body = await requestJson(req)
        assert.equal(body.max_tokens, 1)
        assert.equal(body.stream, false)
        generationRequests += 1
        return reply(res, 200, {
          id: 'chatcmpl-e2e',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
        })
      }
      return reply(res, 404, { error: { message: 'unknown route' } })
    } catch (error) {
      return reply(res, 500, { error: { message: error instanceof Error ? error.message : 'server error' } })
    }
  })
  const port = await listen(server)
  return {
    port,
    server,
    setMode(value: FailureMode) {
      mode = value
    },
    stats() {
      return { pagedRequests, generationRequests, rejectedAuthRequests }
    },
  }
}

async function startAnthropic() {
  let generationRequests = 0
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (
        req.headers['x-api-key'] !== ANTHROPIC_KEY ||
        req.headers['anthropic-version'] !== '2023-06-01'
      )
        return reply(res, 401, { error: { message: 'invalid API key' } })
      if (req.method === 'GET' && url.pathname === '/anthropic/v1/models')
        return reply(res, 200, {
          data: [
            {
              id: 'claude-alpha',
              display_name: 'Claude Alpha',
              context_window: 200000,
              max_output_tokens: 8192,
              capabilities: ['tools', 'vision'],
            },
            { id: 'claude-beta', type: 'model', display_name: 'Claude Beta' },
          ],
          has_more: false,
        })
      if (req.method === 'POST' && url.pathname === '/anthropic/v1/messages') {
        const body = await requestJson(req)
        assert.equal(body.max_tokens, 1)
        generationRequests += 1
        return reply(res, 200, {
          id: 'msg-e2e',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'OK' }],
        })
      }
      return reply(res, 404, { error: { message: 'unknown route' } })
    } catch (error) {
      return reply(res, 500, { error: { message: error instanceof Error ? error.message : 'server error' } })
    }
  })
  const port = await listen(server)
  return { port, server, stats: () => ({ generationRequests }) }
}

function startApp(port: number, root: string, credentialFile: string) {
  const executable = resolve('dist/server.mjs')
  assert.ok(existsSync(executable), '缺少 dist/server.mjs，请先执行 npm run build')
  const bin = join(root, 'empty-bin')
  mkdirSync(bin, { recursive: true })
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    RIGWEB_PORT: String(port),
    RIGWEB_DATA: root,
    RIGWEB_CONFIG: join(root, 'config'),
    RIGWEB_CACHE: join(root, 'cache'),
    RIGWEB_LOGS: join(root, 'logs'),
    RIGWEB_ROOTS: join(root, 'projects'),
    RIGWEB_ALLOW_FILE_CREDENTIALS: '1',
    RIGWEB_CREDENTIAL_FILE: credentialFile,
    OPENRIG_HOME: join(root, 'openrig-home'),
    CODEX_HOME: join(root, 'codex-home'),
    PATH: bin,
  }
  delete env.RIG_BIN
  const child = spawn(process.execPath, [executable], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => (output += chunk))
  child.stderr.on('data', (chunk: string) => (output += chunk))
  return { child, output: () => output }
}

async function waitReady(origin: string, child: ReturnType<typeof startApp>['child'], output: () => string) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Web 进程提前退出：${output()}`)
    try {
      const response = await fetch(`${origin}/`)
      if (response.ok) return
    } catch {}
    await new Promise((resolveWait) => setTimeout(resolveWait, 50))
  }
  throw new Error(`Web 进程未就绪：${output()}`)
}

async function stopApp(child: ReturnType<typeof startApp>['child']) {
  if (child.exitCode !== null) return
  const exited = new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()))
  child.kill('SIGTERM')
  await Promise.race([exited, new Promise<void>((resolveWait) => setTimeout(resolveWait, 5_000))])
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL')
    await exited
  }
}

async function main() {
  const root = mkdtempSync(join(tmpdir(), 'openrigweb-provider-e2e-'))
  const credentialFile = join(root, 'explicit-file-credential-store.json')
  const openai = await startOpenAI()
  const anthropic = await startAnthropic()
  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  const running = startApp(port, root, credentialFile)
  let primaryError: unknown

  try {
    await waitReady(origin, running.child, running.output)
    const client = await new Client(origin).bootstrap()
    const openaiBase = `http://127.0.0.1:${openai.port}/openai/v1`
    const nextBase = `http://127.0.0.1:${openai.port}/openai-next/v1`
    const anthropicBase = `http://127.0.0.1:${anthropic.port}/anthropic/v1`

    const denied = await fetch(`${origin}/api/providers`, {
      method: 'POST',
      headers: {
        cookie: client.cookie,
        origin,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        displayName: 'Denied',
        protocol: 'openai-compatible',
        baseUrl: openaiBase,
        apiKey: OPENAI_KEY,
      }),
    })
    const deniedText = await denied.text()
    client.responses.push(deniedText)
    assert.equal(denied.status, 403)
    assert.equal(deniedText.includes(OPENAI_KEY), false)

    const createdOpenAI = await client.mutate('POST', '/api/providers', {
      displayName: 'Local OpenAI',
      protocol: 'openai-compatible',
      baseUrl: openaiBase,
    })
    assert.equal(createdOpenAI.status, 200)
    assert.equal(createdOpenAI.body.credential.configured, false)
    const openaiId = createdOpenAI.body.id as string
    const savedOpenAI = await client.mutate(
      'PUT',
      `/api/providers/${openaiId}/credential`,
      { apiKey: OPENAI_KEY },
      createdOpenAI.body.revision,
    )
    assert.equal(savedOpenAI.status, 200)
    assert.equal(savedOpenAI.body.credential.configured, true)
    assert.equal(savedOpenAI.text.includes(OPENAI_KEY), false)

    const openaiCatalog = await client.mutate(
      'POST',
      `/api/providers/${openaiId}/models/refresh`,
    )
    assert.equal(openaiCatalog.status, 200)
    assert.deepEqual(
      openaiCatalog.body.models.map((model: { id: string }) => model.id),
      ['openai-beta', 'openai-alpha', 'openai-gamma'],
    )
    assert.equal(openai.stats().pagedRequests, 2)
    assert.equal(openai.stats().generationRequests, 0)

    const manual = await client.mutate(
      'POST',
      `/api/providers/${openaiId}/models`,
      { modelId: 'manual-model' },
      savedOpenAI.body.revision,
    )
    assert.equal(manual.status, 200)
    assert.ok(manual.body.models.some((model: { id: string; source: string }) => model.id === 'manual-model' && model.source === 'manual'))

    const moved = await client.mutate(
      'PATCH',
      `/api/providers/${openaiId}`,
      { revision: savedOpenAI.body.revision, baseUrl: nextBase },
    )
    assert.equal(moved.status, 200)
    const invalidated = await client.read(`/api/providers/${openaiId}/models`)
    assert.deepEqual(
      invalidated.body.models.map((model: { id: string }) => model.id),
      ['manual-model'],
    )
    const nextCatalog = await client.mutate('POST', `/api/providers/${openaiId}/models/refresh`)
    assert.equal(nextCatalog.status, 200)
    assert.deepEqual(
      nextCatalog.body.models.map((model: { id: string }) => model.id),
      ['openai-next-alpha', 'manual-model'],
    )

    const wrongKey = await client.mutate(
      'PUT',
      `/api/providers/${openaiId}/credential`,
      { apiKey: 'sk-e2e-only-wrong-key' },
      moved.body.revision,
    )
    assert.equal(wrongKey.status, 200)
    const authFailure = await client.mutate(
      'POST',
      `/api/providers/${openaiId}/models/refresh`,
    )
    assert.equal(authFailure.status, 401)
    assert.equal(authFailure.body.code, 'auth_failed')
    assert.ok(openai.stats().rejectedAuthRequests >= 1)
    const failedCatalog = await client.read(`/api/providers/${openaiId}/models`)
    assert.equal(failedCatalog.body.lastError.code, 'auth_failed')
    assert.ok(failedCatalog.body.models.some((model: { id: string }) => model.id === 'manual-model'))

    const restoredKey = await client.mutate(
      'PUT',
      `/api/providers/${openaiId}/credential`,
      { apiKey: OPENAI_KEY },
      wrongKey.body.revision,
    )
    assert.equal(restoredKey.status, 200)
    openai.setMode('rate-limited')
    const rateLimited = await client.mutate(
      'POST',
      `/api/providers/${openaiId}/models/refresh`,
    )
    assert.equal(rateLimited.status, 429)
    assert.equal(rateLimited.body.code, 'rate_limited')
    assert.equal(rateLimited.body.retryAfter, 17)
    assert.equal(rateLimited.headers.get('retry-after'), '17')

    openai.setMode('catalog-missing')
    const missingCatalog = await client.mutate(
      'POST',
      `/api/providers/${openaiId}/models/refresh`,
    )
    assert.equal(missingCatalog.status, 400)
    assert.equal(missingCatalog.body.code, 'catalog_unavailable')
    openai.setMode('normal')
    const recovered = await client.mutate(
      'POST',
      `/api/providers/${openaiId}/models/refresh`,
    )
    assert.equal(recovered.status, 200)
    assert.equal(recovered.body.lastError, undefined)

    const modelTest = await client.mutate(
      'POST',
      `/api/providers/${openaiId}/test`,
      { kind: 'model', model: 'openai-next-alpha' },
    )
    assert.equal(modelTest.status, 200)
    assert.equal(modelTest.body.ok, true)
    assert.equal(openai.stats().generationRequests, 1)

    const conflict = await client.mutate('PATCH', `/api/providers/${openaiId}`, {
      revision: moved.body.revision,
      displayName: 'stale',
    })
    assert.equal(conflict.status, 409)
    assert.equal(conflict.body.code, 'conflict')
    assert.equal(conflict.body.revision, restoredKey.body.revision)

    const createdAnthropic = await client.mutate('POST', '/api/providers', {
      displayName: 'Local Anthropic',
      protocol: 'anthropic-compatible',
      baseUrl: anthropicBase,
    })
    assert.equal(createdAnthropic.status, 200)
    const anthropicId = createdAnthropic.body.id as string
    const savedAnthropic = await client.mutate(
      'PUT',
      `/api/providers/${anthropicId}/credential`,
      { apiKey: ANTHROPIC_KEY },
      createdAnthropic.body.revision,
    )
    assert.equal(savedAnthropic.status, 200)
    const anthropicCatalog = await client.mutate(
      'POST',
      `/api/providers/${anthropicId}/models/refresh`,
    )
    assert.equal(anthropicCatalog.status, 200)
    assert.deepEqual(
      anthropicCatalog.body.models.map((model: { id: string }) => model.id),
      ['claude-alpha', 'claude-beta'],
    )
    assert.equal(anthropic.stats().generationRequests, 0)
    const anthropicManual = await client.mutate(
      'POST',
      `/api/providers/${anthropicId}/models`,
      { modelId: 'claude-manual' },
      savedAnthropic.body.revision,
    )
    assert.equal(anthropicManual.status, 200)
    const anthropicModelTest = await client.mutate(
      'POST',
      `/api/providers/${anthropicId}/test`,
      { kind: 'model', model: 'claude-alpha' },
    )
    assert.equal(anthropicModelTest.status, 200)
    assert.equal(anthropicModelTest.body.ok, true)
    assert.equal(anthropic.stats().generationRequests, 1)

    const listed = await client.read('/api/providers')
    assert.equal(listed.body.providers.length, 2)
    assert.equal(listed.text.includes(OPENAI_KEY), false)
    assert.equal(listed.text.includes(ANTHROPIC_KEY), false)
  } catch (error) {
    primaryError = error
  } finally {
    await stopApp(running.child)
    await Promise.all([close(openai.server), close(anthropic.server)])
  }

  try {
    if (primaryError) throw primaryError
    assert.equal(running.output().includes(OPENAI_KEY), false)
    assert.equal(running.output().includes(ANTHROPIC_KEY), false)
    assert.ok(existsSync(credentialFile), '显式文件凭据库未生成')
    const storedCredentials = readFileSync(credentialFile, 'utf8')
    assert.ok(storedCredentials.includes(OPENAI_KEY))
    assert.ok(storedCredentials.includes(ANTHROPIC_KEY))
    if (process.platform !== 'win32') assert.equal(statSync(credentialFile).mode & 0o777, 0o600)

    for (const file of filesUnder(root)) {
      if (file === credentialFile) continue
      const contents = readFileSync(file)
      assert.equal(contents.includes(Buffer.from(OPENAI_KEY)), false, `OpenAI 测试密钥泄露到 ${file}`)
      assert.equal(contents.includes(Buffer.from(ANTHROPIC_KEY)), false, `Anthropic 测试密钥泄露到 ${file}`)
    }
    console.log('Provider E2E 通过：双协议分页、凭据、缓存失效、认证/限流/目录错误与密钥边界均已验证')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

try {
  await main()
} catch (error) {
  console.error(error)
  process.exitCode = 1
}
