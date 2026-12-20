import { InstallManager } from '../server/install-manager.ts'

const manager = new InstallManager()
const result = await manager.ensureAvailable()

if (result.source === 'none' || !result.candidate?.executable) {
  throw new Error('未解析到可用的 OpenRig CLI')
}

console.log(`OpenRig ${result.candidate.version ?? 'unknown'} · ${result.source} · ${result.candidate.executable}`)
