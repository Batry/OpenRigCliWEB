import { execFile } from 'node:child_process'
import { accessSync, constants, existsSync, statSync } from 'node:fs'
import type { PathApi } from './platform-paths.ts'
import { promisify } from 'node:util'
import type { DoctorCheck, DoctorReport, DoctorStatus, Monitor } from '../shared/types.ts'
import type { ProviderDiagnostics } from '../shared/providers.ts'
import { safeMessage } from './cli.ts'
import {
  compareRuntimeVersions,
  parseRuntimeVersion,
  type InstallManager,
  type RuntimeCandidate,
} from './install-manager.ts'
import { supportsManagedInstall } from './runtime-manifest.ts'

const call = promisify(execFile)

export interface DoctorOptions {
  manager: InstallManager
  monitor: () => Promise<Monitor>
  probeRuntime?: () => Promise<string[]>
  probeTool?: (command: string) => Promise<string>
  writable?: (path: string) => boolean
  nodeVersion?: string
  now?: () => Date
  providerDiagnostics?: () => Promise<ProviderDiagnostics>
}

function parseToolVersion(output: string) {
  const match = /\b(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?/.exec(output)
  if (!match) return undefined
  const value = {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3] ?? 0),
    prerelease: match[4] ?? '',
    normalized: '',
  }
  value.normalized = `${value.major}.${value.minor}.${value.patch}`
  return value
}

async function commandVersion(command: string) {
  const result = await call(command, ['--version'], {
    timeout: 4000,
    maxBuffer: 256 * 1024,
    env: process.env,
  })
  return `${result.stdout}\n${result.stderr}`.trim()
}

// Diagnostics must never create directories. A missing directory is writable
// when its nearest existing ancestor is a writable directory.
function targetWritable(path: string, pathApi: PathApi) {
  let current = pathApi.normalize(path)
  while (true) {
    if (existsSync(current)) {
      try {
        if (!statSync(current).isDirectory()) return false
        accessSync(current, constants.W_OK)
        return true
      } catch {
        return false
      }
    }
    const parent = pathApi.dirname(current)
    if (parent === current) return false
    current = parent
  }
}

function sourceLabel(candidate: RuntimeCandidate) {
  if (candidate.source === 'explicit') return '显式 RIG_BIN'
  if (candidate.source === 'managed') return '受管安装'
  if (candidate.source === 'path') return 'PATH'
  return '未知来源'
}

function runtimeDetail(candidate: RuntimeCandidate) {
  return [
    candidate.version ? `版本 ${candidate.version}` : '',
    candidate.executable ? candidate.executable : '',
    sourceLabel(candidate),
  ]
    .filter(Boolean)
    .join(' · ')
}

function openRigCheck(manager: InstallManager, inspection: Awaited<ReturnType<InstallManager['inspect']>>) {
  const targetSupported = supportsManagedInstall(manager.manifest, manager.paths)
  const explicitDamaged = inspection.explicit?.state === 'damaged'
  if (inspection.preferred) {
    const candidate = inspection.preferred
    return {
      id: 'openrig',
      area: '安装',
      status: candidate.manifestMatch === false ? 'warning' : 'ok',
      message: candidate.message,
      detail: runtimeDetail(candidate),
    } satisfies DoctorCheck
  }
  const canInstall = targetSupported && !explicitDamaged
  return {
    id: 'openrig',
    area: '安装',
    status: 'blocked',
    message: explicitDamaged
      ? `RIG_BIN 不可用：${inspection.explicit?.message || '路径校验失败'}`
      : inspection.state === 'damaged'
        ? inspection.managed?.message || '受管 OpenRig 安装已损坏'
        : targetSupported
          ? '未找到可用的 OpenRig CLI'
          : `当前平台 ${inspection.target} 不支持受管自动安装`,
    ...(canInstall ? { actionId: 'install-openrig' } : {}),
  } satisfies DoctorCheck
}

function monitorCheck(monitor: Monitor): DoctorCheck {
  const status: DoctorStatus =
    monitor.state === 'running'
      ? 'ok'
      : monitor.state === 'unauthorized' || monitor.state === 'unavailable'
        ? 'blocked'
        : 'warning'
  return {
    id: 'daemon',
    area: 'Daemon',
    status,
    message: monitor.message || (monitor.state === 'running' ? 'OpenRig 服务正常' : '需要检查 OpenRig 服务'),
    detail: [monitor.endpoint, monitor.version].filter(Boolean).join(' · ') || undefined,
  }
}

async function toolChecks(options: DoctorOptions, manifest: InstallManager['manifest']): Promise<DoctorCheck[]> {
  const probe = options.probeTool ?? commandVersion
  return Promise.all(
    manifest.tools.map(async (tool): Promise<DoctorCheck> => {
      const base = { id: `tool-${tool.id}`, area: '工具' }
      try {
        const output = await probe(tool.command)
        const actual = parseToolVersion(output)
        const minimum = parseToolVersion(tool.minimumVersion)
        if (!actual || !minimum)
          return { ...base, status: 'blocked', message: `${tool.id} 未返回可识别的版本`, detail: output.slice(0, 200) }
        if (compareRuntimeVersions(actual, minimum) < 0)
          return {
            ...base,
            status: 'blocked',
            message: `${tool.id} ${actual.normalized} 低于最低版本 ${tool.minimumVersion}`,
            detail: tool.command,
          }
        return {
          ...base,
          status: 'ok',
          message: `${tool.id} ${actual.normalized} 可用`,
          detail: tool.command,
        }
      } catch (error) {
        return {
          ...base,
          status: tool.required ? 'blocked' : 'warning',
          message: `未找到可用的 ${tool.id}`,
          detail: safeMessage(error),
        }
      }
    }),
  )
}

function providerChecks(diagnostics: ProviderDiagnostics): DoctorCheck[] {
  const store = diagnostics.credentialStore
  const storeDetail = `${store.available ? '可用' : '不可用'} · ${
    store.secure ? '系统安全存储' : '较弱文件保护'
  } · ${store.message}`
  const providerStatus: DoctorStatus =
    diagnostics.providerCount === 0
      ? 'unknown'
      : !store.available
        ? 'warning'
        : diagnostics.missingCredentialCount > 0
          ? 'warning'
          : 'ok'
  const providerMessage =
    diagnostics.providerCount === 0
      ? '尚未配置自定义供应商'
      : !store.available
        ? '供应商凭据库不可用'
        : diagnostics.missingCredentialCount > 0
          ? `${diagnostics.missingCredentialCount} 个供应商尚未配置 API Key`
          : `${diagnostics.providerCount} 个供应商均已配置 API Key`

  const catalogStatus: DoctorStatus =
    diagnostics.providerCount === 0
      ? 'unknown'
      : diagnostics.catalogCount === 0 || diagnostics.staleCatalogCount > 0 || diagnostics.lastError
        ? 'warning'
        : 'ok'
  const catalogMessage =
    diagnostics.providerCount === 0
      ? '配置供应商后可获取模型目录'
      : diagnostics.catalogCount === 0
        ? '尚未获取模型目录，可刷新或添加手工模型'
        : diagnostics.staleCatalogCount > 0
          ? `${diagnostics.staleCatalogCount} 个模型目录已过期`
          : diagnostics.lastError
            ? '最近一次模型目录请求失败'
            : `${diagnostics.catalogCount} 个模型目录可用`
  const catalogDetail = [
    `${diagnostics.catalogCount}/${diagnostics.providerCount} 个目录已获取`,
    diagnostics.lastError ? `最近错误：${diagnostics.lastError.message}` : '',
  ]
    .filter(Boolean)
    .join(' · ')

  return [
    {
      id: 'provider-config',
      area: '供应商',
      status: providerStatus,
      message: providerMessage,
      detail: storeDetail,
    },
    {
      id: 'model-catalog',
      area: '模型',
      status: catalogStatus,
      message: catalogMessage,
      ...(diagnostics.providerCount > 0 ? { detail: catalogDetail } : {}),
    },
  ]
}

export async function runDoctor(options: DoctorOptions): Promise<DoctorReport> {
  const { manager } = options
  const { manifest, paths } = manager
  const writable = options.writable ?? ((path: string) => targetWritable(path, paths.pathApi))
  const checks: DoctorCheck[] = []
  const managedTarget = supportsManagedInstall(manifest, paths)

  checks.push({
    id: 'platform',
    area: '平台',
    status: managedTarget ? 'ok' : 'warning',
    message: managedTarget
      ? `${paths.platform} / ${paths.arch} 支持受管安装`
      : `${paths.platform} / ${paths.arch} 可使用外部安装，暂不支持受管自动安装`,
  })

  const nodeVersion = options.nodeVersion ?? process.versions.node
  const actualNode = parseRuntimeVersion(nodeVersion)
  const minimumNode = parseRuntimeVersion(manifest.node.minimumVersion)
  checks.push({
    id: 'node',
    area: '平台',
    status: actualNode && minimumNode && compareRuntimeVersions(actualNode, minimumNode) >= 0 ? 'ok' : 'blocked',
    message:
      actualNode && minimumNode && compareRuntimeVersions(actualNode, minimumNode) >= 0
        ? `Node ${actualNode.normalized} 满足最低版本 ${manifest.node.minimumVersion}`
        : `Node ${nodeVersion || '未知'} 低于最低版本 ${manifest.node.minimumVersion}`,
  })

  const unwritable = [paths.data, paths.tools].filter((path) => !writable(path))
  checks.push({
    id: 'storage',
    area: '平台',
    status: unwritable.length ? 'blocked' : 'ok',
    message: unwritable.length ? 'OpenRigWeb 数据目录不可写' : 'OpenRigWeb 数据目录可由当前用户创建或写入',
    detail: unwritable.length ? unwritable.join(' · ') : `${paths.data} · ${paths.tools}`,
  })

  let inspection: Awaited<ReturnType<InstallManager['inspect']>> | undefined
  try {
    inspection = await manager.inspect()
    checks.push(openRigCheck(manager, inspection))
  } catch (error) {
    checks.push({
      id: 'openrig',
      area: '安装',
      status: 'blocked',
      message: '无法完成 OpenRig 安装检查',
      detail: safeMessage(error),
    })
  }

  try {
    checks.push(monitorCheck(await options.monitor()))
  } catch (error) {
    checks.push({
      id: 'daemon',
      area: 'Daemon',
      status: 'blocked',
      message: '无法读取 OpenRig 服务状态',
      detail: safeMessage(error),
    })
  }

  checks.push(...(await toolChecks(options, manifest)))

  const unwritableRoots = paths.defaultProjectRoots.filter((path) => !writable(path))
  checks.push({
    id: 'project-roots',
    area: '权限',
    status: unwritableRoots.length ? 'blocked' : 'ok',
    message: unwritableRoots.length ? '部分项目根目录不可写' : '项目根目录可由当前用户创建或写入',
    detail: (unwritableRoots.length ? unwritableRoots : paths.defaultProjectRoots).join(' · ') || undefined,
  })

  try {
    const installed = await (options.probeRuntime ?? (async () => []))()
    const useful = installed.filter((runtime) => runtime !== 'terminal')
    checks.push({
      id: 'runtimes',
      area: 'Agent 运行时',
      status: useful.length ? 'ok' : 'warning',
      message: useful.length ? '已发现可用的 Agent 运行时' : '未发现 Agent 运行时，仍可使用终端模式',
      detail: installed.join(' · ') || undefined,
    })
  } catch (error) {
    checks.push({
      id: 'runtimes',
      area: 'Agent 运行时',
      status: 'warning',
      message: '无法完成 Agent 运行时检查',
      detail: safeMessage(error),
    })
  }

  checks.push({
    id: 'agent-auth',
    area: 'Agent 运行时',
    status: 'unknown',
    message: '尚未接入各 Agent 的登录状态检查',
  })
  if (options.providerDiagnostics) {
    try {
      checks.push(...providerChecks(await options.providerDiagnostics()))
    } catch (error) {
      checks.push({
        id: 'provider-config',
        area: '供应商',
        status: 'warning',
        message: '无法完成供应商配置检查',
        detail: safeMessage(error),
      })
      checks.push({
        id: 'model-catalog',
        area: '模型',
        status: 'warning',
        message: '无法完成模型目录检查',
        detail: safeMessage(error),
      })
    }
  } else {
    checks.push({
      id: 'provider-config',
      area: '供应商',
      status: 'unknown',
      message: '尚未配置或检查自定义供应商',
    })
    checks.push({
      id: 'model-catalog',
      area: '模型',
      status: 'unknown',
      message: '尚未获取模型目录或执行最小模型请求',
    })
  }

  const status: DoctorStatus = checks.some((check) => check.status === 'blocked')
    ? 'blocked'
    : checks.some((check) => check.status === 'warning')
      ? 'warning'
      : checks.some((check) => check.status === 'unknown')
        ? 'unknown'
        : 'ok'

  return {
    status,
    checkedAt: (options.now ?? (() => new Date()))().toISOString(),
    checks,
  }
}
