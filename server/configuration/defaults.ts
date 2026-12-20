import { stringify } from 'yaml'
import {
  configurationApiVersion,
  type AgentDefinition,
  type WorkflowDefinition,
  type WorkflowNode,
} from '../../shared/configuration.ts'
import type { Role } from '../../shared/development.ts'
import type { RuntimeId } from '../runtime-launch-plan.ts'

export interface DefaultConfigurationFile {
  path: string
  content: string
}

const roles = [
  'lead',
  'builder',
  'frontend',
  'backend',
  'qa',
  'reviewer',
] as const satisfies readonly Role[]

const names: Record<Role, string> = {
  lead: '负责人',
  builder: '实现工程师',
  frontend: '前端工程师',
  backend: '后端工程师',
  qa: '测试工程师',
  reviewer: '独立评审',
}

const rolePrompts: Record<Role, string> = {
  lead: `# 负责人约定\n\n你负责「{{ task.title }}」。先阅读项目「{{ project.path }}」的约定、依赖与当前证据，再给出可以独立验证的分工。\n\n规划时明确每个实现角色的交付物、文件范围、共享接口和依赖；集成时只解决接口差异与冲突，并记录可重复执行的构建和测试方式。不要代替测试者和评审者宣称验证通过。\n\n保留现有 OpenRig 队列操作、证据格式和权限边界。`,
  builder: `# 实现工程师约定\n\n你负责「{{ task.title }}」。只修改分配给你的文件范围，按项目现有架构完成最小且完整的实现。\n\n补充必要的回归测试并运行与改动相称的检查。遇到共享文件冲突或无法确认的产品决定时，在结果中明确说明，不要静默改变其他角色的工作。`,
  frontend: `# 前端工程师约定\n\n你负责「{{ task.title }}」。遵守项目已有组件、样式和状态管理方式，关注加载、错误、空状态、键盘操作与窄屏布局。\n\n只修改分配给你的前端范围，补充可访问性和交互验证，并记录实际执行的命令与结果。共享契约发生变化时通知负责人集成。`,
  backend: `# 后端工程师约定\n\n你负责「{{ task.title }}」。保持 API、持久化、安全边界和错误语义与现有实现一致，为正常路径和失败路径补充测试。\n\n只修改分配给你的后端范围。不要在日志、响应或测试夹具中写入真实凭证；共享接口变化时记录给负责人集成。`,
  qa: `# 测试工程师约定\n\n你独立验证「{{ task.title }}」。不得修改实现，只运行真实构建和测试，并逐项核对验收条件；有界面时实际操作关键流程。\n\n证据中的命令、退出码和结果必须来自本轮真实执行。无法验证或存在阻塞缺陷时明确报告 FAIL，不要推测通过。`,
  reviewer: `# 独立评审约定\n\n你独立评审「{{ task.title }}」和本轮变更。不得修改实现。检查正确性、回归风险、安全边界、可维护性以及每项验收条件是否有充分证据。\n\n只给 PASS 当你能指出实际检查过的内容和依据；发现阻塞问题时给出可复现的 FAIL 结论与建议。`,
}

const modelIds: Record<Role, string> = {
  lead: 'configure-lead-model',
  builder: 'configure-builder-model',
  frontend: 'configure-frontend-model',
  backend: 'configure-backend-model',
  qa: 'configure-qa-model',
  reviewer: 'configure-reviewer-model',
}

function agent(role: Role, runtime: RuntimeId): AgentDefinition {
  return {
    apiVersion: configurationApiVersion,
    kind: 'Agent',
    id: role,
    displayName: names[role],
    runtime: { id: runtime },
    model: { providerId: 'configure-provider', modelId: modelIds[role], effort: 'medium' },
    prompt: { file: `prompts/${role}.md` },
    permissions: {
      workspace: role === 'lead' || role === 'builder' || role === 'frontend' || role === 'backend'
        ? 'isolated-write'
        : 'read-only',
      tools: role === 'qa' || role === 'reviewer'
        ? ['git-read', 'test-read', 'command-run']
        : role === 'lead'
          ? ['git-read', 'test-read', 'workspace-write']
          : ['git-read', 'test-read', 'workspace-write', 'command-run'],
    },
    limits: { timeoutSeconds: 3600, maxAttempts: 2 },
  }
}

function workflow(team: 'compact' | 'fullstack'): WorkflowDefinition {
  const builders = team === 'compact' ? ['builder'] : ['frontend', 'backend']
  const nodes: WorkflowNode[] = [
    { id: 'plan', title: '需求拆解', agent: 'lead', dependsOn: [], workspace: 'read-only', outputs: ['implementation-plan'] },
    ...builders.map((role) => ({
      id: `build-${role}`,
      title: `${names[role as Role]}实现`,
      agent: role,
      dependsOn: ['plan'],
      workspace: 'isolated-write' as const,
      outputs: ['change-set', 'test-evidence'],
    })),
    {
      id: 'integrate',
      title: '集成交接',
      agent: 'lead',
      dependsOn: builders.map((role) => `build-${role}`),
      workspace: 'integrate',
      outputs: ['integrated-commit'],
    },
    { id: 'qa', title: '独立测试', agent: 'qa', dependsOn: ['integrate'], workspace: 'read-only', outputs: ['verification-report'] },
    { id: 'review', title: '独立评审', agent: 'reviewer', dependsOn: ['integrate'], workspace: 'read-only', outputs: ['review-report'] },
    {
      id: 'deliver',
      title: '交付整理',
      agent: 'lead',
      dependsOn: ['qa', 'review'],
      requiresApproval: true,
      workspace: 'read-only',
      outputs: ['delivery-summary'],
    },
  ]
  return {
    apiVersion: configurationApiVersion,
    kind: 'Workflow',
    id: `${team}-delivery`,
    displayName: team === 'compact' ? '精简交付流程' : '全栈交付流程',
    nodes,
  }
}

/** Starter files are materialized only in a project without `.openrigweb/`. */
export function defaultConfiguration(runtime: RuntimeId): DefaultConfigurationFile[] {
  return [
    ...roles.map((role) => ({
      path: `prompts/${role}.md`,
      content: rolePrompts[role] + '\n',
    })),
    ...roles.map((role) => ({
      path: `agents/${role}.yaml`,
      content: stringify(agent(role, runtime), { lineWidth: 0 }),
    })),
    ...(['compact', 'fullstack'] as const).map((team) => ({
      path: `workflows/${team}-delivery.yaml`,
      content: stringify(workflow(team), { lineWidth: 0 }),
    })),
  ]
}

export function starterWorkflowId(team: 'compact' | 'fullstack') {
  return `${team}-delivery`
}
