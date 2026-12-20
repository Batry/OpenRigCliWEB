import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { realpathSync } from 'node:fs'
import { roles, type Role, type AgentDetail } from '../../shared/development.ts'
import type { Project, Monitor, RunJson } from '../../shared/types.ts'
import { seatIdentity } from '../seat-identity.ts'

const call = promisify(execFile)
function redact(raw: string) {
  return raw
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
    .split('\n')
    .map((line) => {
      if (
        /(?:bearer\s+|\b(?:token|secret|password|authorization|api[ _-]?key|access[ _-]?key|device[ _-]?code)\b\s*[=:]|(?:sk-|ghp_|github_pat_)[\w-]{8,}|-----BEGIN .*PRIVATE KEY|https?:\/\/[^\s]+(?:oauth|auth\.|[?&]code=)|\b[A-Z0-9]{4}-[A-Z0-9]{4}\b)/i.test(
          line,
        )
      )
        return '[敏感信息已隐藏]'
      return line
    })
    .join('\n')
    .slice(-20000)
}
async function projectDiff(path: string) {
  const git = async (...args: string[]) =>
    (
      await call('git', ['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'color.ui=false', ...args], {
        cwd: path,
        timeout: 4000,
        maxBuffer: 512 * 1024,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
      })
    ).stdout
  const repository = realpathSync((await git('rev-parse', '--show-toplevel')).trim())
  if (repository !== realpathSync(path)) throw new Error('不同仓库')
  const files = await git('status', '--short', '--untracked-files=normal', '--', '.')
  if (!files) return '工作区没有未提交变更'
  const patches = await Promise.all(
    [false, true].map((staged) =>
      git(
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        ...(staged ? ['--cached'] : []),
        '--',
        '.',
        ':(exclude,glob)**/.env*',
        ':(exclude,glob)**/*.pem',
        ':(exclude,glob)**/*.key',
        ':(exclude,glob)**/.rigweb/**',
      ),
    ),
  )
  return redact([files, ...patches].join('\n'))
}
export async function agentDetail(
  p: Project,
  role: Role,
  m: Monitor,
  run: RunJson,
): Promise<AgentDetail> {
  if (![...roles('compact'), ...roles('fullstack')].includes(role)) throw new Error('无效的团队角色')
  const rig = m.rigs.find((r) => r.id === p.rigId && r.name === p.rigName)
  const identity = seatIdentity(role, p.rigName)
  const seat = rig?.seats.find(
    (s) => s.name === identity.seat && s.session === identity.session && s.cwd === p.path,
  )
  if (m.state !== 'running' || !seat?.session || !p.ready || seat.runtime === 'terminal')
    throw new Error('未能核对项目中的 AI 会话')
  const result: AgentDetail = { warnings: [] }
  const session = seat.session
  const [capture, usage, diff] = await Promise.allSettled([
    seat.attention
      ? Promise.resolve(null)
      : run(['capture', session, '--lines', '70', '--json'], p.path, 6500),
    run(['usage', 'cost', '--seat', session, '--json'], p.path, 6500),
    projectDiff(p.path),
  ])
  if (
    capture.status === 'fulfilled' &&
    capture.value?.sessionName === session &&
    typeof capture.value.content === 'string'
  ) {
    const content = capture.value.content
    if (
      /sign in (to|with)|login code|device code|one.time code|verification code|登录验证码|输入验证码/i.test(
        content,
      )
    )
      result.warnings.push('当前为登录界面，请检查本机运行环境中的供应商配置。')
    else result.output = redact(content)
  } else
    result.warnings.push(
      seat.attention ? '会话需要人工处理，请在本机运行环境检查启动提示。' : '当前无法获取终端快照',
    )
  if (usage.status === 'fulfilled' && Array.isArray(usage.value?.seats)) {
    const row = usage.value.seats.find((x: any) => x?.seatSession === session)
    if (Number.isFinite(row?.tokens?.input) && Number.isFinite(row?.tokens?.output))
      result.tokens = row.tokens.input + row.tokens.output
    if (Number.isFinite(row?.costUsd)) {
      result.cost = row.costUsd
      result.warnings.push('费用为当前会话报告的美元估算，可能包含本次开发之外的用量。')
    }
  }
  if (diff.status === 'fulfilled') {
    result.diff = diff.value
    result.warnings.push('代码变更来自整个项目的 Git 工作区，可能包含其他成员的改动。')
  } else result.warnings.push('项目目录不是独立 Git 根目录，或变更超过读取上限。')
  return result
}
