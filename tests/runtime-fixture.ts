import { createHash } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix, win32 } from 'node:path'
import type { TestContext } from 'node:test'
import {
  InstallManager,
  type DownloadRequest,
  type InstallManagerOptions,
  type PackageInstallRequest,
} from '../server/install-manager.ts'
import { resolvePlatformPaths, type PlatformPaths } from '../server/platform-paths.ts'
import type { RuntimeManifest } from '../server/runtime-manifest.ts'

export const runtimePayload = Buffer.from('synthetic OpenRig package for installer tests\n')
export const runtimeIntegrity = 'sha512-' + createHash('sha512').update(runtimePayload).digest('base64')

export function testRuntimeManifest(options: { version?: string; supported?: boolean } = {}): RuntimeManifest {
  const version = options.version ?? '1.2.3'
  return {
    schemaVersion: 1,
    openRig: {
      packageName: '@openrig/cli',
      version,
      minimumVersion: '1.0.0',
      tarballUrl: 'https://registry.test/@openrig/cli.tgz',
      integrity: runtimeIntegrity,
      maxDownloadBytes: 4096,
      allowedDownloadHosts: ['registry.test'],
      executable: 'rig',
    },
    node: { minimumVersion: '22.13.0' },
    tools: [],
    supportedTargets:
      options.supported === false ? [] : [`${process.platform}-${process.arch}`],
    license: { package: '@openrig/cli', url: 'https://registry.test/@openrig/cli' },
  }
}

function executableName(paths: PlatformPaths, manifest: RuntimeManifest) {
  return paths.platform === 'win32' ? manifest.openRig.executable + '.exe' : manifest.openRig.executable
}

export function writeVersionedCli(
  paths: PlatformPaths,
  manifest: RuntimeManifest,
  file: string,
  version: string,
) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${version}\n`)
  if (paths.platform !== 'win32') chmodSync(file, 0o755)
}

export function writeInstalledPackage(request: PackageInstallRequest, paths: PlatformPaths) {
  const packageRoot = join(request.stagingDir, 'node_modules', '@openrig', 'cli')
  const packageFile = join(packageRoot, 'package.json')
  const target = join(packageRoot, 'bin', 'rig.js')
  const wrapper = join(
    request.stagingDir,
    'node_modules',
    '.bin',
    executableName(paths, request.manifest),
  )
  mkdirSync(dirname(packageFile), { recursive: true })
  writeFileSync(
    packageFile,
    JSON.stringify({
      name: request.manifest.openRig.packageName,
      version: request.manifest.openRig.version,
      bin: { rig: 'bin/rig.js' },
    }),
  )
  writeVersionedCli(paths, request.manifest, target, request.manifest.openRig.version)
  mkdirSync(dirname(wrapper), { recursive: true })
  if (paths.platform === 'win32') writeFileSync(wrapper, `${request.manifest.openRig.version}\n`)
  else symlinkSync('../@openrig/cli/bin/rig.js', wrapper)
}

export function createRuntimeFixture(context: TestContext, options: { env?: NodeJS.ProcessEnv } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'openrig-install-'))
  context.after(() => rmSync(root, { recursive: true, force: true }))
  const pathApi = process.platform === 'win32' ? win32 : posix
  const paths = resolvePlatformPaths({
    platform: process.platform,
    arch: process.arch,
    home: root,
    env: {},
    pathApi,
  })
  const manifest = testRuntimeManifest()
  const env = options.env ?? { PATH: '' }
  const calls = { downloads: 0, installs: 0 }
  const download = async (request: DownloadRequest) => {
    calls.downloads += 1
    mkdirSync(dirname(request.destination), { recursive: true })
    writeFileSync(request.destination, runtimePayload)
  }
  const installPackage = async (request: PackageInstallRequest) => {
    calls.installs += 1
    writeInstalledPackage(request, paths)
  }
  const probeVersion = async (executable: string) => readFileSync(executable, 'utf8').trim()
  const manager = (overrides: Partial<InstallManagerOptions> = {}) =>
    new InstallManager({
      paths,
      env,
      manifest,
      probeVersion,
      download,
      installPackage,
      ...overrides,
    })

  return { root, paths, manifest, env, calls, download, installPackage, probeVersion, manager }
}
