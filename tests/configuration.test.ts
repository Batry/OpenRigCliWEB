import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { stringify } from 'yaml'
import { configurationApiVersion, type AgentDefinition, type WorkflowDefinition } from '../shared/configuration.ts'
import { ConfigurationRegistry } from '../server/configuration/registry.ts'
import {
  DefinitionError,
  validateAgentDefinition,
  validateWorkflowDefinition,
} from '../server/configuration/validation.ts'

function projectFixture(t: { after(callback: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), 'openrigweb-configuration-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const registry = new ConfigurationRegistry()
  registry.ensureDefaults(root, 'codex')
  mkdirSync(join(root, '.openrigweb', 'schemas'), { recursive: true })
  return { root, registry }
}

const agent: AgentDefinition = {
  apiVersion: configurationApiVersion,
  kind: 'Agent',
  id: 'designer',
  displayName: 'Designer',
  runtime: { id: 'codex' },
  model: { providerId: 'provider', modelId: 'default-model' },
  prompt: { file: 'prompts/designer.md' },
  permissions: { workspace: 'read-only', tools: ['git-read'] },
  io: { inputSchema: 'schemas/request.json', outputSchema: 'schemas/agent-result.json' },
}

const workflow: WorkflowDefinition = {
  apiVersion: configurationApiVersion,
  kind: 'Workflow',
  id: 'design-flow',
  displayName: 'Design flow',
  nodes: [
    { id: 'draft', title: 'Draft', agent: 'designer', dependsOn: [], workspace: 'read-only' },
    {
      id: 'finish',
      title: 'Finish',
      agent: 'designer',
      dependsOn: ['draft'],
      workspace: 'read-only',
      outputSchema: 'schemas/node-result.json',
      model: { providerId: 'provider', modelId: 'finish-model', effort: 'high' },
    },
  ],
}

test('a run snapshot freezes only the selected workflow closure and its schema sources', (t) => {
  const { root, registry } = projectFixture(t)
  const requestSchema = '{"type":"object","required":["brief"]}\n'
  const agentSchema = '{"type":"object","required":["result"]}\n'
  const nodeSchema = '{"type":"object","required":["approved"]}\n'
  writeFileSync(join(root, '.openrigweb', 'schemas', 'request.json'), requestSchema)
  writeFileSync(join(root, '.openrigweb', 'schemas', 'agent-result.json'), agentSchema)
  writeFileSync(join(root, '.openrigweb', 'schemas', 'node-result.json'), nodeSchema)
  registry.writePrompt(root, 'designer.md', { content: '# Designer\n\n{{ task.title }}\n' })
  registry.writeAgent(root, 'designer', { content: stringify(agent) })
  registry.writeWorkflow(root, 'design-flow', { content: stringify(workflow) })

  const capturedAt = '2026-12-20T00:00:00.000Z'
  const snapshot = registry.captureRun(root, 'design-flow', capturedAt)

  assert.equal(snapshot.capturedAt, capturedAt)
  assert.equal(snapshot.workflowId, 'design-flow')
  assert.equal(snapshot.workflow.path, 'workflows/design-flow.yaml')
  assert.deepEqual(snapshot.workflow.definition, workflow)
  assert.deepEqual(snapshot.agents.map((item) => item.definition.id), ['designer'])
  assert.equal(snapshot.agents[0].prompt.source, '# Designer\n\n{{ task.title }}\n')
  assert.deepEqual(snapshot.schemas.map((item) => item.path), [
    'schemas/agent-result.json',
    'schemas/node-result.json',
    'schemas/request.json',
  ])
  assert.equal(snapshot.schemas.find((item) => item.path === 'schemas/node-result.json')?.source, nodeSchema)

  writeFileSync(join(root, '.openrigweb', 'prompts', 'designer.md'), '# Changed\n')
  assert.equal(snapshot.agents[0].prompt.source, '# Designer\n\n{{ task.title }}\n')
  assert.equal(snapshot.workflow.definition.nodes[1].model?.modelId, 'finish-model')
})

test('node model overrides accept only provider, model and effort fields', () => {
  const definition = structuredClone(workflow)
  assert.deepEqual(validateWorkflowDefinition(definition), definition)

  const invalid = structuredClone(workflow)
  Object.assign(invalid.nodes[1].model!, { apiKey: 'must-not-enter-configuration' })
  assert.throws(() => validateWorkflowDefinition(invalid), (error: unknown) => {
    assert.ok(error instanceof DefinitionError)
    assert.ok(error.diagnostics.some((item) => item.path === 'nodes[1].model.apiKey'))
    return true
  })
})

test('custom Agents may freeze one explicit OpenRig Agent spec id', () => {
  const configured = structuredClone(agent)
  configured.runtime.openRigAgentId = 'team-designer'
  assert.deepEqual(validateAgentDefinition(configured), configured)

  const invalid = structuredClone(agent)
  invalid.runtime.openRigAgentId = ''
  assert.throws(() => validateAgentDefinition(invalid), (error: unknown) => {
    assert.ok(error instanceof DefinitionError)
    assert.ok(error.diagnostics.some((item) => item.path === 'runtime.openRigAgentId'))
    return true
  })
})

test('auto-model policies accept only planner filters and reject malformed budgets', () => {
  const configured = structuredClone(agent)
  configured.modelPolicy = 'auto'
  configured.autoModel = {
    capabilities: ['coding', 'tool-use'],
    contextLengthTokens: 64_000,
    maxOutputTokens: 8192,
    budgetUsdPerRun: 0.5,
    maxUsdPerRequest: 0.05,
    preferFast: true,
  }
  assert.deepEqual(validateAgentDefinition(configured), configured)

  const invalid = structuredClone(configured)
  Object.assign(invalid.autoModel!, { budgetUsdPerRun: -1 })
  assert.throws(() => validateAgentDefinition(invalid), (error: unknown) => {
    assert.ok(error instanceof DefinitionError)
    assert.ok(error.diagnostics.some((item) => item.path === 'autoModel.budgetUsdPerRun'))
    return true
  })
})
