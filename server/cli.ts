import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { accessSync, constants } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import type { RunJson } from '../shared/types.ts'

const call = promisify(execFile)
export function findCLI() {
  const dirs = (process.env.PATH || '').split(':').filter(isAbsolute)
  const candidates = process.env.RIG_BIN
    ? [process.env.RIG_BIN]
    : [
        join(homedir(), '.local/share/rigcliweb/tools/node_modules/.bin/rig'),
        ...dirs.map((dir) => join(dir, 'rig')),
      ]
  return (
    candidates.find((p) => {
      try {
        accessSync(p, constants.X_OK)
        return isAbsolute(p)
      } catch {
        return false
      }
    }) ?? ''
  )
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

export function cli(bin: string, home: string) {
  const env = {
    ...process.env,
    OPENRIG_HOME: home,
    PATH: `${join(homedir(), '.local/share/rigcliweb/runtime/node_modules/.bin')}:${dirname(bin)}:${join(homedir(), '.local/bin')}:${process.env.PATH}`,
  }
  async function exec(args: string[], cwd = homedir(), timeout = 30000) {
    if (!bin) throw new Error('找不到 rig，请配置 RIG_BIN')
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
      await call(cmd, ['--version'], { cwd: homedir(), env, timeout: 4000 })
      return true
    } catch {
      return false
    }
  }
  return { exec, run, hasRuntime }
}
