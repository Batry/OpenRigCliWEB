import assert from 'node:assert/strict'
import { posix, win32 } from 'node:path'
import { test } from 'node:test'
import { resolvePlatformPaths } from '../server/platform-paths.ts'

test('macOS resolves application, cache, log, runtime and OpenRig directories', () => {
  const paths = resolvePlatformPaths({
    platform: 'darwin',
    arch: 'arm64',
    home: '/Users/Ada Lovelace',
    env: {},
    pathApi: posix,
  })
  assert.equal(
    paths.data,
    '/Users/Ada Lovelace/Library/Application Support/OpenRigWeb/data',
  )
  assert.equal(paths.config, '/Users/Ada Lovelace/Library/Application Support/OpenRigWeb/config')
  assert.equal(paths.cache, '/Users/Ada Lovelace/Library/Caches/OpenRigWeb')
  assert.equal(paths.logs, '/Users/Ada Lovelace/Library/Logs/OpenRigWeb')
  assert.equal(paths.tools, '/Users/Ada Lovelace/Library/Application Support/OpenRigWeb/tools')
  assert.equal(paths.runtimeBin, posix.join(paths.data, 'runtime', 'node_modules', '.bin'))
  assert.equal(paths.openRigHome, '/Users/Ada Lovelace/.openrig')
  assert.deepEqual(paths.defaultProjectRoots, ['/Users/Ada Lovelace/projects'])
})

test('Linux honors XDG directories and only adds the legacy WSL project root in WSL', () => {
  const env = {
    XDG_DATA_HOME: '/srv/data',
    XDG_CONFIG_HOME: '/srv/config',
    XDG_CACHE_HOME: '/srv/cache',
    XDG_STATE_HOME: '/srv/state',
  }
  const native = resolvePlatformPaths({ platform: 'linux', home: '/home/ada', env, pathApi: posix })
  assert.equal(native.data, '/srv/data/openrigweb')
  assert.equal(native.config, '/srv/config/openrigweb')
  assert.equal(native.cache, '/srv/cache/openrigweb')
  assert.equal(native.logs, '/srv/state/openrigweb/logs')
  assert.deepEqual(native.defaultProjectRoots, ['/home/ada/projects'])

  const wsl = resolvePlatformPaths({
    platform: 'linux',
    home: '/home/ada',
    env: { ...env, WSL_DISTRO_NAME: 'Ubuntu' },
    pathApi: posix,
    exists: (path) => path === '/mnt/d/Project',
  })
  assert.deepEqual(wsl.defaultProjectRoots, ['/home/ada/projects', '/mnt/d/Project'])
})

test('Windows uses LOCALAPPDATA, APPDATA, drive paths and semicolon-delimited roots', () => {
  const env = {
    LOCALAPPDATA: 'C:\\Users\\Ada Lovelace\\AppData\\Local',
    APPDATA: 'C:\\Users\\Ada Lovelace\\AppData\\Roaming',
    RIGWEB_ROOTS: 'C:\\Work\\One;D:\\Projects With Spaces;;C:\\Work\\One',
  }
  const paths = resolvePlatformPaths({
    platform: 'win32',
    arch: 'x64',
    home: 'C:\\Users\\Ada Lovelace',
    env,
    pathApi: win32,
  })
  assert.equal(paths.data, 'C:\\Users\\Ada Lovelace\\AppData\\Local\\OpenRigWeb\\data')
  assert.equal(paths.config, 'C:\\Users\\Ada Lovelace\\AppData\\Roaming\\OpenRigWeb\\config')
  assert.equal(paths.cache, 'C:\\Users\\Ada Lovelace\\AppData\\Local\\OpenRigWeb\\cache')
  assert.equal(paths.logs, 'C:\\Users\\Ada Lovelace\\AppData\\Local\\OpenRigWeb\\logs')
  assert.equal(paths.tools, 'C:\\Users\\Ada Lovelace\\AppData\\Local\\OpenRigWeb\\tools')
  assert.deepEqual(paths.defaultProjectRoots, ['C:\\Work\\One', 'D:\\Projects With Spaces'])
})

test('explicit product and OpenRig homes override defaults without mutating the input environment', () => {
  const env = {
    RIGWEB_DATA: '/Volumes/Work/rig-data/',
    RIGWEB_CONFIG: '/Volumes/Work/rig-config/',
    RIGWEB_CACHE: '/Volumes/Work/rig-cache/',
    RIGWEB_LOGS: '/Volumes/Work/rig-logs/',
    OPENRIG_HOME: '/Volumes/Work/openrig/',
    CODEX_HOME: '/Volumes/Work/codex/',
  }
  const before = structuredClone(env)
  const paths = resolvePlatformPaths({ platform: 'darwin', home: '/Users/ada', env, pathApi: posix })
  assert.equal(paths.data, '/Volumes/Work/rig-data')
  assert.equal(paths.tools, '/Volumes/Work/rig-data/tools')
  assert.equal(paths.runtimeBin, '/Volumes/Work/rig-data/runtime/node_modules/.bin')
  assert.equal(paths.config, '/Volumes/Work/rig-config')
  assert.equal(paths.cache, '/Volumes/Work/rig-cache')
  assert.equal(paths.logs, '/Volumes/Work/rig-logs')
  assert.equal(paths.openRigHome, '/Volumes/Work/openrig')
  assert.equal(paths.codexHome, '/Volumes/Work/codex')
  assert.deepEqual(env, before)
})

test('relative overrides and unsafe path text fail at the environment boundary', () => {
  for (const env of [
    { RIGWEB_DATA: 'relative/data' },
    { RIGWEB_CONFIG: 'relative/config' },
    { RIGWEB_CACHE: 'relative/cache' },
    { RIGWEB_LOGS: 'relative/logs' },
    { RIGWEB_ROOTS: '/allowed:relative' },
    { OPENRIG_HOME: 'relative/openrig' },
    { CODEX_HOME: '/allowed\n/codex' },
  ])
    assert.throws(() =>
      resolvePlatformPaths({ platform: 'darwin', home: '/Users/ada', env, pathApi: posix }),
    )

  assert.throws(() =>
    resolvePlatformPaths({
      platform: 'win32',
      home: 'C:\\Users\\ada',
      env: { RIGWEB_ROOTS: '\\drive-relative' },
      pathApi: win32,
    }),
  )
})
