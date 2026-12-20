export const agentIdPattern = /^[a-z][a-z0-9-]{0,62}$/

export interface SeatIdentity {
  nodeId: string
  seat: string
  session: string
}

export function isAgentId(value: unknown): value is string {
  return typeof value === 'string' && agentIdPattern.test(value)
}

export function seatIdentity(agentId: string, rigName: string): SeatIdentity {
  if (!isAgentId(agentId)) throw new Error('无效的 Agent 编号')
  if (
    typeof rigName !== 'string' ||
    !rigName ||
    !/^[\w.-]+$/.test(rigName) ||
    rigName.startsWith('-')
  )
    throw new Error('无效的 Rig 名称')
  const logicalId = `main.${agentId}`
  return {
    nodeId: logicalId,
    seat: logicalId,
    session: `main-${agentId}@${rigName}`,
  }
}
