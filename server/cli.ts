import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { accessSync, constants } from 'node:fs'
import type { RunJson } from '../shared/types.ts'
import { resolvePlatformPaths, type PlatformPaths } from './platform-paths.ts'

const call = promisify(execFile)

function canExecute(path: string, paths: PlatformPaths) {
  if (!paths.pathApi.isAbsolute(path)) return false
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function executableName(paths: PlatformPaths) {
  return paths.platform === 'win32' ? 'rig.exe' : 'rig'
}

export function cliCandidates(
  paths = resolvePlatformPaths(),
  env: NodeJS.ProcessEnv = process.env,
) {
  const { pathApi } = paths
  return env.RIG_BIN
    ? [pathApi.normalize(env.RIG_BIN)]
    : [
        pathApi.join(paths.tools, 'node_modules', '.bin', executableName(paths)),
        pathApi.join(paths.userBin, executableName(paths)),
        ...(env.PATH ?? '')
          .split(pathApi.delimiter)
          .filter((dir) => dir && pathApi.isAbsolute(dir))
          .map((dir) => pathApi.join(dir, executableName(paths))),
      ]
}

export function findCLI(paths = resolvePlatformPaths(), env: NodeJS.ProcessEnv = process.env) {
  return cliCandidates(paths, env).find((candidate) => canExecute(candidate, paths)) ?? ''
}
function errorDetail(value: unknown) {
  if (!value || typeof value !== 'object') return value
  const e = value as Record<string, unknown>
  const message =
    typeof e.message === 'string'
      ? e.message
      : typeof e.code === 'string'
        ? e.code
        : 'OpenRig 返回了未识别的错误'
  return e.outcome === 'unknown' ? '执行结果待核实 · ' + message : message
}
export const safeMessage = (e: unknown) =>
  (e instanceof Error ? e.message : String(e))
    .replace(/(?:Bearer\s+|(?:token|password|secret|api[_-]?key)[=: ]+)[^\s,]+/gi, '[已隐藏]')
    .replace(/\x1B\[[0-9;]*m/g, '')
    .slice(0, 380)

export function cliEnvironment(
  paths: PlatformPaths,
  bin: string,
  home: string,
  inherited: NodeJS.ProcessEnv = process.env,
) {
  const { pathApi } = paths
  const entries = [
    paths.runtimeBin,
    bin ? pathApi.dirname(bin) : '',
    paths.userBin,
    inherited.PATH ?? '',
  ].filter(Boolean)
  return {
    ...inherited,
    OPENRIG_HOME: home,
    PATH: entries.join(pathApi.delimiter),
  }
}

export function cli(bin: string, home: string, paths = resolvePlatformPaths()) {
  const env = cliEnvironment(paths, bin, home)
  async function exec(args: string[], cwd = paths.home, timeout = 30000) {
    if (!bin) throw new Error('找不到 rig，请配置 RIG_BIN')
    if (paths.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin))
      throw new Error('当前 Windows 启动器不能安全执行 npm 的 .cmd 包装器，请将 RIG_BIN 指向 rig.exe')
    try {
      return (await call(bin, args, { cwd, timeout, env, maxBuffer: 4 * 1024 * 1024 })).stdout.trim()
    } catch (err) {
      const e = err as Error & { killed?: boolean; stderr?: string; stdout?: string }
      if (e.killed) throw new Error('OpenRig 命令超时，需要核实执行结果')
      let detail
      try {
        const result = JSON.parse(e.stdout || '')
        detail = errorDetail(result.detail || result.message || result.error)
      } catch {}
      throw new Error(safeMessage(detail || e.stderr?.trim() || `rig ${args[0]} 执行失败`))
    }
  }
  const run: RunJson = async (args, cwd, timeout) => {
    const text = await exec(args, cwd, timeout)
    let data
    try {
      data = JSON.parse(text)
    } catch {
      throw new Error(`rig ${args[0]} 未返回有效 JSON`)
    }
    if (data?.ok === false)
      throw new Error(
        safeMessage(errorDetail(data.detail || data.error || data.message) || 'OpenRig 操作失败'),
      )
    return data
  }
  async function hasRuntime(runtime: string) {
    if (runtime === 'terminal') return true
    const cmd = runtime === 'claude-code' ? 'claude' : runtime
    try {
      await call(cmd, ['--version'], { cwd: paths.home, env, timeout: 4000 })
      return true
    } catch {
      return false
    }
  }
  return { exec, run, hasRuntime }
}
