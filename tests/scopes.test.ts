import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Scopes } from '../server/scopes.ts'
import type { RunJson } from '../shared/types.ts'

const release = { name: 'release-1.2.3', id: 'OPR.1.2.3' }
const slice = {
  name: '01-panel',
  slug: 'panel',
  mission: release.name,
  id: 'OPR.1.2.3.1',
  status: 'placeholder',
}

function workspace(t: TestContext, tree = true) {
  const temp = mkdtempSync(join(tmpdir(), 'rigweb-scopes-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const path = join(temp, 'sample project')
  mkdirSync(tree ? join(path, 'missions') : path, { recursive: true })
  return path
}

test('read uses the registered workspace and maps closed slices to their parent ID', async (t) => {
  const path = workspace(t)
  writeFileSync(join(path, 'project.yaml'), 'kind: project\nmissions:\n  root: missions\n')
  const dir = join(path, 'missions', release.name)
  const scopes = new Scopes(async (args, cwd) => {
    assert.equal(cwd, path)
    const mission = args[3] === 'mission'
    assert.deepEqual(args, [
      'scope',
      '--workspace',
      path,
      ...(mission ? ['mission', 'ls'] : ['slice', 'ls', '--state', 'all']),
      '--json',
    ])
    return mission
      ? { missions: [{ ...release, path: dir, closedSliceCount: 1 }] }
      : { slices: [{ ...slice, status: 'closed', path: join(dir, 'closed', slice.name) }] }
  })
  assert.deepEqual(await scopes.read(path), {
    missions: [release],
    slices: [{ id: slice.id, name: slice.name, mission: release.id, status: 'closed' }],
  })
})

test('missing missions tree cannot fall back to another configured workspace', async (t) => {
  const path = workspace(t, false)
  const calls: string[][] = []
  const scopes = new Scopes(async (args) => {
    calls.push(args)
    if (args[4] === 'create') {
      mkdirSync(join(path, 'missions'))
      return { mission: release }
    }
    return { missions: [release], slices: [] }
  })
  assert.deepEqual(await scopes.read(path), { missions: [], slices: [] })
  assert.equal(calls.length, 0)
  assert.deepEqual(await scopes.create(path, 'mission', release.name), {
    missions: [release],
    slices: [],
  })
  assert.deepEqual(calls[0], ['scope', '--workspace', path, 'mission', 'create', release.name, '--json'])
})

test('retries, concurrent submissions and a new instance reuse the same mission and slice', async (t) => {
  const path = workspace(t)
  const missions: (typeof release)[] = [],
    slices: (typeof slice)[] = []
  const writes: string[][] = []
  const run: RunJson = async (args, cwd) => {
    assert.equal(cwd, path)
    if (args[4] === 'ls') return { missions: [...missions], slices: [...slices] }
    writes.push(args)
    if (args[3] === 'mission') {
      missions.push(release)
      return { mission: release }
    }
    slices.push(slice)
    return { slice }
  }
  const scopes = new Scopes(run)
  const createMission = () => scopes.create(path, 'mission', release.name, '')
  const createSlice = () => scopes.create(path, 'slice', 'panel', release.id)
  await Promise.all([createMission(), createMission()])
  const [a, b] = await Promise.all([createSlice(), createSlice()])
  assert.deepEqual(a, b)
  assert.deepEqual(a.slices, [
    { name: slice.name, id: slice.id, mission: release.id, status: slice.status },
  ])
  assert.deepEqual(await new Scopes(run).create(path, 'slice', 'panel', release.id), a)
  assert.deepEqual(writes, [
    ['scope', '--workspace', path, 'mission', 'create', release.name, '--json'],
    ['scope', '--workspace', path, 'slice', 'create', release.name, 'panel', '--json'],
  ])
})

test('a timeout succeeds only if a fresh list confirms the slug in the requested mission', async (t) => {
  const path = workspace(t)
  const sibling = { name: 'other', id: 'OPR.99.0.1' }
  const slices = [{ ...slice, mission: sibling.name, id: 'OPR.99.0.1.1' }]
  let attempts = 0
  const scopes = new Scopes(async (args) => {
    if (args[4] === 'ls') return { missions: [release, sibling], slices }
    if (++attempts === 2) slices.push(slice)
    throw new Error('timeout')
  })
  await assert.rejects(scopes.create(path, 'slice', 'panel', release.id), /timeout/)
  const verified = await scopes.create(path, 'slice', 'panel', release.id)
  assert.deepEqual(
    verified.slices.map((s) => s.mission),
    [sibling.id, release.id],
  )
  assert.equal(attempts, 2)
})

test('a successful command alone or a different ID cannot verify creation', async (t) => {
  const path = workspace(t)
  for (const missions of [[], [{ ...release, id: 'OPR.1.2.4' }]]) {
    let written = false
    const scopes = new Scopes(async (args) => {
      if (args[4] === 'ls') return { missions: written ? missions : [], slices: [] }
      written = true
      return { mission: release }
    })
    await assert.rejects(scopes.create(path, 'mission', release.name), /核实/)
  }
})

test('invalid names, unknown parents, ambiguous matches and conflicting files never write', async (t) => {
  const path = workspace(t)
  const writes: string[][] = []
  const scopes = new Scopes(async (args) => {
    if (args[4] === 'create') writes.push(args)
    return { missions: [release], slices: [slice, { ...slice, name: '02-panel', id: 'OPR.1.2.3.2' }] }
  })
  for (const name of ['', '.', '..', '--help', 'a/b', 'a\\b', 'a b', 'a..b', 'a\n', 'x'.repeat(65)]) {
    await assert.rejects(scopes.create(path, 'mission', name))
  }
  for (const slug of ['a/b', 'A', 'a_b', 'a.b', 'a--b', 'a-', '-a', '中文']) {
    await assert.rejects(scopes.create(path, 'slice', slug, release.id))
  }
  for (const parent of [undefined, '../other', '--json', 'OPR.9.9.9']) {
    await assert.rejects(scopes.create(path, 'slice', 'test', parent))
  }
  await assert.rejects(scopes.create(path, 'slice', 'panel', release.id), /同名/)
  writeFileSync(join(path, 'missions', 'reserved'), 'existing file')
  await assert.rejects(scopes.create(path, 'mission', 'reserved'), /已存在/)
  assert.deepEqual(writes, [])
})

test('refuses untrusted list results before issuing a write', async (t) => {
  const path = workspace(t)
  for (const data of [
    {},
    { missions: [release, release], slices: [] },
    { missions: [], slices: [slice] },
    { missions: [{ ...release, path: join(dirname(path), 'foreign') }], slices: [] },
  ]) {
    const writes: string[][] = []
    const scopes = new Scopes(async (args) => {
      if (args[4] === 'create') writes.push(args)
      return data
    })
    await assert.rejects(scopes.create(path, 'mission', 'safe'))
    assert.deepEqual(writes, [])
  }
})

test('rejects nested and dangling symlinks before listing or creating', async (t) => {
  let calls = 0
  const scopes = new Scopes(async () => {
    calls++
    return { missions: [], slices: [] }
  })
  for (const target of [
    'project.yaml',
    'missions',
    'missions/release',
    'missions/release/SPEC.md',
    'missions/release/mission.yaml',
    'missions/release/slices',
    'missions/release/slices/01-panel',
    'missions/release/closed/02-other/README.md',
  ]) {
    const path = workspace(t, false)
    const link = join(path, target)
    mkdirSync(dirname(link), { recursive: true })
    symlinkSync(join(dirname(path), 'outside'), link, 'junction')
    await assert.rejects(scopes.read(path), /符号链接/)
    await assert.rejects(scopes.create(path, 'mission', 'safe'), /符号链接/)
  }
  assert.equal(calls, 0)
})

test('checks mission root overrides and rechecks symlinks between listing and writing', async (t) => {
  const path = workspace(t, false)
  const manifest = join(path, 'project.yaml')
  const writes: string[][] = []
  const scopes = new Scopes(async (args) => {
    if (args[4] === 'create') writes.push(args)
    if (args[3] === 'slice' && args[4] === 'ls')
      symlinkSync(dirname(path), join(path, 'plan', 'tree', release.name, 'slices'), 'junction')
    return { missions: [release], slices: [] }
  })
  writeFileSync(manifest, 'missions:\n  root: ../outside\n')
  await assert.rejects(scopes.create(path, 'mission', 'safe'), /missions.root/)
  writeFileSync(manifest, 'missions:\n  root: plan/tree\n')
  mkdirSync(join(path, 'plan', 'tree', release.name), { recursive: true })
  await assert.rejects(scopes.create(path, 'slice', 'panel', release.id), /符号链接/)
  assert.deepEqual(writes, [])
})

test('a partially created directory without a native ID cannot confirm a timeout or trigger a duplicate', async (t) => {
  const path = workspace(t)
  let writes = 0
  const scopes = new Scopes(async (args) => {
    if (args[4] === 'create') {
      writes++
      throw new Error('timeout')
    }
    return { missions: [release], slices: writes ? [{ ...slice, id: null }] : [] }
  })
  await assert.rejects(scopes.create(path, 'slice', 'panel', release.id), /缺少 OpenRig ID/)
  await assert.rejects(scopes.create(path, 'slice', 'panel', release.id), /缺少 OpenRig ID/)
  assert.equal(writes, 1)
})

test('a legacy mission receives its native ID when rig creates the first child', async (t) => {
  const path = workspace(t)
  let created = false
  const scopes = new Scopes(async (args) => {
    if (args[4] === 'ls')
      return created
        ? { missions: [release], slices: [slice] }
        : { missions: [{ ...release, id: null }], slices: [] }
    assert.equal(created, false)
    assert.equal(args[5], release.name)
    created = true
    return { slice }
  })
  const before = await scopes.read(path)
  const after = await scopes.create(path, 'slice', 'panel', before.missions[0].id)
  assert.equal(after.missions[0].id, release.id)
  assert.equal(after.slices[0].mission, release.id)
  assert.deepEqual(await scopes.create(path, 'slice', 'panel', before.missions[0].id), after)
})
