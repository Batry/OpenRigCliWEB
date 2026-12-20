import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix, win32, type PlatformPath } from 'node:path'

export type PathApi = PlatformPath

export interface PlatformPathOptions {
  platform?: NodeJS.Platform
  arch?: string
  home?: string
  env?: NodeJS.ProcessEnv
  pathApi?: PathApi
  exists?: (path: string) => boolean
}

export interface PlatformPaths {
  platform: NodeJS.Platform
  arch: string
  home: string
  data: string
  config: string
  cache: string
  logs: string
  tools: string
  runtimeBin: string
  userBin: string
  openRigHome: string
  codexHome: string
  defaultProjectRoots: string[]
  pathApi: PathApi
}

function configured(value: string | undefined) {
  return value !== undefined && value.length > 0 ? value : undefined
}

export function resolvePlatformPaths(options: PlatformPathOptions = {}): PlatformPaths {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const env = options.env ?? process.env
  const pathApi = options.pathApi ?? (platform === 'win32' ? win32 : posix)
  const exists = options.exists ?? existsSync

  function absolute(value: string, name: string) {
    if (!value || /[\x00-\x1f]/.test(value)) throw new Error(`${name} 不是有效路径`)
    if (platform === 'win32' && !/^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(value))
      throw new Error(`${name} 必须是绝对路径`)
    if (platform !== 'win32' && !pathApi.isAbsolute(value))
      throw new Error(`${name} 必须是绝对路径`)
    const normalized = pathApi.normalize(value)
    const root = pathApi.parse(normalized).root
    return normalized.length > root.length ? normalized.replace(/[\\/]+$/, '') : normalized
  }

  const home = absolute(options.home ?? homedir(), '用户主目录')
  const join = (...parts: string[]) => pathApi.join(...parts)
  const at = (base: string, ...parts: string[]) => pathApi.normalize(join(base, ...parts))

  let data: string
  let config: string
  let cache: string
  let logs: string
  let tools: string
  if (platform === 'darwin') {
    const application = at(home, 'Library', 'Application Support', 'OpenRigWeb')
    data = at(application, 'data')
    config = at(application, 'config')
    cache = at(home, 'Library', 'Caches', 'OpenRigWeb')
    logs = at(home, 'Library', 'Logs', 'OpenRigWeb')
    tools = at(application, 'tools')
  } else if (platform === 'win32') {
    const local = absolute(configured(env.LOCALAPPDATA) ?? at(home, 'AppData', 'Local'), 'LOCALAPPDATA')
    const roaming = absolute(configured(env.APPDATA) ?? at(home, 'AppData', 'Roaming'), 'APPDATA')
    const application = at(local, 'OpenRigWeb')
    data = at(application, 'data')
    config = at(roaming, 'OpenRigWeb', 'config')
    cache = at(application, 'cache')
    logs = at(application, 'logs')
    tools = at(application, 'tools')
  } else {
    const dataHome = absolute(
      configured(env.XDG_DATA_HOME) ?? at(home, '.local', 'share'),
      'XDG_DATA_HOME',
    )
    const configHome = absolute(
      configured(env.XDG_CONFIG_HOME) ?? at(home, '.config'),
      'XDG_CONFIG_HOME',
    )
    const cacheHome = absolute(
      configured(env.XDG_CACHE_HOME) ?? at(home, '.cache'),
      'XDG_CACHE_HOME',
    )
    const stateHome = absolute(
      configured(env.XDG_STATE_HOME) ?? at(home, '.local', 'state'),
      'XDG_STATE_HOME',
    )
    const application = at(dataHome, 'openrigweb')
    data = application
    config = at(configHome, 'openrigweb')
    cache = at(cacheHome, 'openrigweb')
    logs = at(stateHome, 'openrigweb', 'logs')
    tools = at(data, 'tools')
  }

  const dataOverride = configured(env.RIGWEB_DATA)
  if (dataOverride) {
    data = absolute(dataOverride, 'RIGWEB_DATA')
    tools = at(data, 'tools')
  }
  const configOverride = configured(env.RIGWEB_CONFIG)
  if (configOverride) config = absolute(configOverride, 'RIGWEB_CONFIG')
  const cacheOverride = configured(env.RIGWEB_CACHE)
  if (cacheOverride) cache = absolute(cacheOverride, 'RIGWEB_CACHE')
  const logsOverride = configured(env.RIGWEB_LOGS)
  if (logsOverride) logs = absolute(logsOverride, 'RIGWEB_LOGS')

  const configuredRoots = configured(env.RIGWEB_ROOTS)
  const defaultProjectRoots = [at(home, 'projects')]
  if (platform === 'linux' && env.WSL_DISTRO_NAME && exists('/mnt/d/Project'))
    defaultProjectRoots.push('/mnt/d/Project')
  const projectRoots = configuredRoots
    ? configuredRoots
        .split(pathApi.delimiter)
        .filter(Boolean)
        .map((root) => absolute(root, 'RIGWEB_ROOTS'))
    : defaultProjectRoots

  return {
    platform,
    arch,
    home,
    data,
    config,
    cache,
    logs,
    tools,
    runtimeBin: at(data, 'runtime', 'node_modules', '.bin'),
    userBin: at(home, '.local', 'bin'),
    openRigHome: configured(env.OPENRIG_HOME)
      ? absolute(env.OPENRIG_HOME!, 'OPENRIG_HOME')
      : at(home, '.openrig'),
    codexHome: configured(env.CODEX_HOME)
      ? absolute(env.CODEX_HOME!, 'CODEX_HOME')
      : at(home, '.codex'),
    defaultProjectRoots: [...new Set(projectRoots)],
    pathApi,
  }
}
