import { createHash } from 'node:crypto'
import type { PlatformPaths } from './platform-paths.ts'

export interface RuntimeTool {
  id: 'git' | 'tmux'
  command: string
  minimumVersion: string
  required: boolean
}

export interface RuntimeManifest {
  schemaVersion: 1
  openRig: {
    packageName: '@openrig/cli'
    version: string
    minimumVersion: string
    tarballUrl: string
    integrity: string
    maxDownloadBytes: number
    allowedDownloadHosts: string[]
    executable: string
  }
  node: {
    minimumVersion: string
  }
  tools: RuntimeTool[]
  supportedTargets: string[]
  license: {
    package: string
    url: string
  }
}

// This is the only version and integrity source used by installation, startup,
// diagnostics and the UI. Update it together with the checked tarball.
export const runtimeManifest: RuntimeManifest = {
  schemaVersion: 1,
  openRig: {
    packageName: '@openrig/cli',
    version: '0.7.32',
    minimumVersion: '0.7.32',
    tarballUrl: 'https://registry.npmjs.org/@openrig/cli/-/cli-0.7.32.tgz',
    integrity:
      'sha512-qUicrSHZTrJ1b3eMnJpfbPu8f4u995y4E/+PJOBSNwDsFaeBlZoltlGAn/cZy65/8rrXjhcSAR3lY1ab8BjgBg==',
    maxDownloadBytes: 96 * 1024 * 1024,
    allowedDownloadHosts: ['registry.npmjs.org'],
    executable: 'rig',
  },
  node: { minimumVersion: '22.13.0' },
  tools: [
    { id: 'git', command: 'git', minimumVersion: '2.20.0', required: true },
    { id: 'tmux', command: 'tmux', minimumVersion: '3.0.0', required: true },
  ],
  supportedTargets: ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'],
  license: {
    package: '@openrig/cli',
    url: 'https://registry.npmjs.org/@openrig/cli/0.7.32',
  },
}

export function runtimeTarget(paths: Pick<PlatformPaths, 'platform' | 'arch'>) {
  return `${paths.platform}-${paths.arch}`
}

export function supportsManagedInstall(
  manifest: RuntimeManifest,
  paths: Pick<PlatformPaths, 'platform' | 'arch'>,
) {
  return manifest.supportedTargets.includes(runtimeTarget(paths))
}

export function runtimeManifestHash(manifest: RuntimeManifest = runtimeManifest) {
  return createHash('sha256').update(JSON.stringify(manifest)).digest('hex')
}

export function runtimeRevision(
  manifest: RuntimeManifest,
  target: string,
  hash = runtimeManifestHash(manifest),
) {
  return `openrig-${manifest.openRig.version}-${target}-${hash.slice(0, 16)}`
}
