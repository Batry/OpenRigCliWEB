import assert from 'node:assert/strict'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { runtimeRevision } from '../server/runtime-manifest.ts'
import {
  createRuntimeFixture,
  runtimePayload,
  testRuntimeManifest,
  writeInstalledPackage,
  writeVersionedCli,
} from './runtime-fixture.ts'

test('available explicit and PATH installations are reused without creating managed directories', async (context) => {
  const fixture = createRuntimeFixture(context)
  const explicit = join(fixture.root, 'external', 'rig')
  writeVersionedCli(fixture.paths, fixture.manifest, explicit, '1.2.3')
  const explicitManager = fixture.manager({ env: { PATH: '', RIG_BIN: explicit } })

  const explicitResult = await explicitManager.ensureAvailable()
  assert.equal(explicitResult.source, 'explicit')
  assert.equal(explicitResult.reused, true)
  assert.equal(explicitResult.candidate?.executable, realpathSync(explicit))
  assert.equal(existsSync(fixture.paths.tools), false)

  const pathDirectory = join(fixture.root, 'path-bin')
  const fromPath = join(pathDirectory, fixture.paths.platform === 'win32' ? 'rig.exe' : 'rig')
  writeVersionedCli(fixture.paths, fixture.manifest, fromPath, '1.2.3')
  const pathManager = fixture.manager({ env: { PATH: pathDirectory } })

  const pathResult = await pathManager.ensureAvailable()
  assert.equal(pathResult.source, 'path')
  assert.equal(pathResult.reused, true)
  assert.equal(pathResult.candidate?.executable, realpathSync(fromPath))
  assert.equal(existsSync(fixture.paths.tools), false)
  assert.equal(fixture.calls.downloads + fixture.calls.installs, 0)
})

test('a missing installation is committed atomically and repeated resolution reuses it', async (context) => {
  const fixture = createRuntimeFixture(context)
  const manager = fixture.manager()

  const first = await manager.ensureAvailable()
  assert.equal(first.installed, true)
  assert.equal(first.reused, false)
  assert.equal(first.source, 'managed')
  assert.equal(first.candidate?.version, '1.2.3')
  assert.equal(fixture.calls.downloads, 1)
  assert.equal(fixture.calls.installs, 1)

  const expectedRevision = runtimeRevision(fixture.manifest, manager.target)
  assert.equal(first.revision, expectedRevision)
  const pointerFile = join(fixture.paths.tools, 'install.json')
  const pointer = JSON.parse(readFileSync(pointerFile, 'utf8')) as Record<string, unknown>
  assert.equal(pointer.revision, expectedRevision)
  assert.match(String(pointer.generation), /^gen-/)
  assert.equal(pointer.packageName, '@openrig/cli')

  const revisions = join(fixture.paths.tools, 'revisions')
  assert.deepEqual(readdirSync(revisions), [expectedRevision])
  const generation = join(revisions, expectedRevision, String(pointer.generation))
  const wrapper = join(generation, 'node_modules', '.bin', fixture.paths.platform === 'win32' ? 'rig.exe' : 'rig')
  if (fixture.paths.platform !== 'win32') assert.equal(lstatSync(wrapper).isSymbolicLink(), true)

  const again = await manager.ensureAvailable()
  assert.equal(again.installed, false)
  assert.equal(again.reused, true)
  assert.equal(again.revision, expectedRevision)
  assert.equal(fixture.calls.downloads, 1)
  assert.equal(fixture.calls.installs, 1)
  assert.deepEqual(readdirSync(revisions), [expectedRevision])
})

test('a managed revision follows manifest changes and then becomes reusable again', async (context) => {
  const fixture = createRuntimeFixture(context)
  await fixture.manager().ensureAvailable()
  const nextManifest = testRuntimeManifest({ version: '1.2.4' })

  const upgraded = await fixture.manager({ manifest: nextManifest }).ensureAvailable()
  assert.equal(upgraded.installed, true)
  assert.equal(upgraded.source, 'managed')
  assert.equal(upgraded.candidate?.version, '1.2.4')
  assert.equal(fixture.calls.installs, 2)
  assert.equal(
    readdirSync(join(fixture.paths.tools, 'revisions')).length,
    2,
  )

  const reused = await fixture.manager({ manifest: nextManifest }).ensureAvailable()
  assert.equal(reused.reused, true)
  assert.equal(reused.candidate?.version, '1.2.4')
  assert.equal(fixture.calls.installs, 2)
})

test('missing, non-file and below-minimum explicit candidates are reported as damaged', async (context) => {
  const fixture = createRuntimeFixture(context)
  const missing = join(fixture.root, 'missing-rig')
  const directory = join(fixture.root, 'directory-rig')
  const old = join(fixture.root, 'old-rig')
  mkdirSync(directory)
  writeVersionedCli(fixture.paths, fixture.manifest, old, '0.9.0')

  for (const candidate of [missing, directory, old]) {
    const manager = fixture.manager({ env: { PATH: '', RIG_BIN: candidate } })
    const inspection = await manager.inspect()
    assert.equal(inspection.explicit?.state, 'damaged')
    await assert.rejects(manager.ensureAvailable(), /RIG_BIN 不可用/)
  }
  assert.equal(fixture.calls.installs, 0)
  assert.equal(existsSync(join(fixture.paths.tools, 'install.json')), false)
})

test('pointer tampering and platform, package or version mismatches never activate a managed install', async (context) => {
  const fixture = createRuntimeFixture(context)
  const manager = fixture.manager()
  await manager.ensureAvailable()
  const pointerFile = join(fixture.paths.tools, 'install.json')
  const original = readFileSync(pointerFile, 'utf8')
  const pointer = JSON.parse(original) as Record<string, unknown>
  const changes: Array<[string, unknown, RegExp]> = [
    ['target', 'other-platform', /当前平台/],
    ['packageName', '@other/cli', /包名/],
    ['openRigVersion', '9.9.9', /包文件|版本/],
    ['revision', '../outside', /安装记录无效/],
    ['generation', 'gen-../../outside', /安装记录无效/],
    ['executable', '../outside/rig', /安装记录无效/],
  ]

  try {
    for (const [key, value, message] of changes) {
      writeFileSync(pointerFile, JSON.stringify({ ...pointer, [key]: value }))
      const inspection = await manager.inspect()
      assert.equal(inspection.managed?.state, 'damaged', key)
      assert.match(inspection.managed?.message ?? '', message, key)
    }
  } finally {
    writeFileSync(pointerFile, original)
  }
})

test('an executable symlink that escapes its generation is rejected as damaged', async (context) => {
  if (process.platform === 'win32') return
  const fixture = createRuntimeFixture(context)
  const manager = fixture.manager()
  const result = await manager.ensureAvailable()
  const pointer = JSON.parse(readFileSync(join(fixture.paths.tools, 'install.json'), 'utf8')) as {
    revision: string
    generation: string
  }
  const generation = join(fixture.paths.tools, 'revisions', pointer.revision, pointer.generation)
  const wrapper = join(generation, 'node_modules', '.bin', 'rig')
  const external = join(fixture.root, 'outside-rig')
  writeVersionedCli(fixture.paths, fixture.manifest, external, '1.2.3')
  rmSync(wrapper, { force: true })
  symlinkSync(external, wrapper)

  assert.ok(result.candidate?.generation)
  const inspection = await manager.inspect()
  assert.equal(inspection.managed?.state, 'damaged')
  assert.match(inspection.managed?.message ?? '', /generation 目录之外/)
})

test('a damaged RIG_BIN blocks startup without falling back to or overwriting a working managed install', async (context) => {
  const fixture = createRuntimeFixture(context)
  await fixture.manager().ensureAvailable()
  const pointerFile = join(fixture.paths.tools, 'install.json')
  const before = readFileSync(pointerFile, 'utf8')
  const explicit = join(fixture.root, 'broken-rig')
  writeVersionedCli(fixture.paths, fixture.manifest, explicit, 'not-a-version')

  const manager = fixture.manager({ env: { PATH: '', RIG_BIN: explicit } })
  await assert.rejects(manager.ensureAvailable(), /RIG_BIN 不可用.*不会自动回退或覆盖/)
  assert.equal(readFileSync(pointerFile, 'utf8'), before)
  assert.equal(fixture.calls.installs, 1)
})

test('two managers racing on one installation execute the installer once', async (context) => {
  const fixture = createRuntimeFixture(context)
  const installPackage = async (request: Parameters<typeof writeInstalledPackage>[0]) => {
    fixture.calls.installs += 1
    await new Promise((resolve) => setTimeout(resolve, 30))
    writeInstalledPackage(request, fixture.paths)
  }
  const overrides = {
    installPackage,
    sleep: (milliseconds: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, Math.min(milliseconds, 5))),
  }
  const first = fixture.manager(overrides)
  const second = fixture.manager(overrides)

  const results = await Promise.all([first.ensureAvailable(), second.ensureAvailable()])
  assert.equal(fixture.calls.installs, 1)
  assert.equal(results.filter((result) => result.installed).length, 1)
  assert.equal(results.filter((result) => result.reused).length, 1)
  assert.equal(new Set(results.map((result) => result.revision)).size, 1)
  assert.equal(readdirSync(join(fixture.paths.tools, 'revisions')).length, 1)
})

test('failed downloads and checksum verification preserve the previous pointer and clean staging', async (context) => {
  const fixture = createRuntimeFixture(context)
  await fixture.manager().ensureAvailable()
  const pointerFile = join(fixture.paths.tools, 'install.json')
  const before = readFileSync(pointerFile, 'utf8')
  const nextManifest = testRuntimeManifest({ version: '1.2.4' })

  const interrupted = fixture.manager({
    manifest: nextManifest,
    download: async (request) => {
      writeFileSync(request.destination, 'partial download')
      throw new Error('simulated network interruption')
    },
  })
  await assert.rejects(interrupted.ensureAvailable(), /simulated network interruption/)
  assert.equal(readFileSync(pointerFile, 'utf8'), before)

  const badManifest = testRuntimeManifest({ version: '1.2.4' })
  badManifest.openRig.integrity = 'sha512-' + Buffer.alloc(64).toString('base64')
  const checksumFailure = fixture.manager({
    manifest: badManifest,
    download: async (request) => {
      fixture.calls.downloads += 1
      writeFileSync(request.destination, runtimePayload)
    },
  })
  await assert.rejects(checksumFailure.ensureAvailable(), /完整性校验失败/)
  assert.equal(readFileSync(pointerFile, 'utf8'), before)
  assert.deepEqual(readdirSync(join(fixture.paths.tools, '.staging')), [])

  const recovered = await fixture.manager({ manifest: nextManifest }).ensureAvailable()
  assert.equal(recovered.installed, true)
  assert.equal(recovered.candidate?.version, '1.2.4')
  assert.notEqual(readFileSync(pointerFile, 'utf8'), before)
})

test('a damaged generation in the current revision is repaired with a new generation', async (context) => {
  const fixture = createRuntimeFixture(context)
  const manager = fixture.manager()
  const first = await manager.ensureAvailable()
  const pointerFile = join(fixture.paths.tools, 'install.json')
  const pointer = JSON.parse(readFileSync(pointerFile, 'utf8')) as {
    revision: string
    generation: string
  }
  const wrapper = join(
    fixture.paths.tools,
    'revisions',
    pointer.revision,
    pointer.generation,
    'node_modules',
    '.bin',
    fixture.paths.platform === 'win32' ? 'rig.exe' : 'rig',
  )
  writeFileSync(wrapper, 'damaged executable\n')
  assert.equal((await manager.inspect()).managed?.state, 'damaged')

  const repaired = await manager.ensureAvailable()
  assert.equal(repaired.installed, true)
  assert.equal(repaired.revision, first.revision)
  const updated = JSON.parse(readFileSync(pointerFile, 'utf8')) as { generation: string }
  assert.notEqual(updated.generation, pointer.generation)
  assert.equal(fixture.calls.installs, 2)
  assert.equal(readdirSync(join(fixture.paths.tools, 'revisions', pointer.revision)).length, 2)
  assert.equal((await manager.inspect()).preferred?.state, 'ready')
})

test('a new install removes abandoned staging directories without touching unrelated files', async (context) => {
  const fixture = createRuntimeFixture(context)
  const staging = join(fixture.paths.tools, '.staging')
  const staleInstall = join(staging, 'install-abandoned')
  const staleCorrupt = join(staging, 'corrupt-abandoned')
  const unrelated = join(staging, 'keep-me')
  mkdirSync(join(staleInstall, 'vendor'), { recursive: true })
  mkdirSync(staleCorrupt, { recursive: true })
  mkdirSync(unrelated, { recursive: true })
  writeFileSync(join(unrelated, 'marker'), 'keep')

  const result = await fixture.manager().ensureAvailable()
  assert.equal(result.installed, true)
  assert.equal(existsSync(staleInstall), false)
  assert.equal(existsSync(staleCorrupt), false)
  assert.equal(existsSync(join(unrelated, 'marker')), true)
})

test('unsupported targets fail before creating an installation', async (context) => {
  const fixture = createRuntimeFixture(context)
  const unsupported = testRuntimeManifest({ supported: false })
  await assert.rejects(
    fixture.manager({ manifest: unsupported }).ensureAvailable(),
    /暂不支持在当前目标/,
  )
  assert.equal(fixture.calls.downloads + fixture.calls.installs, 0)
  assert.equal(existsSync(join(fixture.paths.tools, 'install.json')), false)
})
