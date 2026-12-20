import { execFile } from 'node:child_process'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import {
  accessSync,
  closeSync,
  constants,
  createWriteStream,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { get as httpsGet } from 'node:https'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import type { PlatformPaths } from './platform-paths.ts'
import { resolvePlatformPaths } from './platform-paths.ts'
import { cliEnvironment, safeMessage } from './cli.ts'
import {
  runtimeManifest,
  runtimeManifestHash,
  runtimeRevision,
  runtimeTarget,
  supportsManagedInstall,
  type RuntimeManifest,
} from './runtime-manifest.ts'

const call = promisify(execFile)
const probeTimeout = 5000
const installTimeout = 10 * 60 * 1000
const lockTimeout = 30 * 60 * 1000
const staleLockGrace = 60 * 1000
const smallFileLimit = 1024 * 1024

export type RuntimeSource = 'explicit' | 'managed' | 'path'
export type RuntimeState = 'ready' | 'missing' | 'damaged' | 'unsupported'

export interface ParsedRuntimeVersion {
  major: number
  minor: number
  patch: number
  prerelease: string
  normalized: string
}
export interface RuntimeCandidate {
  source: RuntimeSource | 'none'
  state: RuntimeState
  requestedPath?: string
  executable?: string
  version?: string
  rawVersion?: string
  revision?: string
  generation?: string
  manifestMatch?: boolean
  message: string
}
export interface RuntimeInspection {
  target: string
  manifestVersion: string
  preferred?: RuntimeCandidate
  explicit?: RuntimeCandidate
  managed?: RuntimeCandidate
  path: RuntimeCandidate[]
  state: RuntimeState
  message: string
}
export interface InstallResult {
  installed: boolean
  reused: boolean
  source: RuntimeSource | 'none'
  candidate?: RuntimeCandidate
  revision?: string
}

interface InstallPointer {
  schemaVersion: 1
  revision: string
  generation: string
  target: string
  packageName: string
  openRigVersion: string
  integrity: string
  manifestHash: string
  executable: string
  installedAt: string
}

export interface DownloadRequest {
  url: string
  destination: string
  maxBytes: number
  allowedHosts: readonly string[]
  timeoutMs?: number
}

export interface PackageInstallRequest {
  tarballPath: string
  stagingDir: string
  manifest: RuntimeManifest
}

export interface InstallManagerOptions {
  paths?: PlatformPaths
  env?: NodeJS.ProcessEnv
  manifest?: RuntimeManifest
  probeVersion?: (executable: string, manifest: RuntimeManifest) => Promise<string>
  download?: (request: DownloadRequest) => Promise<void>
  installPackage?: (request: PackageInstallRequest) => Promise<void>
  now?: () => number
  sleep?: (milliseconds: number) => Promise<void>
  lockTimeoutMs?: number
  random?: () => string
}

function normalizedPath(paths: PlatformPaths, value: string) {
  return paths.pathApi.normalize(value)
}

function inside(root: string, child: string, paths: PlatformPaths) {
  const relative = paths.pathApi.relative(root, child)
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith('..' + paths.pathApi.sep) &&
    !paths.pathApi.isAbsolute(relative)
  )
}

function safeRevision(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)
}

function safeGeneration(value: unknown): value is string {
  return typeof value === 'string' && /^gen-[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)
}

function safeRelativePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 512 &&
    !/[\x00-\x1f]/.test(value) &&
    !value.startsWith('/') &&
    !value.startsWith('\\') &&
    !/^[A-Za-z]:/.test(value) &&
    value.split(/[\\/]+/).every((part) => part !== '' && part !== '.' && part !== '..')
  )
}

function errorCode(error: unknown) {
  return error && typeof error === 'object' && 'code' in error
    ? String((error as { code?: unknown }).code)
    : ''
}

export function parseRuntimeVersion(output: string): ParsedRuntimeVersion | undefined {
  const match = /\b(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(output)
  if (!match) return undefined
  const major = Number(match[1]),
    minor = Number(match[2]),
    patch = Number(match[3]),
    prerelease = match[4] ?? ''
  if (![major, minor, patch].every(Number.isSafeInteger)) return undefined
  return {
    major,
    minor,
    patch,
    prerelease,
    normalized: `${major}.${minor}.${patch}${prerelease ? '-' + prerelease : ''}`,
  }
}

export function compareRuntimeVersions(left: ParsedRuntimeVersion, right: ParsedRuntimeVersion) {
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1
  }
  if (left.prerelease === right.prerelease) return 0
  if (!left.prerelease) return 1
  if (!right.prerelease) return -1
  return left.prerelease.localeCompare(right.prerelease, 'en', { numeric: true })
}

function assertDownloadUrl(raw: string, allowedHosts: readonly string[]) {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('下载地址无效')
  }
  if (url.protocol !== 'https:' || url.username || url.password)
    throw new Error('安装包只允许从无凭据的 HTTPS 地址下载')
  if (!allowedHosts.includes(url.hostname)) throw new Error('安装包下载来源不在信任列表中')
  return url
}

async function download(
  input: string,
  request: Omit<DownloadRequest, 'url'> & { allowedHosts: readonly string[] },
  redirects = 0,
): Promise<void> {
  const url = assertDownloadUrl(input, request.allowedHosts)
  await new Promise<void>((resolve, reject) => {
    const req = httpsGet(url, (response) => {
      const status = response.statusCode ?? 0
      if ([301, 302, 303, 307, 308].includes(status)) {
        response.resume()
        if (redirects >= 3) return reject(new Error('安装包下载重定向次数过多'))
        const location = response.headers.location
        if (!location) return reject(new Error('安装包下载缺少重定向地址'))
        let next: string
        try {
          next = new URL(location, url).toString()
        } catch {
          return reject(new Error('安装包下载重定向地址无效'))
        }
        void download(next, request, redirects + 1).then(resolve, reject)
        return
      }
      if (status !== 200) {
        response.resume()
        return reject(new Error(`安装包下载失败（HTTP ${status}）`))
      }
      const declared = Number(response.headers['content-length'])
      if (Number.isFinite(declared) && declared > request.maxBytes) {
        response.destroy()
        return reject(new Error('安装包超过允许的大小'))
      }
      let received = 0
      const limit = new Transform({
        transform(chunk: Buffer, _, callback) {
          received += chunk.length
          if (received > request.maxBytes) callback(new Error('安装包超过允许的大小'))
          else callback(null, chunk)
        },
      })
      void pipeline(response, limit, createWriteStream(request.destination, { mode: 0o600 })).then(
        resolve,
        reject,
      )
    })
    req.setTimeout(request.timeoutMs ?? 120000, () =>
      req.destroy(new Error('安装包下载超时')),
    )
    req.once('error', reject)
  })
}

export async function downloadFile(request: DownloadRequest) {
  assertDownloadUrl(request.url, request.allowedHosts)
  mkdirSync(resolveParent(request.destination), { recursive: true, mode: 0o700 })
  try {
    await download(request.url, request)
  } catch (error) {
    rmSync(request.destination, { force: true })
    throw error
  }
}

function resolveParent(path: string) {
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return slash > 0 ? path.slice(0, slash) : '.'
}

export function verifyDownloadedFile(
  file: string,
  integrity: string,
  maxBytes: number,
) {
  const expected = /^sha512-([A-Za-z0-9+/]+={0,2})$/.exec(integrity)
  if (!expected || !Number.isFinite(maxBytes) || maxBytes <= 0)
    throw new Error('运行时清单中的校验值无效')
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile()) throw new Error('下载的 OpenRig 安装包不是普通文件')
  if (stat.size > maxBytes) throw new Error('OpenRig 安装包超过允许的大小')
  const digest = createHash('sha512').update(readFileSync(file)).digest('base64')
  const actualBuffer = Buffer.from(digest)
  const expectedBuffer = Buffer.from(expected[1])
  if (
    actualBuffer.length !== expectedBuffer.length ||
    !timingSafeEqual(actualBuffer, expectedBuffer)
  )
    throw new Error('OpenRig 安装包完整性校验失败')
}

function execute(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeout: number,
) {
  return call(command, args, {
    cwd,
    env,
    timeout,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  })
}

function npmOnPath(paths: PlatformPaths, env: NodeJS.ProcessEnv) {
  const names = paths.platform === 'win32' ? ['npm.cmd', 'npm'] : ['npm']
  return (env.PATH ?? '')
    .split(paths.pathApi.delimiter)
    .filter((entry) => entry && paths.pathApi.isAbsolute(entry))
    .flatMap((entry) => names.map((name) => paths.pathApi.join(entry, name)))
    .find((candidate) => {
      try {
        if (!statSync(candidate).isFile()) return false
        accessSync(candidate, constants.X_OK)
        return true
      } catch {
        return false
      }
    })
}

function npmCliFromPath(candidate: string, paths: PlatformPaths) {
  let resolved = candidate
  try {
    resolved = realpathSync(candidate)
  } catch {
    return undefined
  }
  if (paths.pathApi.basename(resolved) === 'npm-cli.js') return resolved
  const adjacent = [
    paths.pathApi.join(paths.pathApi.dirname(candidate), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    paths.pathApi.join(paths.pathApi.dirname(candidate), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ]
  return adjacent.find((file) => existsSync(file) && statSync(file).isFile())
}

function npmCommand(paths: PlatformPaths, env: NodeJS.ProcessEnv) {
  const execPath = env.npm_execpath
  if (execPath && paths.pathApi.isAbsolute(execPath) && existsSync(execPath)) {
    const cli = npmCliFromPath(execPath, paths)
    if (cli) return { command: process.execPath, args: [cli] }
  }
  const npm = npmOnPath(paths, env)
  if (npm) {
    const cli = npmCliFromPath(npm, paths)
    if (cli) return { command: process.execPath, args: [cli] }
  }
  throw new Error('找不到可由 Node 安全执行的 npm 入口，无法安装受管 OpenRig')
}

export async function installOpenRigPackage(
  request: PackageInstallRequest,
  paths: PlatformPaths,
  env: NodeJS.ProcessEnv,
) {
  const npm = npmCommand(paths, env)
  const relative = paths.pathApi
    .relative(request.stagingDir, request.tarballPath)
    .split(paths.pathApi.sep)
    .join('/')
  const npmEnv = {
    ...env,
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
    npm_config_cache: paths.pathApi.join(paths.cache, 'npm'),
  }
  try {
    await execute(
      npm.command,
      [
        ...npm.args,
        'install',
        '--prefix',
        request.stagingDir,
        '--save-exact',
        '--package-lock=true',
        '--no-audit',
        '--no-fund',
        'file:' + relative,
      ],
      request.stagingDir,
      npmEnv,
      installTimeout,
    )
  } catch (error) {
    const e = error as { code?: string; killed?: boolean }
    throw new Error(
      e.killed
        ? 'npm 安装 OpenRig 超时，请稍后重试'
        : `npm 安装 OpenRig 失败${e.code ? `（${safeMessage(e.code)}）` : ''}`,
    )
  }
}

function readJson(file: string): { kind: 'missing' | 'invalid' | 'ok'; value?: unknown } {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return { kind: 'missing' }
  if (!stat.isFile() || stat.size > smallFileLimit) return { kind: 'invalid' }
  try {
    return { kind: 'ok', value: JSON.parse(readFileSync(file, 'utf8')) }
  } catch {
    return { kind: 'invalid' }
  }
}

function pointerFrom(value: unknown): InstallPointer | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const pointer = value as Record<string, unknown>
  if (
    pointer.schemaVersion !== 1 ||
    !safeRevision(pointer.revision) ||
    !safeGeneration(pointer.generation) ||
    typeof pointer.target !== 'string' ||
    typeof pointer.packageName !== 'string' ||
    typeof pointer.openRigVersion !== 'string' ||
    typeof pointer.integrity !== 'string' ||
    typeof pointer.manifestHash !== 'string' ||
    !safeRelativePath(pointer.executable) ||
    typeof pointer.installedAt !== 'string'
  )
    return undefined
  return pointer as unknown as InstallPointer
}

function executableName(paths: PlatformPaths, manifest: RuntimeManifest) {
  return paths.platform === 'win32' ? manifest.openRig.executable + '.exe' : manifest.openRig.executable
}

function executableRelativePath(paths: PlatformPaths, manifest: RuntimeManifest) {
  return `node_modules/.bin/${executableName(paths, manifest)}`
}

function failure(source: RuntimeSource, requestedPath: string, message: string): RuntimeCandidate {
  return { source, state: 'damaged', requestedPath, message }
}

export class InstallManager {
  readonly paths: PlatformPaths
  readonly env: NodeJS.ProcessEnv
  readonly manifest: RuntimeManifest
  private readonly probeVersion: NonNullable<InstallManagerOptions['probeVersion']>
  private readonly downloader: NonNullable<InstallManagerOptions['download']>
  private readonly installer: NonNullable<InstallManagerOptions['installPackage']>
  private readonly now: () => number
  private readonly sleep: (milliseconds: number) => Promise<void>
  private readonly lockTimeoutMs: number
  private readonly random: () => string
  private pendingInstall?: Promise<InstallResult>

  constructor(options: InstallManagerOptions = {}) {
    this.paths = options.paths ?? resolvePlatformPaths()
    this.env = options.env ?? process.env
    this.manifest = options.manifest ?? runtimeManifest
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
    this.lockTimeoutMs = options.lockTimeoutMs ?? lockTimeout
    this.random = options.random ?? randomUUID
    this.probeVersion =
      options.probeVersion ??
      (async (executable) => {
        const result = await execute(
          executable,
          ['--version'],
          this.paths.home,
          cliEnvironment(this.paths, executable, this.paths.openRigHome, this.env),
          probeTimeout,
        )
        return String(result.stdout).trim()
      })
    this.downloader = options.download ?? downloadFile
    this.installer =
      options.installPackage ??
      ((request) => installOpenRigPackage(request, this.paths, this.env))
  }

  get target() {
    return runtimeTarget(this.paths)
  }

  get manifestHash() {
    return runtimeManifestHash(this.manifest)
  }

  private pointerPath() {
    return this.paths.pathApi.join(this.paths.tools, 'install.json')
  }

  private revisionsRoot() {
    return this.paths.pathApi.join(this.paths.tools, 'revisions')
  }

  private stagingRoot() {
    return this.paths.pathApi.join(this.paths.tools, '.staging')
  }

  private async probe(
    source: RuntimeSource,
    requestedPath: string,
  ): Promise<RuntimeCandidate> {
    let real: string
    try {
      if (!this.paths.pathApi.isAbsolute(requestedPath))
        return failure(source, requestedPath, '可执行文件路径不是绝对路径')
      const stat = statSync(requestedPath)
      if (!stat.isFile()) return failure(source, requestedPath, 'OpenRig 路径不是普通文件')
      accessSync(requestedPath, constants.X_OK)
      real = realpathSync(requestedPath)
    } catch {
      return failure(source, requestedPath, 'OpenRig 不存在、不可执行或符号链接无效')
    }
    let raw: string
    try {
      raw = await this.probeVersion(real, this.manifest)
    } catch {
      return failure(source, requestedPath, '无法运行 rig --version，安装可能已损坏')
    }
    const version = parseRuntimeVersion(raw)
    if (!version) return failure(source, requestedPath, 'rig --version 未返回有效版本')
    const minimum = parseRuntimeVersion(this.manifest.openRig.minimumVersion)
    if (!minimum || compareRuntimeVersions(version, minimum) < 0)
      return {
        source,
        state: 'damaged',
        requestedPath,
        executable: real,
        version: version.normalized,
        rawVersion: raw,
        message: `OpenRig ${version.normalized} 低于最低版本 ${this.manifest.openRig.minimumVersion}`,
      }
    return {
      source,
      state: 'ready',
      requestedPath,
      executable: real,
      version: version.normalized,
      rawVersion: raw,
      manifestMatch: version.normalized === this.manifest.openRig.version,
      message:
        version.normalized === this.manifest.openRig.version
          ? `OpenRig ${version.normalized} 可用`
          : `OpenRig ${version.normalized} 可用；运行时清单固定为 ${this.manifest.openRig.version}`,
    }
  }

  private async inspectManaged(): Promise<RuntimeCandidate> {
    const pointerFile = this.pointerPath()
    const loaded = readJson(pointerFile)
    if (loaded.kind === 'missing')
      return {
        source: 'managed',
        state: 'missing',
        message: '尚未安装受管 OpenRig',
      }
    const pointer = loaded.kind === 'ok' ? pointerFrom(loaded.value) : undefined
    if (!pointer)
      return failure('managed', pointerFile, '受管 OpenRig 安装记录无效或已损坏')
    if (pointer.target !== this.target)
      return failure('managed', pointerFile, '受管 OpenRig 不是为当前平台和架构安装的')
    if (pointer.packageName !== this.manifest.openRig.packageName)
      return failure('managed', pointerFile, '受管 OpenRig 的包名与运行时清单不一致')
    if (
      pointer.executable.includes('..') ||
      this.paths.pathApi.isAbsolute(pointer.executable) ||
      /[\x00-\x1f]/.test(pointer.executable)
    )
      return failure('managed', pointerFile, '受管 OpenRig 可执行文件记录超出安装目录')
    const revisionsRoot = normalizedPath(this.paths, this.revisionsRoot())
    const revisionRequested = normalizedPath(
      this.paths,
      this.paths.pathApi.join(revisionsRoot, pointer.revision),
    )
    if (!inside(revisionsRoot, revisionRequested, this.paths))
      return failure('managed', pointerFile, '受管 OpenRig 修订目录无效')
    let revisionsReal: string
    let revisionRoot: string
    let generationRoot: string
    try {
      const revisionsStat = lstatSync(revisionsRoot)
      if (!revisionsStat.isDirectory() || revisionsStat.isSymbolicLink())
        return failure('managed', pointerFile, '受管 OpenRig 工具目录不是普通目录')
      revisionsReal = realpathSync(revisionsRoot)
      const revisionStat = lstatSync(revisionRequested)
      if (!revisionStat.isDirectory() || revisionStat.isSymbolicLink())
        return failure('managed', pointerFile, '受管 OpenRig 修订目录不是普通目录')
      revisionRoot = realpathSync(revisionRequested)
      if (!inside(revisionsReal, revisionRoot, this.paths))
        return failure('managed', pointerFile, '受管 OpenRig 修订目录解析到工具目录之外')
      const generationRequested = normalizedPath(
        this.paths,
        this.paths.pathApi.join(revisionRoot, pointer.generation),
      )
      if (!inside(revisionRoot, generationRequested, this.paths))
        return failure('managed', pointerFile, '受管 OpenRig generation 目录无效')
      const generationStat = lstatSync(generationRequested)
      if (!generationStat.isDirectory() || generationStat.isSymbolicLink())
        return failure('managed', pointerFile, '受管 OpenRig generation 目录不是普通目录')
      generationRoot = realpathSync(generationRequested)
      if (!inside(revisionRoot, generationRoot, this.paths))
        return failure('managed', pointerFile, '受管 OpenRig generation 目录解析到修订目录之外')
    } catch {
      return failure('managed', pointerFile, '受管 OpenRig 安装目录缺失或链接已损坏')
    }
    const requested = normalizedPath(
      this.paths,
      this.paths.pathApi.join(generationRoot, pointer.executable),
    )
    if (!inside(generationRoot, requested, this.paths))
      return failure('managed', pointerFile, '受管 OpenRig 可执行文件记录超出 generation 目录')
    let real: string
    try {
      real = realpathSync(requested)
    } catch {
      return failure('managed', requested, '受管 OpenRig 文件缺失或链接已损坏')
    }
    if (!inside(generationRoot, real, this.paths))
      return failure('managed', requested, '受管 OpenRig 可执行文件链接指向 generation 目录之外')
    const packageFile = this.paths.pathApi.join(
      generationRoot,
      'node_modules',
      '@openrig',
      'cli',
      'package.json',
    )
    const packageRecord = readJson(packageFile)
    const packageJson =
      packageRecord.kind === 'ok' &&
      packageRecord.value &&
      typeof packageRecord.value === 'object'
        ? (packageRecord.value as Record<string, unknown>)
        : undefined
    if (
      !packageJson ||
      packageJson.name !== this.manifest.openRig.packageName ||
      packageJson.version !== pointer.openRigVersion
    )
      return failure('managed', generationRoot, '受管 OpenRig 包文件缺失或版本记录不一致')
    const candidate = await this.probe('managed', requested)
    if (candidate.state !== 'ready') return candidate
    if (candidate.version !== pointer.openRigVersion)
      return {
        ...candidate,
        state: 'damaged',
        message: `受管 OpenRig 实际版本 ${candidate.version} 与安装记录 ${pointer.openRigVersion} 不一致`,
      }
    const match =
      pointer.openRigVersion === this.manifest.openRig.version &&
      pointer.integrity === this.manifest.openRig.integrity &&
      pointer.manifestHash === this.manifestHash
    return {
      ...candidate,
      revision: pointer.revision,
      generation: pointer.generation,
      manifestMatch: match,
      message: match ? candidate.message : `${candidate.message}，但当前受管修订需要更新`,
    }
  }

  async inspect(): Promise<RuntimeInspection> {
    const explicitPath = this.env.RIG_BIN
    const explicit = explicitPath ? await this.probe('explicit', explicitPath) : undefined
    const managed = await this.inspectManaged()
    const pathCandidates: RuntimeCandidate[] = []

    if (!explicit) {
      const seen = new Set<string>()
      for (const entry of (this.env.PATH ?? '').split(this.paths.pathApi.delimiter)) {
        if (!entry || !this.paths.pathApi.isAbsolute(entry)) continue
        const candidate = normalizedPath(this.paths, this.paths.pathApi.join(entry, executableName(this.paths, this.manifest)))
        if (seen.has(candidate) || !existsSync(candidate)) continue
        seen.add(candidate)
        pathCandidates.push(await this.probe('path', candidate))
        if (pathCandidates.at(-1)?.state === 'ready') break
      }
    }

    const preferred =
      explicit?.state === 'ready'
        ? explicit
        : explicit
          ? undefined
          : managed.state === 'ready'
            ? managed
            : pathCandidates.find((candidate) => candidate.state === 'ready')
    const state: RuntimeState = preferred
      ? 'ready'
      : explicit?.state === 'damaged'
        ? 'damaged'
        : managed.state === 'damaged'
          ? 'damaged'
          : 'missing'
    return {
      target: this.target,
      manifestVersion: this.manifest.openRig.version,
      preferred,
      explicit,
      managed,
      path: pathCandidates,
      state,
      message: preferred?.message ?? explicit?.message ?? (managed.state === 'damaged' ? managed.message : '未找到可用的 OpenRig CLI'),
    }
  }

  private async acquireLock(): Promise<() => void> {
    const locks = this.paths.pathApi.join(this.paths.tools, '.locks')
    const lockDir = this.paths.pathApi.join(locks, 'install.lock')
    mkdirSync(locks, { recursive: true, mode: 0o700 })
    const token = this.random()
    const deadline = this.now() + this.lockTimeoutMs
    while (true) {
      try {
        mkdirSync(lockDir, { mode: 0o700 })
        writeFileSync(
          this.paths.pathApi.join(lockDir, 'owner.json'),
          JSON.stringify({ pid: process.pid, createdAt: this.now(), token }),
          { mode: 0o600 },
        )
        return () => {
          try {
            const owner = readJson(this.paths.pathApi.join(lockDir, 'owner.json'))
            const saved = owner.kind === 'ok' ? (owner.value as { token?: unknown }) : undefined
            if (saved?.token === token) rmSync(lockDir, { recursive: true, force: true })
          } catch {}
        }
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') throw new Error('无法创建 OpenRig 安装锁')
        const ownerFile = this.paths.pathApi.join(lockDir, 'owner.json')
        const owner = readJson(ownerFile)
        const value =
          owner.kind === 'ok' && owner.value && typeof owner.value === 'object'
            ? (owner.value as { pid?: unknown; createdAt?: unknown })
            : undefined
        const age =
          typeof value?.createdAt === 'number' && Number.isFinite(value.createdAt)
            ? this.now() - value.createdAt
            : staleLockGrace
        let alive = true
        if (typeof value?.pid === 'number' && Number.isSafeInteger(value.pid) && value.pid > 0) {
          try {
            process.kill(value.pid, 0)
          } catch (killError) {
            alive = errorCode(killError) === 'EPERM'
          }
        } else {
          alive = age < staleLockGrace
        }
        if (age >= staleLockGrace && !alive) {
          try {
            renameSync(lockDir, lockDir + '.stale-' + this.random())
          } catch {}
          continue
        }
        if (this.now() >= deadline) throw new Error('等待其他 OpenRig 安装超时，请稍后重试')
        await this.sleep(50)
      }
    }
  }

  private cleanIncompleteInstallations() {
    const root = this.stagingRoot()
    let entries: string[] = []
    try {
      const stat = lstatSync(root)
      if (stat.isDirectory() && !stat.isSymbolicLink())
        entries = readdirSync(root, { withFileTypes: true }).map((entry) => entry.name)
    } catch {}
    for (const name of entries) {
      if (!name.startsWith('install-') && !name.startsWith('corrupt-')) continue
      const target = this.paths.pathApi.join(root, name)
      if (!inside(root, target, this.paths)) continue
      try {
        const stat = lstatSync(target)
        if (stat.isSymbolicLink()) rmSync(target, { force: true })
        else rmSync(target, { recursive: true, force: true })
      } catch {}
    }
  }

  private writeAtomic(file: string, value: unknown) {
    const temp = `${file}.${this.random()}.tmp`
    try {
      writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
      const fd = openSync(temp, 'r')
      try {
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      renameSync(temp, file)
    } catch (error) {
      rmSync(temp, { force: true })
      throw error
    }
  }

  private packageVersion(root: string) {
    const packageFile = this.paths.pathApi.join(
      root,
      'node_modules',
      '@openrig',
      'cli',
      'package.json',
    )
    const record = readJson(packageFile)
    const value =
      record.kind === 'ok' && record.value && typeof record.value === 'object'
        ? (record.value as Record<string, unknown>)
        : undefined
    return value?.name === this.manifest.openRig.packageName &&
      value.version === this.manifest.openRig.version
      ? value
      : undefined
  }

  private randomFragment() {
    const fragment = this.random().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 120)
    if (!fragment) throw new Error('无法生成受管 OpenRig 安装标识')
    return fragment
  }

  private async stageInstall(
    revision: string,
    generation: string,
    pointer: Omit<InstallPointer, 'installedAt'>,
  ) {
    const root = this.paths.pathApi.join(
      this.stagingRoot(),
      `install-${revision}-${this.randomFragment()}`,
    )
    const vendor = this.paths.pathApi.join(root, 'vendor')
    const tarball = this.paths.pathApi.join(vendor, `openrig-${this.manifest.openRig.version}.tgz`)
    mkdirSync(vendor, { recursive: true, mode: 0o700 })
    try {
      writeFileSync(
        this.paths.pathApi.join(root, 'package.json'),
        JSON.stringify(
          {
            name: 'openrigweb-managed-openrig',
            private: true,
            version: '1.0.0',
          },
          null,
          2,
        ) + '\n',
        { mode: 0o600 },
      )
      await this.downloader({
        url: this.manifest.openRig.tarballUrl,
        destination: tarball,
        maxBytes: this.manifest.openRig.maxDownloadBytes,
        allowedHosts: this.manifest.openRig.allowedDownloadHosts,
      })
      verifyDownloadedFile(
        tarball,
        this.manifest.openRig.integrity,
        this.manifest.openRig.maxDownloadBytes,
      )
      await this.installer({ tarballPath: tarball, stagingDir: root, manifest: this.manifest })
      verifyDownloadedFile(
        tarball,
        this.manifest.openRig.integrity,
        this.manifest.openRig.maxDownloadBytes,
      )
      if (!this.packageVersion(root))
        throw new Error('OpenRig 安装结果缺少预期的包或版本')
      const requested = this.paths.pathApi.join(
        root,
        'node_modules',
        '.bin',
        executableName(this.paths, this.manifest),
      )
      const real = realpathSync(requested)
      const rootReal = realpathSync(root)
      if (!inside(rootReal, real, this.paths))
        throw new Error('OpenRig 安装后的可执行文件链接超出修订目录')
      const raw = await this.probeVersion(real, this.manifest)
      const version = parseRuntimeVersion(raw)
      if (!version || version.normalized !== this.manifest.openRig.version)
        throw new Error(`安装后的 OpenRig 版本不是清单固定的 ${this.manifest.openRig.version}`)
      this.writeAtomic(this.paths.pathApi.join(root, 'openrigweb-install.json'), {
        ...pointer,
        generation,
      })
      return root
    } catch (error) {
      rmSync(root, { recursive: true, force: true })
      throw error
    }
  }

  private async doInstallManaged(): Promise<InstallResult> {
    if (!supportsManagedInstall(this.manifest, this.paths))
      throw new Error(`暂不支持在当前目标 ${this.target} 自动安装 OpenRig`)
    const release = await this.acquireLock()
    try {
      const current = await this.inspectManaged()
      if (current.state === 'ready' && current.manifestMatch && current.revision) {
        return { installed: false, reused: true, source: 'managed', candidate: current, revision: current.revision }
      }
      this.cleanIncompleteInstallations()
      mkdirSync(this.revisionsRoot(), { recursive: true, mode: 0o700 })
      mkdirSync(this.stagingRoot(), { recursive: true, mode: 0o700 })
      const hash = this.manifestHash
      const revision = runtimeRevision(this.manifest, this.target, hash)
      const revisionRoot = this.paths.pathApi.join(this.revisionsRoot(), revision)
      let generation: string
      let final: string
      do {
        generation = `gen-${this.randomFragment()}`
        final = this.paths.pathApi.join(revisionRoot, generation)
      } while (existsSync(final))
      const pointer: Omit<InstallPointer, 'installedAt'> = {
        schemaVersion: 1,
        revision,
        generation,
        target: this.target,
        packageName: this.manifest.openRig.packageName,
        openRigVersion: this.manifest.openRig.version,
        integrity: this.manifest.openRig.integrity,
        manifestHash: hash,
        executable: executableRelativePath(this.paths, this.manifest),
      }
      const staging = await this.stageInstall(revision, generation, pointer)
      mkdirSync(revisionRoot, { recursive: true, mode: 0o700 })
      try {
        renameSync(staging, final)
      } catch (error) {
        rmSync(staging, { recursive: true, force: true })
        throw error
      }
      const completed: InstallPointer = { ...pointer, installedAt: new Date(this.now()).toISOString() }
      this.writeAtomic(this.pointerPath(), completed)
      const installed = await this.inspectManaged()
      if (installed.state !== 'ready')
        throw new Error('OpenRig 已写入，但安装后校验未通过')
      return { installed: true, reused: false, source: 'managed', candidate: installed, revision }
    } finally {
      release()
    }
  }

  installManaged(): Promise<InstallResult> {
    if (this.pendingInstall) return this.pendingInstall
    const pending = this.doInstallManaged()
    this.pendingInstall = pending
    const clear = () => {
      if (this.pendingInstall === pending) this.pendingInstall = undefined
    }
    void pending.then(clear, clear)
    return pending
  }

  async ensureAvailable(): Promise<InstallResult> {
    const inspection = await this.inspect()
    if (
      inspection.preferred?.state === 'ready' &&
      (inspection.preferred.source !== 'managed' || inspection.preferred.manifestMatch !== false)
    )
      return {
        installed: false,
        reused: true,
        source: inspection.preferred.source,
        candidate: inspection.preferred,
        revision: inspection.preferred.revision,
      }
    if (inspection.explicit?.state === 'damaged')
      throw new Error(`RIG_BIN 不可用：${inspection.explicit.message}。不会自动回退或覆盖该路径`)
    return this.installManaged()
  }
}

