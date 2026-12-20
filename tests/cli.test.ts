import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix, win32 } from 'node:path'
import { test } from 'node:test'
import { cli, cliCandidates, cliEnvironment, findCLI } from '../server/cli.ts'
import { resolvePlatformPaths } from '../server/platform-paths.ts'

test('POSIX and Windows retain PATH delimiters, drive letters and spaces', () => {
  const mac = resolvePlatformPaths({
    platform: 'darwin',
    home: '/Users/Ada Lovelace',
    env: { PATH: '/usr/local/bin:/opt/OpenRig Tools/bin' },
    pathApi: posix,
  })
  assert.deepEqual(cliCandidates(mac, { PATH: '/usr/local/bin:/opt/OpenRig Tools/bin' }), [
    posix.join(mac.tools, 'node_modules', '.bin', 'rig'),
    posix.join(mac.userBin, 'rig'),
    '/usr/local/bin/rig',
    '/opt/OpenRig Tools/bin/rig',
  ])

  const windows = resolvePlatformPaths({
    platform: 'win32',
    home: 'C:\\Users\\Ada Lovelace',
    env: { PATH: 'C:\\Program Files\\OpenRig\\bin;D:\\Tools With Spaces' },
    pathApi: win32,
  })
  assert.deepEqual(
    cliCandidates(windows, { PATH: 'C:\\Program Files\\OpenRig\\bin;D:\\Tools With Spaces' }),
    [
      win32.join(windows.tools, 'node_modules', '.bin', 'rig.exe'),
      win32.join(windows.userBin, 'rig.exe'),
      'C:\\Program Files\\OpenRig\\bin\\rig.exe',
      'D:\\Tools With Spaces\\rig.exe',
    ],
  )
})

test('RIG_BIN has exclusive priority over managed and PATH installations', () => {
  const paths = resolvePlatformPaths({
    platform: 'win32',
    home: 'C:\\Users\\Ada Lovelace',
    env: {
      RIG_BIN: 'D:\\Agent Tools\\bin\\rig.exe',
      PATH: 'C:\\Windows\\System32',
    },
    pathApi: win32,
  })
  assert.deepEqual(
    cliCandidates(paths, {
      RIG_BIN: 'D:\\Agent Tools\\bin\\rig.exe',
      PATH: 'C:\\Windows\\System32',
    }),
    ['D:\\Agent Tools\\bin\\rig.exe'],
  )
})

test('child process environments use the selected platform PATH delimiter', () => {
  const mac = resolvePlatformPaths({
    platform: 'darwin',
    home: '/Users/ada',
    env: {},
    pathApi: posix,
  })
  const macEnv = cliEnvironment(
    mac,
    '/opt/OpenRig/bin/rig',
    '/Volumes/Work/openrig',
    { PATH: '/usr/bin:/bin' },
  )
  assert.equal(
    macEnv.PATH,
    [mac.runtimeBin, '/opt/OpenRig/bin', mac.userBin, '/usr/bin:/bin'].join(':'),
  )
  assert.equal(macEnv.OPENRIG_HOME, '/Volumes/Work/openrig')

  const windows = resolvePlatformPaths({
    platform: 'win32',
    home: 'C:\\Users\\Ada Lovelace',
    env: {},
    pathApi: win32,
  })
  const windowsEnv = cliEnvironment(
    windows,
    'D:\\Agent Tools\\bin\\rig.exe',
    'E:\\OpenRig Data',
    { PATH: 'C:\\Windows\\System32;D:\\Tools' },
  )
  assert.equal(
    windowsEnv.PATH,
    [windows.runtimeBin, 'D:\\Agent Tools\\bin', windows.userBin, 'C:\\Windows\\System32;D:\\Tools'].join(
      ';',
    ),
  )
  assert.equal(windowsEnv.OPENRIG_HOME, 'E:\\OpenRig Data')
})

test('findCLI prefers the managed installation and accepts an explicit executable', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'openrig-cli-'))
  context.after(() => rmSync(root, { recursive: true, force: true }))
  const pathApi = process.platform === 'win32' ? win32 : posix
  const paths = resolvePlatformPaths({
    platform: process.platform,
    home: root,
    env: {},
    pathApi,
  })
  const managed = join(paths.tools, 'node_modules', '.bin', pathApi === win32 ? 'rig.exe' : 'rig')
  const explicit = join(root, 'bin', pathApi === win32 ? 'rig.exe' : 'rig')
  for (const file of [managed, explicit]) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, '#!/bin/sh\nexit 0\n')
    chmodSync(file, 0o755)
  }
  assert.equal(findCLI(paths, { PATH: '' }), managed)
  assert.equal(findCLI(paths, { PATH: '', RIG_BIN: explicit }), explicit)
})

test('Windows npm command wrappers are rejected instead of executed through a shell', async () => {
  const paths = resolvePlatformPaths({
    platform: 'win32',
    home: 'C:\\Users\\Ada Lovelace',
    env: {},
    pathApi: win32,
  })
  const { exec } = cli('C:\\Tools\\rig.cmd', 'C:\\Users\\Ada Lovelace\\.openrig', paths)
  await assert.rejects(exec(['--version']), /不能安全执行.*\.cmd/)
})
