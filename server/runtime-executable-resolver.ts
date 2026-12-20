import { execFile } from 'node:child_process'
import { accessSync, constants, lstatSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { PlatformPaths } from './platform-paths.ts'
import { normalizedRuntimeVersion, type RuntimeAdapterRegistry } from './runtime-adapters.ts'
import type { RuntimeId } from './runtime-launch-plan.ts'

const call = promisify(execFile)
const probeTimeoutMs = 5_000
const probeLimit = 64 * 1024

const executableNames: Record<RuntimeId, readonly string[]> = {
  codex: ['codex'],
  'claude-code': ['claude'],
  pi: ['pi'],
}

// The resolver never walks the user's PATH. Only directories OpenRigWeb owns
// or well-known system locations are searched, so an unrelated earlier PATH
// entry cannot select which binary receives provider credentials later.
function systemDirectories(paths: PlatformPaths): string[] {
  if (paths.platform === 'darwin') return ['/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin', '/usr/bin']
  if (paths.platform === 'win32') return []
  return ['/usr/local/bin', '/usr/bin', '/bin']
}

export interface RuntimeExecutableResolverOptions {
  paths: PlatformPaths
  adapters: Pick<RuntimeAdapterRegistry, 'requiredVersion'>
  /** Explicit absolute paths, keyed by runtime, take priority over discovery. */
  explicit?: Partial<Record<RuntimeId, string>>
  /** Extra fixed directories searched before the system defaults. */
  directories?: Partial<Record<RuntimeId, readonly string[]>>
}

function isExecutableFile(path: string) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  let entry
  try {
    entry = lstatSync(path)
    accessSync(path, constants.X_OK)
  } catch {
    return false
  }
  if (!entry.isFile() || entry.isSymbolicLink()) return false
  if (uid !== undefined && entry.uid !== uid) return false
  return true
}

function canonicalCandidate(path: string) {
  // The visible entry may be a link (a Homebrew shim or an npm bin link), but
  // the resolved file must be a user-owned executable regular file.
  try {
    lstatSync(path)
  } catch {
    return undefined
  }
  let real: string
  try {
    real = realpathSync(path)
  } catch {
    return undefined
  }
  return isExecutableFile(real) ? real : undefined
}

export class RuntimeExecutableResolver {
  private readonly paths: PlatformPaths
  private readonly explicit: Partial<Record<RuntimeId, string>>
  private readonly directories: Partial<Record<RuntimeId, readonly string[]>>

  constructor(private readonly options: RuntimeExecutableResolverOptions) {
    this.paths = options.paths
    this.explicit = options.explicit ?? {}
    this.directories = options.directories ?? {}
  }

  async resolve(runtime: RuntimeId): Promise<string> {
    const expected = this.options.adapters.requiredVersion(runtime)
    const candidates = this.candidates(runtime)
    const rejected: string[] = []
    for (const candidate of candidates) {
      const isExplicit = this.explicit[runtime] === candidate
      const canonical = canonicalCandidate(candidate)
      if (!canonical) {
        rejected.push(`${candidate}：不存在、归属不符或不可执行`)
        if (isExplicit) break
        continue
      }
      const observed = await this.probe(canonical)
      if (observed === expected) return canonical
      rejected.push(`${canonical}：${observed ?? '版本输出无效'}`)
      if (isExplicit) break
    }
    const detail = rejected.length ? `（${rejected.slice(0, 4).join('；')}）` : ''
    throw new Error(`找不到已验证版本的 ${runtime} 可执行文件，需要 ${expected}${detail}`)
  }

  private candidates(runtime: RuntimeId) {
    const names = executableNames[runtime]
    const directories = [
      ...(this.directories[runtime] ?? []),
      this.paths.runtimeBin,
      this.paths.userBin,
      ...systemDirectories(this.paths),
    ]
    const candidates: string[] = []
    const explicit = this.explicit[runtime]
    if (explicit) {
      if (!this.paths.pathApi.isAbsolute(explicit))
        throw new Error('显式配置的 AI 运行时路径必须是绝对路径')
      candidates.push(this.paths.pathApi.normalize(explicit))
    }
    for (const directory of directories)
      for (const name of names)
        candidates.push(join(directory, this.paths.platform === 'win32' ? `${name}.exe` : name))
    return [...new Set(candidates)]
  }

  private async probe(executable: string): Promise<string | undefined> {
    const delimiter = this.paths.pathApi.delimiter
    const systemPath = (this.paths.platform === 'darwin'
      ? ['/usr/bin', '/bin', '/usr/sbin', '/sbin']
      : ['/usr/bin', '/bin']
    ).join(delimiter)
    const environment = {
      PATH: [dirname(executable), systemPath].join(delimiter),
      HOME: this.paths.home,
      LANG: 'C',
      LC_ALL: 'C',
    }
    let stdout: string
    try {
      const result = await call(executable, ['--version'], {
        cwd: this.paths.home,
        env: environment,
        timeout: probeTimeoutMs,
        maxBuffer: probeLimit,
        windowsHide: true,
      })
      stdout = result.stdout
    } catch {
      return undefined
    }
    const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    // A version probe must be exactly one answer; warnings on additional lines
    // cannot be allowed to masquerade as the verified runtime version.
    return lines.length === 1 ? normalizedRuntimeVersion(lines[0]) : undefined
  }
}
