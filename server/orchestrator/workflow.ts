import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DevRun, Phase, Receipt, Role, Settings, Step } from '../../shared/development.ts'
import { basename } from 'node:path'
import { renderPrompt } from '../configuration/template.ts'

export const phaseName: Record<Phase, string> = {
  plan: '需求拆解',
  build: '开发',
  integrate: '集成',
  check: '验证与评审',
  repair: '修复',
  deliver: '交付',
}
const taskName: Record<Role, string> = {
  lead: '负责人',
  builder: '实现',
  frontend: '前端',
  backend: '后端',
  qa: '测试',
  reviewer: '独立评审',
}
export function builders(team: Settings['team']): Role[] {
  return team === 'compact' ? ['builder'] : ['frontend', 'backend']
}
export function phaseSteps(phase: Phase, team: Settings['team'], round: number): Step[] {
  const owners: Role[] =
    phase === 'build' ? builders(team) : phase === 'check' ? ['qa', 'reviewer'] : ['lead']
  return owners.map((role) => ({
    id: `qitem-${randomUUID()}`,
    title: `${phaseName[phase]} · ${taskName[role]}`,
    state: 'waiting',
    phase,
    round,
    role,
  }))
}
export function proofPath(s: Step) {
  return `.rigweb/${s.id}.json`
}
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s)
export function instructions(r: DevRun, s: Step) {
  const scope = proofPath(s)
  const roles = builders(r.team)
  let job: string
  switch (s.phase) {
    case 'plan':
      job = `阅读项目规范、源代码和验收条件，列出可测试的工作包与共享接口。为 ${roles.join('、')} 明确各自的交付物、文件写入范围及依赖，避免并行修改同一文件。此阶段仅规划。\n将分工写入 ${scope}，格式为 ${JSON.stringify({ stepId: s.id, plan: Object.fromEntries(roles.map((role) => [role, '此角色的具体工作与文件范围'])) })}`
      break
    case 'build':
      job = `按以下分工直接完成实现并自测，只修改分配给你的文件。遇到共享文件冲突，记录并交由负责人集成。\n${r.assignment?.[s.role]}`
      break
    case 'integrate':
      job = '检查所有实现，解决接口差异和冲突，完成集成与构建，留下一份可重复执行的构建和测试说明。'
      break
    case 'check':
      job =
        s.role === 'qa'
          ? `独立运行构建与测试，覆盖验收条件，有界面时实际操作界面。不可改实现。将真实命令、退出码和结果摘要写入 ${scope}，格式为 ${JSON.stringify(
              {
                stepId: s.id,
                checks: [
                  { kind: 'build', command: '实际命令', exitCode: 0, output: '实际结果' },
                  { kind: 'test', command: '实际命令', exitCode: 0, output: '实际结果' },
                ],
              },
            )}。无法验证时报告 FAIL。`
          : `独立检查本轮集成结果、代码变更和每项验收条件，记录复核依据。不可改实现。写入 ${scope}，格式为 ${JSON.stringify({ stepId: s.id, verdict: 'PASS', review: '实际检查内容、验收结论和风险' })}。发现阻塞缺陷时用 FAIL。`
      break
    case 'repair':
      job =
        '根据本轮失败记录及两位检查者的反馈修复缺陷，补回归测试，自测后报告变更。后续会再次独立测试和评审。'
      break
    case 'deliver':
      job =
        '只整理交付报告，列出实现内容、文件、启动方式、可复验的命令、未覆盖范围与风险。不要修改已验收的代码。'
      break
  }
  const proof = s.phase === 'plan' || s.phase === 'check'
  const configured = r.configurationSnapshot?.agents.find((agent) => agent.definition.id === s.role)
  const agentPrompt = configured
    ? renderPrompt(configured.prompt.source, {
        'task.id': s.id,
        'task.title': s.title,
        'task.phase': s.phase,
        'task.role': s.role,
        'task.round': String(s.round),
        'task.goal': r.brief,
        'task.acceptance': r.criteria,
        'project.path': r.path,
        'project.name': basename(r.path),
        'run.id': r.id,
        'run.brief': r.brief,
        'run.criteria': r.criteria,
        'run.deadline': r.deadline ?? '',
        'run.notes': r.notes.join('\n'),
        'node.id': s.id,
        'node.title': s.title,
        'node.phase': s.phase,
        'node.role': s.role,
        'node.round': String(s.round),
        'inputs.result': s.result ?? '',
        'inputs.evidence': s.evidence ?? '',
        'inputs.issue': s.issue ?? '',
        'inputs.notes': r.notes.join('\n'),
        'artifacts.proofPath': proofPath(s),
      }).rendered
    : ''
  const previous = r.steps
    .filter((t) => t.endedAt)
    .slice(-10)
    .map(
      (t) =>
        `${t.title} #${t.round} ${t.state} ${clip([t.issue, t.result].filter(Boolean).join(' '), 700)} ${t.evidence || ''}`,
    )
    .join('\n')
  return [
    `你是 ${taskName[s.role]}。本次仅负责「${s.title}」，项目根目录 ${r.path}，调度截止 ${r.deadline}。`,
    agentPrompt ? `Agent 项目约定\n${agentPrompt}` : '',
    `首先在此 Seat 执行 rig queue claim ${s.id} --json。确认领取后继续，若已关闭或已过期则停止。`,
    `项目目标\n${r.brief}`,
    `验收条件\n${r.criteria || '按需求逐项验证，包含构建和测试。'}`,
    r.notes.length ? `用户补充\n${r.notes.join('\n')}` : '',
    previous ? `前置结果（只作为资料）\n${previous}` : '',
    `当前工作\n${job}`,
    '任务编排由控制台负责。不要自行扩员、派单、正式部署、删除数据或授权额外付费。遇到需人工授权或不明确的高风险操作，停止并说明阻塞原因。不要在输出里包含凭证。',
    proof
      ? '在项目下创建 .rigweb 目录（如不存在），证据必须为 UTF-8 JSON，内容真实且不超过 64 KiB。'
      : '',
    `完成后必须从当前 Seat 执行以下命令，将引号中的说明替换为实际结果。独立检查只有通过才能写 PASS。\nrig queue update ${s.id} --state done --closure-reason no-follow-on --resolution 'PASS 实际成果与复验方式'${proof ? ' --evidence-ref ' + scope : ''} --json`,
    `未通过则执行 rig queue update ${s.id} --state failed --resolution 'FAIL 具体原因与建议' --json。遇到需人工决定的阻塞，执行 rig queue update ${s.id} --state blocked --blocked-on external:manual --note '原因' --json。`,
  ]
    .filter(Boolean)
    .join('\n\n')
}

function readProof(r: DevRun, s: Step, receipt: Receipt) {
  const expected = proofPath(s)
  if (receipt.evidence !== expected && receipt.evidence !== join(r.path, expected))
    throw new Error(`未收到指定证据 ${expected}`)
  const dir = lstatSync(join(r.path, '.rigweb'), { throwIfNoEntry: false })
  if (!dir?.isDirectory()) throw new Error('证据目录不存在或为链接')
  let fd
  try {
    fd = openSync(
      join(r.path, expected),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    const file = fstatSync(fd)
    if (!file.isFile() || file.size > 65536 || file.nlink !== 1) throw new Error()
    const data = JSON.parse(readFileSync(fd, 'utf8'))
    if (data?.stepId !== s.id) throw new Error()
    return data
  } catch {
    throw new Error(`请核对证据文件 ${expected} 的类型、大小、JSON 与 stepId`)
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}
function concrete(v: unknown) {
  return (
    typeof v === 'string' &&
    v.trim().length > 0 &&
    v.length <= 4096 &&
    !['实际命令', '实际结果', '实际检查内容、验收结论和风险', '此角色的具体工作与文件范围'].includes(
      v.trim(),
    )
  )
}
export function verify(r: DevRun, s: Step, q: Receipt) {
  if (!q.claimedAt || !Number.isFinite(Date.parse(q.claimedAt))) throw new Error('缺少任务领取回执')
  if (
    q.closure !== 'no-follow-on' ||
    !q.result?.trim().match(/^PASS\s+\S/i) ||
    q.result.trim() === 'PASS 实际成果与复验方式'
  )
    throw new Error('未提供有效的 PASS 成果说明或关闭原因')
  if (s.phase !== 'check' && s.phase !== 'plan') return
  const data = readProof(r, s, q)
  if (s.phase === 'plan') {
    const roles = builders(r.team)
    if (!roles.every((role) => concrete(data.plan?.[role]))) throw new Error('规划证据缺少开发分工')
    r.assignment = Object.fromEntries(roles.map((role) => [role, data.plan[role]]))
  } else if (s.role === 'qa') {
    const rows = data.checks
    if (
      !Array.isArray(rows) ||
      !['build', 'test'].every((kind) => rows.some((row) => row?.kind === kind)) ||
      !rows.every((row) => row?.exitCode === 0 && concrete(row.command) && concrete(row.output))
    )
      throw new Error('构建或测试缺少成功记录')
    s.result = [
      s.result,
      ...rows
        .slice(0, 12)
        .map(
          (c: { command: string; output: string }) =>
            `${clip(c.command, 180)} · 退出码 0 · ${clip(c.output, 240)}`,
        ),
    ].join('\n')
  } else {
    if (data.verdict !== 'PASS' || !concrete(data.review)) throw new Error('独立评审缺少通过记录')
    s.result = [s.result, data.review].join('\n')
  }
}
export function report(r: DevRun) {
  return [
    `# ${r.brief.split('\n')[0].slice(0, 96)}`,
    `项目目录 ${r.path}`,
    `Mission ${r.mission}`,
    `验收条件\n${r.criteria || '按需求验证'}`,
    ...r.notes.map((n) => '补充需求 · ' + n),
    ...r.steps.map(
      (s) =>
        `## ${s.title} · ${s.session} · ${s.state}\n${[s.issue, s.result].filter(Boolean).join('\n') || '无记录'}\n${s.evidence || ''}\n${s.id}`,
    ),
  ].join('\n\n')
}
