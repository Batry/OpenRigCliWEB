import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { test } from 'node:test'
import { resolvePlatformPaths } from '../server/platform-paths.ts'
import { RuntimeAgentResolver, roleAgentNames } from '../server/runtime-agent-resolver.ts'
import type { RunJson } from '../shared/types.ts'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'openrig-agent-resolver-'))
  const paths = resolvePlatformPaths({
    platform: 'linux',
    arch: 'x64',
    home: root,
    env: {},
    pathApi: posix,
  })
  return { root, paths }
}

function sourceRows(root: string) {
  return [...new Set(Object.values(roleAgentNames))].map((name) => {
    const path = join(root, `${name}.yaml`)
    writeFileSync(path, 'name: fixture\n')
    return { id: `id-${name}`, kind: 'agent', name, resolvedSourcePath: path, extra: true }
  })
}

test('resolver reads the managed Agent catalog and returns an absolute file reference', async (context) => {
  const f = fixture()
  context.after(() => rmSync(f.root, { recursive: true, force: true }))
  const rows = sourceRows(f.root)
  let received: string[] = []
  const run: RunJson = async (args, cwd, timeout) => {
    received = args
    assert.equal(cwd, f.paths.home)
    assert.equal(timeout, 30_000)
    return rows
  }
  const resolver = new RuntimeAgentResolver(run, f.paths)
  assert.equal(
    await resolver.resolve('frontend'),
    `path:${join(f.root, 'implementer.yaml')}`,
  )
  assert.deepEqual(received, [
    'specs',
    'ls',
    '--kind',
    'agent',
    '--include-builtins',
    '--json',
  ])
})

test('resolver fails closed for duplicate names, symlinks, missing files, and malformed catalogs', async (context) => {
  const f = fixture()
  context.after(() => rmSync(f.root, { recursive: true, force: true }))
  const rows = sourceRows(f.root)
  const run = (value: unknown): RunJson => async () => value

  await assert.rejects(
    new RuntimeAgentResolver(run([...rows, { ...rows[0] }]), f.paths).resolve('lead'),
    /唯一解析/,
  )

  const link = join(f.root, 'linked.yaml')
  symlinkSync(join(f.root, 'implementer.yaml'), link)
  const linked = rows.map((row) => ({ ...row, resolvedSourcePath: link }))
  await assert.rejects(new RuntimeAgentResolver(run(linked), f.paths).resolve('frontend'), /符号链接/)

  const missing = rows.map((row) => ({ ...row, resolvedSourcePath: join(f.root, 'absent.yaml') }))
  await assert.rejects(new RuntimeAgentResolver(run(missing), f.paths).resolve('frontend'), /不存在/)
  await assert.rejects(new RuntimeAgentResolver(run({}), f.paths).resolve('frontend'), /格式无效/)
  await assert.rejects(
    new RuntimeAgentResolver(run(rows.map((row) => ({ ...row, kind: 'skill' }))), f.paths).resolve('qa'),
    /条目无效/,
  )
})

test('custom Agents resolve by an explicit stable OpenRig spec id and never fall back to a role', async (context) => {
  const f = fixture()
  context.after(() => rmSync(f.root, { recursive: true, force: true }))
  const rows = sourceRows(f.root)
  const customPath = join(f.root, 'release-agent.yaml')
  writeFileSync(customPath, 'name: Release implementer\n')
  rows.push({
    id: 'team-release-agent',
    kind: 'agent',
    name: 'Release implementer',
    resolvedSourcePath: customPath,
    extra: true,
  })
  const resolver = new RuntimeAgentResolver(async () => rows, f.paths)

  assert.equal(
    await resolver.resolve('release-manager', 'team-release-agent'),
    `path:${customPath}`,
  )
  await assert.rejects(resolver.resolve('release-manager'), /未配置 runtime\.openRigAgentId/)
  await assert.rejects(resolver.resolve('release-manager', 'missing-agent'), /唯一解析/)
  await assert.rejects(resolver.resolve('Release_Manager', 'team-release-agent'), /无效的 Agent 编号/)

  const duplicate = [...rows, { ...rows.at(-1)! }]
  await assert.rejects(
    new RuntimeAgentResolver(async () => duplicate, f.paths).resolve(
      'release-manager',
      'team-release-agent',
    ),
    /唯一解析/,
  )
})
