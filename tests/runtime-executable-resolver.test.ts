import assert from 'node:assert/strict'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { resolvePlatformPaths } from '../server/platform-paths.ts'
import { RuntimeExecutableResolver } from '../server/runtime-executable-resolver.ts'

function fixture(t: TestContext, expected = '0.172.0') {
  const home = mkdtempSync(join(tmpdir(), 'rigweb-runtime-resolver-'))
  const bin = join(home, 'fixed-bin')
  mkdirSync(bin, { recursive: true })
  const paths = resolvePlatformPaths({
    platform: 'darwin',
    arch: 'arm64',
    home,
    env: {
      OPENRIG_HOME: join(home, '.openrig'),
      CODEX_HOME: join(home, '.codex'),
      RIGWEB_DATA: join(home, 'data'),
      RIGWEB_CONFIG: join(home, 'config'),
      RIGWEB_CACHE: join(home, 'cache'),
      RIGWEB_LOGS: join(home, 'logs'),
    },
  })
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const resolver = (
    options: Omit<ConstructorParameters<typeof RuntimeExecutableResolver>[0], 'paths' | 'adapters'> = {},
  ) =>
    new RuntimeExecutableResolver({
      paths,
      adapters: { requiredVersion: () => expected },
      directories: { codex: [bin] },
      ...options,
    })
  return { home, bin, paths, resolver }
}

function executable(directory: string, name: string, body: string, mode = 0o700) {
  mkdirSync(directory, { recursive: true })
  const file = join(directory, name)
  writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode })
  chmodSync(file, mode)
  return file
}

test('an explicit absolute executable wins and a visible symbolic link resolves to its owned target', async (t) => {
  const f = fixture(t)
  executable(f.bin, 'codex', 'printf "codex-cli 0.0.0\\n"')
  const target = executable(f.home, 'real-codex', 'printf "codex-cli 0.172.0\\n"')
  const link = join(f.home, 'codex-link')
  symlinkSync(target, link)

  assert.equal(await f.resolver({ explicit: { codex: target } }).resolve('codex'), realpathSync(target))
  assert.equal(await f.resolver({ explicit: { codex: link } }).resolve('codex'), realpathSync(target))
})

test('explicit relative paths, directories, non-executable files and noisy versions are rejected', async (t) => {
  const f = fixture(t)
  await assert.rejects(
    f.resolver({ explicit: { codex: 'bin/codex' } }).resolve('codex'),
    /必须是绝对路径/,
  )
  await assert.rejects(
    f.resolver({ explicit: { codex: f.home } }).resolve('codex'),
    /找不到已验证版本/,
  )
  const plain = executable(f.home, 'not-executable', 'printf "codex-cli 0.172.0\\n"', 0o600)
  await assert.rejects(
    f.resolver({ explicit: { codex: plain } }).resolve('codex'),
    /找不到已验证版本/,
  )
  const failing = executable(f.home, 'failing', 'printf "codex-cli 0.172.0\\n"\nexit 7')
  await assert.rejects(
    f.resolver({ explicit: { codex: failing } }).resolve('codex'),
    /找不到已验证版本/,
  )
  const noisy = executable(f.home, 'noisy', 'printf "warning\\ncodex-cli 0.172.0\\n"')
  await assert.rejects(
    f.resolver({ explicit: { codex: noisy } }).resolve('codex'),
    /找不到已验证版本/,
  )
  const wrong = executable(f.home, 'wrong', 'printf "codex-cli 0.171.0\\n"')
  await assert.rejects(
    f.resolver({ explicit: { codex: wrong } }).resolve('codex'),
    /需要 0\.172\.0/,
  )
})

test('a real executable owned by another user is rejected', async (t) => {
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  if (uid === 0) return t.skip('root can accept files owned by any uid')
  const candidate = '/usr/bin/true'
  const entry = lstatSync(candidate)
  const real = entry.isSymbolicLink() ? statSync(candidate) : entry
  if (real.uid === uid) return t.skip('system executable is owned by the current uid')
  const f = fixture(t)
  await assert.rejects(
    f.resolver({ explicit: { codex: candidate } }).resolve('codex'),
    /归属不符/,
  )
})

test('version probes never inherit provider credentials and the caller PATH cannot inject a runtime', async (t) => {
  const f = fixture(t)
  const probe = executable(
    f.home,
    'environment-probe',
    'if [ -n "$OPENAI_API_KEY" ] || [ -n "$RIGWEB_TEST_SECRET" ]; then\n' +
      '  printf "leaked 0.0.0\\n"\n' +
      'else\n' +
      '  printf "codex-cli 0.172.0\\n"\n' +
      'fi',
  )
  const before = {
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    RIGWEB_TEST_SECRET: process.env.RIGWEB_TEST_SECRET,
  }
  process.env.OPENAI_API_KEY = 'sk-must-not-reach-probe'
  process.env.RIGWEB_TEST_SECRET = 'must-not-reach-probe'
  try {
    assert.equal(
      await f.resolver({ explicit: { codex: probe } }).resolve('codex'),
      realpathSync(probe),
    )
  } finally {
    for (const key of ['OPENAI_API_KEY', 'RIGWEB_TEST_SECRET'] as const) {
      const value = before[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }

  const injected = executable(f.home, 'codex', 'printf "codex-cli 0.172.0\\n"')
  const previousPath = process.env.PATH
  process.env.PATH = `${f.home}:${previousPath ?? ''}`
  try {
    await assert.rejects(
      fixture(t, '9.9.9').resolver().resolve('codex'),
      /找不到已验证版本/,
    )
  } finally {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
  }
  assert.ok(injected)
})

test('a runtime without exactly one verified version is refused before discovery', async (t) => {
  const f = fixture(t)
  const resolver = new RuntimeExecutableResolver({
    paths: f.paths,
    adapters: {
      requiredVersion: (runtime) => {
        if (runtime === 'claude-code') throw new Error('该运行时尚无唯一已验证的启动版本')
        return '0.172.0'
      },
    },
  })
  await assert.rejects(resolver.resolve('claude-code'), /唯一已验证/)
})
